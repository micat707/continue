import { MouseEvent, useContext, useEffect, useMemo, useState } from "react";

import { KiroConfirmDialog } from "../../components/dialogs/KiroConfirmDialog";
import { IdeMessengerContext } from "../../context/IdeMessenger";

/**
 * Categorized "files changed this conversation" summary, rendered inline at the
 * end of the chat after the agent finishes answering (Kiro-style review). The
 * data comes from the extension's `getSessionChangedFiles`, which tracks only the
 * files the agent deliberately wrote/edited via write_file / edit_file — build
 * artifacts from `execute` are excluded, so a `mvn`/`npm` build never floods the
 * list.
 *
 * Behaviour:
 *  - empty categories are not shown;
 *  - a category with more than 3 files is collapsed by default (click to expand);
 *  - clicking a file opens it in the editor.
 */

interface Category {
  key: string;
  label: string;
  exts: string[];
}

interface ChangedFileTurn {
  turnId: string;
  beforeContent?: string;
  afterContent?: string;
}

interface ChangedFile {
  filepath: string;
  originalContent?: string;
  newContent?: string;
  turns?: ChangedFileTurn[];
}

/** The selected turn's net before/after for this file. If `turnId` is given,
 *  pick that exact layer (any turn, including historical ones); otherwise use
 *  the last layer. Falls back to the session-level snapshot for legacy records
 *  without `turns`. */
function turnDiff(
  file: ChangedFile,
  turnId?: string,
): {
  before: string | undefined;
  after: string | undefined;
} {
  const turns = file.turns;
  if (turns && turns.length > 0) {
    const layer = turnId
      ? turns.find((t) => t.turnId === turnId)
      : turns[turns.length - 1];
    // Fallback for legacy sessions recorded with random `turn-<uuid>` ids:
    // a file with a single layer unambiguously belongs to that one turn.
    const resolved = layer ?? (turns.length === 1 ? turns[0] : undefined);
    if (resolved) {
      return { before: resolved.beforeContent, after: resolved.afterContent };
    }
    // Multiple legacy layers with no matching id — use session snapshot.
    return { before: file.originalContent, after: file.newContent };
  }
  return { before: file.originalContent, after: file.newContent };
}

export type ChangeKind = "added" | "modified" | "deleted" | undefined;

/** Infer whether this turn added, modified, or deleted the file from its
 *  before/after snapshots: no `before` = new file, no `after` = deleted file,
 *  both present = modified. */
function changeKind(file: ChangedFile, turnId?: string): ChangeKind {
  const { before, after } = turnDiff(file, turnId);
  if (before === undefined && after !== undefined) return "added";
  if (before !== undefined && after === undefined) return "deleted";
  if (before !== undefined && after !== undefined) return "modified";
  return undefined;
}

const CATEGORIES: Category[] = [
  { key: "sql", label: "SQL 文件", exts: ["sql"] },
  {
    key: "frontend",
    label: "前端文件",
    exts: [
      "tsx",
      "jsx",
      "vue",
      "svelte",
      "css",
      "scss",
      "less",
      "html",
      "mjs",
      "cjs",
    ],
  },
  {
    key: "code",
    label: "代码文件",
    exts: [
      "java",
      "kt",
      "kts",
      "py",
      "go",
      "cs",
      "cpp",
      "cc",
      "c",
      "h",
      "hpp",
      "rb",
      "rs",
      "php",
      "ts",
      "js",
      "scala",
      "swift",
      "dart",
      "groovy",
      "lua",
      "pl",
    ],
  },
  {
    key: "config",
    label: "配置/文档",
    exts: [
      "md",
      "markdown",
      "yaml",
      "yml",
      "toml",
      "properties",
      "ini",
      "env",
      "xml",
      "json",
      "cfg",
      "conf",
      "txt",
    ],
  },
  { key: "other", label: "其他文件", exts: [] },
];

function classify(filepath: string): string {
  const ext = filepath.split(".").pop()?.toLowerCase() ?? "";
  for (const cat of CATEGORIES) {
    if (cat.exts.includes(ext)) return cat.key;
  }
  return "other";
}

function shortName(filepath: string): string {
  // Show only the file name in the list; the full path stays in the hover
  // `title` and is used for opening the diff. Long Windows paths (e.g.
  // H:\a\b\c\TestB.txt) would otherwise make the list hard to read.
  const parts = filepath.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? filepath;
}

/** Match a changed file against the turn's raw tool paths. The backend resolves
 *  to absolute paths while persisted tool args may be relative or use either
 *  separator, so compare normalized lowercase paths / file names. */
function pathMatches(filepath: string, candidates: string[]): boolean {
  const norm = (p: string) => p.replace(/\\/g, "/").toLowerCase();
  const base = (p: string) => norm(p).split("/").filter(Boolean).pop() ?? "";
  const target = norm(filepath);
  const targetBase = base(filepath);
  return candidates.some((c) => {
    const nc = norm(c);
    return (
      target === nc ||
      target.endsWith("/" + nc) ||
      nc.endsWith("/" + target) ||
      (targetBase !== "" && targetBase === base(c))
    );
  });
}

export function SessionChangesSummary({
  visible,
  sessionKey,
  onlyPaths,
  turnId,
}: {
  visible: boolean;
  sessionKey: string;
  onlyPaths?: string[];
  /** Stable id of the turn this summary belongs to (= triggering user message
   *  index), used to select the exact layer for diff and revert. */
  turnId?: string;
}) {
  const ideMessenger = useContext(IdeMessengerContext);
  const [files, setFiles] = useState<ChangedFile[] | null>(null);
  // Kiro keeps the end-of-answer file list collapsed; click to reveal details.
  const [expanded, setExpanded] = useState(false);
  const [reverting, setReverting] = useState(false);
  const [revertingPath, setRevertingPath] = useState<string | null>(null);
  const [confirmRevertAll, setConfirmRevertAll] = useState(false);

  useEffect(() => {
    if (!visible) {
      return;
    }
    let cancelled = false;
    console.log(
      `[SessionChanges] request | visible=${visible} | sessionKey=${sessionKey || "(none)"}`,
    );
    ideMessenger
      .request("getSessionChangedFiles", { sessionId: sessionKey || undefined })
      .then((result: any) => {
        if (cancelled) return;
        const raw: any[] = Array.isArray(result?.content) ? result.content : [];
        const got: ChangedFile[] = raw.map((f) =>
          typeof f === "string"
            ? { filepath: f }
            : {
                filepath: String(f?.filepath ?? ""),
                originalContent:
                  typeof f?.originalContent === "string"
                    ? f.originalContent
                    : undefined,
                newContent:
                  typeof f?.newContent === "string" ? f.newContent : undefined,
                turns: Array.isArray(f?.turns)
                  ? f.turns.map((t: any) => ({
                      turnId: String(t?.turnId ?? ""),
                      beforeContent:
                        typeof t?.beforeContent === "string"
                          ? t.beforeContent
                          : undefined,
                      afterContent:
                        typeof t?.afterContent === "string"
                          ? t.afterContent
                          : undefined,
                    }))
                  : undefined,
              },
        );
        // Keep only files this specific reply touched (drops earlier turns'
        // files that the session-level backend accumulates).
        const scoped =
          onlyPaths && onlyPaths.length > 0
            ? got.filter((f) => pathMatches(f.filepath, onlyPaths))
            : [];
        console.log(
          `[SessionChanges] response | sessionKey=${sessionKey || "(none)"} | all=${JSON.stringify(got.map((f) => f.filepath))} | scoped=${JSON.stringify(scoped.map((f) => f.filepath))}`,
        );
        setFiles(scoped);
      })
      .catch((e) => {
        console.log(`[SessionChanges] error | ${e?.message ?? String(e)}`);
        if (!cancelled) setFiles([]);
      });
    return () => {
      cancelled = true;
    };
  }, [visible, sessionKey, ideMessenger, onlyPaths]);

  const groups = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const f of files ?? []) {
      const key = classify(f.filepath);
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(f);
    }
    return map;
  }, [files]);

  // Click a changed file: open a diff using the before/after content cached
  // when the agent wrote the file. No git lookup needed — works for any path.
  const openFileDiff = (file: ChangedFile) => {
    const { before, after } = turnDiff(file, turnId);
    const hasDiff = typeof before === "string" || typeof after === "string";
    if (hasDiff) {
      ideMessenger.post("showEditDiff", {
        title: `${shortName(file.filepath)} (Agent changes)`,
        filepath: file.filepath,
        originalContent: before ?? "",
        newContent: after ?? "",
      });
    } else {
      ideMessenger.post("openFile", { path: file.filepath });
    }
  };

  if (!files || files.length === 0) {
    return null;
  }

  const doRevertAll = () => {
    setConfirmRevertAll(false);
    if (reverting) return;
    setReverting(true);
    void ideMessenger
      .request("revertSessionChanges", {
        sessionId: sessionKey,
        // Only peel THIS turn's layer of the listed files; earlier turns' edits
        // (even on the same file) stay intact.
        filepaths: files.map((f) => f.filepath),
        scope: "turn",
        turnId,
      })
      .then(() => {
        setFiles([]);
        window.dispatchEvent(new Event("session-changes-reverted"));
      })
      .catch(() => {})
      .finally(() => setReverting(false));
  };

  const revertAll = (e: MouseEvent) => {
    e.stopPropagation();
    if (reverting) return;
    setConfirmRevertAll(true);
  };

  const revertOne = (file: ChangedFile) => {
    if (revertingPath) return;
    setRevertingPath(file.filepath);
    void ideMessenger
      .request("revertSessionChanges", {
        sessionId: sessionKey,
        filepaths: [file.filepath],
        scope: "turn",
        turnId,
      })
      .then(() => {
        setFiles((prev) =>
          prev ? prev.filter((f) => f.filepath !== file.filepath) : prev,
        );
        window.dispatchEvent(new Event("session-changes-reverted"));
      })
      .catch(() => {})
      .finally(() => setRevertingPath(null));
  };

  return (
    <div className="session-changes-summary">
      <div
        className="session-changes-title session-changes-title-toggle"
        role="button"
        tabIndex={0}
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setExpanded((v) => !v);
          }
        }}
      >
        <span>本次文件修改汇总（{files.length}）</span>
        <span className="session-changes-header-actions">
          <button
            type="button"
            className="session-changes-revert-all"
            disabled={reverting}
            onClick={revertAll}
          >
            {reverting ? "撤销中…" : "撤销全部"}
          </button>
          <span className="session-changes-toggle">
            {expanded ? "收起 ▲" : "展开 ▼"}
          </span>
        </span>
      </div>
      {expanded &&
        CATEGORIES.map((cat) => {
          const list = groups.get(cat.key);
          if (!list || list.length === 0) return null;
          return (
            <FileGroup
              key={cat.key}
              label={cat.label}
              files={list}
              onOpen={openFileDiff}
              onRevert={revertOne}
              revertingPath={revertingPath}
              turnId={turnId}
            />
          );
        })}
      <KiroConfirmDialog
        open={confirmRevertAll}
        title="撤销全部修改"
        body={`将恢复 ${files.length} 个文件的修改前内容，并删除新建文件。此操作不可恢复，确定继续吗？`}
        confirmText="撤销全部"
        cancelText="取消"
        onConfirm={doRevertAll}
        onCancel={() => setConfirmRevertAll(false)}
      />
    </div>
  );
}

function FileGroup({
  label,
  files,
  onOpen,
  onRevert,
  revertingPath,
  turnId,
}: {
  label: string;
  files: ChangedFile[];
  onOpen: (file: ChangedFile) => void;
  onRevert: (file: ChangedFile) => void;
  revertingPath: string | null;
  turnId?: string;
}) {
  const [open, setOpen] = useState(true);

  return (
    <div className="session-changes-group">
      <div
        className="session-changes-group-head"
        onClick={() => setOpen((o) => !o)}
        title={label}
      >
        <span className="session-changes-caret">{open ? "▾" : "▸"}</span>
        <span className="session-changes-group-label">{label}</span>
        <span className="session-changes-count">{files.length}</span>
      </div>
      {open && (
        <div className="session-changes-files">
          {files.map((f) => (
            <div
              key={f.filepath}
              className="session-changes-file"
              title={`${f.filepath}\n（点击展示修改 diff）`}
              onClick={() => onOpen(f)}
            >
              <span className="session-changes-file-icon">▤</span>
              <span className="session-changes-file-name">
                {shortName(f.filepath)}
              </span>
              {(() => {
                const kind = changeKind(f, turnId);
                if (!kind) return null;
                const label =
                  kind === "added"
                    ? "新增"
                    : kind === "deleted"
                      ? "删除"
                      : "修改";
                return (
                  <span
                    className={`session-changes-file-kind kind-${kind}`}
                    title={
                      kind === "added"
                        ? "本轮新增的文件"
                        : kind === "deleted"
                          ? "本轮删除的文件"
                          : "本轮修改的文件"
                    }
                  >
                    {label}
                  </span>
                );
              })()}
              <button
                type="button"
                className="session-changes-file-revert"
                title="撤销此文件的修改"
                disabled={revertingPath === f.filepath}
                onClick={(e) => {
                  e.stopPropagation();
                  onRevert(f);
                }}
              >
                {revertingPath === f.filepath ? "撤销中…" : "撤销"}
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
