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

    const wsDir = paths.getWorkspaceSessionsFolderPath("file:///d:/projA");
    expect(fs.existsSync(path.join(wsDir, "sess-1.json"))).toBe(true);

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

  it("migrates legacy flat sessions into workspace subdirectories", async () => {
    // Use an isolated dir so the marker from earlier save tests is absent.
    const migrateDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "continue-migrate-"),
    );
    process.env.CONTINUE_GLOBAL_DIR = migrateDir;
    vi.resetModules();
    const migPaths = await import("./paths.js");
    const migHm = (await import("./history.js")).default;

    const root = path.join(migrateDir, "sessions");
    fs.mkdirSync(root, { recursive: true });
    const legacyMeta = [
      {
        sessionId: "legacy-1",
        title: "Legacy",
        dateCreated: "1",
        workspaceDirectory: "file:///d:/projLegacy",
      },
    ];
    fs.writeFileSync(
      migPaths.getSessionsListPath(),
      JSON.stringify(legacyMeta),
    );
    fs.writeFileSync(
      path.join(root, "legacy-1.json"),
      JSON.stringify({ ...legacyMeta[0], history: [] }),
    );

    migHm.list({}); // triggers migration
    const wsDir = migPaths.getWorkspaceSessionsFolderPath(
      "file:///d:/projLegacy",
    );
    expect(fs.existsSync(path.join(wsDir, "legacy-1.json"))).toBe(true);
    expect(migHm.load("legacy-1").title).toBe("Legacy");
    // After migration, listing by workspace must find the session in its index.
    const migratedList = migHm.list({
      workspaceDirectory: "file:///d:/projLegacy",
    });
    expect(migratedList.map((s: any) => s.sessionId)).toContain("legacy-1");

    // restore env for any later tests
    process.env.CONTINUE_GLOBAL_DIR = tmp;
    fs.rmSync(migrateDir, { recursive: true, force: true });
  });
});
