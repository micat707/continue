import { SessionChangesSummary } from "../../../pages/gui/SessionChangesSummary";
import { useAppSelector } from "../../../redux/hooks";
import {
  selectApplyStatesForCurrentSession,
  selectConfirmationRequiredApplyStates,
  selectPendingToolCalls,
  selectToolCallsByStatus,
} from "../../../redux/selectors/selectToolCalls";
import { selectActiveSession } from "../../../redux/slices/sessionSlice";

/**
 * Whole-session file-changes summary floating above the composer. Reuses the
 * same card as the inline per-turn `SessionChangesSummary` (categories, badges,
 * diff on click, per-file / all revert-redo), but with `mode="session"` so the
 * diff and revert/redo span every turn of this chat rather than a single turn.
 */
export function SessionChangesBottomBar() {
  const sessionId = useAppSelector((state) => selectActiveSession(state).id);
  const isStreaming = useAppSelector(
    (state) => selectActiveSession(state).isStreaming,
  );
  const busyApply = useAppSelector((state) =>
    selectApplyStatesForCurrentSession(state).some(
      (s) => s.status === "streaming" || s.status === "done",
    ),
  );
  const callingToolCalls = useAppSelector((state) =>
    selectToolCallsByStatus(state, "calling"),
  );
  const generatedToolCalls = useAppSelector((state) =>
    selectToolCallsByStatus(state, "generated"),
  );
  const pendingToolCalls = useAppSelector(selectPendingToolCalls);
  const pendingConfirmations = useAppSelector(
    selectConfirmationRequiredApplyStates,
  );
  const busy =
    isStreaming ||
    busyApply ||
    callingToolCalls.length > 0 ||
    generatedToolCalls.length > 0 ||
    pendingToolCalls.length > 0 ||
    pendingConfirmations.length > 0;

  // Hide while streaming/approving so the card doesn't flicker mid-turn.
  if (busy || !sessionId) return null;

  return (
    <SessionChangesSummary visible sessionKey={sessionId} mode="session" />
  );
}
