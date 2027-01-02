import { useState } from "react";

export interface KiroToolPermissionEntry {
  id: string;
  /** Kiro display title shown in the header, e.g. "Read File". */
  title: string;
  /** "read" tools get an extra "Always allow" outline option (Kiro live). */
  scope: "read" | "write";
  decision?: "approve" | "reject";
}

export interface KiroToolPermissionCardProps {
  entries: KiroToolPermissionEntry[];
  onDecide: (itemId: string, decision: "approve" | "reject") => void;
  /** "Always allow" / "Always deny" → Kiro's confirm stage (path + apply to). */
  onAlways: (entry: KiroToolPermissionEntry, effect: "allow" | "deny") => void;
  /** Bottom-bar Cancel: rejects every queued request. */
  onCancel?: () => void;
}

/**
 * Kiro's generic PermissionRequestCard options stage, replicated from the
 * live DOM (Read File / Write File approvals):
 *
 *   header  "Your approval is required to continue: <Title>"
 *   actions [Allow (primary)] (+ [Always allow] outline severity=default for
 *            read tools) │ divider │ [Deny (secondary)] [+ [Always deny]
 *            outline]
 *   bottom  Cancel (small negative outline)
 *
 * The path itself is NOT shown in the panel (Kiro shows it on the tool card
 * in the transcript); several queued requests are presented one at a time
 * with the `.permission-request-queue` nav.
 */
export function KiroToolPermissionCard({
  entries,
  onDecide,
  onAlways,
  onCancel,
}: KiroToolPermissionCardProps) {
  const [idx, setIdx] = useState(0);
  const safeIdx = Math.min(idx, Math.max(0, entries.length - 1));
  const entry = entries[safeIdx];
  if (!entry) return null;

  const decide = (decision: "approve" | "reject") => {
    onDecide(entry.id, decision);
    if (entries.length > 1) {
      const nextUndecided = entries.findIndex(
        (e, i) => i > safeIdx && !e.decision,
      );
      if (nextUndecided >= 0) {
        setIdx(nextUndecided);
      } else if (safeIdx < entries.length - 1) {
        setIdx(safeIdx + 1);
      }
    }
  };

  return (
    <div
      className="agent-interaction-panel"
      data-variant="call-to-action"
      data-testid="kiro-tool-permission-card"
    >
      <div className="agent-interaction-panel-content-container">
        <div className="agent-interaction-panel-header">
          <span className="agent-interaction-panel-icon" />
          <span className="agent-interaction-panel-title">
            Your approval is required to continue: {entry.title}
          </span>
        </div>

        <div className="agent-interaction-panel-content">
          <div className="permission-request">
            <div className="permission-request-actions">
              <div className="permission-request-option-group">
                <button
                  type="button"
                  className="kiro-button"
                  data-variant="primary"
                  data-purpose="default"
                  data-testid="kiro-permission-allow"
                  onClick={() => decide("approve")}
                >
                  Allow
                </button>
                {entry.scope === "read" && (
                  <button
                    type="button"
                    className="kiro-button"
                    data-variant="outline"
                    data-severity="default"
                    data-purpose="default"
                    onClick={() => onAlways(entry, "allow")}
                  >
                    Always allow
                  </button>
                )}
              </div>
              <span
                className="permission-request-option-divider"
                aria-hidden="true"
              />
              <div className="permission-request-option-group">
                <button
                  type="button"
                  className="kiro-button"
                  data-variant="secondary"
                  data-purpose="default"
                  data-testid="kiro-permission-deny"
                  onClick={() => decide("reject")}
                >
                  Deny
                </button>
                <button
                  type="button"
                  className="kiro-button"
                  data-variant="outline"
                  data-purpose="default"
                  onClick={() => onAlways(entry, "deny")}
                >
                  Always deny
                </button>
              </div>
              {entries.length > 1 && (
                <div
                  className="permission-request-queue"
                  role="group"
                  aria-label="Waiting steps"
                >
                  <button
                    type="button"
                    className="kiro-button kiro-icon-button"
                    data-variant="tertiary"
                    data-size="small"
                    aria-label="Previous waiting step"
                    disabled={safeIdx === 0}
                    onClick={() => setIdx(Math.max(0, safeIdx - 1))}
                  >
                    <i
                      className="kiro-icon codicon codicon-arrow-left"
                      data-size="small"
                    />
                  </button>
                  <span
                    className="permission-request-queue-count"
                    aria-live="polite"
                  >
                    {safeIdx + 1} of {entries.length}
                  </span>
                  <button
                    type="button"
                    className="kiro-button kiro-icon-button"
                    data-variant="tertiary"
                    data-size="small"
                    aria-label="Next waiting step"
                    disabled={safeIdx === entries.length - 1}
                    onClick={() =>
                      setIdx(Math.min(entries.length - 1, safeIdx + 1))
                    }
                  >
                    <i
                      className="kiro-icon codicon codicon-arrow-right"
                      data-size="small"
                    />
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {onCancel && (
        <div className="agent-interaction-panel-bottom-bar">
          <div />
          <div className="agent-interaction-panel-actions">
            <button
              type="button"
              className="kiro-button"
              data-severity="negative"
              data-size="small"
              data-variant="outline"
              data-purpose="default"
              onClick={onCancel}
            >
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
