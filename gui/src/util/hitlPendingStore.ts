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
