/**
 * Disk-backed store for the files changed in each DeepAgent session.
 *
 * Kiro-aligned layout:
 *   `~/.king/sessions/<workspaceHash>/sess_<sessionId>/snapshots/<contentHash>`
 * holds the full before/after file contents as plain text, content-addressed by
 * sha256 (so identical snapshots are stored once). The per-session index under
 * `globalStorageUri/changedFiles/<session>.json` stores only hashes + metadata,
 * never the file contents themselves.
 */

import * as crypto from "crypto";
import * as fs from "fs/promises";
import * as path from "path";

import {
  findSessionFolderPath,
  getSessionFolderPath,
  getSessionSnapshotsFolderPath,
  getSessionsFolderPath,
} from "core/util/paths";

/** Snapshot of one chat turn's net write to a file. Multiple writes to the
 *  same file within a single turn are merged: `beforeContent` stays at the
 *  first write's pre-content and `afterContent` tracks the latest write. */
export interface ChangedFileTurn {
  turnId: string;
  beforeContent?: string; // undefined = file did not exist before this turn
  afterContent?: string;
  /** True after the user reverted this turn's layer; a redo writes back
   *  `afterContent` and clears the flag. Absent in older persisted data. */
  undone?: boolean;
}

export interface SessionChangedFile {
  filepath: string;
  /** Session-level before = turns[0].beforeContent (kept for session diff / legacy). */
  originalContent?: string;
  /** Session-level after = turns[last].afterContent. */
  newContent?: string;
  /** Per-turn layers, oldest first. Absent in legacy files (treated as one turn). */
  turns?: ChangedFileTurn[];
}

/** On-disk index: same shape as SessionChangedFile but contents replaced by hashes. */
interface StoredTurn {
  turnId: string;
  beforeHash?: string;
  afterHash?: string;
  undone?: boolean;
}
interface StoredChangedFile {
  filepath: string;
  originalHash?: string;
  newHash?: string;
  turns?: StoredTurn[];
}

let storeRoot: string | undefined;
let workspaceDirectory = "";
let resolveRoot: (() => void) | undefined;
const rootReady = new Promise<void>((resolve) => {
  resolveRoot = resolve;
});

export function setChangedFilesStoreRoot(
  globalStoragePath: string,
  workspaceDir = "",
): void {
  storeRoot = path.join(globalStoragePath, "changedFiles");
  workspaceDirectory = workspaceDir;
  void fs.mkdir(storeRoot, { recursive: true }).catch(() => {});
  resolveRoot?.();
  resolveRoot = undefined;
}

/** Wait until the store root has been set (extension activation may be async). */
export async function waitForChangedFilesRoot(timeoutMs = 3000): Promise<void> {
  if (storeRoot) return;
  await Promise.race([
    rootReady,
    new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
  ]);
}

/** Index location: inside `sess_<id>/` when the folder exists (so history.delete
 *  cleans it up automatically), otherwise a store-local fallback. */
function indexFileFor(sessionId: string): string {
  const folder =
    findSessionFolderPath(sessionId) ??
    (workspaceDirectory
      ? getSessionFolderPath(sessionId, workspaceDirectory)
      : undefined);
  if (folder) return path.join(folder, "changedFiles.json");
  if (!storeRoot) throw new Error("ChangedFiles store is not initialized.");
  const sanitized = sessionId.replace(/[^a-zA-Z0-9._-]/g, "_");
  return path.join(storeRoot, `${sanitized}.json`);
}

function contentHash(content: string): string {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

/** Resolve the `sess_<id>/snapshots` dir for a session; when sessionId is
 *  absent or the folder cannot be located, use a shared snapshots dir. */
export function getSnapshotsRoot(sessionId?: string): string {
  if (sessionId) {
    const folder = findSessionFolderPath(sessionId);
    if (folder) return path.join(folder, "snapshots");
    // Session folder not yet created: derive it from the active workspace so
    // snapshots land under the same `<hash>/sess_<id>` that history.save uses.
    if (workspaceDirectory) {
      return getSessionSnapshotsFolderPath(sessionId, workspaceDirectory);
    }
  }
  return path.join(getSessionsFolderPath(), "snapshots");
}

/** Write one content-addressed snapshot; returns its sha256 hash. */
export async function writeSnapshot(
  sessionId: string | undefined,
  content: string,
  extension = "",
): Promise<string> {
  const hash = contentHash(content);
  const target = path.join(getSnapshotsRoot(sessionId), hash + extension);
  try {
    await fs.access(target);
  } catch {
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content, "utf8");
  }
  return hash;
}

/** Read one snapshot by hash; falls back to the legacy extensionless name. */
export async function readSnapshot(
  sessionId: string | undefined,
  hash: string,
  extension = "",
): Promise<string | undefined> {
  const root = getSnapshotsRoot(sessionId);
  for (const name of extension ? [hash + extension, hash] : [hash]) {
    try {
      return await fs.readFile(path.join(root, name), "utf8");
    } catch {
      // try next candidate
    }
  }
  return undefined;
}

/** Stable file path for a snapshot hash (for `vscode.diff` real `file:` URIs). */
export function snapshotPathForHash(
  sessionId: string | undefined,
  hash: string,
  extension = "",
): string {
  return path.join(getSnapshotsRoot(sessionId), hash + extension);
}

async function hashToContent(
  sessionId: string,
  hash?: string,
  extension = "",
): Promise<string | undefined> {
  return hash ? readSnapshot(sessionId, hash, extension) : undefined;
}

async function contentToHash(
  sessionId: string,
  content?: string,
  extension = "",
): Promise<string | undefined> {
  return content === undefined
    ? undefined
    : writeSnapshot(sessionId, content, extension);
}

/** Load one session's file changes (empty if never persisted). */
export async function loadChangedFiles(
  sessionId: string,
): Promise<SessionChangedFile[]> {
  await waitForChangedFilesRoot();
  try {
    const raw = await fs.readFile(indexFileFor(sessionId), "utf8");
    const stored = JSON.parse(raw) as StoredChangedFile[];
    if (!Array.isArray(stored)) return [];
    const result: SessionChangedFile[] = [];
    for (const f of stored) {
      if (!f?.filepath) continue;
      const ext = path.extname(f.filepath);
      const turns: ChangedFileTurn[] | undefined = f.turns
        ? await Promise.all(
            f.turns.map(async (t) => ({
              turnId: t.turnId,
              beforeContent: await hashToContent(sessionId, t.beforeHash, ext),
              afterContent: await hashToContent(sessionId, t.afterHash, ext),
              ...(t.undone ? { undone: true } : {}),
            })),
          )
        : undefined;
      result.push({
        filepath: f.filepath,
        ...(turns && turns.length > 0
          ? {
              turns,
              originalContent: turns[0].beforeContent,
              newContent: turns[turns.length - 1].afterContent,
            }
          : {
              originalContent: await hashToContent(
                sessionId,
                f.originalHash,
                ext,
              ),
              newContent: await hashToContent(sessionId, f.newHash, ext),
            }),
      });
    }
    return result;
  } catch {
    return [];
  }
}

/** Persist one session's file changes as an index of snapshot hashes. */
export async function saveChangedFiles(
  sessionId: string,
  files: SessionChangedFile[],
): Promise<void> {
  await waitForChangedFilesRoot();
  if (!storeRoot) return;
  try {
    await fs.mkdir(storeRoot, { recursive: true });
    const stored: StoredChangedFile[] = await Promise.all(
      files.map(async (f): Promise<StoredChangedFile> => {
        const ext = path.extname(f.filepath);
        const turns: StoredTurn[] | undefined = f.turns
          ? await Promise.all(
              f.turns.map(async (t) => ({
                turnId: t.turnId,
                beforeHash: await contentToHash(
                  sessionId,
                  t.beforeContent,
                  ext,
                ),
                afterHash: await contentToHash(sessionId, t.afterContent, ext),
                ...(t.undone ? { undone: true } : {}),
              })),
            )
          : undefined;
        return {
          filepath: f.filepath,
          ...(turns && turns.length > 0
            ? { turns }
            : {
                originalHash: await contentToHash(
                  sessionId,
                  f.originalContent,
                  ext,
                ),
                newHash: await contentToHash(sessionId, f.newContent, ext),
              }),
        };
      }),
    );
    await fs.writeFile(indexFileFor(sessionId), JSON.stringify(stored), "utf8");
  } catch {
    /* best effort */
  }
}

/** Remove a session's changed-files index (snapshots are removed with the
 *  session folder by history.delete). */
export async function deleteChangedFilesIndex(
  sessionId: string,
): Promise<void> {
  await waitForChangedFilesRoot();
  if (!storeRoot) return;
  try {
    await fs.unlink(indexFileFor(sessionId));
  } catch {
    /* ignore */
  }
}
