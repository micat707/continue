/**
 * Disk-backed store for the files changed in each DeepAgent session.
 *
 * The in-memory Map in DeepAgentLLM is cleared on every extension host restart,
 * which made the GUI's "本次文件修改汇总" list disappear after reopening the
 * app. This module persists the per-session before/after snapshots to
 * globalStorageUri/changedFiles/<session>.json so the summary survives restarts.
 */

import * as fs from "fs/promises";
import * as path from "path";

export interface SessionChangedFile {
  filepath: string;
  originalContent?: string;
  newContent?: string;
}

let storeRoot: string | undefined;
let resolveRoot: (() => void) | undefined;
const rootReady = new Promise<void>((resolve) => {
  resolveRoot = resolve;
});

export function setChangedFilesStoreRoot(globalStoragePath: string): void {
  storeRoot = path.join(globalStoragePath, "changedFiles");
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

function fileFor(sessionId: string): string {
  if (!storeRoot) throw new Error("ChangedFiles store is not initialized.");
  const sanitized = sessionId.replace(/[^a-zA-Z0-9._-]/g, "_");
  return path.join(storeRoot, `${sanitized}.json`);
}

/** Load one session's file changes (empty if never persisted). */
export async function loadChangedFiles(
  sessionId: string,
): Promise<SessionChangedFile[]> {
  await waitForChangedFilesRoot();
  try {
    const raw = await fs.readFile(fileFor(sessionId), "utf8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** Persist one session's file changes. */
export async function saveChangedFiles(
  sessionId: string,
  files: SessionChangedFile[],
): Promise<void> {
  await waitForChangedFilesRoot();
  if (!storeRoot) return;
  try {
    await fs.mkdir(storeRoot, { recursive: true });
    await fs.writeFile(fileFor(sessionId), JSON.stringify(files), "utf8");
  } catch {
    /* best effort */
  }
}
