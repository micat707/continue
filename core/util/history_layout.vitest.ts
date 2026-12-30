import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { beforeAll, describe, expect, it, vi } from "vitest";

let tmp: string;
let historyManager: any;
let paths: any;

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "continue-layout-"));
  process.env.CONTINUE_GLOBAL_DIR = tmp;
  vi.resetModules();
  historyManager = (await import("./history.js")).default;
  paths = await import("./paths.js");
});

describe("workspace-scoped session layout", () => {
  it("normalizes URI and bare path to the same hash", () => {
    expect(paths.normalizeWorkspacePath("file:///d:/proj")).toBe(
      paths.normalizeWorkspacePath("d:\\proj"),
    );
    expect(paths.getWorkspaceHash("file:///d:/proj")).toBe(
      paths.getWorkspaceHash("d:\\proj"),
    );
  });

  it("saves session into its workspace subdirectory and reads it back", () => {
    historyManager.save({
      sessionId: "sess-1",
      title: "T1",
      workspaceDirectory: "file:///d:/projA",
      history: [
        { message: { role: "user", content: "hi" }, contextItems: [] },
        { message: { role: "assistant", content: "yo" }, contextItems: [] },
      ],
    });

    expect(
      fs.existsSync(paths.getSessionMessagesPath("sess-1", "file:///d:/projA")),
    ).toBe(true);

    const loaded = historyManager.load("sess-1");
    expect(loaded.title).toBe("T1");
    expect(loaded.history.length).toBe(2);
  });

  it("lists only the requested workspace", () => {
    historyManager.save({
      sessionId: "sess-A",
      title: "A",
      workspaceDirectory: "file:///d:/projA",
      history: [],
    });
    historyManager.save({
      sessionId: "sess-B",
      title: "B",
      workspaceDirectory: "file:///d:/projB",
      history: [],
    });

    const listA = historyManager.list({
      workspaceDirectory: "file:///d:/projA",
    });
    expect(listA.map((s: any) => s.sessionId)).toContain("sess-A");
    expect(listA.map((s: any) => s.sessionId)).not.toContain("sess-B");
  });

  it("stores messages.jsonl + snapshots under sess_<id> and deletes them together", async () => {
    const isoDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "continue-newlayout-"),
    );
    process.env.CONTINUE_GLOBAL_DIR = isoDir;
    vi.resetModules();
    const newPaths = await import("./paths.js");
    const newHm = (await import("./history.js")).default;

    newHm.save({
      sessionId: "s1",
      title: "New",
      workspaceDirectory: "file:///d:/projNew",
      history: [{ message: { role: "user", content: "hi" }, contextItems: [] }],
    });
    const sessionFolder = newPaths.getSessionFolderPath(
      "s1",
      "file:///d:/projNew",
    );
    expect(path.basename(sessionFolder)).toBe("sess_s1");
    expect(fs.existsSync(path.join(sessionFolder, "messages.jsonl"))).toBe(
      true,
    );
    // snapshots dir can be created on demand alongside messages.jsonl
    const snaps = newPaths.getSessionSnapshotsFolderPath(
      "s1",
      "file:///d:/projNew",
    );
    fs.writeFileSync(path.join(snaps, "dummy-hash"), "content");
    expect(newHm.load("s1").title).toBe("New");
    expect(newHm.load("s1").history.length).toBe(1);

    newHm.delete("s1");
    expect(fs.existsSync(sessionFolder)).toBe(false);
    expect(newHm.list({ workspaceDirectory: "file:///d:/projNew" })).toEqual(
      [],
    );

    process.env.CONTINUE_GLOBAL_DIR = tmp;
    fs.rmSync(isoDir, { recursive: true, force: true });
  });
});
