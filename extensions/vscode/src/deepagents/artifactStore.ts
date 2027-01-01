/**
 * Disk-backed artifact store (Kiro's artifact-store semantics on our unified
 * per-session storage layout).
 *
 * Adapted from extension.js artifact-store module (@10740339-10746965) onto
 * Continue's session folder, so one session = one folder:
 *
 *   ~/.king/sessions/<workspaceHash>/sess_<id>/messages.jsonl
 *   ~/.king/sessions/<workspaceHash>/sess_<id>/changedFiles.json
 *   ~/.king/sessions/<workspaceHash>/sess_<id>/snapshots/
 *   ~/.king/sessions/<workspaceHash>/sess_<id>/artifacts/manifest.json
 *   ~/.king/sessions/<workspaceHash>/sess_<id>/artifacts/<uuid>.<ext>
 *
 *  - manifest.json is the source of truth; payload files live beside it
 *  - readManifest validates every entry's file exists (drops stale entries)
 *  - per-session in-memory lock serializes manifest writes
 *  - watcher on `artifacts/manifest.json` under the sessions root for
 *    multi-window sync
 *  - `history.delete` / `clearAll` remove the whole session folder, so
 *    artifacts are cleaned up with the session automatically
 */

import * as fs from "fs/promises";
import * as path from "path";
import * as crypto from "crypto";

import {
  findSessionFolderPath,
  getSessionDirName,
  getSessionsFolderPath,
  getWorkspaceSessionsFolderPath,
} from "core/util/paths";

import type { ArtifactPayload } from "./kiroExtraTools";

type ArtifactRecord = ArtifactPayload & { path: string };

let workspaceDirectory = "";
const locks = new Map<string, Promise<unknown>>();
/** Last announced artifact ids per session (Kiro's ijt); drives reconcile/dedupe. */
const knownIds = new Map<string, Set<string>>();
type ChangeListener = (sessionId: string, artifacts: ArtifactPayload[]) => void;
const listeners = new Set<ChangeListener>();

/**
 * Remember the active workspace (URI or bare path) so artifacts can be placed
 * in the session folder even before it exists on disk (mirrors
 * `setChangedFilesStoreRoot`'s workspace fallback).
 */
export function setArtifactStoreWorkspace(workspaceDir = ""): void {
  workspaceDirectory = workspaceDir;
}

/** Session folder on disk, or the folder the session will live in under the
 *  active workspace. Never creates directories (writers mkdir on demand). */
function sessionFolderFor(sessionId: string): string {
  return (
    findSessionFolderPath(sessionId) ??
    path.join(
      getWorkspaceSessionsFolderPath(workspaceDirectory),
      getSessionDirName(sessionId),
    )
  );
}

/** `<sessionFolder>/artifacts` — sibling of `<sessionFolder>/snapshots`. */
export function sessionDir(sessionId: string): string {
  if (!sessionId) throw new Error("Invalid session id: (empty)");
  return path.join(sessionFolderFor(sessionId), "artifacts");
}

function manifestPath(sessionId: string): string {
  return path.join(sessionDir(sessionId), "manifest.json");
}

function isUnderSessionArtifacts(sessionId: string, filePath: string): boolean {
  const rel = path.relative(sessionDir(sessionId), filePath);
  return (
    !path.isAbsolute(rel) &&
    !rel.split(path.sep).includes("..") &&
    rel.length > 0
  );
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.stat(p);
    return true;
  } catch {
    return false;
  }
}

/** Serialize async writes per session (Kiro aMs). */
async function withLock<T>(
  sessionId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = locks.get(sessionId);
  const run = (async () => {
    if (prev) await prev.catch(() => {});
    return fn();
  })();
  const sentinel = run.catch(() => {});
  locks.set(sessionId, sentinel);
  try {
    return await run;
  } finally {
    if (locks.get(sessionId) === sentinel) locks.delete(sessionId);
  }
}

function isRecord(v: unknown): v is ArtifactRecord {
  if (!v || typeof v !== "object") return false;
  const o = v as any;
  return (
    typeof o.id === "string" &&
    typeof o.sessionId === "string" &&
    typeof o.title === "string" &&
    typeof o.kind === "string" &&
    typeof o.path === "string"
  );
}

function toPayload(r: ArtifactRecord): ArtifactPayload {
  const { path: _filePath, ...rest } = r;
  return { ...rest, filePath: r.path || r.filePath };
}

/** Read manifest and drop entries whose payload file no longer exists. */
async function readManifest(sessionId: string): Promise<ArtifactRecord[]> {
  try {
    const raw = await fs.readFile(manifestPath(sessionId), "utf8");
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    const valid = arr.filter(isRecord);
    const results = await Promise.all(
      valid.map(async (r) => ({
        r,
        ok:
          isUnderSessionArtifacts(sessionId, r.path) && (await exists(r.path)),
      })),
    );
    return results.filter((x) => x.ok).map((x) => x.r);
  } catch {
    return [];
  }
}

async function writeManifest(
  sessionId: string,
  records: ArtifactRecord[],
): Promise<void> {
  await fs.mkdir(sessionDir(sessionId), { recursive: true });
  await fs.writeFile(
    manifestPath(sessionId),
    JSON.stringify(records, null, 2),
    "utf8",
  );
}

/** Announce the session's full artifact list to listeners (Kiro's YKe). */
function announce(sessionId: string, records: ArtifactRecord[]): void {
  knownIds.set(sessionId, new Set(records.map((r) => r.id)));
  notify(sessionId, records.map(toPayload));
}

function notify(sessionId: string, artifacts: ArtifactPayload[]): void {
  for (const l of listeners) {
    try {
      l(sessionId, artifacts);
    } catch {
      /* ignore listener error */
    }
  }
}

/** Watch `sess_<id>/artifacts/manifest.json` for changes made by other windows/processes. */
export function startArtifactWatcher(subscriptions: {
  push(x: unknown): void;
}): void {
  // Lazy require to avoid a static vscode import in tests/core.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const vscode = require("vscode") as typeof import("vscode");
  const pattern = new vscode.RelativePattern(
    getSessionsFolderPath(),
    "**/artifacts/manifest.json",
  );
  const watcher = vscode.workspace.createFileSystemWatcher(
    pattern,
    false,
    false,
    true,
  );
  subscriptions.push(watcher);
  const onChange = async (uri: import("vscode").Uri) => {
    // `<sessionsRoot>/<workspaceHash>/sess_<id>/artifacts/manifest.json`
    const sessFolderName = path.basename(
      path.dirname(path.dirname(uri.fsPath)),
    );
    let sid: string | undefined;
    // Kiro's sessionIdForManifest: manifest entries carry sessionId; only an
    // empty manifest falls back to reverse-matching the session folder name.
    try {
      const raw = await fs.readFile(uri.fsPath, "utf8");
      const arr = JSON.parse(raw);
      const entries = Array.isArray(arr) ? arr.filter(isRecord) : [];
      if (entries.length > 0 && typeof entries[0].sessionId === "string") {
        sid = entries[0].sessionId;
      }
    } catch {
      return;
    }
    if (!sid) {
      for (const s of knownIds.keys()) {
        if (getSessionDirName(s) === sessFolderName) {
          sid = s;
          break;
        }
      }
    }
    if (sid) await reconcile(sid);
  };
  watcher.onDidCreate((u) => void onChange(u));
  watcher.onDidChange((u) => void onChange(u));
}

/** Only announce when the manifest gained or lost ids (Kiro's pMs). */
async function reconcile(sessionId: string): Promise<void> {
  const records = await readManifest(sessionId);
  const prev = knownIds.get(sessionId) ?? new Set<string>();
  const nextIds = new Set(records.map((r) => r.id));
  const added = records.some((r) => !prev.has(r.id));
  const removed = [...prev].some((id) => !nextIds.has(id));
  if (!added && !removed) return;
  announce(sessionId, records);
}

export function onArtifactsChanged(listener: ChangeListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const EXT_BY_KIND: Record<string, string> = {
  markdown: "md",
  image: "png",
  svg: "svg",
  mermaid: "mmd",
  html: "html",
  pdf: "pdf",
  code: "txt",
  office: "bin",
};

/**
 * Create an artifact: copy/write the payload into the session dir, append to
 * manifest. Returns the payload with real `filePath` + `kiro-artifact://` URL.
 */
export async function createArtifact(input: {
  sessionId: string;
  title: string;
  kind: string;
  content?: string;
  sourcePath?: string;
  format?: string;
  toRealPath?: (p: string) => string;
}): Promise<ArtifactPayload> {
  if (!input.sessionId) throw new Error("An artifact needs a session id.");
  const title = input.title.trim();
  if (!title) throw new Error("An artifact needs a title.");
  const ext = input.format || EXT_BY_KIND[input.kind] || "bin";
  const id = crypto.randomUUID();

  return withLock(input.sessionId, async () => {
    const dir = sessionDir(input.sessionId);
    await fs.mkdir(dir, { recursive: true });
    const filePath = path.join(dir, `${id}.${ext}`);
    let content = input.content ?? "";
    if (input.sourcePath) {
      const real = input.toRealPath
        ? input.toRealPath(input.sourcePath)
        : input.sourcePath;
      await fs.copyFile(real, filePath);
      if (["markdown", "svg", "mermaid", "html", "code"].includes(input.kind)) {
        content = await fs.readFile(filePath, "utf8");
      }
    } else {
      await fs.writeFile(filePath, content, "utf8");
    }
    const payload: ArtifactPayload = {
      id,
      title,
      kind: input.kind,
      content,
      filePath,
      ...(input.format ? { format: input.format } : {}),
      url: `kiro-artifact://${id}`,
      sessionId: input.sessionId,
      createdAt: new Date().toISOString(),
    };
    const records = await readManifest(input.sessionId);
    records.push({ ...payload, path: filePath });
    await writeManifest(input.sessionId, records);
    announce(input.sessionId, records);
    return payload;
  });
}

/** List artifacts (rebuild GUI state after reload). */
export async function listArtifacts(
  sessionId?: string,
): Promise<ArtifactPayload[]> {
  if (!sessionId) return [];
  const records = await readManifest(sessionId);
  return records.map(toPayload);
}

/** Dismiss an artifact: remove from manifest + delete payload file. */
export async function deleteArtifact(
  id: string,
  sessionId?: string,
): Promise<boolean> {
  if (!sessionId) return false;
  return withLock(sessionId, async () => {
    const records = await readManifest(sessionId);
    const found = records.find((r) => r.id === id);
    if (!found) {
      // Kiro still announces the unchanged list (and reports false) so the
      // GUI converges to disk truth when its copy was stale.
      announce(sessionId, records);
      return false;
    }
    const remaining = records.filter((r) => r.id !== id);
    await writeManifest(sessionId, remaining);
    try {
      if (isUnderSessionArtifacts(sessionId, found.path)) {
        await fs.unlink(found.path);
      }
    } catch {
      /* best effort */
    }
    announce(sessionId, remaining);
    return true;
  });
}

/** Delete a whole session's artifacts (Kiro's deleteSessionArtifacts). */
export async function deleteSessionArtifacts(sessionId: string): Promise<void> {
  knownIds.delete(sessionId);
  const removed = await withLock(sessionId, async () => {
    try {
      await fs.rm(sessionDir(sessionId), { recursive: true, force: true });
      return true;
    } catch {
      return false;
    }
  });
  if (removed) notify(sessionId, []);
}

/** Delete artifacts for every session (used by "clear all history"). */
export async function deleteAllSessionArtifacts(): Promise<void> {
  const sessions = Array.from(knownIds.keys());
  knownIds.clear();
  try {
    // Sessions live at `<sessions>/<workspaceHash>/sess_<id>`; drop only each
    // session's `artifacts/` sibling (messages/snapshots stay untouched).
    const sessionsRoot = getSessionsFolderPath();
    const workspaceDirs = await fs.readdir(sessionsRoot, {
      withFileTypes: true,
    });
    await Promise.all(
      workspaceDirs
        .filter((ws) => ws.isDirectory())
        .map(async (ws) => {
          try {
            const wsDir = path.join(sessionsRoot, ws.name);
            const sessionDirs = await fs.readdir(wsDir, {
              withFileTypes: true,
            });
            await Promise.all(
              sessionDirs
                .filter((s) => s.isDirectory() && s.name.startsWith("sess_"))
                .map((s) =>
                  fs
                    .rm(path.join(wsDir, s.name, "artifacts"), {
                      recursive: true,
                      force: true,
                    })
                    .catch(() => {}),
                ),
            );
          } catch {
            /* ignore unreadable workspace bucket */
          }
        }),
    );
  } catch {
    /* sessions root may not exist yet */
  }
  for (const s of sessions) notify(s, []);
}
