/**
 * GUI-side marker for sessions that are paused waiting for a DeepAgent HITL
 * decision. The stream watchdog must not treat that pause as a dead model
 * stream: the model is not generating, it is waiting for the human.
 *
 * Keyed by session id so a background chat waiting for approval cannot suppress
 * the watchdog in another chat.
 */
const pendingSessions = new Set<string>();

export function markHitlPending(sessionId?: string): void {
  if (sessionId) pendingSessions.add(sessionId);
}

export function clearHitlPending(sessionId?: string): void {
  if (sessionId) pendingSessions.delete(sessionId);
}

export function isHitlPending(sessionId?: string): boolean {
  return Boolean(sessionId && pendingSessions.has(sessionId));
}

/**
 * Approval UI state, lifted OUT of React component state.
 *
 * Kiro keeps the pending action in a global store / extension-side execution
 * log rather than component state. We do the same: navigating to the config
 * page unmounts Chat (and its HITL toolbar), but the approval must survive so
 * the agent is not left parked forever with no way to answer. Components read
 * this via useSyncExternalStore; only an explicit decision (or Cancel) removes
 * an entry.
 */
export interface HitlPendingAction {
  name?: string;
  args?: Record<string, unknown>;
  /** Display-only real absolute path from the extension; never used for trust. */
  displayPath?: string;
}

/** One shell-command approval entry (Kiro's permission-request model). */
export interface HitlCommandRequestItem {
  id: string;
  /** Raw command string shown in the Kiro permission panel. */
  command: string;
  kind: "command" | "background";
}

/** One file-access approval entry (Kiro's generic PermissionRequestCard). */
export interface HitlFileRequestItem {
  id: string;
  /** Kiro display title, e.g. "Read File" / "Write File". */
  title: string;
  scope: "read" | "write";
  /** Original virtual path — used for trustedDir / permission memory. */
  path: string;
  /** Real absolute path — display only. */
  displayPath?: string;
}

export interface HitlApprovalItem {
  id: string;
  label: string;
  filename?: string;
  description?: string;
  onAccept: () => void;
  onReject: () => void;
}

export interface HitlPendingApproval {
  requestId: string;
  sessionId: string | undefined;
  items: HitlApprovalItem[];
  actions: HitlPendingAction[];
  /**
   * Set when every action in this interrupt is a shell command / background
   * process start. Rendered as Kiro's permission request panel (one queue item
   * at a time, Allow / Deny) instead of the generic review card.
   */
  commandItems?: HitlCommandRequestItem[];
  /** Decisions collected while walking the command queue. */
  commandDecisions?: Record<string, HitlCommandDecision>;
  /**
   * Set when every action in this interrupt is a file-access tool. Rendered
   * as Kiro's generic permission panel (Allow / Always allow / Deny / Always
   * deny, queued one at a time; "Always …" opens the confirm stage).
   */
  fileItems?: HitlFileRequestItem[];
  /** Decisions collected while walking the file queue. */
  fileDecisions?: Record<string, HitlFileDecision>;
}

export interface HitlConfirming {
  requestId: string;
  actions: HitlPendingAction[];
  idx: number;
  toolName: string;
  /** Original virtual path — used for trustedDir / permission memory. */
  path: string;
  /** Real absolute path — display only. */
  displayPath?: string;
  /** Kiro confirm-stage effect: Always allow vs Always deny. */
  effect?: "allow" | "deny";
  /** Set when the confirm stage is for a SHELL COMMAND (not a file path). */
  command?: string;
}

let approvals: Record<string, HitlPendingApproval> = {};
let confirming: HitlConfirming | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  listeners.forEach((l) => l());
}

export function subscribeHitlApprovals(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getHitlApprovals(): Record<string, HitlPendingApproval> {
  return approvals;
}

export function getHitlConfirming(): HitlConfirming | null {
  return confirming;
}

export function addHitlApproval(approval: HitlPendingApproval): void {
  approvals = { ...approvals, [approval.requestId]: approval };
  notify();
}

export function removeHitlApproval(requestId: string): void {
  if (!(requestId in approvals)) return;
  const next = { ...approvals };
  delete next[requestId];
  approvals = next;
  notify();
}

export function setHitlConfirming(next: HitlConfirming | null): void {
  confirming = next;
  notify();
}

/**
 * Record one command-queue decision (Allow / Deny / Always …) without
 * responding yet; the hook responds once every queued command has a decision
 * (Kiro shows the shell permission requests one at a time and never
 * auto-rejects the rest).
 */
/** One collected decision for the command queue. "Always …" carries the
 * chosen command pattern + apply-to scope for permission memory. */
export interface HitlCommandDecision {
  type: "approve" | "reject";
  scope?: string;
  /** Concrete allowlist/denylist entry, e.g. `git stash` (label `git stash *`). */
  commandPattern?: string;
}

export function setHitlCommandDecision(
  requestId: string,
  itemId: string,
  decision: HitlCommandDecision,
): HitlPendingApproval | undefined {
  const cur = approvals[requestId];
  if (!cur) return undefined;
  const next: HitlPendingApproval = {
    ...cur,
    commandDecisions: { ...(cur.commandDecisions ?? {}), [itemId]: decision },
  };
  approvals = { ...approvals, [requestId]: next };
  notify();
  return next;
}

/** One collected decision for the file queue (Allow / Deny / Always …). */
export interface HitlFileDecision {
  type: "approve" | "reject";
  scope?: string;
  pathPattern?: string;
  trustedDir?: string;
}

/** Record one file-queue decision without responding yet. */
export function setHitlFileDecision(
  requestId: string,
  itemId: string,
  decision: HitlFileDecision,
): HitlPendingApproval | undefined {
  const cur = approvals[requestId];
  if (!cur) return undefined;
  const next: HitlPendingApproval = {
    ...cur,
    fileDecisions: { ...(cur.fileDecisions ?? {}), [itemId]: decision },
  };
  approvals = { ...approvals, [requestId]: next };
  notify();
  return next;
}
