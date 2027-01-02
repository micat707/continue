import { useContext, useState } from "react";
import { IdeMessengerContext } from "../../context/IdeMessenger";

/**
 * Kiro checkpoint bar, rendered at the top of EVERY user message (Kiro takes
 * a checkpoint automatically each time a prompt is sent — CDP live DOM:
 *
 *   .kiro-checkpoint-bar
 *     .kiro-checkpoint-bar-label  (codicon-location + "Checkpoint", 60% opacity)
 *     .kiro-checkpoint-bar-line   (flex:1, 1px dashed widget border)
 *     .kiro-checkpoint-bar-restore > kiro-button small tertiary "Restore"
 *       title="Revert all code changes from this point forward"
 *
 * Restore reverts every changed-file layer from this user message's turn id
 * onward (turnId = history index of the triggering user message, exactly the
 * backend's turn addressing). Layers stay `undone` so the per-turn Redo still
 * works. After a successful restore the button disables (Kiro dims the bar's
 * own hover-link treatment) and the session-changes cards refresh via the
 * shared `session-changes-reverted` event.
 */
export function CheckpointBar({
  sessionId,
  turnId,
}: {
  sessionId: string;
  turnId: string;
}) {
  const ideMessenger = useContext(IdeMessengerContext);
  const [restored, setRestored] = useState(false);
  const [busy, setBusy] = useState(false);

  async function onRestore() {
    if (restored || busy || !sessionId) return;
    setBusy(true);
    try {
      await ideMessenger.request("revertFromCheckpoint", {
        sessionId,
        fromTurnId: turnId,
      });
      setRestored(true);
      // Shared refresh signal — SessionChangesSummary (turn + session bars)
      // and LumpToolbar's summary both re-fetch changed files on this event.
      window.dispatchEvent(new Event("session-changes-reverted"));
    } catch {
      // Best effort: leave the bar clickable so the user can retry.
    }
    setBusy(false);
  }

  return (
    <div
      className="kiro-checkpoint-bar"
      data-turn-id={turnId}
      data-restored={restored || undefined}
    >
      <div className="kiro-checkpoint-bar-label">
        <i className="kiro-icon codicon codicon-location" aria-hidden="true" />
        <span>Checkpoint</span>
      </div>
      <div className="kiro-checkpoint-bar-line" aria-hidden="true" />
      <div className="kiro-checkpoint-bar-restore">
        <button
          type="button"
          className="kiro-button"
          data-size="small"
          data-variant="tertiary"
          data-purpose="default"
          data-active={restored ? "true" : "false"}
          data-loading={busy ? "true" : "false"}
          disabled={restored}
          title="Revert all code changes from this point forward"
          aria-label="Restore"
          onClick={onRestore}
        >
          Restore
        </button>
      </div>
    </div>
  );
}
