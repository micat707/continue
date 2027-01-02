import { selectActiveSession } from "../../../../redux/slices/sessionSlice";
import { useContext, useRef, useSyncExternalStore } from "react";
import { IdeMessengerContext } from "../../../../context/IdeMessenger";
import { useWebviewListener } from "../../../../hooks/useWebviewListener";
import { useAppSelector } from "../../../../redux/hooks";
import {
  addHitlApproval,
  clearHitlPending,
  getHitlApprovals,
  getHitlConfirming,
  markHitlPending,
  removeHitlApproval,
  setHitlCommandDecision,
  setHitlConfirming,
  setHitlFileDecision,
  subscribeHitlApprovals,
  type HitlCommandRequestItem,
  type HitlFileRequestItem,
  type HitlPendingAction,
} from "../../../../util/hitlPendingStore";
import type { ReviewChangeItem } from "./ReviewChangesCard";
import {
  toKiroTitle,
  type PathPattern,
  type PermissionChoice,
  type PermissionScope,
  type PermissionScopeRequest,
} from "./PermissionScopeDialog";

export interface HitlDecision {
  id: string;
  type: "approve" | "reject";
  /** Kiro-style "Apply to" selection for path approvals. */
  scope?: PermissionScope;
  /** Kiro-style path pattern: exact path / parent directory / all. */
  pathPattern?: PathPattern;
  /** Directory (or `**`) that the backend should remember as trusted. */
  trustedDir?: string;
  /** Command mode: concrete allowlist/denylist entry (e.g. `git stash`). */
  commandPattern?: string;
}

type PendingAction = HitlPendingAction;

/** Command approvals: foreground shell run or background process start. */
function commandKindOf(a: PendingAction): "command" | "background" | null {
  if (
    a.name === "execute" ||
    a.name === "execute_pwsh" ||
    a.name === "execute_bash"
  ) {
    return "command";
  }
  if (
    (a.name === "control_process" || a.name === "control_pwsh_process") &&
    a.args?.action === "start"
  ) {
    return "background";
  }
  return null;
}

type PendingConfirmation = {
  requestId: string;
  actions: PendingAction[];
  idx: number;
  toolName: string;
  path: string;
  displayPath?: string;
};

/**
 * Present the pending tool call as a FILE-ACCESS permission request, not a
 * command approval: the label is what the user is granting (read / write /
 * delete on a path), and the scope note tells them what approving remembers
 * (see the read-only grant logic in DeepAgentLLM's effectiveAction).
 */
function describePermission(
  name: string,
): { verb: string; scope: "read" | "write" } | null {
  switch (name) {
    case "read_file":
    case "read_files":
      return { verb: "读取文件", scope: "read" };
    case "list_directory":
    case "ls":
      return { verb: "读取目录", scope: "read" };
    case "file_search":
    case "grep_search":
    case "glob":
    case "grep":
      return { verb: "搜索（只读）", scope: "read" };
    case "fs_write":
    case "write_file":
      return { verb: "写入文件", scope: "write" };
    case "fs_append":
      return { verb: "追加文件", scope: "write" };
    case "str_replace":
    case "edit_file":
      return { verb: "编辑文件", scope: "write" };
    case "delete_file":
    case "delete":
      return { verb: "删除", scope: "write" };
    default:
      return null;
  }
}

/**
 * Watch for a DeepAgent human-in-the-loop interrupt (`deepAgentInterrupt` from
 * the IDE) and expose the pending approval items plus the decision callbacks.
 * The IDE pauses the agent until `deepAgentInterruptResponse` arrives.
 *
 * Designed to be mounted once (in LumpToolbar); it returns `active` so the
 * caller can render the ReviewChangesCard inside the Lump toolbar ladder.
 */
export function useDeepAgentHitl() {
  const ideMessenger = useContext(IdeMessengerContext);
  const currentSessionId = useAppSelector(
    (state) => selectActiveSession(state).id,
  );
  // useWebviewListener registers its handler once; read the live session id
  // through a ref so the approval is stamped with the session that is actually
  // displayed when the interrupt message arrives.
  const currentSessionIdRef = useRef(currentSessionId);
  currentSessionIdRef.current = currentSessionId;

  // Approval state lives in a module-level store (Kiro-style), not React state:
  // opening Settings navigates away and unmounts this hook, but the pending
  // approval — and the extension-side agent waiting on it — must survive.
  const pending = useSyncExternalStore(
    subscribeHitlApprovals,
    getHitlApprovals,
    getHitlApprovals,
  );
  const confirming = useSyncExternalStore(
    subscribeHitlApprovals,
    getHitlConfirming,
    getHitlConfirming,
  );

  useWebviewListener("deepAgentInterrupt", async (payload: any) => {
    const req = payload?.request;
    const requestId = payload?.requestId as string | undefined;
    if (!requestId) {
      console.warn("[DeepAgentHitl] interrupt without requestId, ignoring");
      return;
    }
    const actions = (req?.actionRequests ?? []) as PendingAction[];
    // Prefer the session id stamped at the source (DeepAgentLLM) and carried by
    // the protocol. Only fall back to the currently displayed session when an
    // older IDE build omits it — reading `currentSessionIdRef` here was the
    // root cause of approval cards appearing in the wrong chat: the interrupt
    // can arrive after the user has already switched tabs.
    const ownerSessionId: string | undefined =
      payload?.sessionId ?? currentSessionIdRef.current;
    // Tell the stream watchdog that this session is waiting on a human, not
    // on model output; otherwise it aborts after 3 minutes of silence.
    markHitlPending(ownerSessionId);

    const items = actions.map((a, i): ReviewChangeItem => {
      // Command approval: the human must see the FULL command before
      // deciding. It is shown in the description (the filename chip is
      // path-specific and would mangle the command). Approving grants this
      // one run only — there is no session memory for commands.
      if (
        a.name === "execute" ||
        a.name === "execute_pwsh" ||
        a.name === "execute_bash"
      ) {
        const command =
          typeof a.args?.command === "string" ? a.args.command : "";
        return {
          id: String(i),
          label: "执行命令",
          filename: undefined,
          description: command
            ? `将在 shell 中执行：${command}　（批准仅对本次命令生效）`
            : "批准后执行该命令（批准仅对本次命令生效）",
          onAccept: () => decide(requestId, actions, i, "approve"),
          onReject: () => decide(requestId, actions, i, "reject"),
        };
      }
      // Background-process start launches an arbitrary shell command too —
      // same risk profile as `execute`, so the human must also see the FULL
      // command.
      if (
        (a.name === "control_process" || a.name === "control_pwsh_process") &&
        a.args?.action === "start"
      ) {
        const command =
          typeof a.args?.command === "string" ? a.args.command : "";
        return {
          id: String(i),
          label: "启动后台进程",
          filename: undefined,
          description: command
            ? `将在后台 shell 中启动：${command}　（批准仅对本次命令生效）`
            : "批准后在后台启动该进程（批准仅对本次命令生效）",
          onAccept: () => decide(requestId, actions, i, "approve"),
          onReject: () => decide(requestId, actions, i, "reject"),
        };
      }
      const p =
        a.args?.file_path ??
        a.args?.path ??
        a.args?.targetFile ??
        (Array.isArray(a.args?.paths) ? a.args.paths[0] : undefined);
      const perm = describePermission(String(a.name ?? ""));
      const label = perm?.verb ?? a.name ?? "tool";
      const displayP = a.displayPath ?? p;
      return {
        id: String(i),
        label,
        filename: typeof displayP === "string" ? displayP : undefined,
        description: perm
          ? perm.scope === "read"
            ? "批准后将选择授权目录及生效范围；读取授权不会自动放开写入"
            : "批准后将选择授权目录及生效范围"
          : undefined,
        onAccept: () => {
          if (perm && typeof p === "string") {
            setHitlConfirming({
              requestId,
              actions,
              idx: i,
              toolName: String(a.name ?? ""),
              path: p,
              displayPath: typeof displayP === "string" ? displayP : undefined,
            });
            return;
          }
          decide(requestId, actions, i, "approve");
        },
        onReject: () => decide(requestId, actions, i, "reject"),
      };
    });

    // Kiro permission-request mode: when the whole interrupt is shell commands
    // (foreground execute / background start) the panel presents them one at
    // a time with Allow / Deny (title = "Your approval is required to
    // continue: <command>", command preview, no bulk reject of the others).
    const commandKinds = actions.map(commandKindOf);
    const commandOnly =
      actions.length > 0 && commandKinds.every((k) => k !== null);
    const commandItems: HitlCommandRequestItem[] | undefined = commandOnly
      ? actions.map((a, i) => ({
          id: String(i),
          command: typeof a.args?.command === "string" ? a.args.command : "",
          kind: commandKinds[i] as "command" | "background",
        }))
      : undefined;

    // Kiro generic permission panel: when the whole interrupt is file-access
    // tools, show the options stage (Allow / Always allow / Deny / Always
    // deny, queued one at a time); "Always …" opens the confirm stage. The
    // panel itself does NOT show the path — it stays on the tool card in the
    // transcript, exactly like Kiro.
    const filePerms = actions.map((a) => {
      const perm = describePermission(String(a.name ?? ""));
      const p =
        a.args?.file_path ??
        a.args?.path ??
        a.args?.targetFile ??
        (Array.isArray(a.args?.paths) ? a.args.paths[0] : undefined);
      if (!perm || typeof p !== "string") return null;
      const displayP = a.displayPath ?? p;
      return {
        title: toKiroTitle(String(a.name ?? "")),
        scope: perm.scope,
        path: p,
        displayPath: typeof displayP === "string" ? displayP : undefined,
      };
    });
    const fileOnly = actions.length > 0 && filePerms.every((f) => f !== null);
    const fileItems: HitlFileRequestItem[] | undefined = fileOnly
      ? filePerms.map((f, i) => ({
          id: String(i),
          ...(f as NonNullable<typeof f>),
        }))
      : undefined;

    addHitlApproval({
      requestId,
      sessionId: ownerSessionId,
      items,
      actions,
      ...(commandItems ? { commandItems } : {}),
      ...(fileItems ? { fileItems } : {}),
    });

    setHitlConfirming(null);
  });

  const send = (requestId: string, decisions: HitlDecision[]) => {
    // Echo the owning session so the IDE resolves this specific session's
    // pending request (defensive — requestId is already unique, but the id
    // makes the routing explicit and audit-able).
    const owner = pending[requestId]?.sessionId;
    clearHitlPending(owner);
    void ideMessenger.post("deepAgentInterruptResponse", {
      requestId,
      sessionId: owner,
      decisions,
    });
    removeHitlApproval(requestId);
    setHitlConfirming(null);
  };

  // Decisions must be a full parallel array to the interrupt's actionRequests
  // (LangGraph validates the length), so build from this request's actions.
  const decide = (
    requestId: string,
    actions: PendingAction[],
    idx: number,
    type: "approve" | "reject",
  ) => {
    send(
      requestId,
      actions.map((_, i) => ({
        id: String(i),
        type: i === idx ? type : "reject",
      })),
    );
  };

  const confirmPermission = (choice: PermissionChoice) => {
    if (!confirming) return;
    const { requestId, actions, idx, effect, command } = confirming;
    send(
      requestId,
      actions.map((_, i) =>
        i === idx
          ? command
            ? // Command confirm stage: the chosen pattern (exact/subcommand/
              // command prefix) + apply-to scope drive the backend's command
              // allow/deny memory. Commands have no path-based trustedDir.
              {
                id: String(i),
                type: (effect === "deny" ? "reject" : "approve") as
                  | "approve"
                  | "reject",
                scope: choice.scope,
                commandPattern: choice.commandPattern,
              }
            : {
                id: String(i),
                type: (effect === "deny" ? "reject" : "approve") as
                  | "approve"
                  | "reject",
                scope: choice.scope,
                pathPattern: choice.pattern,
                trustedDir: choice.trustedDir,
              }
          : { id: String(i), type: "reject" as const },
      ),
    );
  };

  const bulk = (
    requestId: string,
    actions: PendingAction[],
    type: "approve" | "reject",
  ) => {
    send(
      requestId,
      actions.map((_, i) => ({ id: String(i), type })),
    );
  };

  // Kiro-style command queue: remember each Allow / Deny / Always decision,
  // advance to the next undecided command, and only respond once every queued
  // command is decided (the backend requires a full parallel decisions array).
  const decideCommand = (
    requestId: string,
    itemId: string,
    decision: "approve" | "reject",
  ) => {
    const updated = setHitlCommandDecision(requestId, itemId, {
      type: decision,
    });
    if (!updated) return;
    const commandItems = updated.commandItems ?? [];
    const decisions = updated.commandDecisions ?? {};
    const allDecided = commandItems.every((it) => decisions[it.id]);
    if (!allDecided) return;
    send(
      requestId,
      updated.actions.map((_, i) => ({
        id: String(i),
        type: decisions[String(i)]?.type ?? ("reject" as const),
        scope: decisions[String(i)]?.scope,
        commandPattern: decisions[String(i)]?.commandPattern,
      })),
    );
  };

  // "Always allow" / "Always deny" on a queued command opens the command
  // confirm stage (command pattern + apply-to) for that entry.
  const openCommandAlways = (
    requestId: string,
    itemId: string,
    effect: "allow" | "deny",
  ) => {
    const cur = getHitlApprovals()[requestId];
    const entry = cur?.commandItems?.find((c) => c.id === itemId);
    if (!cur || !entry) return;
    const idx = Number(itemId);
    setHitlConfirming({
      requestId,
      actions: cur.actions,
      idx,
      toolName: String(cur.actions[idx]?.name ?? ""),
      path: "",
      command: entry.command,
      effect,
    });
  };

  // Kiro-style file queue: same semantics as the command queue, plus the
  // "Always allow / Always deny" confirm stage (path pattern + apply-to).
  const decideFile = (
    requestId: string,
    itemId: string,
    decision: {
      type: "approve" | "reject";
      scope?: string;
      pathPattern?: string;
      trustedDir?: string;
    },
  ) => {
    const updated = setHitlFileDecision(requestId, itemId, decision);
    if (!updated) return;
    const fileItems = updated.fileItems ?? [];
    const decisions = updated.fileDecisions ?? {};
    const allDecided = fileItems.every((it) => decisions[it.id]);
    if (!allDecided) return;
    send(
      requestId,
      updated.actions.map((_, i) => ({
        id: String(i),
        type: decisions[String(i)]?.type ?? "reject",
        scope: decisions[String(i)]?.scope,
        pathPattern: decisions[String(i)]?.pathPattern,
        trustedDir: decisions[String(i)]?.trustedDir,
      })),
    );
  };

  const openAlways = (
    requestId: string,
    itemId: string,
    effect: "allow" | "deny",
  ) => {
    const cur = getHitlApprovals()[requestId];
    const entry = cur?.fileItems?.find((f) => f.id === itemId);
    if (!cur || !entry) return;
    const idx = Number(itemId);
    setHitlConfirming({
      requestId,
      actions: cur.actions,
      idx,
      toolName: String(cur.actions[idx]?.name ?? ""),
      path: entry.path,
      displayPath: entry.displayPath,
      effect,
    });
  };

  // Only render the approval that belongs to the currently displayed session.
  // When the user switches chat sessions, the other session's card disappears
  // here while its agent stays paused until that session's decision arrives.
  const mine = Object.values(pending).filter(
    (p) => p.sessionId === currentSessionId,
  );
  const activeApproval = mine[mine.length - 1];

  const scopeRequest: PermissionScopeRequest | undefined =
    confirming && pending[confirming.requestId]?.sessionId === currentSessionId
      ? {
          toolName: confirming.toolName,
          path: confirming.path,
          displayPath: confirming.displayPath,
          effect: confirming.effect,
          command: confirming.command,
          onConfirm: confirmPermission,
          onCancel: () => setHitlConfirming(null),
          onCancelAll: confirming
            ? () => bulk(confirming.requestId, confirming.actions, "reject")
            : undefined,
        }
      : undefined;

  // Kiro permission-request presentation for shell commands: entries + live
  // decisions, one queue item shown at a time by the card.
  const commandApproval = activeApproval?.commandItems?.length
    ? {
        requestId: activeApproval.requestId,
        entries: activeApproval.commandItems.map((it) => ({
          ...it,
          decision: activeApproval.commandDecisions?.[it.id],
        })),
        onDecide: (itemId: string, decision: "approve" | "reject") =>
          decideCommand(activeApproval.requestId, itemId, decision),
        onAlways: (entry: { id: string }, effect: "allow" | "deny") =>
          openCommandAlways(activeApproval.requestId, entry.id, effect),
        onCancel: () =>
          bulk(activeApproval.requestId, activeApproval.actions, "reject"),
      }
    : undefined;

  // Kiro generic permission panel for file tools: options-stage entries (Allow
  // / Always allow / Deny / Always deny) with live queue decisions.
  const fileApproval = activeApproval?.fileItems?.length
    ? {
        requestId: activeApproval.requestId,
        entries: activeApproval.fileItems.map((it) => ({
          id: it.id,
          title: it.title,
          scope: it.scope,
          decision: activeApproval.fileDecisions?.[it.id]?.type as
            | "approve"
            | "reject"
            | undefined,
        })),
        onDecide: (itemId: string, decision: "approve" | "reject") =>
          decideFile(activeApproval.requestId, itemId, { type: decision }),
        onAlways: (entry: { id: string }, effect: "allow" | "deny") =>
          openAlways(activeApproval.requestId, entry.id, effect),
        onCancel: () =>
          bulk(activeApproval.requestId, activeApproval.actions, "reject"),
      }
    : undefined;

  return {
    active: Boolean(activeApproval),
    items: activeApproval?.items ?? [],
    commandRequest: commandApproval,
    fileRequest: fileApproval,
    bulkApprove: () =>
      activeApproval &&
      bulk(activeApproval.requestId, activeApproval.actions, "approve"),
    bulkReject: () =>
      activeApproval &&
      bulk(activeApproval.requestId, activeApproval.actions, "reject"),
    scopeRequest,
  };
}
