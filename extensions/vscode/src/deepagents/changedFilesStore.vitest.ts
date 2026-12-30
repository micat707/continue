import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("changedFilesStore content-addressed snapshots", () => {
  let tmp: string;
  let prevGlobalDir: string | undefined;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cf-store-"));
    prevGlobalDir = process.env.CONTINUE_GLOBAL_DIR;
    process.env.CONTINUE_GLOBAL_DIR = tmp;
    vi.resetModules();
  });

  afterEach(() => {
    process.env.CONTINUE_GLOBAL_DIR = prevGlobalDir;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("stores snapshots under sess_<id>/snapshots and dedups by content hash", async () => {
    const ws = "file:///d:/proj";
    const store = await import("./changedFilesStore");
    const { getSessionSnapshotsFolderPath, getSessionFolderPath } =
      await import("core/util/paths");
    store.setChangedFilesStoreRoot(path.join(tmp, "globalStorage"), ws);

    const contentA = "line1\nline2\n";
    const contentB = "line1\nline2\nline3\n";
    const files = [
      {
        filepath: "/proj/a.ts",
        turns: [
          { turnId: "t1", beforeContent: contentA, afterContent: contentB },
          { turnId: "t2", beforeContent: contentB, afterContent: contentA },
        ],
      },
    ];
    await store.saveChangedFiles("s1", files);

    const snapsDir = getSessionSnapshotsFolderPath("s1", ws);
    const snapFiles = fs.readdirSync(snapsDir);
    // contentA and contentB each stored once even though referenced 4 times
    expect(snapFiles.length).toBe(2);
    for (const f of snapFiles) {
      const c = fs.readFileSync(path.join(snapsDir, f), "utf8");
      expect(c === contentA || c === contentB).toBe(true);
    }

    // index stores only hashes, no file contents
    const indexRaw = fs.readFileSync(
      path.join(getSessionFolderPath("s1", ws), "changedFiles.json"),
      "utf8",
    );
    expect(indexRaw).not.toContain("line1");
    expect(JSON.parse(indexRaw)[0].turns[0].beforeHash).toBeDefined();

    // load reconstructs full contents
    const loaded = await store.loadChangedFiles("s1");
    expect(loaded[0].turns?.[0].beforeContent).toBe(contentA);
    expect(loaded[0].turns?.[0].afterContent).toBe(contentB);
    expect(loaded[0].turns?.[1].afterContent).toBe(contentA);
    expect(loaded[0].originalContent).toBe(contentA);
    expect(loaded[0].newContent).toBe(contentA);
  });
});
