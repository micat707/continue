import { BaseSessionMetadata } from "core";
import { useEffect, useMemo, useRef } from "react";
import { useAppDispatch, useAppSelector } from "../../redux/hooks";
import {
  activateSession,
  selectActiveSession,
} from "../../redux/slices/sessionSlice";
import { loadSession } from "../../redux/thunks/session";
import { parseDate } from "../History/util";

interface SessionListPanelProps {
  onClose: () => void;
}

interface SessionRow extends BaseSessionMetadata {
  /** True when this session has no on-disk history yet (an open "New Session"). */
  isOpenTabOnly?: boolean;
}

// Kiro shows the session list as a full-height view directly under the session
// header (`.session-manager-content > .session-history`). It lists ALL sessions
// resident in memory — including empty "New Session" tabs that have never been
// saved to disk. Continue's allSessionMetadata only contains saved sessions
// (saveCurrentSession early-returns on empty history), so we merge the currently
// open tabs in to match Kiro's "Active Sessions".
export function SessionListPanel({ onClose }: SessionListPanelProps) {
  const dispatch = useAppDispatch();
  const allSessions = useAppSelector(
    (state) => state.session.allSessionMetadata,
  );
  const tabs = useAppSelector((state) => state.tabs.tabs);
  const sessions = useAppSelector((state) => state.session.sessions);
  const activeSessionId = useAppSelector(
    (state) => selectActiveSession(state).id,
  );
  const panelRef = useRef<HTMLDivElement>(null);

  const rows = useMemo(() => {
    const byId = new Map<string, SessionRow>();

    // Persisted sessions first (authoritative title + dateCreated).
    for (const s of allSessions) {
      byId.set(s.sessionId, { ...s });
    }

    // Overlay open tabs: fill in any session not on disk yet, and upgrade an
    // existing row with a fresher title from the in-memory session slot.
    for (const tab of tabs) {
      if (!tab.sessionId) continue;
      const existing = byId.get(tab.sessionId);
      if (existing) {
        const liveTitle = sessions[tab.sessionId]?.title;
        if (liveTitle && liveTitle !== existing.title) {
          byId.set(tab.sessionId, { ...existing, title: liveTitle });
        }
        continue;
      }
      byId.set(tab.sessionId, {
        sessionId: tab.sessionId,
        title: sessions[tab.sessionId]?.title ?? tab.title,
        dateCreated: new Date(tab.openedAt ?? Date.now()).toISOString(),
        workspaceDirectory: "",
        isOpenTabOnly: true,
      });
    }

    return Array.from(byId.values()).sort(
      (a, b) =>
        parseDate(b.dateCreated).getTime() - parseDate(a.dateCreated).getTime(),
    );
  }, [allSessions, tabs, sessions]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const openSession = (session: SessionRow) => {
    console.log(
      "[GATE] LIST-CLICK session=" +
        session.sessionId.slice(0, 8) +
        " title=" +
        session.title +
        " active=" +
        String(activeSessionId).slice(0, 8) +
        " t=" +
        Math.round(performance.now()),
    );
    onClose();
    if (session.sessionId === activeSessionId) return;
    // Match TabBar.handleTabClick: activate in the same tick (so the tab
    // highlight and history swap are instant) and hydrate fire-and-forget.
    dispatch(activateSession(session.sessionId));
    void dispatch(
      loadSession({
        sessionId: session.sessionId,
        saveCurrentSession: false,
        hydrateOnly: true,
      }),
    );
  };

  return (
    <div className="kiro-session-list-panel" ref={panelRef}>
      <div className="kiro-session-list-section-header">
        <span className="kiro-session-list-section-title">Active Sessions</span>
      </div>
      <div className="kiro-session-list-scroll">
        {rows.length === 0 && (
          <div className="kiro-session-list-empty">No sessions yet</div>
        )}
        {rows.map((session) => (
          <button
            key={session.sessionId}
            type="button"
            className={`kiro-session-list-row${
              session.sessionId === activeSessionId ? "active" : ""
            }`}
            onClick={() => openSession(session)}
          >
            <span className="kiro-session-list-row-title">{session.title}</span>
            <span className="kiro-session-list-row-date">
              {parseDate(session.dateCreated).toLocaleString(undefined, {
                hourCycle: "h23",
              })}
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}
