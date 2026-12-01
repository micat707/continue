/**
 * Kiro-aligned disk snapshots for agent-change diffs.
 *
 * Kiro persists the "before" content of a file to disk, translates its virtual
 * snapshot URI to a real `file:` URI, then opens VS Code's built-in
 * `vscode.diff`. Because both sides are real files, the DiffEditorInput is
 * serialized by the workbench and the tab (with its content) survives a
 * workspace reload / app restart.
 *
 * This module writes both sides of a diff to `<globalStorageUri>/diffSnapshots/`
 * using a content hash, so the same diff always maps to the same stable paths.
 */

import * as fs from "fs/promises";
import * as path from "path";
import * as crypto from "crypto";

let root: string | undefined;

export function setDiffSnapshotRoot(globalStoragePath: string): void {
  root = path.join(globalStoragePath, "diffSnapshots");
  void fs.mkdir(root, { recursive: true }).catch(() => {});
}

/**
 * Persist one diff side and return a stable file path. Identical
 * (filepath, content) pairs always produce the same path, so a reopened diff
 * tab resolves to the same on-disk snapshot.
 */
export async function writeDiffSnapshot(
  filepath: string,
  side: "before" | "after",
  content: string,
): Promise<string> {
  if (!root) throw new Error("Diff snapshot store not initialized.");
  const hash = crypto
    .createHash("sha256")
    .update(`${filepath}\0${side}\0${content}`)
    .digest("hex")
    .slice(0, 16);
  const base =
    path.basename(filepath).replace(/[^a-zA-Z0-9._-]/g, "_") || "file";
  const dir = path.join(root, hash);
  await fs.mkdir(dir, { recursive: true });
  const target = path.join(dir, `${side}-${base}`);
  await fs.writeFile(target, content, "utf8");
  return target;
}
