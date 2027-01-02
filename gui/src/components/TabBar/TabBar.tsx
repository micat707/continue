import {
  activateSession,
  selectActiveSession,
} from "../../redux/slices/sessionSlice";
import { XMarkIcon } from "@heroicons/react/24/outline";
import { SessionActions } from "./NewSessionButton.js";
import React, {
  startTransition,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { useDispatch, useSelector } from "react-redux";
import styled from "styled-components";
import { Session } from "core";
import { renderChatMessage } from "core/util/messageContent";
import { defaultBorderRadius } from "..";
import { tabPerf, tabPerfStart } from "../../util/tabPerf";
import { IdeMessengerContext } from "../../context/IdeMessenger";
import { newSession } from "../../redux/slices/sessionSlice";
import {
  addTab,
  handleSessionChange,
  removeTab,
  setActiveTab,
  setTabs,
  updateTab,
  Tab as TabType,
} from "../../redux/slices/tabsSlice";
import { AppDispatch, RootState } from "../../redux/store";
import {
  getSession,
  loadSession,
  saveCurrentSession,
  updateSession,
} from "../../redux/thunks/session";
import { varWithFallback } from "../../styles/theme";

// Haven't set up theme colors for tabs yet
// Will keep it simple and choose from existing ones. Comments show vars we could use
const tabBorderVar = varWithFallback("border"); // --vscode-tab-border
const tabBackgroundVar = varWithFallback("background"); // --vscode-tab-inactiveBackground
const tabForegroundVar = varWithFallback("foreground"); // --vscode-tab-inactiveForeground
const tabHoverBackgroundVar = varWithFallback("list-hover"); // --vscode-tab-hoverBackground
const tabHoverForegroundVar = varWithFallback("foreground"); // --vscode-tab-hoverForeground
const tabSelectedBackgroundVar = varWithFallback("background"); // --vscode-tab-activeBackground
const tabSelectedForegroundVar = varWithFallback("foreground"); // --vscode-tab-activeForeground
const tabAccentVar = varWithFallback("accent"); // --vscode-tab-activeBorderTop
// Kiro's `.tab-bar-item` separator between sessions:
//   border-right: 1px solid var(--vscode-tab-border, transparent)
// `varWithFallback("border")` resolves to sideBar/panel border (transparent in
// most themes), so the separator needs the tab border token explicitly.
const tabSeparatorVar = "var(--vscode-tab-border, transparent)";

const TabBarContainer = styled.div`
  display: flex;
  flex-wrap: wrap;
  flex-shrink: 0;
  flex-grow: 0;
  background-color: ${tabBackgroundVar};
  border-bottom: none;
  position: relative;
  margin-top: 2px;
  max-height: 100px;
  overflow: auto;

  /* Hide scrollbar but keep functionality */
  scrollbar-width: none;
  &::-webkit-scrollbar {
    display: none;
  }
`;

const Tab = styled.div<{ isActive: boolean }>`
  display: flex;
  align-items: center;
  box-sizing: border-box;
  padding: 0 5px 0 12px;
  flex-grow: 1;
  width: 100px;
  max-width: 150px;
  height: 25px;
  background-color: ${(props) =>
    props.isActive ? tabSelectedBackgroundVar : tabBackgroundVar};
  color: ${(props) =>
    props.isActive ? tabSelectedForegroundVar : tabForegroundVar};
  cursor: pointer;
  /*
   * Kiro's tab-bar-item only carries a right border, which is the 1px
   * separator drawn between two sessions. The active tab additionally paints a
   * 1px accent line along its top edge (Kiro does this with an ::after rule).
   */
  border: none;
  border-right: 1px solid ${tabSeparatorVar};
  user-select: none;
  position: relative;
  transition: background-color 0.2s;
  border-top: ${(props) =>
    props.isActive ? `1px solid ${tabAccentVar}` : "none"};

  &:hover {
    background-color: ${(props) =>
      props.isActive ? tabSelectedBackgroundVar : tabHoverBackgroundVar};
    color: ${(props) =>
      props.isActive ? tabSelectedForegroundVar : tabHoverForegroundVar};
  }
`;

const TabTitle = styled.span`
  flex: 1;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: 13px;
`;

const CloseButton = styled.button<{ isActive?: boolean }>`
  display: flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  margin-left: 4px;
  border: none;
  background: transparent;
  color: inherit;
  cursor: pointer;
  border-radius: ${defaultBorderRadius};
  padding: 2px;

  /* Kiro's .tab-bar-item-close: always occupies its 20px slot; visible only
   * on the active tab (opacity 1) or on hover of any tab. */
  visibility: visible;
  opacity: ${(props) => (props.isActive ? 1 : 0)};

  &:hover {
    opacity: 1;
    background-color: ${tabHoverBackgroundVar};
  }

  ${Tab}:hover & {
    opacity: 1;
  }

  &[disabled] {
    display: none !important;
  }
`;

const TabBarSpace = styled.div`
  flex: 1;
  display: flex;
  border-bottom: 1px solid ${tabBorderVar};
  background-color: ${tabBackgroundVar};
`;

// ---- Kiro-style tab context menu ----
const ContextMenu = styled.div`
  position: fixed;
  z-index: 1000;
  min-width: 190px;
  padding: 4px;
  display: flex;
  flex-direction: column;
  background: var(--vscode-menu-background, #28242e);
  border: 1px solid
    var(--vscode-menu-separatorBackground, rgba(255, 255, 255, 0.2));
  border-radius: 6px;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.45);
  font-size: 12px;
`;

const MenuItem = styled.div<{ disabled?: boolean }>`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 5px 10px;
  border-radius: 4px;
  white-space: nowrap;
  color: var(--vscode-menu-foreground, #f0f0f0);
  cursor: ${(props) => (props.disabled ? "default" : "pointer")};
  opacity: ${(props) => (props.disabled ? 0.45 : 1)};

  &:hover {
    background: ${(props) =>
      props.disabled
        ? "transparent"
        : "var(--vscode-menu-selectionBackground, #352f3d)"};
  }

  .menu-shortcut {
    color: var(--vscode-descriptionForeground, rgba(255, 255, 255, 0.6));
    margin-left: auto;
    padding-left: 16px;
  }
`;

const MenuDivider = styled.div`
  height: 1px;
  margin: 4px 6px;
  background: var(--vscode-menu-separatorBackground, rgba(255, 255, 255, 0.2));
`;

const RenameInput = styled.input`
  flex: 1;
  min-width: 0;
  height: 18px;
  padding: 0 4px;
  font-size: 12px;
  color: var(--vscode-input-foreground, #fff);
  background: var(--vscode-input-background, #211d25);
  border: 1px solid var(--vscode-focusBorder, #9e61ff);
  border-radius: 3px;
  outline: none;
`;

interface TabBarProps {
  onSessionList?: () => void;
}

export const TabBar = React.forwardRef<HTMLDivElement, TabBarProps>(
  ({ onSessionList }, ref) => {
    const dispatch = useDispatch<AppDispatch>();
    const ideMessenger = useContext(IdeMessengerContext);
    const currentSessionId = useSelector(
      (state: RootState) => selectActiveSession(state).id,
    );
    const currentSessionTitle = useSelector(
      (state: RootState) => selectActiveSession(state).title,
    );
    const hasHistory = useSelector(
      (state: RootState) => selectActiveSession(state).history.length > 0,
    );
    const tabs = useSelector((state: RootState) => state.tabs.tabs);
    const loadingSessionId = useSelector(
      (state: RootState) => state.session.loadingSessionId,
    );

    // Right-click context menu state
    const [menu, setMenu] = useState<{
      x: number;
      y: number;
      tabId: string;
    } | null>(null);
    const [renamingTabId, setRenamingTabId] = useState<string | null>(null);
    const [renameValue, setRenameValue] = useState("");
    const menuRef = useRef<HTMLDivElement>(null);
    const scrollRef = useRef<HTMLDivElement>(null);
    const trackRef = useRef<HTMLDivElement>(null);
    const thumbRef = useRef<HTMLDivElement>(null);
    const prevTabCountRef = useRef(tabs.length);

    // ---- Kiro's `useTabBarScrollbar` (verbatim behaviour) ----
    // 1) When a tab is OPENED (count increases), scroll the strip all the way to
    //    the right so the newest/active tab is fully visible. Switching tabs or
    //    CLOSING a tab (count unchanged/decreases) never scrolls — the browser
    //    clamps scrollLeft to the shrinking max on its own.
    // 2) A custom thin scrollbar: track spans the strip width, thumb width =
    //    clientWidth/scrollWidth ratio, thumb x = scrollLeft/maxScroll ratio.
    //    Wheel on the strip scrolls horizontally; thumb is draggable; clicking
    //    the track jumps. ResizeObserver keeps it in sync.
    useEffect(() => {
      const el = scrollRef.current;
      const track = trackRef.current;
      const thumb = thumbRef.current;
      if (!el || !track || !thumb) return;

      const prev = prevTabCountRef.current;
      if (tabs.length > prev) {
        requestAnimationFrame(() => {
          el.scrollLeft = el.scrollWidth;
        });
      }
      prevTabCountRef.current = tabs.length;

      const dragging = { active: false, startX: 0, startScroll: 0 };
      let thumbRaf = 0;

      const updateThumb = () => {
        const { scrollWidth, clientWidth, scrollLeft } = el;
        // Use visibility (not display) so toggling never changes layout and
        // cannot re-trigger the ResizeObserver -> "loop completed" warning.
        if (scrollWidth <= clientWidth) {
          track.style.visibility = "hidden";
          return;
        }
        track.style.visibility = "visible";
        const thumbWidth = Math.max(
          20,
          (clientWidth / scrollWidth) * clientWidth,
        );
        const maxScroll = scrollWidth - clientWidth;
        const travel = clientWidth - thumbWidth;
        thumb.style.width = `${thumbWidth}px`;
        thumb.style.transform = `translateX(${maxScroll > 0 ? (scrollLeft / maxScroll) * travel : 0}px)`;
      };
      // Always defer style writes to rAF. A ResizeObserver callback that writes
      // styles synchronously makes Chrome log "ResizeObserver loop completed
      // with undelivered notifications".
      const scheduleUpdateThumb = () => {
        cancelAnimationFrame(thumbRaf);
        thumbRaf = requestAnimationFrame(updateThumb);
      };
      const onScroll = scheduleUpdateThumb;
      const onWheel = (e: WheelEvent) => {
        if (el.scrollWidth <= el.clientWidth) return;
        const delta = e.deltaX !== 0 ? e.deltaX : e.deltaY;
        el.scrollLeft += delta;
        e.preventDefault();
      };
      const onThumbDown = (e: MouseEvent) => {
        e.preventDefault();
        e.stopPropagation();
        dragging.active = true;
        dragging.startX = e.clientX;
        dragging.startScroll = el.scrollLeft;
        thumb.classList.add("kiro-tab-thumb--active");
        document.addEventListener("mousemove", onThumbMove);
        document.addEventListener("mouseup", onThumbUp);
      };
      const onThumbMove = (e: MouseEvent) => {
        if (!dragging.active) return;
        const { scrollWidth, clientWidth } = el;
        const thumbWidth = Math.max(
          20,
          (clientWidth / scrollWidth) * clientWidth,
        );
        const travel = clientWidth - thumbWidth;
        const maxScroll = scrollWidth - clientWidth;
        const dx = e.clientX - dragging.startX;
        el.scrollLeft =
          travel > 0 ? dragging.startScroll + (dx / travel) * maxScroll : 0;
      };
      const onThumbUp = () => {
        dragging.active = false;
        thumb.classList.remove("kiro-tab-thumb--active");
        document.removeEventListener("mousemove", onThumbMove);
        document.removeEventListener("mouseup", onThumbUp);
      };
      const onTrackClick = (e: MouseEvent) => {
        if (e.target === thumb) return;
        const { scrollWidth, clientWidth } = el;
        const thumbWidth = Math.max(
          20,
          (clientWidth / scrollWidth) * clientWidth,
        );
        const rect = track.getBoundingClientRect();
        const pos = e.clientX - rect.left - thumbWidth / 2;
        const travel = clientWidth - thumbWidth;
        const maxScroll = scrollWidth - clientWidth;
        el.scrollLeft = travel > 0 ? (pos / travel) * maxScroll : 0;
      };

      el.addEventListener("scroll", onScroll, { passive: true });
      el.addEventListener("wheel", onWheel, { passive: false });
      thumb.addEventListener("mousedown", onThumbDown);
      track.addEventListener("click", onTrackClick);
      // Re-evaluate the thumb whenever the tab count changes (this effect reruns)
      // and on the next frame, instead of a ResizeObserver: observing the same
      // element whose child styles we mutate caused Chrome's
      // "ResizeObserver loop completed with undelivered notifications" warning.
      scheduleUpdateThumb();

      return () => {
        cancelAnimationFrame(thumbRaf);
        el.removeEventListener("scroll", onScroll);
        el.removeEventListener("wheel", onWheel);
        thumb.removeEventListener("mousedown", onThumbDown);
        track.removeEventListener("click", onTrackClick);
        document.removeEventListener("mousemove", onThumbMove);
        document.removeEventListener("mouseup", onThumbUp);
      };
    }, [tabs.length]);

    // Simple UUID generator for our needs
    const generateId = useCallback(() => {
      return Date.now().toString(36) + Math.random().toString(36).substring(2);
    }, []);

    useEffect(() => {
      if (!currentSessionId) return;

      dispatch(
        handleSessionChange({
          currentSessionId,
          currentSessionTitle,
          newTabId: generateId(), // Pass the ID generator result
        }),
      );
    }, [currentSessionId, currentSessionTitle]);

    // Close the context menu on outside click or Escape
    useEffect(() => {
      if (!menu) return;
      const onMouseDown = (e: MouseEvent) => {
        if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
          setMenu(null);
        }
      };
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === "Escape") {
          setMenu(null);
        }
      };
      document.addEventListener("mousedown", onMouseDown);
      document.addEventListener("keydown", onKeyDown);
      return () => {
        document.removeEventListener("mousedown", onMouseDown);
        document.removeEventListener("keydown", onKeyDown);
      };
    }, [menu]);

    const handleNewTab = () => {
      // Save is fire-and-forget, matching handleTabClick. After opening the
      // gear's full-screen config tab, the shared webviewProtocol pointer is
      // re-pointed at that panel, so the sidebar's `history/save` / describe
      // requests never get a response — awaiting them used to hang forever and
      // `newSession()` / `addTab()` were never reached ("New Session 点了没反应").
      if (hasHistory) {
        void dispatch(
          saveCurrentSession({ openNewSession: false, generateTitle: true }),
        );
      }

      dispatch(newSession());

      dispatch(
        addTab({
          id: generateId(),
          title: `Chat ${tabs.length + 1}`,
          isActive: true,
          sessionId: undefined,
          openedAt: Date.now(),
        }),
      );
    };

    useEffect(() => {
      if (!tabs.length) {
        // During startup restore, tabs can momentarily be empty before
        // redux-persist rehydrates them. Auto-creating a New Session here
        // dispatch(newSession()) which OVERWRITES the restored activeSessionId
        // with a blank session — the "body loads then jumps to empty" jitter.
        // Wait until the restore gate is cleared before deciding the workspace
        // genuinely has no tabs.
        console.log(
          "[MASK-DBG] TAB-AUTO-CREATE check tabs=0 loading=" +
            loadingSessionId +
            " t=" +
            Math.round(performance.now()),
        );
        if (loadingSessionId) return;
        handleNewTab();
      }
    }, [tabs.map((t) => t.id).join(","), loadingSessionId]);

    const handleTabClick = (id: string) => {
      const targetTab = tabs.find((tab) => tab.id === id);
      if (!targetTab) return;

      console.log(
        "[GATE] TAB-CLICK tab=" +
          id.slice(0, 8) +
          " session=" +
          String(targetTab.sessionId).slice(0, 8) +
          " tabIndex=" +
          tabs.findIndex((t) => t.id === id) +
          "/" +
          tabs.length +
          " gate=" +
          String(loadingSessionId).slice(0, 8) +
          " active=" +
          String(currentSessionId).slice(0, 8) +
          " t=" +
          Math.round(performance.now()),
      );

      // Kiro-style switch: activate + highlight in the SAME tick (zero IO).
      // Capture the leaving session BEFORE activation so its snapshot is saved
      // explicitly — `saveCurrentSession` would otherwise see the new session.
      const leavingSessionId = currentSessionId;

      if (targetTab.sessionId) tabPerfStart(targetTab.sessionId);

      // Tab highlight is urgent (instant click feedback). The session switch
      // triggers the heavy Chat re-render, so put it in a transition — React
      // schedules it off the discrete-event sync lane, removing the ~115ms
      // flushSyncCallbacks stall seen in the tabPerf log / trace.
      dispatch(setActiveTab(id));
      if (targetTab.sessionId) {
        const targetSessionId = targetTab.sessionId;
        startTransition(() => {
          dispatch(activateSession(targetSessionId));
        });
        tabPerf("dispatch: setActiveTab + activateSession(in transition)");

        if (hasHistory && leavingSessionId !== targetTab.sessionId) {
          void dispatch(
            saveCurrentSession({
              openNewSession: false,
              generateTitle: true,
              sessionId: leavingSessionId,
            }),
          );
        }

        // Fire-and-forget: hydrate only the target slot. A slow disk read can
        // never delay the click, and cannot hijack the UI if the user switches
        // tabs again before it resolves.
        void dispatch(
          loadSession({
            sessionId: targetTab.sessionId,
            saveCurrentSession: false,
            hydrateOnly: true,
          }),
        );
        tabPerf("dispatch: loadSession (fire-forget)");
      }
    };

    const handleTabClose = async (id: string) => {
      //if (tabs.length <= 1) return;

      const isClosingActive = tabs.find((t) => t.id === id)?.isActive;
      const filtered = tabs.filter((t) => t.id !== id);

      if (isClosingActive) {
        const lastTab = filtered[filtered.length - 1];
        if (filtered.length) {
          await handleTabClick(lastTab.id);
          dispatch(
            setTabs(
              filtered.map((tab, i) => ({
                ...tab,
                isActive: i === filtered.length - 1,
              })),
            ),
          );
        } else {
          dispatch(setTabs([]));
          dispatch(newSession());
        }
      } else {
        dispatch(removeTab(id));
      }
    };

    // ---- Kiro-style context menu actions ----
    const openTabMenu = (e: React.MouseEvent, tabId: string) => {
      e.preventDefault();
      e.stopPropagation();
      setMenu({ x: e.clientX, y: e.clientY, tabId });
    };

    const closeOtherTabs = (id: string) => {
      const target = tabs.find((t) => t.id === id);
      if (!target) return;
      const wasActive = tabs.some((t) => t.isActive && t.id === id);
      dispatch(
        setTabs(
          tabs
            .filter((t) => t.id === id)
            .map((t) => ({ ...t, isActive: true })),
        ),
      );
      if (!wasActive && target.sessionId) {
        // Same zero-IO switch as a normal tab click.
        const leavingSessionId = currentSessionId;
        dispatch(activateSession(target.sessionId));
        if (hasHistory && leavingSessionId !== target.sessionId) {
          void dispatch(
            saveCurrentSession({
              openNewSession: false,
              generateTitle: true,
              sessionId: leavingSessionId,
            }),
          );
        }
        void dispatch(
          loadSession({
            sessionId: target.sessionId,
            saveCurrentSession: false,
            hydrateOnly: true,
          }),
        );
      }
    };

    const beginRename = (tab: TabType) => {
      setRenamingTabId(tab.id);
      setRenameValue(tab.title);
      setMenu(null);
    };

    const commitRename = async () => {
      const id = renamingTabId;
      setRenamingTabId(null);
      if (!id) return;
      const title = renameValue.trim();
      if (!title) return;
      const tab = tabs.find((t) => t.id === id);
      if (!tab || tab.title === title) return;
      dispatch(updateTab({ id, updates: { title } }));
      if (tab.sessionId) {
        // Persist the new title on the underlying session too
        try {
          const session = await getSession(ideMessenger, tab.sessionId);
          void dispatch(updateSession({ ...session, title }));
        } catch (e) {
          console.error("Failed to rename session:", e);
        }
      }
    };

    const sessionToMarkdown = (session: Session): string => {
      const parts: string[] = [`# ${session.title}`, ""];
      for (const item of session.history) {
        const role = item.message.role === "user" ? "User" : "Assistant";
        parts.push(`## ${role}`, "", renderChatMessage(item.message) || "", "");
      }
      return parts.join("\n");
    };

    const getSessionMarkdown = async (tab: TabType): Promise<string | null> => {
      if (!tab.sessionId) return null;
      try {
        const session = await getSession(ideMessenger, tab.sessionId);
        return sessionToMarkdown(session);
      } catch (e) {
        console.error("Failed to load session:", e);
        return null;
      }
    };

    const openSessionInEditor = async (tab: TabType) => {
      setMenu(null);
      const markdown = await getSessionMarkdown(tab);
      if (markdown === null) return;
      ideMessenger.post("showVirtualFile", {
        name: `${tab.title}.md`,
        content: markdown,
      });
    };

    const exportSessionToDisk = async (tab: TabType) => {
      setMenu(null);
      const markdown = await getSessionMarkdown(tab);
      if (markdown === null) return;
      try {
        const result = await ideMessenger.request("exportSession", {
          name: `${tab.title}.md`,
          content: markdown,
        });
        if (result.status === "success" && result.content) {
          void ideMessenger.ide.showToast(
            "info",
            `Chat exported to ${result.content}`,
          );
        }
      } catch (e) {
        console.error("Failed to export session:", e);
      }
    };

    return (
      <TabBarContainer
        className="kiro-session-header"
        ref={ref}
        style={{
          // 上游逻辑是"只有 1 个标签时隐藏整个标签栏"（省空间），但副作用是
          // 单会话时看不到已生成的会话标题。改为始终显示。
          display: "flex",
        }}
      >
        <div className="kiro-tab-scroll-container">
          <div className="kiro-tab-scroll" ref={scrollRef}>
            {tabs.map((tab) => (
              <Tab
                key={tab.id}
                isActive={tab.isActive}
                data-active={tab.isActive ? "true" : "false"}
                onClick={() => handleTabClick(tab.id)}
                onContextMenu={(e) => openTabMenu(e, tab.id)}
                onAuxClick={(e) => {
                  // Middle mouse button
                  if (e.button === 1) {
                    e.preventDefault();
                    handleTabClose(tab.id);
                  }
                }}
              >
                {renamingTabId === tab.id ? (
                  <RenameInput
                    autoFocus
                    value={renameValue}
                    onChange={(e) => setRenameValue(e.target.value)}
                    onClick={(e) => e.stopPropagation()}
                    onBlur={() => void commitRename()}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void commitRename();
                      } else if (e.key === "Escape") {
                        e.preventDefault();
                        setRenamingTabId(null);
                      }
                    }}
                  />
                ) : (
                  <>
                    <span className="kiro-tab-indicator" aria-hidden="true" />
                    <TabTitle>{tab.title}</TabTitle>
                  </>
                )}
                <CloseButton
                  isActive={tab.isActive}
                  disabled={renamingTabId === tab.id}
                  onClick={(e) => {
                    e.stopPropagation();
                    handleTabClose(tab.id);
                  }}
                >
                  <XMarkIcon width={12} height={12} />
                </CloseButton>
              </Tab>
            ))}
          </div>
          <div className="kiro-tab-scrollbar-track" ref={trackRef}>
            <div className="kiro-tab-scrollbar-thumb" ref={thumbRef} />
          </div>
        </div>
        <TabBarSpace className="kiro-session-actions-space">
          <SessionActions
            onNewSession={handleNewTab}
            onSessionList={onSessionList ?? (() => {})}
          />
        </TabBarSpace>
        {menu &&
          (() => {
            const menuTab = tabs.find((t) => t.id === menu.tabId);
            if (!menuTab) return null;
            const left = Math.min(menu.x, window.innerWidth - 210);
            const top = Math.min(menu.y, window.innerHeight - 230);
            return (
              <ContextMenu
                ref={menuRef}
                style={{ left, top }}
                onClick={(e) => e.stopPropagation()}
              >
                <MenuItem
                  onClick={() => {
                    setMenu(null);
                    void handleTabClose(menuTab.id);
                  }}
                >
                  <span>Close</span>
                  <span className="menu-shortcut">Ctrl+W</span>
                </MenuItem>
                <MenuItem
                  disabled={tabs.length <= 1}
                  onClick={() => {
                    setMenu(null);
                    void closeOtherTabs(menuTab.id);
                  }}
                >
                  <span>Close Other Tabs</span>
                </MenuItem>
                <MenuDivider />
                <MenuItem onClick={() => beginRename(menuTab)}>
                  <span>Rename</span>
                </MenuItem>
                <MenuItem
                  disabled={!menuTab.sessionId}
                  onClick={() => void openSessionInEditor(menuTab)}
                >
                  <span>Open in Editor</span>
                </MenuItem>
                <MenuItem
                  disabled={!menuTab.sessionId}
                  onClick={() => void exportSessionToDisk(menuTab)}
                >
                  <span>Export Chat</span>
                </MenuItem>
              </ContextMenu>
            );
          })()}
      </TabBarContainer>
    );
  },
);
