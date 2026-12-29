import { useContext, useEffect, useState } from "react";
import { IdeMessengerContext } from "../../../context/IdeMessenger";
import { useAppSelector } from "../../../redux/hooks";
import {
  selectApplyStatesForCurrentSession,
  selectConfirmationRequiredApplyStates,
  selectPendingToolCalls,
  selectToolCallsByStatus,
} from "../../../redux/selectors/selectToolCalls";
import { selectActiveSession } from "../../../redux/slices/sessionSlice";

interface ChangedFile {
  filepath: string;
  originalContent?: string;
  newContent?: string;
}

/**
 * Kiro-style "N file changed | View changes (N) | Revert changes (N) | ×" strip
 * floating directly above the composer whenever the ACTIVE SESSION has made
 * file changes. Unlike the inline per-turn `SessionChangesSummary`, this bar is
 * session-scoped: it reads `getSessionChangedFiles(sessionId)` without turn
 * filtering, so the user always sees the accumulated changes of this chat.
 */
export function SessionChangesBottomBar() {
  const ideMessenger = useContext(IdeMessengerContext);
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

  const [files, setFiles] = useState<ChangedFile[]>([]);
  const [dismissedSession, setDismissedSession] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);

  // The inline summary's revert buttons (all or a single file) modify the same
  // session; re-query so this bar reflects the remaining files accurately.
  useEffect(() => {
    const onReverted = () => setRefreshTick((t) => t + 1);
    window.addEventListener("session-changes-reverted", onReverted);
    return () =>
      window.removeEventListener("session-changes-reverted", onReverted);
  }, []);

  useEffect(() => {
    if (!sessionId || busy) return;
    let cancelled = false;
    ideMessenger
      .request("getSessionChangedFiles", { sessionId })
      .then((result: any) => {
        if (cancelled) return;
        const raw: any[] = Array.isArray(result?.content) ? result.content : [];
        setFiles(
          raw
            .filter((f) => f && typeof f.filepath === "string" && f.filepath)
            .map((f) => ({
              filepath: f.filepath,
              originalContent: f.originalContent,
              newContent: f.newContent,
            })),
        );
      })
      .catch(() => {
        if (!cancelled) setFiles([]);
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, busy, ideMessenger, refreshTick]);

  if (busy || dismissedSession === sessionId || files.length === 0) {
    return null;
  }

  const viewChanges = () => {
    ideMessenger.post("showChanges", {
      title: `Session changes (${files.length})`,
      files,
    });
  };

  const revertChanges = () => {
    void ideMessenger
      .request("revertSessionChanges", { sessionId })
      .then(() => {
        setFiles([]);
        window.dispatchEvent(new Event("session-changes-reverted"));
      })
      .catch(() => {});
  };

  return (
    <div className="agent-interaction-panel-bottom-bar session-changes-bottom-bar">
      <span className="session-changes-bottom-bar__status">
        <span className="session-changes-bottom-bar__dot" aria-hidden />
        <span>
          {files.length} file{files.length === 1 ? "" : "s"} changed
        </span>
      </span>
      <div className="agent-interaction-panel-actions">
        <button
          type="button"
          className="session-changes-bottom-bar__action"
          onClick={viewChanges}
        >
          View changes ({files.length})
        </button>
        <button
          type="button"
          className="session-changes-bottom-bar__action"
          onClick={revertChanges}
        >
          Revert changes ({files.length})
        </button>
        <button
          type="button"
          className="session-changes-bottom-bar__close"
          title="Dismiss"
          aria-label="Dismiss"
          onClick={() => setDismissedSession(sessionId)}
        >
          ×
        </button>
      </div>
    </div>
  );
}
