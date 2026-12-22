interface SessionActionsProps {
  onNewSession: () => void;
  onSessionList: () => void;
}

// Kiro-style header actions: a "+" icon button (new session) and a "≡"
// session-list icon button, both using VS Code codicons and the same 20x20
// icon-button geometry as Kiro's `.session-manager-actions`.
export function SessionActions({
  onNewSession,
  onSessionList,
}: SessionActionsProps) {
  return (
    <div className="kiro-session-actions">
      <button
        className="kiro-icon-button"
        onClick={onNewSession}
        title="New session"
        aria-label="New session"
        type="button"
      >
        <i className="kiro-icon codicon codicon-add" />
      </button>
      <button
        className="kiro-icon-button"
        onClick={onSessionList}
        title="Session list"
        aria-label="Session list"
        type="button"
      >
        <i className="kiro-icon codicon codicon-list-unordered" />
      </button>
    </div>
  );
}
