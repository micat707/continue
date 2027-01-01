import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("artifactStore unified session layout", () => {
  let tmp: string;
  let prevGlobalDir: string | undefined;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "artifact-store-"));
    prevGlobalDir = process.env.CONTINUE_GLOBAL_DIR;
    process.env.CONTINUE_GLOBAL_DIR = tmp;
    vi.resetModules();
  });

  afterEach(() => {
    process.env.CONTINUE_GLOBAL_DIR = prevGlobalDir;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("stores artifacts under sess_<id>/artifacts next to snapshots/", async () => {
    const ws = "file:///d:/proj";
    const store = await import("./artifactStore");
    const { getSessionFolderPath } = await import("core/util/paths");
    store.setArtifactStoreWorkspace(ws);

    const created = await store.createArtifact({
      sessionId: "s1",
      title: "Design doc",
      kind: "markdown",
      content: "# hi",
    });

    const sessionFolder = getSessionFolderPath("s1", ws);
    const artifactsDir = path.join(sessionFolder, "artifacts");
    expect(created.filePath.startsWith(artifactsDir + path.sep)).toBe(true);
    expect(fs.existsSync(created.filePath)).toBe(true);
    expect(created.url).toBe(`kiro-artifact://${created.id}`);

    const manifest = JSON.parse(
      fs.readFileSync(path.join(artifactsDir, "manifest.json"), "utf8"),
    );
    expect(manifest).toHaveLength(1);
    expect(manifest[0].id).toBe(created.id);
    expect(manifest[0].path).toBe(created.filePath);

    // persisted manifest is re-read from disk
    const listed = await store.listArtifacts("s1");
    expect(listed.map((a) => a.id)).toEqual([created.id]);
    expect(listed[0].content).toBe("# hi");

    // delete removes payload + manifest entry but keeps the session folder
    expect(await store.deleteArtifact(created.id, "s1")).toBe(true);
    expect(fs.existsSync(created.filePath)).toBe(false);
    expect(await store.listArtifacts("s1")).toEqual([]);
    expect(fs.existsSync(sessionFolder)).toBe(true);
  });

  it("drops manifest entries whose payload is outside the artifacts dir", async () => {
    const ws = "file:///d:/proj";
    const store = await import("./artifactStore");
    const { getSessionFolderPath } = await import("core/util/paths");
    store.setArtifactStoreWorkspace(ws);

    const created = await store.createArtifact({
      sessionId: "s2",
      title: "Diagram",
      kind: "mermaid",
      content: "graph TD; A-->B;",
    });
    const artifactsDir = path.join(getSessionFolderPath("s2", ws), "artifacts");
    const outside = path.join(tmp, "outside.txt");
    fs.writeFileSync(outside, "escape");
    const manifestFile = path.join(artifactsDir, "manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
    manifest.push({ ...manifest[0], id: "evil", path: outside });
    fs.writeFileSync(manifestFile, JSON.stringify(manifest), "utf8");

    const listed = await store.listArtifacts("s2");
    expect(listed.map((a) => a.id)).toEqual([created.id]);
  });

  it("deleteSessionArtifacts removes only the artifacts dir", async () => {
    const ws = "file:///d:/proj";
    const store = await import("./artifactStore");
    const { getSessionFolderPath } = await import("core/util/paths");
    store.setArtifactStoreWorkspace(ws);

    const a = await store.createArtifact({
      sessionId: "s3",
      title: "A",
      kind: "markdown",
      content: "a",
    });
    const b = await store.createArtifact({
      sessionId: "s4",
      title: "B",
      kind: "markdown",
      content: "b",
    });
    const s3Folder = getSessionFolderPath("s3", ws);
    const s4Folder = getSessionFolderPath("s4", ws);
    // sibling session files must survive artifact deletion
    fs.writeFileSync(path.join(s3Folder, "messages.jsonl"), "");
    fs.mkdirSync(path.join(s3Folder, "snapshots"), { recursive: true });

    await store.deleteSessionArtifacts("s3");
    expect(fs.existsSync(path.dirname(a.filePath))).toBe(false);
    expect(fs.existsSync(path.join(s3Folder, "messages.jsonl"))).toBe(true);
    expect(fs.existsSync(path.join(s3Folder, "snapshots"))).toBe(true);
    expect(await store.listArtifacts("s3")).toEqual([]);
    // other session untouched
    expect(fs.existsSync(b.filePath)).toBe(true);
    expect((await store.listArtifacts("s4")).map((x) => x.id)).toEqual([b.id]);

    await store.deleteAllSessionArtifacts();
    expect(fs.existsSync(path.dirname(b.filePath))).toBe(false);
    expect(fs.existsSync(s4Folder)).toBe(true);
  });
});
