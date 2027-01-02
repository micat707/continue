/**
 * DeepAgent engine-mode wrapper
 * -----------------------------
 * Makes Continue's MAIN chat run through the Deep Agents loop instead of calling
 * the model directly, while keeping the model selector unchanged.
 *
 * `core/llm/streamChat.ts` drives the chat with `config.selectedModelByRole.chat`,
 * so we replace THAT object with a clone whose `streamChat` is overridden to run
 * DeepAgent (using the original model as its inference engine). Every other field
 * and method is inherited from the original, so Continue's selector still shows
 * the original model name and all capabilities are preserved.
 *
 * Only assistant *text* is emitted (no `toolCalls`), so Continue's own tool loop
 * has nothing to execute and just renders the streamed answer. Tool activity
 * happens inside DeepAgent and is not shown in Continue's chat (use the
 * standalone "Deep Agent Chat" panel for tool cards).
 */

import type { ChatMessage, CompletionOptions, ILLM, ToolCallMeta } from "core";
import { createDeepAgent } from "deepagents";
import { randomUUID } from "crypto";
import { v4 as uuidv4 } from "uuid";
import { Command, MemorySaver } from "@langchain/langgraph";
import {
  HumanMessage,
  AIMessage,
  type BaseMessage,
} from "@langchain/core/messages";

import { ContinueLLMAdapter } from "./ContinueLLMAdapter";
import {
  approvePath,
  buildWorkspaceContext,
  createWorkspaceBackend,
  getSessionFileTree,
  describeRoots,
  inWorkspaceFolders,
  approveReadPath,
  getWorkspaceLayout,
  setActiveTurnAbort,
  isPathApproved,
  translateVirtualPathsInCommand,
  withApprovedPaths,
  setExecuteRunId,
  virtualPathToRealPath,
} from "./workspaceBackend";
import { createDeepAgentToolsAsync } from "./acpToolKit";
import { createToolNameTransformer } from "./toolNameTransformer";
import type { ContinueConfig } from "core";
import {
  createKiroContextFileResolver,
  kiroPathToReal,
  KIRO_SUBAGENTS,
  SPEC_ORCHESTRATOR_PROMPT,
  SPEC_ORCHESTRATOR_TOOLS,
} from "./kiroSubagents";
import {
  createSpecWorkflowMiddleware,
  SpecWorkflowController,
} from "./specWorkflow";
import { pushArtifactToGui } from "./artifactBridge";
import { createArtifact } from "./artifactStore";
import { createSpecTaskResolver, setSpecPathResolver } from "./specTools";
import * as path from "path";
import * as os from "os";
import * as fs from "fs";
import { BRAND_DIR_NAME } from "core/util/constants";
import {
  SessionChangedFile as PersistedChangedFile,
  type ChangedFileTurn,
  loadChangedFiles,
  saveChangedFiles,
  setChangedFilesStoreRoot,
} from "./changedFilesStore";
import {
  DEFAULT_PERMISSION_CONFIG,
  isReadTool,
  mergeRules,
  normalizePath,
  PermissionAction,
  PermissionConfig,
  resolveAction,
  resolveExecuteAction,
  type MergedRules,
} from "./permissions";
import {
  addExecuteRule,
  addTrustedDir,
  loadGlobalConfig,
  loadWorkspaceConfig,
} from "./permissionStore";
import { requestHitlDecision } from "./hitlBridge";
import {
  setUserInputCardEmitter,
  setUserInputSettleHook,
} from "./userInputTool";
import {
  FILE_CONTENT_DISPLAY_RULE,
  NATIVE_TOOL_CALL_RULE,
} from "./promptRules";
import { getGuiPolicyLayer } from "./toolPolicyBridge";
import {
  formatExecuteOutput,
  formatToolBlock,
  formatToolInput,
  formatToolOutput,
  stripToolBlocks,
  TOOL_PENDING_MARKER,
} from "./toolFormat";

/**
 * Per-chat permission memory handle. Each session owns an independent handle
 * (approved / read-approved / denied paths + ephemeral policy layer). The
 * permission panel is a single global UI, so `activeSessionPermissions.impl`
 * points at the most recently used session's handle for backwards
 * compatibility, while `getSessionPermissionHandle(id)` addresses any session.
 */
export interface SessionPermissionHandle {
  getMemory(): {
    approved: string[];
    readApproved: string[];
    denied: string[];
  };
  clear(): void;
  getSessionPolicy(): PermissionConfig;
}

const sessionPermissionHandles = new Map<string, SessionPermissionHandle>();

/** Handle for the global permission panel (the most recently used session). */
export const activeSessionPermissions: { impl?: SessionPermissionHandle } = {};

export function getSessionPermissionHandle(
  sessionId?: string,
): SessionPermissionHandle | undefined {
  if (sessionId) {
    const handle = sessionPermissionHandles.get(sessionId);
    if (handle) return handle;
  }
  return activeSessionPermissions.impl;
}

/**
 * Tiny multi-producer / single-consumer queue for merging event streams.
 * `toolCall` / `toolResult` let a tool run through Continue's native
 * structured tool_call channel (stable toolCallId React key → no card jitter),
 * instead of the markdown-text + regex-rewrite path.
 */
type QueueItem =
  | { kind: "text" | "thinking"; text: string }
  | { kind: "heartbeat" }
  | {
      kind: "toolCall";
      toolCall: {
        id: string;
        type: "function";
        function: { name: string; arguments: string };
        /** Kiro-style flat grouping tag; children point at parent toolCallId. */
        _meta?: ToolCallMeta;
      };
    }
  | { kind: "toolResult"; toolCallId: string; content: string };

class AsyncTextQueue {
  private items: QueueItem[] = [];
  private resolvers: Array<() => void> = [];
  private closed = false;

  push(item: QueueItem) {
    if (this.closed) return;
    if ((item.kind === "text" || item.kind === "thinking") && !item.text)
      return;
    this.items.push(item);
    const wake = this.resolvers.shift();
    if (wake) wake();
  }

  close() {
    this.closed = true;
    while (this.resolvers.length) this.resolvers.shift()!();
  }

  async *drain(): AsyncGenerator<QueueItem> {
    while (true) {
      while (this.items.length) yield this.items.shift()!;
      if (this.closed) return;
      await new Promise<void>((resolve) => this.resolvers.push(resolve));
    }
  }
}

/**
 * Wrap a Continue chat model so its `streamChat` is driven by DeepAgent.
 * The original model is used as DeepAgent's inference engine (so we don't
 * recurse into the wrapper).
 *
 * `rootOverride` is optional: when undefined the agent's file tools follow
 * `vscode.workspace.workspaceFolders` automatically (all folders in Explorer).
 */
/**
 * Files this DeepAgent SESSION has created/modified via `write_file` / `edit_file`.
 * Surfaced to the GUI as a categorized "session changes" summary shown after the
 * agent finishes answering (see the GUI's `SessionChangesSummary`). Scoped to a
 * session using the same "first turn has no prior assistant message" reset as the
 * approval memory below — so a new chat starts with an empty list.
 *
 * We track file-WRITING tools only (not `execute`): a build command (`mvn` /
 * `npm`) produces hundreds of untracked build artifacts, and those must NOT
 * clutter the change list — only the files the agent deliberately wrote/edited
 * count as "changes this conversation made".
 */
export type SessionChangedFile = PersistedChangedFile;

const changedFilesBySession = new Map<
  string,
  Map<string, SessionChangedFile>
>();
const loadedSessions = new Set<string>();

/**
 * Kiro permission mode (chat-input menu). Official semantics
 * (kiro.dev/docs/chat/autopilot):
 * - "supervised" (default): every file edit pauses for approval.
 * - "autopilot" (Accept file changes): file create/edit/delete runs without
 *   per-turn approval; shell commands still follow permission rules (never
 *   auto-approved by the mode); deny rules always win in either mode.
 * Global (not per-session): the GUI pushes it on switch, mirroring Kiro's
 * mode applying "from the next action onward" across the session.
 */
let agentPermissionMode: "supervised" | "autopilot" = "supervised";
export function setAgentPermissionMode(mode: string): void {
  agentPermissionMode = mode === "autopilot" ? "autopilot" : "supervised";
}

/** Write-style governed tools (fs_write/fs_append/str_replace/delete_file) —
 *  the set "Accept file changes" auto-approves. */
const WRITE_STYLE_TOOLS = new Set([
  "fs_write",
  "fs_append",
  "str_replace",
  "delete_file",
]);
function isWriteStyleTool(tool: string): boolean {
  return WRITE_STYLE_TOOLS.has(tool);
}

/** Extract candidate file paths from a LangGraph tool-call args object.
 *  Tools name their path argument differently: `file_path`, `path`,
 *  `filepath` (fs_write), `targetFile` (delete_file), `paths` (read_files). */
function toolArgPaths(args: any): string[] {
  if (!args || typeof args !== "object") return [];
  const out: string[] = [];
  if (Array.isArray(args.paths)) {
    for (const p of args.paths) {
      if (typeof p === "string" && p.trim()) out.push(p);
    }
  }
  for (const key of ["file_path", "path", "filepath", "targetFile"]) {
    const p = args[key];
    if (typeof p === "string" && p.trim()) out.push(p);
  }
  return out;
}

/** Initialize disk persistence for changed-files (called once at activation). */
export function setChangedFilesRoot(
  globalStoragePath: string,
  workspaceDir = "",
): void {
  setChangedFilesStoreRoot(globalStoragePath, workspaceDir);
}

/** Ensure a session's map is hydrated from disk before it is read. */
async function ensureSessionLoaded(sessionId: string): Promise<void> {
  if (loadedSessions.has(sessionId)) return;
  const persisted = await loadChangedFiles(sessionId);
  loadedSessions.add(sessionId);
  if (persisted.length === 0) return;
  const map = getSessionChangedFilesMap(sessionId);
  for (const f of persisted) {
    if (!f?.filepath) continue;
    // Normalize legacy records (session-level snapshot without `turns`) into
    // a single layer so revert/redo can mark `undone` instead of deleting them.
    if (!f.turns || f.turns.length === 0) {
      f.turns = [
        {
          turnId: "legacy",
          beforeContent: f.originalContent,
          afterContent: f.newContent,
        },
      ];
    }
    map.set(f.filepath, f);
  }
}

/** Get (or create) the changed-file map for a specific chat session. */
function getSessionChangedFilesMap(
  sessionId: string,
): Map<string, SessionChangedFile> {
  let map = changedFilesBySession.get(sessionId);
  if (!map) {
    map = new Map<string, SessionChangedFile>();
    changedFilesBySession.set(sessionId, map);
  }
  return map;
}

/** Persist a session's current map to disk (fire-and-forget safe). */
function persistSession(sessionId: string): void {
  const map = changedFilesBySession.get(sessionId);
  if (!map) return;
  void saveChangedFiles(sessionId, Array.from(map.values()));
}

/**
 * Read-only accessor for the GUI's `getSessionChangedFiles` ide command.
 * Returns path + cached before/after content so the GUI can show a diff even
 * for files outside the workspace / not tracked by git. Hydrates from disk on
 * first access so the summary survives extension-host restarts.
 */
export async function getSessionChangedFiles(
  sessionId?: string,
): Promise<SessionChangedFile[]> {
  if (sessionId) await ensureSessionLoaded(sessionId);
  else {
    for (const id of changedFilesBySession.keys())
      await ensureSessionLoaded(id);
  }
  const result: SessionChangedFile[] = [];
  const seen = new Set<string>();
  const maps = sessionId
    ? [changedFilesBySession.get(sessionId)].filter(Boolean)
    : Array.from(changedFilesBySession.values());
  for (const map of maps) {
    for (const f of map?.values() ?? []) {
      if (seen.has(f.filepath)) continue;
      seen.add(f.filepath);
      result.push(f);
    }
  }
  return result;
}

/** Resolve the index of the layer targeted by `turnId` (or the LAST active
 *  layer when no turn id is given). Returns -1 when nothing matches. Legacy
 *  sessions used random `turn-<uuid>` ids; a single layer unambiguously
 *  belongs to that one turn. */
function findTurnLayerIndex(turns: ChangedFileTurn[], turnId?: string): number {
  if (turnId === undefined) {
    for (let i = turns.length - 1; i >= 0; i--) {
      if (!turns[i].undone) return i;
    }
    return -1;
  }
  let idx = turns.findIndex((t) => t.turnId === turnId);
  if (idx < 0 && turns.length === 1) idx = 0;
  return idx;
}

/** Recompute session-level snapshots from active (non-undone) layers. */
function refreshSessionSnapshots(f: SessionChangedFile): void {
  const active = (f.turns ?? []).filter((t) => !t.undone);
  f.originalContent = active.length ? active[0].beforeContent : undefined;
  f.newContent = active.length
    ? active[active.length - 1].afterContent
    : undefined;
}

/**
 * Mark a session's changed-file layers as undone (used by the GUI's "Revert"
 * actions after restoring the files on disk). Returns snapshots whose
 * `originalContent` is the content the caller should write back to disk.
 *
 * `scope === "turn"` marks ONE turn layer of each matched file: if `turnId` is
 * given, that exact layer is marked; otherwise the LAST active layer is marked.
 * The layer is kept with `undone: true` (never spliced) so a "Redo" can write
 * back its `afterContent`. Legacy records without `turns` are normalized to a
 * single layer on load so they behave the same way.
 * `scope === "session"` (default) marks all active layers of the matched files
 * and returns the first active layer's `beforeContent`.
 */
export async function clearSessionChangedFiles(
  sessionId: string,
  filepaths?: string[],
  scope: "turn" | "session" = "session",
  turnId?: string,
): Promise<SessionChangedFile[]> {
  await ensureSessionLoaded(sessionId);
  const map = changedFilesBySession.get(sessionId);
  if (!map) return [];
  const removed: SessionChangedFile[] = [];
  const norm = (p: string) => p.replace(/\\/g, "/").toLowerCase();
  const wanted =
    filepaths && filepaths.length > 0
      ? new Set(filepaths.map(norm))
      : undefined;

  const matched: string[] = [];
  for (const [key, f] of map.entries()) {
    if (!wanted || wanted.has(norm(key)) || wanted.has(norm(f.filepath))) {
      matched.push(key);
    }
  }

  for (const key of matched) {
    const f = map.get(key);
    if (!f) continue;
    let turns = f.turns;
    if (!turns || turns.length === 0) {
      // Defensive: normalize in case a record bypassed ensureSessionLoaded.
      turns = [
        {
          turnId: "legacy",
          beforeContent: f.originalContent,
          afterContent: f.newContent,
        },
      ];
      f.turns = turns;
    }
    if (scope === "turn") {
      const idx = findTurnLayerIndex(turns, turnId);
      if (idx < 0 || turns[idx].undone) continue;
      const target = turns[idx];
      target.undone = true;
      removed.push({ ...f, originalContent: target.beforeContent });
    } else {
      const toUndo = turns.filter((t) => !t.undone);
      if (toUndo.length === 0) continue;
      for (const t of toUndo) t.undone = true;
      removed.push({ ...f, originalContent: toUndo[0].beforeContent });
    }
    refreshSessionSnapshots(f);
    map.set(key, f);
  }

  await saveChangedFiles(sessionId, Array.from(map.values()));
  return removed;
}

/**
 * Kiro checkpoint bar "Restore" ("Revert all code changes from this point
 * forward"): mark every ACTIVE layer whose turnId number is >= `fromTurnId`
 * as undone. turnId is the history index of the triggering user message, so
 * the checkpoint taken at a user message covers exactly "all turns from that
 * index on". Returns the touched files whose `originalContent` is the
 * CHECKPOINT-TIME content the caller must write back to disk (undefined =
 * the file did not exist at the checkpoint and must be deleted). Layers stay
 * in place with `undone: true` (Redo still works layer-by-layer).
 * Legacy layers with non-numeric turn ids can't be positioned and are left
 * untouched.
 */
export async function clearSessionChangedFilesFromTurn(
  sessionId: string,
  fromTurnId: string,
): Promise<SessionChangedFile[]> {
  await ensureSessionLoaded(sessionId);
  const map = changedFilesBySession.get(sessionId);
  if (!map) return [];
  const from = Number(fromTurnId);
  if (!Number.isFinite(from)) return [];
  const touched: SessionChangedFile[] = [];

  for (const f of map.values()) {
    const turns = f.turns;
    if (!turns || turns.length === 0) continue;
    let changed = false;
    for (const t of turns) {
      const n = Number(t.turnId);
      if (Number.isFinite(n) && n >= from && !t.undone) {
        t.undone = true;
        changed = true;
      }
    }
    if (!changed) continue;
    // Checkpoint-time content = newest KEPT active layer's afterContent,
    // falling back to the session original (undefined = did not exist then).
    let checkpointContent: string | undefined = f.originalContent;
    for (const t of turns) {
      const n = Number(t.turnId);
      if (Number.isFinite(n) && n < from && !t.undone) {
        checkpointContent = t.afterContent ?? checkpointContent;
      }
    }
    touched.push({ ...f, originalContent: checkpointContent });
    refreshSessionSnapshots(f);
  }

  await saveChangedFiles(sessionId, Array.from(map.values()));
  return touched;
}

/**
 * Redo a previously reverted layer: symmetric with `clearSessionChangedFiles`,
 * returning snapshots whose `newContent` the caller should write back to disk,
 * and clearing the `undone` flag so the GUI can toggle back to "Revert".
 */
export async function restoreSessionChanges(
  sessionId: string,
  filepaths?: string[],
  scope: "turn" | "session" = "session",
  turnId?: string,
): Promise<SessionChangedFile[]> {
  await ensureSessionLoaded(sessionId);
  const map = changedFilesBySession.get(sessionId);
  if (!map) return [];
  const restored: SessionChangedFile[] = [];
  const norm = (p: string) => p.replace(/\\/g, "/").toLowerCase();
  const wanted =
    filepaths && filepaths.length > 0
      ? new Set(filepaths.map(norm))
      : undefined;

  for (const [key, f] of map.entries()) {
    if (wanted && !wanted.has(norm(key)) && !wanted.has(norm(f.filepath))) {
      continue;
    }
    const turns = f.turns;
    if (!turns || turns.length === 0) continue;
    const targets: ChangedFileTurn[] = [];
    if (scope === "turn") {
      const idx = turns.findIndex((t) => t.turnId === turnId);
      const resolvedIdx = idx < 0 && turns.length === 1 ? 0 : idx;
      if (resolvedIdx >= 0 && turns[resolvedIdx].undone) {
        targets.push(turns[resolvedIdx]);
      }
    } else {
      targets.push(...turns.filter((t) => t.undone));
    }
    if (targets.length === 0) continue;
    for (const t of targets) t.undone = false;
    // Replay in chronological order; the last restored layer's afterContent
    // is the resulting disk content.
    restored.push({
      ...f,
      newContent: targets[targets.length - 1].afterContent,
    });
    refreshSessionSnapshots(f);
    map.set(key, f);
  }

  await saveChangedFiles(sessionId, Array.from(map.values()));
  return restored;
}

/**
 * One isolated DeepAgent runtime for a single chat session. Owns its own
 * agent, adapter, approval memory and changed-file set, so a turn in session B
 * can never clear or inherit the permission state of session A.
 */
type SessionRuntime = {
  streamChat(
    messages: ChatMessage[],
    signal: AbortSignal,
    options: CompletionOptions,
    messageOptions?: any,
  ): AsyncGenerator<ChatMessage>;
};

/**
 * Kiro alignment (fTt: `steering: f.steering`): the parent session's steering
 * documents are inherited by every sub-agent. Sources mirror the GUI Workspace
 * steering page: `~/.king/steering/*.md` (global) plus
 * `<workspace>/.king/steering/*.md` per root. Missing dirs are simply skipped.
 */
function createSteeringProvider(rootOverride: string | undefined) {
  return async (): Promise<{ name: string; content: string }[]> => {
    const dirs: string[] = [
      path.join(os.homedir(), BRAND_DIR_NAME, "steering"),
    ];
    for (const mount of getWorkspaceLayout(rootOverride).mounts) {
      dirs.push(path.join(mount.realPath, BRAND_DIR_NAME, "steering"));
    }
    const docs: { name: string; content: string }[] = [];
    for (const dir of dirs) {
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        continue; // dir missing — no steering from this source
      }
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".md")) {
          continue;
        }
        try {
          const content = await fs.promises.readFile(
            path.join(dir, entry.name),
            "utf8",
          );
          docs.push({ name: entry.name.replace(/\.md$/i, ""), content });
        } catch {
          /* unreadable doc skipped */
        }
      }
    }
    return docs;
  };
}

async function buildSessionRuntime(
  underlying: ILLM,
  rootOverride: string | undefined,
  sessionId: string,
  onInvoke: (() => void) | undefined,
  getConfig: (() => Promise<ContinueConfig | undefined>) | undefined,
): Promise<SessionRuntime> {
  const adapter = new ContinueLLMAdapter({
    llm: underlying,
    // The owning chat session id. Threaded all the way to the wire-level RAW
    // logger so every llm.log entry for this conversation shares one id.
    sessionId,
    // Re-evaluated on every model call, so folders added via "Add Folder to
    // Workspace…" show up without rebuilding the agent.
    systemContext: () => buildWorkspaceContext(rootOverride),
  });
  // Human-in-the-loop + permission policy. A path the user APPROVED this session
  // is let through without re-prompting; a path the user DENIED is hard-blocked.
  // Everything else is decided by the three-layer policy (global → workspace →
  // session) resolved in `permEngine`. All of this state lives in THIS runtime's
  // closure — one per chat session — so it persists across that chat's turns and
  // is completely isolated from every other session. No "first turn clears
  // memory" heuristic is needed any more.
  const approvedPaths = new Set<string>();
  // Files this session wrote/edited — private map keyed by the owning session,
  // with cached before/after content for GUI diff display.
  const sessionChangedFiles = getSessionChangedFilesMap(sessionId);
  // Spec workflow is OFF by default. Only the model calling
  // `start_spec_workflow` flips this flag for this session.
  const specController = new SpecWorkflowController();
  // Read-only grants: approving a read-style tool (ls/read_file/grep…) unlocks
  // the approved subtree for READ tools only — write tools always re-prompt.
  const approvedReadPaths = new Set<string>();
  const deniedPaths = new Set<string>();
  // The SESSION layer of the policy (ephemeral, per chat). Global/workspace
  // layers come from VS Code settings and are read fresh on each turn.
  const sessionPolicy: PermissionConfig = {
    trustedDirs: [],
    trustRules: [],
    untrustRules: [],
    // Command rules remembered from "Always allow / Always deny" on the shell
    // approval card (session layer, ephemeral). Workspace/user scope persists
    // via permissionStore.addExecuteRule.
    executeAllowlist: [],
    executeDenylist: [],
  };

  // Expose this session's permission memory: register a per-session handle (so
  // the panel can address any session by id) and also point the legacy global
  // handle at it for the "most recently used session" compatibility path.
  const permissionHandle: SessionPermissionHandle = {
    getMemory: () => ({
      approved: [...approvedPaths],
      readApproved: [...approvedReadPaths],
      denied: [...deniedPaths],
    }),
    clear: () => {
      approvedPaths.clear();
      approvedReadPaths.clear();
      deniedPaths.clear();
    },
    getSessionPolicy: () => sessionPolicy,
  };
  sessionPermissionHandles.set(sessionId, permissionHandle);
  activeSessionPermissions.impl = permissionHandle;

  // Re-read settings + re-merge the three layers. Called at agent creation and
  // at the start of every turn so setting changes take effect without a reload.
  let merged: MergedRules = mergeRules(
    DEFAULT_PERMISSION_CONFIG,
    null,
    sessionPolicy,
  );
  const recomputePolicy = () => {
    // GUI Tools-page policies are the single source of truth for per-tool
    // decisions. Fold them into the session layer (highest precedence), ahead
    // of this session's transient path approvals so an explicit GUI "disabled"
    // still wins. DeepAgent's own red lines (outside files / execute never
    // auto-allow) are applied later by resolveAction()/resolveExecuteAction().
    const guiLayer = getGuiPolicyLayer();
    const withGui: PermissionConfig = {
      trustedDirs: sessionPolicy.trustedDirs,
      // GUI rules LAST: within a layer mergeRules uses last-write-wins, so an
      // explicit Tools-page decision overrides transient session entries.
      trustRules: [...sessionPolicy.trustRules, ...guiLayer.trustRules],
      untrustRules: [...sessionPolicy.untrustRules, ...guiLayer.untrustRules],
      executeAllowlist: sessionPolicy.executeAllowlist,
    };
    merged = mergeRules(loadGlobalConfig(), loadWorkspaceConfig(), withGui);
  };
  recomputePolicy();

  // "inside" = within the workspace folders OR within a configured trusted dir;
  // everything else is "outside" (real filesystem, governed by untrustRules).
  const trustScopeOf = (path: string): "inside" | "outside" => {
    if (inWorkspaceFolders(path, rootOverride)) return "inside";
    const n = normalizePath(path);
    if (
      merged.trustedDirs.some((d) => {
        const normalizedDir = normalizePath(d);
        return (
          normalizedDir === "**" ||
          n === normalizedDir ||
          n.startsWith(normalizedDir + "/")
        );
      })
    )
      return "inside";
    return "outside";
  };

  // Effective action for a tool + path, folding in this session's approvals /
  // denials (which override the static policy).
  const effectiveAction = (tool: string, path: string): PermissionAction => {
    // All-tools grants (approvals of write-style calls) unlock everything in
    // the approved subtree; read-only grants (approvals of ls/read_file/grep…)
    // unlock read-style tools only. A write outside the workspace therefore
    // always re-prompts even after a prior read approval — by design.
    if (isPathApproved(approvedPaths, path)) return "allow";
    if (isReadTool(tool) && isPathApproved(approvedReadPaths, path)) {
      return "allow";
    }
    if (deniedPaths.has(normalizePath(path))) return "deny";
    // Kiro "Accept file changes" (legacy Autopilot) mode: file
    // create/edit/delete runs WITHOUT per-turn approval. Shell commands are
    // NOT covered (they still follow permission rules / ask), and deny rules
    // always win — the check above already handled them.
    if (agentPermissionMode === "autopilot" && isWriteStyleTool(tool)) {
      return "allow";
    }
    return resolveAction({ tool, scope: trustScopeOf(path), merged });
  };

  const permEngine = {
    effectiveAction,
    // The approval card only fires for "ask"; allow/deny never prompt.
    shouldInterrupt: (tool: string, req: any): boolean =>
      toolArgPaths(req?.toolCall?.args).some(
        (p) => effectiveAction(tool, p) === "ask",
      ),
  };

  // Path-bearing tools that can be governed by the policy. Tools not in this
  // list run through the default virtual backend (inside-workspace only).
  const governedTools = [
    "read_file",
    "read_files",
    "fs_write",
    // LangGraph dispatches the library-internal name (model-facing is
    // `append_lines`, see ContinueLLMAdapter).
    "fs_append",
    "str_replace",
    "delete_file",
    "list_directory",
    "file_search",
    "grep_search",
  ];
  const interruptOn: Record<string, unknown> = {};
  for (const tool of governedTools) {
    interruptOn[tool] = {
      allowedDecisions: ["approve", "reject"],
      when: (req: any) => permEngine.shouldInterrupt(tool, req),
    };
  }
  // `execute` (arbitrary shell commands) is NOT path-governed — a command can
  // touch anything the user can (any file, the network, other processes), so
  // the inside/outside path rules do not apply. It is governed by the HITL
  // middleware (interruptOn) directly: a command pauses on the approval card
  // UNLESS it matches the user's executeAllowlist (then it auto-runs) or the
  // policy resolves to "deny" (then the backend proxy hard-blocks it).
  interruptOn["execute_pwsh"] = {
    allowedDecisions: ["approve", "reject"],
    when: (req: any) => {
      const command = req?.toolCall?.args?.command;
      const layout = getWorkspaceLayout(rootOverride);
      // Catastrophic commands (recursive root / whole-workspace delete, format,
      // mkfs…) resolve to "deny" → `when` returns false → NO approval card is
      // shown at all, and the allowlist cannot grant them.
      return (
        resolveExecuteAction(
          merged,
          command,
          layout.mounts.map((m) => m.realPath),
          layout.mounts.map((m) => m.virtualPath),
        ) === "ask"
      );
    },
  };
  // `control_process` "start" launches an arbitrary shell command in the
  // background — same risk profile as `execute`, so it gets the same approval
  // gate (auto-run on allowlist, hard-block on deny, card on "ask"). "stop" /
  // output polling are harmless and never interrupt.
  interruptOn["control_pwsh_process"] = {
    allowedDecisions: ["approve", "reject"],
    when: (req: any) => {
      if (req?.toolCall?.args?.action !== "start") return false;
      const command = req?.toolCall?.args?.command;
      const layout = getWorkspaceLayout(rootOverride);
      return (
        resolveExecuteAction(
          merged,
          command,
          layout.mounts.map((m) => m.realPath),
          layout.mounts.map((m) => m.virtualPath),
        ) === "ask"
      );
    },
  };
  const executeDenied = () => {
    const layout = getWorkspaceLayout(rootOverride);
    return (
      resolveExecuteAction(
        merged,
        undefined,
        layout.mounts.map((m) => m.realPath),
        layout.mounts.map((m) => m.virtualPath),
      ) === "deny"
    );
  };

  // Tools are now natively named with Kiro names (no alias middleware), so the
  // batched HITL scan sees the real tool names directly — governedTools and the
  // execute/control_process rules above already cover them.
  // MCP tools are discovered asynchronously and execute inside this DeepAgent
  // loop (never via Continue's tools/call harness).
  const { tools: allTools, mcpInfo } = await createDeepAgentToolsAsync({
    surface: "ide",
    sessionId,
    rootOverride,
    getConfig,
    specController,
    kiroExtraDeps: {
      toRealPath: (p) => kiroPathToReal(p, rootOverride),
      workspaceRoot: () =>
        getWorkspaceLayout(rootOverride).mounts[0]?.realPath ?? process.cwd(),
      sessionId,
      pushArtifact: pushArtifactToGui,
      artifactWriter: createArtifact,
      symbolResolver: async (filePath, content) => {
        const { getSymbolsForFile } = require("core/util/treeSitter");
        const symbols = await getSymbolsForFile(filePath, content);
        return symbols as any;
      },
    },
  });

  // MCP tools are external/unknown code: only servers Continue marked as
  // protected force an approval card; the rest auto-run, matching Continue's
  // own trust model as closely as the extension-side config allows.
  for (const mcp of mcpInfo) {
    interruptOn[mcp.name] = {
      allowedDecisions: ["approve", "reject"],
      when: () => mcp.requiresApproval,
    };
  }

  const agent = createDeepAgent({
    model: adapter,
    systemPrompt: `${NATIVE_TOOL_CALL_RULE}
${FILE_CONTENT_DISPLAY_RULE}
You are a helpful coding assistant. Use the filesystem tools when needed.`,
    // Factory runs on every agent turn, so workspace changes (including
    // folders added via "Add Folder to Workspace…") are picked up live, and the
    // policy is re-evaluated each turn.
    backend: () =>
      withApprovedPaths(createWorkspaceBackend(rootOverride), {
        decide: effectiveAction,
        override: rootOverride,
        executeDenied,
      }),
    // Pre-loaded above: built-in DeepAgent tools + MCP tools. All execute in
    // this agent loop; none fall back to Continue's tools/call harness.
    tools: allTools,
    // MemorySaver keeps the thread state so a paused run can be resumed on the
    // same thread_id after the user's decision.
    checkpointer: new MemorySaver(),
    // Kiro-aligned: publish the authoritative tool name from `tool-started`
    // (on_tool_start). Accessed via run.extensions.toolNames to repair the
    // corrupted name on run.toolCalls / sub.toolCalls.
    streamTransformers: [createToolNameTransformer],
    interruptOn,
    // Kiro's invoke_sub_agent: expose the 5 preset agents and let contextFiles
    // resolve against this session's workspace layout. spec-task-execution is
    // specOnly and stays out of the normal "Available agents" description.
    subagents: KIRO_SUBAGENTS,
    contextFileResolver: createKiroContextFileResolver(rootOverride),
    specTaskResolver: createSpecTaskResolver((p) =>
      kiroPathToReal(p, rootOverride),
    ),
    steeringProvider: createSteeringProvider(rootOverride),
    // Kiro alignment (fTt: `fileTree: pTt(f, r)`): hand sub-agents the same
    // Kiro-style tree snapshot the main agent gets, so they don't burn
    // list_directory/file_search calls on orientation. Single-root layout is
    // the common case; multi-root uses the primary mount like
    // buildWorkspaceContext does.
    fileTreeProvider: () => {
      const { mounts } = getWorkspaceLayout(rootOverride);
      if (mounts.length === 0) return "";
      return getSessionFileTree(mounts[0].realPath);
    },
    // Default chat path runs no classifier. The model opts into the spec
    // workflow via `start_spec_workflow`; only then does spec sub-intent
    // classification + the orchestrator prompt/tool whitelist apply.
    middleware: [
      createSpecWorkflowMiddleware(specController, {
        orchestratorPrompt: SPEC_ORCHESTRATOR_PROMPT,
        orchestratorToolNames: SPEC_ORCHESTRATOR_TOOLS,
      }),
    ],
  });
  setSpecPathResolver((p) => kiroPathToReal(p, rootOverride));

  const streamChat = async function* (
    messages: ChatMessage[],
    _signal: AbortSignal,
    _options: CompletionOptions,
    _messageOptions?: any,
  ): AsyncGenerator<ChatMessage> {
    // `sessionId` is the runtime's owning session (captured when this runtime
    // was built by the singleton router), NOT a value read from a module-global.
    // This runtime's approval memory / changed files are private to that chat,
    // so there is no cross-session state to reset and no first-turn heuristic.
    console.log(
      `[DeepAgent] >>> chat turn entered DeepAgent wrapper | session=${sessionId} | model=${(underlying as any).title ?? underlying.model} | messages=${messages.length} | roots=${describeRoots(rootOverride)}`,
    );
    onInvoke?.();

    // Expose this turn's abort signal so the execute tool can interrupt a
    // running terminal command when the user presses "Stop" (otherwise the
    // tool await stays pending and the turn hangs on "processing").
    setActiveTurnAbort(_signal);

    // Re-read the permission policy from VS Code settings for this turn so
    // global/workspace changes apply without a reload.
    recomputePolicy();

    const lcMessages: BaseMessage[] = [];
    for (const m of messages) {
      if (m.role === "user" || m.role === "assistant") {
        const raw =
          typeof m.content === "string"
            ? m.content
            : (m.content ?? [])
                .filter((p: any) => p.type === "text")
                .map((p: any) => p.text)
                .join("");
        // Tool blocks were injected into previous turns for display only —
        // strip them so the model doesn't see its own rendered tool cards.
        const text = stripToolBlocks(raw);
        if (text.trim()) {
          lcMessages.push(
            m.role === "user" ? new HumanMessage(text) : new AIMessage(text),
          );
        }
      }
    }

    const threadId = randomUUID();
    // Use the GUI-supplied stable turn id (history index of the triggering user
    // message) so the GUI can address this exact layer for any turn, including
    // historical ones. Fall back to a random id for non-GUI callers.
    const turnId = _messageOptions?.turnId
      ? String(_messageOptions.turnId)
      : `turn-${threadId}`;

    let run: any;
    try {
      run = await agent.streamEvents({ messages: lcMessages }, {
        version: "v3",
        configurable: { thread_id: threadId },
        // Propagate the turn's abort signal into LangGraph so "Stop" actually
        // cancels the agent run (and its in-flight LLM fetch). Previously the
        // signal was only used to interrupt terminal commands, so the agent
        // kept generating after the user pressed Stop.
        signal: _signal,
      } as any);
      console.log(
        `[DeepAgent] agent.streamEvents started | session=${sessionId} abortedAtStart=${_signal?.aborted ?? "no-signal"}`,
      );
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      console.error(
        "[DeepAgent] agent run failed |",
        err.message,
        "\nSTACK:",
        err.stack,
      );
      yield {
        role: "assistant",
        content: "DeepAgent error: " + err.message,
      };
      return;
    }

    // Merge one agent run's assistant text + tool-activity into the queue.
    // Returns true if the run paused for human approval (interrupt).
    const queue = new AsyncTextQueue();
    let answerChars = 0;
    let toolCount = 0;

    // Kiro shows the tool card while the approval panel is open. LangGraph
    // sometimes emits `run.toolCalls` only after the interrupt is resumed, so
    // the normal toolProducer would be too late. We therefore emit a card as
    // soon as the HITL payload arrives, then reuse the SAME card id when the
    // real toolProducer/result arrives (deduped by a name+full-input fingerprint).
    // IMPORTANT: the fingerprint must include the whole argument set, not just
    // the path. Repeated segmented reads of one file differ only by offset/
    // limit; a path-only key collapsed them into ONE card (range overwritten
    // by the last read). Full input keeps each range as its own card while
    // still letting the HITL pre-card and the real call dedupe to the same id.
    const toolCardIdsByFingerprint = new Map<string, string>();
    // Kiro alignment: a nested (sub-agent) tool that pauses on HITL must show
    // its pending card INSIDE the Sub-agent card, not at the top level. Kiro's
    // nested permission events carry `origin` (the sub-session), so the GUI
    // always knows the owner; our LangGraph interrupt surfaces on the MAIN run
    // without ownership info. collect() sets this while awaiting each sub tool
    // (the interrupt can only fire while one sub tool is executing), and
    // emitHitlToolCards reads it to tag the pre-card with the owner card id.
    let activeSubagentCardId: string | undefined;
    const toolCardFingerprint = (name: string, input: string): string => {
      try {
        // Canonicalise key order so identical args always produce one signature.
        const obj = JSON.parse(input) as Record<string, unknown>;
        const canonical = JSON.stringify(
          Object.keys(obj)
            .sort()
            .reduce<Record<string, unknown>>((acc, key) => {
              acc[key] = obj[key];
              return acc;
            }, {}),
        );
        return `${name}:${canonical}`;
      } catch {
        return `${name}:${input}`;
      }
    };
    const emitHitlToolCards = (payload: any, requestId: string) => {
      const actions = payload?.actionRequests ?? [];
      actions.forEach((a: any, idx: number) => {
        const name = String(a?.name ?? "tool");
        const input = formatToolInput(a?.args ?? {});
        const fp = toolCardFingerprint(name, input);
        if (!toolCardIdsByFingerprint.has(fp)) {
          toolCardIdsByFingerprint.set(
            fp,
            `deepagent-hitl-${requestId}-${idx}`,
          );
          queue.push({
            kind: "toolCall",
            toolCall: {
              id: `deepagent-hitl-${requestId}-${idx}`,
              type: "function",
              function: { name, arguments: input },
              // Keep the Kiro-style search/read icon (not a spinner) while the
              // approval panel is open; the result will flip it to done.
              // Kiro alignment: if the interrupted tool belongs to a sub-agent
              // (collect() is awaiting its output), tag the card so it nests
              // inside that Sub-agent card (Kiro's nested permission events
              // carry `origin`; our interrupt doesn't, so we track it here).
              _meta: {
                kiro: {
                  pendingApproval: true,
                  ...(activeSubagentCardId
                    ? { agentSubtaskId: activeSubagentCardId }
                    : {}),
                },
              },
            },
          });
        }
      });
    };

    // GUI treats 3 minutes without any streamed chunk as a dead connection.
    // HITL approval / user_input pause the agent with no output, so emit a
    // metadata-only, invisible chunk periodically. The GUI filters it out of
    // history; its only job is to reset the watchdog while we wait for a human.
    const HITL_HEARTBEAT_MS = 30_000;
    let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
    let heartbeatWaiters = 0;
    const beginHitlHeartbeat = (reason: string) => {
      heartbeatWaiters += 1;
      if (heartbeatTimer) return;
      console.log(`[DeepAgent] >>> HITL heartbeat start | reason=${reason}`);
      let beats = 0;
      heartbeatTimer = setInterval(() => {
        if (_signal?.aborted) return;
        queue.push({ kind: "heartbeat" });
        beats += 1;
        if (beats === 1 || beats % 10 === 0) {
          console.log(`[DeepAgent] HITL heartbeat ${beats} | reason=${reason}`);
        }
      }, HITL_HEARTBEAT_MS);
    };
    const endHitlHeartbeat = (reason: string) => {
      heartbeatWaiters = Math.max(0, heartbeatWaiters - 1);
      if (heartbeatWaiters > 0 || !heartbeatTimer) return;
      clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
      console.log(`[DeepAgent] <<< HITL heartbeat stop | reason=${reason}`);
    };

    // Kiro `handleUserInputAction`: a user_input card must exist before the
    // question is asked. For sub-agent user_input the real toolCall chunk can
    // never reach the GUI (subagentProducer runs only AFTER toolProducer,
    // which is blocked awaiting this tool's output) — so mount the card here
    // from the tool's own input.
    //
    // IMPORTANT: each question gets a UNIQUE id from its requestId. Never
    // dedupe these by argument fingerprint: consecutive questions often have
    // identical/near-identical args, and reusing the previous card id made the
    // new card mount onto an already-"done" React key — it rendered as an
    // answered summary, no Submit button, and the answer was never sent.
    const heartbeatByRequest = new Set<string>();
    // FIFO of eager-card ids, consumed by whichever producer sees the matching
    // toolResult (main agent toolProducer or subagentProducer) so the question
    // card is completed with the SAME id and collapses to its answer summary.
    const userInputCardIds: string[] = [];
    setUserInputCardEmitter(({ requestId, input }) => {
      if (_signal?.aborted) return;
      const args = formatToolInput(input);
      const id = `deepagent-user_input-${requestId}`;
      userInputCardIds.push(id);
      queue.push({
        kind: "toolCall",
        toolCall: {
          id,
          type: "function",
          function: { name: "user_input", arguments: args },
        },
      });
      // The GUI watchdog kills a stream with no chunks for 180s. While the
      // question card waits for a human (especially a sub-agent one, which has
      // no toolProducer heartbeat), keep the stream alive with invisible beats.
      if (!heartbeatByRequest.has(requestId)) {
        heartbeatByRequest.add(requestId);
        beginHitlHeartbeat("user_input");
      }
      console.log(
        `[DeepAgent] user_input card emitted | toolCallId=${id} | requestId=${requestId}`,
      );
    });
    setUserInputSettleHook((requestId) => {
      if (heartbeatByRequest.delete(requestId)) endHitlHeartbeat("user_input");
    });

    const pump = async (run: any): Promise<boolean> => {
      // Correlation table for invoke_sub_agent → its native card id. The
      // subagent envelope prefers `sub.cause.tool_call_id`, but langchain's
      // deriveCause can return undefined when the `tasks` event arrives before
      // the tool-started event. In that case fall back to this table so the
      // nested tool tree still lands on the outer card (Kiro SubtaskToolCall).
      const subagentInvocations: Array<{
        modelCallId: string;
        structuredId: string;
        subName: string;
      }> = [];
      // Parent cards that must reach "done" even if no subagent handle arrives.
      // `fallback` resolves lazily — the outer tool's output promise is only
      // awaited if the subagent stream never yields a handle for this card.
      const pendingSubagentResults: Array<{
        cardId: string;
        fallback: string | Promise<string>;
        emitted: boolean;
      }> = [];
      // Kiro-aligned authoritative names: run.extensions.toolNames is fed by
      // our custom transformer from `tool-started` (on_tool_start), which is
      // immune to the streaming name corruption on run.toolCalls. Drain this
      // stream CONCURRENTLY with the others (all read the same event buffer).
      const authoritativeNames = new Map<string, string>();
      // Waiters let a consumer await the authoritative name for a specific
      // callId instead of polling — tool-started may lag content-block-finish.
      const nameWaiters = new Map<
        string,
        { promise: Promise<string>; resolve: (name: string) => void }
      >();
      const waitForAuthoritativeName = (callId: string): Promise<string> => {
        const existing = authoritativeNames.get(callId);
        if (existing) return Promise.resolve(existing);
        let resolve!: (name: string) => void;
        const promise = new Promise<string>((r) => (resolve = r));
        nameWaiters.set(callId, { promise, resolve });
        return promise;
      };
      const toolNamesProducer = (async () => {
        try {
          const ext = (run as any)?.extensions;
          const channel = ext?.toolNames as
            | AsyncIterable<{ callId: string; name: string }>
            | undefined;
          if (!channel) return;
          for await (const entry of channel) {
            if (entry?.callId && entry?.name) {
              authoritativeNames.set(entry.callId, entry.name);
              const waiter = nameWaiters.get(entry.callId);
              if (waiter) {
                waiter.resolve(entry.name);
                nameWaiters.delete(entry.callId);
              }
            }
          }
        } catch (e) {
          console.log(
            `[DeepAgent] toolNames channel error: ${
              e instanceof Error ? e.message : String(e)
            }`,
          );
        } finally {
          // Release any waiters that never got a name (e.g. tool was denied).
          for (const waiter of nameWaiters.values()) waiter.resolve("");
          nameWaiters.clear();
        }
      })();
      // Resolve the authoritative name with a short timeout. Kiro's
      // on_tool_start name is the single source of truth.
      const resolveToolName = async (
        call: { id?: unknown; callId?: unknown; name?: unknown },
        input: string,
      ): Promise<string> => {
        // run.toolCalls exposes the call id as `callId`; some projections use
        // `id`. Accept both so the authoritative-name lookup always matches.
        const callId =
          typeof call.callId === "string"
            ? call.callId
            : typeof call.id === "string"
              ? call.id
              : "";
        let authoritative = "";
        if (callId) {
          // tool-started fires when the tool executes; cap the wait so a
          // never-starting tool can't stall the producer.
          authoritative = await Promise.race([
            waitForAuthoritativeName(callId),
            new Promise<string>((r) => setTimeout(() => r(""), 400)),
          ]);
        }
        // Authoritative name is the ONLY source. If the channel misses, use
        // the raw name verbatim — never guess from input shape (a new tool
        // with overlapping args could be misidentified).
        return authoritative || String(call.name ?? "tool");
      };
      const textProducer = (async () => {
        try {
          for await (const msg of run.messages ?? []) {
            if (_signal?.aborted) {
              console.log(`[DeepAgent] textProducer stops: signal aborted`);
              break;
            }
            try {
              // Reasoning arrives via the message's `.reasoning` projection
              // (ChatModelStream over reasoning-delta events — see
              // ContinueLLMAdapter). Iterate it CONCURRENTLY with `.text`:
              // both streams read the same event buffer, and draining one
              // before the other could drop events that arrived earlier.
              const reasoningJob = (async () => {
                try {
                  for await (const rt of (msg as any).reasoning ?? []) {
                    if (rt) {
                      queue.push({ kind: "thinking", text: rt });
                    }
                  }
                } catch {
                  // Reasoning projection unavailable for this message; ignore.
                }
              })();
              for await (const token of msg.text ?? []) {
                if (_signal?.aborted) break;
                if (token) {
                  answerChars += token.length;
                  queue.push({ kind: "text", text: token });
                }
              }
              await reasoningJob;
            } catch {
              // A message lifecycle can reject if interrupted; ignore.
            }
          }
        } catch (e) {
          const err = e instanceof Error ? e : new Error(String(e));
          console.error(
            `[DeepAgent] messages stream failed | ${err.message}`,
            "\nSTACK:",
            err.stack,
          );
        }
      })();

      const toolProducer = (async () => {
        try {
          for await (const call of run.toolCalls ?? []) {
            // File write/append/replace tool currently being processed — cached
            // before the write, updated with newContent after it completes.
            let pendingChangedFile: SessionChangedFile | undefined;
            let pendingDelete = false;
            if (_signal?.aborted) {
              console.log(`[DeepAgent] toolProducer stops: signal aborted`);
              break;
            }
            try {
              // Prefer Kiro-style authoritative name from tool-started
              // (on_tool_start); fall back to input-shape inference only if
              // that channel is unavailable/slow.
              const input = formatToolInput(await call.input);
              const name = await resolveToolName(call as any, input);
              // Every tool shares one stable id between tool_call and
              // tool_result. The `deepagent-` prefix tells the GUI this tool
              // already ran inside DeepAgent — Continue's tool loop must not
              // execute it a second time.
              const isExecute = name === "execute_pwsh";
              // Every DeepAgent tool now goes through the native toolCall /
              // toolResult channel (stable id → in-place card update, Kiro
              // toolCallUpdate semantics). The GUI maps each name to a card in
              // FunctionSpecificToolCallDiv, with a generic card as fallback.
              // Old sessions still render their persisted markdown blocks via
              // rewriteDeepAgentToolBlocks — that path is untouched.
              const structured = true;
              // Give every structured tool a stable, name-based id so its card
              // updates in place (Kiro toolCallUpdate). The `deepagent-` prefix
              // tells Continue's tool loop the tool already ran inside DeepAgent.
              const cardFingerprint = toolCardFingerprint(name, input);
              const existingCardId =
                toolCardIdsByFingerprint.get(cardFingerprint);
              const structuredToolCallId =
                existingCardId ?? `deepagent-${name}-${call.id ?? uuidv4()}`;
              if (!existingCardId) {
                toolCardIdsByFingerprint.set(
                  cardFingerprint,
                  structuredToolCallId,
                );
              }
              // For execute: allocate the runId BEFORE emitting the tool_call so
              // the GUI card can subscribe to `deepagentExecuteProgress[runId]`
              // the moment it mounts (Kiro's streamedShellOutput[runId] model).
              const runId = isExecute ? uuidv4() : undefined;
              if (runId) setExecuteRunId(runId);
              // Inject runId into the model-facing arguments so parsedArgs.runId
              // is available on the toolCallState in the GUI. Keep the original
              // command/input untouched for the actual tool execution.
              const toolCallArgs =
                runId && input
                  ? (() => {
                      try {
                        return JSON.stringify({
                          ...JSON.parse(input),
                          __runId: runId,
                        });
                      } catch {
                        return input;
                      }
                    })()
                  : input;
              // Track files the agent deliberately wrote/edited this session so
              // the GUI can list "changes this conversation made" after answering
              // (build artifacts from `execute` are intentionally excluded).
              if (
                name === "fs_write" ||
                // LangGraph dispatches the library-internal name; only the
                // model-facing name is `append_lines` (see ContinueLLMAdapter).
                name === "fs_append" ||
                name === "str_replace" ||
                name === "delete_file"
              ) {
                try {
                  const obj = JSON.parse(input) as {
                    filepath?: unknown;
                    path?: unknown;
                    targetFile?: unknown;
                  };
                  const fp =
                    typeof obj.filepath === "string"
                      ? obj.filepath
                      : typeof obj.path === "string"
                        ? obj.path
                        : typeof obj.targetFile === "string"
                          ? obj.targetFile
                          : undefined;
                  if (fp) {
                    const root =
                      rootOverride ??
                      getWorkspaceLayout(rootOverride).mounts[0]?.realPath ??
                      "";
                    const resolved = path.isAbsolute(fp)
                      ? fp
                      : path.resolve(root, fp);
                    // Per-turn layering: each chat turn gets ONE layer per file.
                    // The first write of a file in this turn captures the
                    // pre-write disk content as the turn's `beforeContent`;
                    // subsequent writes in the SAME turn keep that before and
                    // only refresh `afterContent` (see below). Top-level
                    // `originalContent`/`newContent` stay the session-level
                    // first-before / latest-after for the session diff.
                    const existing = sessionChangedFiles.get(resolved);
                    let originalContent = existing?.originalContent;
                    let turns = existing?.turns;
                    if (!turns) {
                      // Legacy record (no turns): seed one layer from its
                      // session-level snapshot so old sessions stay coherent.
                      turns = existing
                        ? [
                            {
                              turnId: "legacy",
                              beforeContent: existing.originalContent,
                              afterContent: existing.newContent,
                            },
                          ]
                        : [];
                    }
                    const lastTurn = turns[turns.length - 1];
                    if (lastTurn?.turnId === turnId) {
                      // Same turn already has a layer for this file — keep its
                      // `beforeContent`, don't overwrite with mid-turn content.
                    } else {
                      let beforeContent: string | undefined;
                      try {
                        beforeContent = await fs.promises.readFile(
                          resolved,
                          "utf8",
                        );
                      } catch {
                        beforeContent = undefined; // new file
                      }
                      turns.push({ turnId, beforeContent });
                      if (originalContent === undefined && !existing) {
                        originalContent = beforeContent;
                      }
                    }
                    pendingDelete = name === "delete_file";
                    pendingChangedFile = {
                      filepath: resolved,
                      originalContent,
                      newContent: pendingDelete
                        ? undefined
                        : existing?.newContent,
                      turns,
                    };
                    sessionChangedFiles.set(resolved, pendingChangedFile);
                    persistSession(sessionId);
                    console.log(
                      `[DeepAgent] changedFiles ADD | session=${sessionId} | turn=${turnId} | tool=${name} | raw=${fp} | resolved=${resolved} | isNew=${!existing} | turns=${turns.length} | total=${sessionChangedFiles.size}`,
                    );
                  } else {
                    console.log(
                      `[DeepAgent] changedFiles SKIP (no filepath) | session=${sessionId} | tool=${name} | input=${input.slice(0, 200)}`,
                    );
                  }
                } catch {
                  // args not yet parseable — skip this one
                }
              }
              // Native tool_call for user_input / MCP / execute: the GUI renders
              // it via toolCallState keyed by this stable id, so the result
              // updates in place (Kiro's toolCallUpdate semantics) with no
              // markdown-rewrite jitter. The `deepagent-` id prefix prevents
              // Continue's tool loop from running it a second time.
              if (structured && !existingCardId && name !== "user_input") {
                // Kiro: the parent invoke_sub_agent card carries
                // `_meta.kiro.kind = "agent-subtask"` so the GUI route it to
                // SubtaskToolCall. Its children (emitted by subagentProducer)
                // point back at this id via `_meta.kiro.agentSubtaskId`.
                queue.push({
                  kind: "toolCall",
                  toolCall: {
                    id: structuredToolCallId,
                    type: "function",
                    function: { name, arguments: toolCallArgs },
                    ...(name === "invoke_sub_agent"
                      ? { _meta: { kiro: { kind: "agent-subtask" } } }
                      : {}),
                  },
                });
              }
              // invoke_sub_agent: record the correlation and SKIP the output
              // await below. toolProducer must NOT block on the subagent run:
              // runSubagentProducer waits for it, so blocking here meant
              // collect() only started AFTER the whole subagent finished and
              // every child card was streamed post-hoc instead of LIVE (Kiro
              // streams them while the sub-agent runs).
              if (name === "invoke_sub_agent") {
                let subName = "sub-agent";
                try {
                  const obj = JSON.parse(input) as { name?: unknown };
                  if (typeof obj.name === "string") subName = obj.name;
                } catch {
                  /* keep default */
                }
                subagentInvocations.push({
                  modelCallId: String(call.id ?? ""),
                  structuredId: structuredToolCallId,
                  subName,
                });
                // Detached fallback: only used if run.subagents yields no
                // handle for this invocation (delegation failed early).
                const fallback = (async () => {
                  try {
                    return formatToolOutput(await call.output);
                  } catch {
                    return "sub-agent failed";
                  }
                })();
                pendingSubagentResults.push({
                  cardId: structuredToolCallId,
                  fallback,
                  emitted: false,
                });
                toolCount += 1;
                continue;
              }
              let output = "";
              try {
                // The execute tool's result must reach the GUI as a JSON
                // envelope ({ output, exitCode }) so the Run Command card shows
                // the correct green/red status — deepagents' own string output
                // would lose the exit code.
                output =
                  name === "execute_pwsh"
                    ? formatExecuteOutput(await call.output)
                    : formatToolOutput(await call.output);
              } catch (err) {
                output =
                  "error: " +
                  (err instanceof Error ? err.message : String(err));
                console.error(
                  `[DeepAgent] tool ${name} failed | toolCallId=${structuredToolCallId} | output=${output.slice(0, 500)}`,
                );
              } finally {
                // user_input heartbeat is owned by the card emitter + settle
                // hook (it also covers sub-agent user_input, which never
                // passes through this toolProducer).
              }
              // Cache the file's content AFTER the write so the GUI diff has
              // both sides without relying on git (out-of-workspace files).
              // Also refresh the current turn layer's `afterContent`.
              if (pendingChangedFile && !output.startsWith("error:")) {
                if (pendingDelete) {
                  // File is gone: afterContent stays undefined so the GUI can
                  // show a "deleted" badge; beforeContent holds pre-delete text
                  // so revert can restore it.
                  const turns = pendingChangedFile.turns;
                  const last = turns?.[turns.length - 1];
                  if (last && last.turnId === turnId) {
                    last.afterContent = undefined;
                  }
                  sessionChangedFiles.set(
                    pendingChangedFile.filepath,
                    pendingChangedFile,
                  );
                  persistSession(sessionId);
                } else {
                  try {
                    const written = await fs.promises.readFile(
                      pendingChangedFile.filepath,
                      "utf8",
                    );
                    pendingChangedFile.newContent = written;
                    const turns = pendingChangedFile.turns;
                    const last = turns?.[turns.length - 1];
                    if (last && last.turnId === turnId) {
                      last.afterContent = written;
                    }
                    sessionChangedFiles.set(
                      pendingChangedFile.filepath,
                      pendingChangedFile,
                    );
                    persistSession(sessionId);
                  } catch {
                    /* write may have been rejected — keep original-only record */
                  }
                }
              }
              toolCount += 1;
              // (invoke_sub_agent is handled ABOVE this point — toolProducer
              // must never block on the subagent run, see the early continue.)
              if (structured && name === "user_input") {
                // Complete the eager question card with the SAME id it was
                // mounted with, so the GUI flips it to done and shows the
                // answer (it stops rendering the Submit button).
                const cardId = userInputCardIds.shift() ?? structuredToolCallId;
                queue.push({
                  kind: "toolResult",
                  toolCallId: cardId,
                  content: output,
                });
              } else if (structured) {
                // Complete the structured tool call: same toolCallId, so the GUI
                // updates the existing card's status/output in place (Kiro's
                // toolCallUpdate semantics) instead of creating a new card.
                // For execute, attach runId to the envelope so the card can stop
                // subscribing to live progress and show the final result even if
                // a progress chunk was missed.
                let finalContent = output;
                if (runId) {
                  try {
                    const envelope = JSON.parse(output) as Record<
                      string,
                      unknown
                    >;
                    finalContent = JSON.stringify({ ...envelope, runId });
                  } catch {
                    finalContent = JSON.stringify({
                      output,
                      exitCode: null,
                      runId,
                    });
                  }
                }
                queue.push({
                  kind: "toolResult",
                  toolCallId: structuredToolCallId,
                  content: finalContent,
                });
              } else {
                queue.push({
                  kind: "text",
                  text: formatToolBlock(name, input, output),
                });
              }
            } catch {
              // ignore individual tool-event failures
            }
          }
        } catch (e) {
          const err = e instanceof Error ? e : new Error(String(e));
          console.error(
            `[DeepAgent] toolCalls stream failed | ${err.message}`,
            "\nSTACK:",
            err.stack,
          );
        }
      })();

      // Kiro SubtaskToolCall: stream each subagent tool as a FLAT, independent
      // toolCall carrying `_meta.kiro.agentSubtaskId = <outer card id>`. The GUI
      // groups them by that tag (exactly Kiro's `subtaskEntries` model) instead
      // of a JSON envelope. `cause` links the subagent run back to its trigger
      // (langchain/dist/agents/transformers/subagent.js); when deriveCause
      // returns undefined we fall back to the invocation table by name/order.
      const runSubagentProducer = async () => {
        // Resolve the outer parent card id.
        const resolveCardId = (sub: any, index: number): string => {
          const cause = sub.cause?.tool_call_id;
          // 1) Exact match: cause (LLM tool_call_id) === recorded modelCallId.
          if (typeof cause === "string" && cause.length > 0) {
            const byCause = subagentInvocations.find(
              (inv) => inv.modelCallId === cause,
            );
            if (byCause) return byCause.structuredId;
            // cause is a DIFFERENT id namespace than the card's `call.id`
            // (LangChain transformer rewrites it to a UUID). Do NOT build a
            // synthetic id from cause — it can never match a real card. Fall
            // through to the invocation table instead.
          }
          // 2) Positional match: run.subagents iteration order === the order
          // invoke_sub_agent calls were recorded in toolProducer.
          const byIndex = subagentInvocations[index];
          if (byIndex) return byIndex.structuredId;
          // 3) Name match as a last resort (single subagent case).
          const byName = subagentInvocations.find(
            (inv) => inv.subName === sub.name,
          );
          if (byName) return byName.structuredId;
          return `deepagent-invoke_sub_agent-${cause ?? ""}`;
        };

        // Emit one flat toolCall + its result per child tool. `parentCardId` is
        // the tag value the GUI groups on; `depth` bounds nested delegation.
        const collect = async (
          sub: any,
          depth: number,
          parentCardId: string,
        ): Promise<void> => {
          if (!parentCardId) return;
          // From sub start until sub end, every HITL interrupt on the main run
          // belongs to THIS sub-agent (it runs one tool at a time). Set at
          // entry — not per call — so a pause BEFORE the first tool event
          // reaches this iterator (channel buffering during the interrupt) is
          // still attributed to the right owner card. Nested collect restores
          // the previous owner on exit.
          const prevOwner = activeSubagentCardId;
          activeSubagentCardId = parentCardId;
          try {
            await collectInner(sub, depth, parentCardId);
          } finally {
            activeSubagentCardId = prevOwner;
          }
        };

        const collectInner = async (
          sub: any,
          depth: number,
          parentCardId: string,
        ): Promise<void> => {
          if (depth < 3) {
            for await (const call of sub.toolCalls ?? []) {
              if (_signal?.aborted) break;
              const inputText = formatToolInput(await call.input);
              const childName = await resolveToolName(call as any, inputText);
              // user_input cards are emitted eagerly by the card emitter when
              // the tool's func runs (i.e. while `call.output` is awaited
              // below). Its real sub-agent toolCall never reaches the GUI
              // stream in time, so DON'T build a second card here. After the
              // output resolves, reuse the eager card's id for the result so
              // the SAME card closes and shows the answer.
              const isUserInput = childName === "user_input";
              // Kiro alignment: reuse the HITL pre-card when one exists for
              // this tool (same fingerprint) so the pending card and the real
              // result are the SAME card — the tagged emit below carries
              // agentSubtaskId and the GUI merges it in place, nesting the
              // approval-time card under this Sub-agent card.
              const childFp = toolCardFingerprint(childName, inputText);
              const existingChildCardId = toolCardIdsByFingerprint.get(childFp);
              const childId =
                existingChildCardId ??
                `deepagent-sub-${parentCardId}-${call.id ?? uuidv4()}`;
              if (!existingChildCardId) {
                toolCardIdsByFingerprint.set(childFp, childId);
              }
              if (!isUserInput) {
                queue.push({
                  kind: "toolCall",
                  toolCall: {
                    id: childId,
                    type: "function",
                    function: { name: childName, arguments: inputText },
                    _meta: {
                      kiro: {
                        agentSubtaskId: parentCardId,
                        toolId: childName,
                      },
                    },
                  },
                });
              } else {
                // Kiro alignment: a sub-agent's user_input question renders
                // INSIDE its Sub-agent card (SubtaskToolCall), not at the top
                // level. The interactive card is mounted eagerly by the
                // user_input emitter while the tool func runs — its id lands
                // in `userInputCardIds` a moment after this call starts. Wait
                // briefly for it, then re-emit the SAME card with the subtask
                // tag; the GUI folds same-id deepagent toolCalls into the
                // existing state in place (Kiro toolCallUpdate semantics), so
                // the open question jumps into the Sub-agent card while the
                // user is still answering it.
                void (async () => {
                  for (let i = 0; i < 100; i++) {
                    if (_signal?.aborted) return;
                    const eagerId = userInputCardIds[0];
                    if (eagerId) {
                      queue.push({
                        kind: "toolCall",
                        toolCall: {
                          id: eagerId,
                          type: "function",
                          // NOTE: deliberately NO `arguments` here. The eager
                          // card already carries the NORMALIZED multi-question
                          // input; re-sending the RAW model args (this call's
                          // input) would regress the rendered card to a blank
                          // single-question shape. Only the subtask tag matters.
                          function: { name: "user_input" },
                          _meta: {
                            kiro: {
                              agentSubtaskId: parentCardId,
                              toolId: "user_input",
                            },
                          },
                        },
                      });
                      return;
                    }
                    await new Promise((r) => setTimeout(r, 30));
                  }
                })();
              }
              let output = "";
              let status = "finished";
              try {
                output = formatToolOutput(await call.output);
                status = String(await call.status);
              } catch (err) {
                status = "error";
                output =
                  "error: " +
                  (err instanceof Error ? err.message : String(err));
              }
              const resultId = isUserInput
                ? (userInputCardIds.shift() ?? childId)
                : childId;
              queue.push({
                kind: "toolResult",
                toolCallId: resultId,
                content: JSON.stringify({
                  output,
                  status,
                }),
              });
            }
            // Grandchild subagents: their parent card is a nested invoke_sub_agent
            // toolCall emitted below, so grandchildren point at THAT id.
            let nestedIndex = 0;
            for await (const nested of sub.subagents ?? []) {
              const nestedParentId = `deepagent-invoke_sub_agent-nested-${parentCardId}-${nestedIndex++}`;
              // Nested delegation parent card, itself a child of this subtask.
              queue.push({
                kind: "toolCall",
                toolCall: {
                  id: nestedParentId,
                  type: "function",
                  function: {
                    name: "invoke_sub_agent",
                    arguments: formatToolInput({
                      name: nested.name ?? "agent",
                    }),
                  },
                  _meta: {
                    kiro: {
                      kind: "agent-subtask",
                      agentSubtaskId: parentCardId,
                    },
                  },
                },
              });
              await collect(nested, depth + 1, nestedParentId);
              queue.push({
                kind: "toolResult",
                toolCallId: nestedParentId,
                content: `sub-agent: ${nested.name ?? "agent"}`,
              });
            }
          }
          // Final assistant text + reasoning of the subagent → completes the
          // outer card. Kiro's card itself only groups child tools, but we also
          // carry the subagent's own trace in the toolResult so the GUI can
          // show it when the user expands the card.
          let final = "";
          let reasoning = "";
          // Kiro-aligned: when the subagent follows the return protocol, its
          // subagent_response payload IS the final report — prefer it over the
          // trailing assistant text (mirrors Kiro's extractResult).
          let protocolFinal: string | undefined;
          try {
            for await (const msg of sub.messages ?? []) {
              const reasoningJob = (async () => {
                try {
                  for await (const rt of (msg as any).reasoning ?? []) {
                    if (rt) reasoning += rt;
                  }
                } catch {
                  /* subagent reasoning is best-effort */
                }
              })();
              for await (const token of msg.text ?? []) final += token;
              await reasoningJob;
              const calls = (msg as any).toolCalls ?? (msg as any).tool_calls;
              if (Array.isArray(calls)) {
                for (const call of calls) {
                  if (call?.name !== "subagent_response") continue;
                  let args: any = call.args ?? call.input;
                  if (typeof args === "string") {
                    try {
                      args = JSON.parse(args);
                    } catch {
                      args = undefined;
                    }
                  }
                  if (args && typeof args.response === "string") {
                    protocolFinal = args.response;
                  }
                }
              }
            }
          } catch {
            /* subagent text is best-effort */
          }
          if (protocolFinal != null) final = protocolFinal;
          queue.push({
            kind: "toolResult",
            toolCallId: parentCardId,
            content: JSON.stringify({
              __subagentV2: true,
              name: sub.name ?? "",
              reasoning,
              final,
            }),
          });
          const pending = pendingSubagentResults.find(
            (p) => p.cardId === parentCardId,
          );
          if (pending) pending.emitted = true;
        };

        try {
          let subIndex = 0;
          for await (const sub of run.subagents ?? []) {
            if (_signal?.aborted) break;
            await collect(sub, 0, resolveCardId(sub, subIndex++));
          }
        } catch (e) {
          const err = e instanceof Error ? e : new Error(String(e));
          console.error(`[DeepAgent] subagents stream failed | ${err.message}`);
        }
      };

      // textProducer streams tokens live. The parent invoke_sub_agent card is
      // pushed by toolProducer as soon as the call event appears (before the
      // subagent run starts), so runSubagentProducer can run CONCURRENTLY and
      // stream its flat child tool calls LIVE while the sub-agent runs (Kiro
      // behavior). run.subagents is log-backed (StreamChannel): iterating it
      // here still yields every handle, but no later than the run itself.
      await Promise.all([textProducer, toolProducer, runSubagentProducer()]);
      // Emit a fallback result for any invoke_sub_agent card that no subagent
      // handle completed (e.g. the delegation failed before a run was created).
      for (const pr of pendingSubagentResults) {
        if (!pr.emitted) {
          queue.push({
            kind: "toolResult",
            toolCallId: pr.cardId,
            content: await pr.fallback,
          });
          pr.emitted = true;
        }
      }
      const interrupted =
        Boolean(run.interrupted) || (run.interrupts?.length ?? 0) > 0;
      if (!interrupted) {
        await run.output;
      }
      return interrupted;
    };

    // Abort handling for the HITL wait is wired per-request inside
    // requestHitlDecision(payload, _signal): pressing Stop rejects only this
    // turn's pending approval, not approvals belonging to other chat sessions.

    // Run the agent loop in the BACKGROUND: it pumps every run's text/tools into
    // `queue`, pausing on HITL interrupts and resuming on the user's decision.
    // The outer `for await (queue.drain())` streams those pieces to Continue in
    // real time — this is what restores token-by-token streaming (the original
    // Continue behavior) and keeps it live across interrupts/resumes.
    const agentLoop = (async () => {
      try {
        let currentRun = run;
        // Resolved once per turn (workspace may change between turns via the
        // backend factory, but a single turn's interrupts share this layout).
        const workspaceLayout = getWorkspaceLayout(rootOverride);
        while (true) {
          const interrupted = await pump(currentRun);
          if (!interrupted) break;
          // Surface the approval card and wait for the user's decision.
          const payload = currentRun.interrupts[0]?.payload;
          // Model-return boundary: normalize virtual mount paths in `execute`
          // commands into REAL paths HERE — the single middleware point for
          // command path resolution. Every downstream consumer (the approval
          // card the user reviews, execution, logs, previews) then sees the
          // same already-interpreted command, so nothing can skip this step.
          // The backend.execute translation stays as defense-in-depth (it is
          // idempotent on an already-real path).
          if (payload?.actionRequests) {
            for (const a of payload.actionRequests) {
              if (
                a?.name === "execute_pwsh" &&
                typeof a.args?.command === "string"
              ) {
                a.args.command = translateVirtualPathsInCommand(
                  a.args.command,
                  workspaceLayout.mounts,
                  workspaceLayout.singleRoot,
                );
              }
            }
          }
          // Show the tool card(s) BEFORE the approval panel. Kiro keeps the
          // yellow pending card visible while asking for permission.
          emitHitlToolCards(payload, `${sessionId ?? "hitl"}-${Date.now()}`);
          beginHitlHeartbeat("approval");
          // Display-only: attach the REAL absolute path so the approval card
          // shows which file/dir is actually being authorized (a bare "/"
          // tells the user nothing). Keep the original `args.path` untouched —
          // decision handling below records trustedDir in the SAME virtual
          // representation the tools use, so approval memory keeps matching.
          const guiPayload = {
            ...payload,
            actionRequests: (payload?.actionRequests ?? []).map((a: any) => {
              const p =
                a?.args?.file_path ??
                a?.args?.path ??
                a?.args?.targetFile ??
                (Array.isArray(a?.args?.paths) ? a.args.paths[0] : undefined);
              if (typeof p !== "string") return a;
              const real = virtualPathToRealPath(p, rootOverride);
              return real ? { ...a, displayPath: real } : a;
            }),
          };
          let decisions: Awaited<ReturnType<typeof requestHitlDecision>>;
          try {
            decisions = await requestHitlDecision(
              guiPayload,
              _signal,
              sessionId,
            );
          } finally {
            endHitlHeartbeat("approval");
          }
          // Fold the user's decision into this session's permission memory so
          // the interrupt does not re-fire for the same path this chat:
          //  - approve a READ tool → read-only grant for the subtree (writes
          //    under it still re-prompt)
          //  - approve a WRITE-style tool → all-tools grant (the user saw and
          //    approved that exact operation)
          //  - reject → the path is denied (backend hard-blocks, no card)
          let policyPersisted = false;
          decisions.forEach((d, i) => {
            const req = payload?.actionRequests?.[i];
            const name = String(req?.name ?? "");
            // Shell-command approvals carry a commandPattern from the confirm
            // stage (exact / subcommand / command prefix) instead of a path.
            // Remember it in the command allow/deny lists; workspace/user
            // scope also persists to .king/settings.json (Kiro's Apply to).
            const commandPattern =
              typeof d?.commandPattern === "string" ? d.commandPattern : "";
            if (commandPattern) {
              const scope = d?.scope ?? "session";
              if (d?.type === "approve") {
                if (!sessionPolicy.executeAllowlist.includes(commandPattern)) {
                  sessionPolicy.executeAllowlist.push(commandPattern);
                }
                if (scope === "workspace" || scope === "user") {
                  addExecuteRule(scope, "allow", commandPattern);
                }
              } else {
                if (!sessionPolicy.executeDenylist.includes(commandPattern)) {
                  sessionPolicy.executeDenylist.push(commandPattern);
                }
                if (scope === "workspace" || scope === "user") {
                  addExecuteRule(scope, "deny", commandPattern);
                }
              }
              policyPersisted = true;
              return;
            }
            const p = toolArgPaths(req?.args)[0];
            if (!p) return;
            // Kiro's confirm stage sends the chosen path pattern (`**`, parent
            // dir, or exact path) separately from the triggering file path.
            const trustedDir =
              typeof d?.trustedDir === "string" && d.trustedDir
                ? d.trustedDir
                : p;
            const scope = d?.scope ?? "session";
            if (d?.type === "approve") {
              if (scope === "workspace" || scope === "user") {
                addTrustedDir(scope, trustedDir);
                policyPersisted = true;
              } else if (isReadTool(String(req?.name ?? ""))) {
                approveReadPath(approvedReadPaths, trustedDir);
              } else {
                approvePath(approvedPaths, trustedDir);
              }
            } else {
              // "Always deny" confirms on the trusted subtree (path pattern),
              // so block the whole remembered dir — not just the triggering
              // file — matching Kiro's persistent deny semantics.
              deniedPaths.add(normalizePath(trustedDir));
            }
          });
          if (policyPersisted) recomputePolicy();
          // Resume the SAME thread with the user's decision.
          currentRun = await agent.streamEvents(
            new Command({ resume: { decisions } }),
            { version: "v3", configurable: { thread_id: threadId } },
          );
        }
      } finally {
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = undefined;
        }
        // Always close so the outer drain loop terminates, even on error.
        queue.close();
      }
    })();

    try {
      for await (const piece of queue.drain()) {
        if (piece.kind === "heartbeat") {
          yield {
            role: "assistant",
            content: "",
            metadata: { deepAgentHeartbeat: true },
          } as ChatMessage;
        } else if (piece.kind === "thinking") {
          yield { role: "thinking", content: piece.text } as ChatMessage;
        } else if (piece.kind === "toolCall") {
          // Native structured tool call — the GUI renders it via toolCallState
          // keyed by this stable id, so the card never jitters on updates.
          yield {
            role: "assistant",
            content: "",
            toolCalls: [piece.toolCall],
            metadata: { deepAgentToolCall: true },
          } as ChatMessage;
        } else if (piece.kind === "toolResult") {
          // Same toolCallId → GUI updates the existing card in place (done +
          // output), and `deepAgentTool` tells it NOT to re-execute the tool.
          yield {
            role: "tool",
            content: piece.content,
            toolCallId: piece.toolCallId,
            metadata: { deepAgentTool: true },
          } as ChatMessage;
        } else {
          yield { role: "assistant", content: piece.text };
        }
      }
      await agentLoop;
      console.log(
        `[DeepAgent] <<< chat turn done | chars=${answerChars} | tools=${toolCount}`,
      );
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      console.error(
        `[DeepAgent] <<< chat turn interrupted | ${err.message}`,
        "\nSTACK:",
        err.stack,
      );
      queue.close();
      yield {
        role: "assistant",
        content:
          "\n\n[DeepAgent interrupted: " +
          (e instanceof Error ? e.message : String(e)) +
          "]",
      };
    } finally {
      setActiveTurnAbort(undefined);
      setUserInputCardEmitter(null);
      setUserInputSettleHook(null);
    }
  };

  return { streamChat };
}

/**
 * The singleton model wrapper attached by `applyDeepAgentWrap`. `core` holds a
 * single reference to this object, so it cannot be replaced per session.
 * Instead it acts as a router: on each turn it extracts the owning session id
 * from `messageOptions` and delegates to that session's isolated runtime,
 * creating one on first use. Session A and B therefore get independent agents,
 * approval memory and changed-file sets even though they share this wrapper.
 */
export function wrapWithDeepAgent(
  underlying: ILLM,
  rootOverride: string | undefined,
  onInvoke?: () => void,
  getConfig?: () => Promise<ContinueConfig | undefined>,
): ILLM {
  // Clone the model: inherit its prototype (all methods) and copy its own
  // instance fields (title, provider, options, capabilities, ...).
  const wrapper: any = Object.create(Object.getPrototypeOf(underlying));
  Object.assign(wrapper, underlying);
  wrapper.__deepAgent = true;
  wrapper.__original = underlying;

  const runtimes = new Map<string, SessionRuntime>();
  const runtimePromises = new Map<string, Promise<SessionRuntime>>();
  const DEFAULT_SESSION_ID = "__default__";

  wrapper.streamChat = async function* (
    messages: ChatMessage[],
    signal: AbortSignal,
    options: CompletionOptions,
    messageOptions?: any,
  ): AsyncGenerator<ChatMessage> {
    const sessionId: string =
      messageOptions?.sessionId ??
      messageOptions?.chatSessionId ??
      DEFAULT_SESSION_ID;
    let runtime = runtimes.get(sessionId);
    if (!runtime) {
      let pending = runtimePromises.get(sessionId);
      if (!pending) {
        pending = buildSessionRuntime(
          underlying,
          rootOverride,
          sessionId,
          onInvoke,
          getConfig,
        ).then((built) => {
          runtimes.set(sessionId, built);
          runtimePromises.delete(sessionId);
          return built;
        });
        runtimePromises.set(sessionId, pending);
      }
      runtime = await pending;
    }
    yield* runtime.streamChat(messages, signal, options, messageOptions);
  };

  return wrapper as ILLM;
}
