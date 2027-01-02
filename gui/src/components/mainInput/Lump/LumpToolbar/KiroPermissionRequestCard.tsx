import { useLayoutEffect, useRef, useState } from "react";

export interface KiroCommandEntry {
  id: string;
  command: string;
  kind: "command" | "background";
  decision?: "approve" | "reject";
}

export interface KiroPermissionRequestCardProps {
  entries: KiroCommandEntry[];
  onDecide: (itemId: string, decision: "approve" | "reject") => void;
  /** "Always allow" / "Always deny" → Kiro's confirm stage (command pattern
   * + apply-to). Live capture: shell panels DO show both Always buttons. */
  onAlways?: (entry: KiroCommandEntry, effect: "allow" | "deny") => void;
  /** Bottom-bar Cancel: rejects every queued command (Kiro's Cancel button). */
  onCancel?: () => void;
}

/**
 * Kiro's `ResourcePreview` (kiro-ui-agent-chat): monospace command preview
 * clamped to 2 lines with a More… / Less toggle that only appears when the
 * text actually overflows. DOM / classes / CSS copied from Kiro's bundle so
 * the approval panel matches Kiro's real computed styles.
 */
function ResourcePreview({ resource }: { resource: string }) {
  const [expanded, setExpanded] = useState(false);
  const [clamped, setClamped] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || expanded) return;
    const measure = () => setClamped(el.scrollHeight > el.clientHeight + 1);
    measure();
    // Re-measure when the panel width changes (sidebar drag / window resize).
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [resource, expanded]);

  return (
    <div
      className="permission-request-resource"
      data-expanded={expanded ? "true" : undefined}
      data-clamped={!expanded && clamped ? "true" : undefined}
    >
      <div ref={ref} className="permission-request-resource-text">
        {resource}
      </div>
      {(expanded || clamped) && (
        <button
          type="button"
          className="kiro-button permission-request-resource-toggle"
          data-variant="secondary"
          data-size="small"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? "Less" : "More…"}
        </button>
      )}
    </div>
  );
}

/**
 * Kiro-aligned shell-command permission panel (`PermissionRequestCard` +
 * `PermissionRequest` in kiro-ui-agent-chat):
 *
 *   .agent-interaction-panel
 *     .agent-interaction-panel-header   "Your approval is required to
 *                                        continue: <command>"
 *     .agent-interaction-panel-content
 *       .permission-request-resource    2-line clamped command preview
 *       .permission-request
 *         .permission-request-actions
 *           [Allow (primary)] | [Deny (secondary)]
 *
 * Multiple pending commands are presented one at a time (Kiro's permission
 * queue): Allow / Deny records the decision and advances, and the full
 * decision array is sent once every command has been answered — other queued
 * commands are never auto-rejected.
 */
export function KiroPermissionRequestCard({
  entries,
  onDecide,
  onAlways,
  onCancel,
}: KiroPermissionRequestCardProps) {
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

  const title = entry.command
    ? `Your approval is required to continue: ${entry.command}`
    : "Your approval is required to continue";

  // data-variant="call-to-action" maps Kiro's accent border to focusBorder;
  // the same token drives the tinted header background (hsl(from border / 0.15)).
  return (
    <div
      className="agent-interaction-panel"
      data-variant="call-to-action"
      data-testid="kiro-permission-card"
    >
      <div className="agent-interaction-panel-content-container">
        <div className="agent-interaction-panel-header">
          <span className="agent-interaction-panel-icon" />
          <span className="agent-interaction-panel-title">{title}</span>
        </div>

        <div className="agent-interaction-panel-content">
          {entry.command && <ResourcePreview resource={entry.command} />}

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
                {/* Live capture: shell panels show "Always allow" with an
                    outline/default severity — the purple-bordered variant. */}
                {onAlways && (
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
                {onAlways && (
                  <button
                    type="button"
                    className="kiro-button"
                    data-variant="outline"
                    data-purpose="default"
                    onClick={() => onAlways(entry, "deny")}
                  >
                    Always deny
                  </button>
                )}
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

      {/* Kiro's PermissionRequestCard renders the panel's bottom bar with a
          small negative-outline Cancel button (live: 42x22, font 11px,
          padding 2px 4px, color rgba(255,128,128,.75)). */}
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
              data-testid="kiro-permission-cancel"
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
