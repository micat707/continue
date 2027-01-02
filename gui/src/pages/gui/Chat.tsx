import { selectActiveSession } from "../../redux/slices/sessionSlice";
import {
  ArrowLeftIcon,
  ChatBubbleOvalLeftIcon,
} from "@heroicons/react/24/outline";
import { Editor, JSONContent } from "@tiptap/react";
import { ChatHistoryItem, InputModifiers } from "core";
import { renderChatMessage } from "core/util/messageContent";
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ErrorBoundary } from "react-error-boundary";
import styled from "styled-components";
import { Button, lightGray, vscBackground } from "../../components";
import { useFindWidget } from "../../components/find/FindWidget";
import TimelineItem from "../../components/gui/TimelineItem";
import { NewSessionButton } from "../../components/mainInput/belowMainInput/NewSessionButton";
import { ContextItemsPeek } from "../../components/mainInput/belowMainInput/ContextItemsPeek";
import { RulesPeek } from "../../components/mainInput/belowMainInput/RulesPeek";
import ThinkingBlockPeek from "../../components/mainInput/belowMainInput/ThinkingBlockPeek";
import ContinueInputBox from "../../components/mainInput/ContinueInputBox";
import { useOnboardingCard } from "../../components/OnboardingCard";
import StepContainer from "../../components/StepContainer";
import LazyMessageItem from "./LazyMessageItem";
import StaticUserBubble from "./StaticUserBubble";
import { MessageFooter } from "./MessageFooter";
import { CheckpointBar } from "./CheckpointBar";
import { TabBar } from "../../components/TabBar/TabBar";
import { SessionListPanel } from "../../components/TabBar/SessionListPanel";
import { IdeMessengerContext } from "../../context/IdeMessenger";
import { tabPerf, tabPerfEnd } from "../../util/tabPerf";
import { useWebviewListener } from "../../hooks/useWebviewListener";
import {
  appendExecuteProgress,
  finishExecuteProgress,
} from "../../components/StyledMarkdownPreview/executeProgressStore";
import { useAppDispatch, useAppSelector } from "../../redux/hooks";
import {
  selectApplyStatesForCurrentSession,
  selectConfirmationRequiredApplyStates,
  selectDoneApplyStates,
  selectPendingToolCalls,
  selectToolCallsByStatus,
} from "../../redux/selectors/selectToolCalls";
import {
  cancelToolCall,
  ChatHistoryItemWithMessageId,
  markSessionRendered,
  newSession,
  updateToolCallOutput,
} from "../../redux/slices/sessionSlice";
import { handleApplyStateUpdate } from "../../redux/thunks/handleApplyStateUpdate";
import { streamEditThunk } from "../../redux/thunks/edit";
import { loadLastSession } from "../../redux/thunks/session";
import { streamResponseThunk } from "../../redux/thunks/streamResponse";
import { isJetBrains, isMetaEquivalentKeyPressed } from "../../util";
import { ToolCallDiv } from "./ToolCallDiv";

import { useStore } from "react-redux";
import FeedbackDialog from "../../components/dialogs/FeedbackDialog";
import { ConfirmStopDialog } from "../../components/dialogs/ConfirmStopDialog";
import { hasRunningExecuteProgress } from "../../components/StyledMarkdownPreview/executeProgressStore";

import { DeprecationBanner } from "../../components/DeprecationBanner";
import { FatalErrorIndicator } from "../../components/config/FatalErrorNotice";
import InlineErrorMessage from "../../components/mainInput/InlineErrorMessage";
import { resolveEditorContent } from "../../components/mainInput/TipTapEditor/utils/resolveEditorContent";
import { setDialogMessage, setShowDialog } from "../../redux/slices/uiSlice";
import { selectSelectedChatModel } from "../../redux/slices/configSlice";
import { MessageHeader } from "./MessageHeader.js";
import { RootState } from "../../redux/store";
import { cancelStream } from "../../redux/thunks/cancelStream";
import { getLocalStorage, setLocalStorage } from "../../util/localStorage";
import { ExploreDialogWatcher } from "./ExploreDialogWatcher";
import { WelcomeView } from "./WelcomeView";
import { useAutoScroll } from "./useAutoScroll";
import { useImageZoom } from "./useImageZoom";

// Helper function to find the index of the latest conversation summary
function findLatestSummaryIndex(history: ChatHistoryItem[]): number {
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].conversationSummary) {
      return i;
    }
  }
  return -1; // No summary found
}

const StepsDiv = styled.div`
  position: relative;
  background-color: transparent;

  & > * {
    position: relative;
  }

  .thread-message {
    margin: 0;
  }
`;

export const MAIN_EDITOR_INPUT_ID = "main-editor-input";

/** Recursively extract plain text from a TipTap editor state (JSONContent). */
function editorStateToPlainText(state: JSONContent | undefined): string {
  if (!state) {
    return "";
  }
  let text =
    state.type === "text" && typeof state.text === "string" ? state.text : "";
  if (Array.isArray(state.content)) {
    for (const child of state.content) {
      text += editorStateToPlainText(child);
      if (child.type === "paragraph" || child.type === "heading") {
        text += "\n";
      }
    }
  }
  return text.trim();
}

function fallbackRender({ error, resetErrorBoundary }: any) {
  // Call resetErrorBoundary() to reset the error boundary and retry the render.

  return (
    <div
      role="alert"
      className="px-2"
      style={{ backgroundColor: vscBackground }}
    >
      <p>Something went wrong:</p>
      <pre style={{ color: "red" }}>{error.message}</pre>
      <pre style={{ color: lightGray }}>{error.stack}</pre>

      <div className="text-center">
        <Button onClick={resetErrorBoundary}>Restart</Button>
      </div>
    </div>
  );
}

export function Chat() {
  tabPerf("Chat: render start");
  const dispatch = useAppDispatch();
  const ideMessenger = useContext(IdeMessengerContext);
  const reduxStore = useStore<RootState>();
  const onboardingCard = useOnboardingCard();
  const showSessionTabs = useAppSelector(
    (store) => store.config.config.ui?.showSessionTabs ?? true,
  );
  const isStreaming = useAppSelector(
    (state) => selectActiveSession(state).isStreaming,
  );
  const activeSessionId = useAppSelector(
    (state) => selectActiveSession(state).id,
  );
  // Kiro-style focus gate: while a session body is being read from disk, don't
  // render the empty-state view. Otherwise the chat flashes a blank "Let's
  // build" screen before the real conversation arrives. Intentionally do NOT
  // require `loadingSessionId === activeSessionId`: during startup the active
  // id can briefly point at an empty slot while the restored body is still in
  // flight (the "blank then jump back" jitter). Any in-flight hydration with
  // an empty current history must be covered by the placeholder.
  const isSessionHydrating = useAppSelector(
    (state) => state.session.loadingSessionId !== null,
  );
  const [stepsOpen] = useState<(boolean | undefined)[]>([]);
  // P0: historical user bubbles render as static text; clicking one mounts
  // the real TipTap editor for ONLY that message. Cleared on session switch,
  // on submit, and on Escape so no stale editor survives a tab change.
  const [editingUserMessageId, setEditingUserMessageId] = useState<
    string | null
  >(null);
  useEffect(() => {
    setEditingUserMessageId(null);
  }, [activeSessionId]);
  useEffect(() => {
    if (!editingUserMessageId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setEditingUserMessageId(null);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [editingUserMessageId]);
  const handleEditUserMessage = useCallback((id: string) => {
    setEditingUserMessageId(id);
  }, []);
  const mainTextInputRef = useRef<HTMLInputElement>(null);
  const stepsDivRef = useRef<HTMLDivElement>(null);
  const tabsRef = useRef<HTMLDivElement>(null);
  // Layout: the message list (flex-1, min-h-0) and the composer are SIBLINGS in
  // a flex column, so a composer height change (toolbar card in/out, the
  // reserved slot expanding/collapsing) only changes how much of the list is
  // VISIBLE — scrollTop is left untouched, so existing messages never move.
  //
  // This replaced the previous absolute-overlay + paddingBottom-compensation
  // scheme: shrinking/growing the padding there changed the scrollable height,
  // and with the conversation pinned to the bottom the browser clamped
  // scrollTop, visibly dropping/raising the whole conversation at every phase
  // change (the "画面突然掉落" at the end of a turn).
  //
  // RULE for this layout: never re-pin the list to the bottom when the
  // composer resizes — that would reintroduce the same movement.
  const history = useAppSelector((state) => selectActiveSession(state).history);
  tabPerf(`Chat: history selector (${history.length} msgs)`);
  const showChatScrollbar = useAppSelector(
    (state) => state.config.config.ui?.showChatScrollbar,
  );
  // Busy states that keep the Kiro-style stream bar mounted through the WHOLE
  // file-modify flow (LLM streaming -> tool executing -> apply streaming):
  // the bar occupies one fixed slot and only swaps its text, so the composer
  // never jumps between phases — the review card replacing it at the end is
  // the single visible layout change.
  const isApplyingState = useAppSelector((state) =>
    selectApplyStatesForCurrentSession(state).some(
      (applyState) => applyState.status === "streaming",
    ),
  );
  const hasRunningToolCall = useAppSelector(
    (state) => selectToolCallsByStatus(state, "calling").length > 0,
  );

  // Apply-state safety net. The chat turn's busy state (session.isStreaming and
  // pending tool calls) is now guaranteed to reset by the try/finally in
  // streamThunkWrapper — that is the single source of truth for turn cleanup.
  //
  // This watchdog exists ONLY for the cross-process apply flow: if the IDE-side
  // apply stream dies before it sends a terminal "failed"/"closed" event, the GUI
  // apply state stays "streaming" forever (streamThunkWrapper cannot see it, it's
  // owned by the IDE). Mark it failed so the UI recovers.
  //
  // Keyed on the BOOLEAN isApplyingState (not a freshly-filtered array) so the
  // timer isn't torn down and recreated on every store update.
  useEffect(() => {
    if (!isApplyingState) {
      return;
    }
    const APPLY_STUCK_TIMEOUT_MS = 180_000;
    const timer = setTimeout(() => {
      const s = reduxStore.getState();
      for (const applyState of selectApplyStatesForCurrentSession(s).filter(
        (a) => a.status === "streaming",
      )) {
        void dispatch(
          handleApplyStateUpdate({
            status: "failed",
            streamId: applyState.streamId,
            toolCallId: applyState.toolCallId,
            filepath: applyState.filepath,
          }),
        );
      }
    }, APPLY_STUCK_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [isApplyingState, reduxStore, dispatch]);
  // A user-authorization confirmation dialog is up — a tool call awaiting
  // approval (PendingToolCallToolbar) or a finished apply awaiting Accept
  // (PendingApplyStatesToolbar / ReviewChangesCard). While the user must act,
  // nothing is "answering" anymore, so the answering/apply stream bar is hidden.
  // Auto-accepted (allowedWithoutPermission) applies are excluded: they never
  // render a card, so they must not hide the stream bar either — otherwise the
  // brief done→closed window collapsed the composer (the conversation jitter).
  const pendingToolCalls = useAppSelector(selectPendingToolCalls);
  const pendingConfirmationApplyStates = useAppSelector(
    selectConfirmationRequiredApplyStates,
  );
  const hasPendingConfirmation =
    pendingToolCalls.length > 0 || pendingConfirmationApplyStates.length > 0;
  // Busy = the turn is still in flight (streaming / tool running / apply
  // streaming / awaiting a confirmation). Gates both the per-turn footer and the
  // session-changes summary so neither appears until the agent settles.
  const isSessionBusy =
    isStreaming ||
    isApplyingState ||
    hasRunningToolCall ||
    hasPendingConfirmation;
  const codeToEdit = useAppSelector((state) => state.editModeState.codeToEdit);
  const isInEdit = useAppSelector(
    (store) => selectActiveSession(store).isInEdit,
  );
  const selectedModel = useAppSelector(selectSelectedChatModel);
  const contextPercentage = useAppSelector(
    (state) => selectActiveSession(state).contextPercentage,
  );

  const lastSessionId = useAppSelector(
    (state) => selectActiveSession(state).lastSessionId,
  );
  // `activeSessionId` (declared above) is the CURRENT session's id — use it for
  // the changed-files summary. `lastSessionId` points to the PREVIOUS session
  // after a switch (see sessionSlice.newSession), and DeepAgent keys changed
  // files by the current session, so querying with it returns nothing.
  const hasDismissedExploreDialog = useAppSelector(
    (state) => state.ui.hasDismissedExploreDialog,
  );
  const jetbrains = useMemo(() => {
    return isJetBrains();
  }, []);

  // "Session opened" event: release the loading gate only when the restored
  // body's height has settled (markdown/code/tool cards finished growing).
  // useAutoScroll calls this after a quiet period with no height growth, so
  // the placeholder covers the whole load+layout window — no blank frame and
  // no mid-load height jump. Use the CURRENT gate id (via ref), not the
  // sessionId argument: during startup the rendered id can briefly differ
  // from the restored gate id, and we must release exactly the gate we armed.
  const loadingSessionId = useAppSelector(
    (state) => state.session.loadingSessionId,
  );
  const gateIdRef = useRef(loadingSessionId);
  gateIdRef.current = loadingSessionId;
  const onSessionSettled = useCallback(
    (_id: string) => {
      const gateId = gateIdRef.current;
      // The settle event itself is the "body is ready" signal: useAutoScroll
      // re-arms its timer whenever history.length changes, so if the disk body
      // arrives late the settle is pushed back until it has actually rendered.
      // For a genuinely empty session, settle means "no body is coming", so we
      // must release here too — otherwise the gate sticks on a blank session
      // forever (the ParallelListeners fallback only knows the startup id).
      console.log(
        "[GATE] SETTLE-EVENT settledId=" +
          _id.slice(0, 8) +
          " gateRef=" +
          String(gateId).slice(0, 8) +
          " t=" +
          Math.round(performance.now()),
      );
      if (gateId) {
        const el = stepsDivRef.current;
        console.log(
          "[MASK-DBG] RELEASE gate=" +
            gateId.slice(0, 8) +
            " t=" +
            Math.round(performance.now()) +
            " msgs=" +
            (el?.querySelectorAll("[id^=msg-]").length ?? -1) +
            " h=" +
            (el?.scrollHeight ?? -1) +
            " st=" +
            (el?.scrollTop ?? -1),
        );
        dispatch(markSessionRendered(gateId));
      } else {
        console.log(
          "[MASK-DBG] RELEASE skipped (no gate) t=" +
            Math.round(performance.now()),
        );
      }
    },
    [dispatch],
  );
  useAutoScroll(
    stepsDivRef,
    history,
    isStreaming,
    activeSessionId,
    onSessionSettled,
  );

  // ---- [MASK-DBG] jitter diagnostics ------------------------------------
  // Track activeSessionId changes so we can see whether the body jumps to a
  // different (blank) session right after load.
  const dbgActiveRef = useRef(activeSessionId);
  useEffect(() => {
    if (dbgActiveRef.current !== activeSessionId) {
      console.log(
        "[MASK-DBG] ACTIVE " +
          dbgActiveRef.current?.slice(0, 8) +
          " -> " +
          activeSessionId?.slice(0, 8) +
          " t=" +
          Math.round(performance.now()) +
          " msgs=" +
          history.length,
      );
      dbgActiveRef.current = activeSessionId;
    }
  }, [activeSessionId, history.length]);

  // When the mask is removed (hydrating true -> false), sample the DOM for 2s
  // and log any height/scroll/message changes. If anything changes after the
  // mask is gone, that IS the visible jitter.
  const wasHydratingRef = useRef(false);
  useEffect(() => {
    const was = wasHydratingRef.current;
    wasHydratingRef.current = isSessionHydrating;
    if (!was || isSessionHydrating) return;

    const el = stepsDivRef.current;
    if (!el) return;
    const t0 = performance.now();
    const samples: string[] = [];
    let n = 0;
    const iv = window.setInterval(() => {
      const h = el.scrollHeight;
      const st = Math.round(el.scrollTop);
      const m = el.querySelectorAll("[id^=msg-]").length;
      samples.push(
        "+" +
          Math.round(performance.now() - t0) +
          "ms h=" +
          h +
          " st=" +
          st +
          " m=" +
          m,
      );
      if (++n >= 20) {
        window.clearInterval(iv);
        console.log(
          "[MASK-DBG] AFTER-RELEASE-SAMPLES:\n  " + samples.join("\n  "),
        );
      }
    }, 100);
    return () => window.clearInterval(iv);
  }, [isSessionHydrating]);
  // ---- end diagnostics --------------------------------------------------

  // [GATE] Watchdog: log every gate transition and, if the gate stays open for
  // more than a few seconds, keep saying so — that is the proof (from the
  // startup log alone) that the chat is stuck on the loading mask.
  useEffect(() => {
    console.log(
      "[GATE] STATE hydrating=" +
        isSessionHydrating +
        " gate=" +
        String(loadingSessionId).slice(0, 8) +
        " active=" +
        String(activeSessionId).slice(0, 8) +
        " msgs=" +
        history.length +
        " t=" +
        Math.round(performance.now()),
    );
    if (!isSessionHydrating || !loadingSessionId) return;
    let elapsed = 0;
    const timer = window.setInterval(() => {
      elapsed += 1000;
      console.log(
        "[GATE] STILL-LOADING " +
          elapsed +
          "ms gate=" +
          loadingSessionId.slice(0, 8) +
          " active=" +
          String(activeSessionId).slice(0, 8) +
          " msgs=" +
          history.length +
          " t=" +
          Math.round(performance.now()),
      );
    }, 1000);
    return () => window.clearInterval(timer);
  }, [isSessionHydrating, loadingSessionId, activeSessionId, history.length]);

  const [showSessionList, setShowSessionList] = useState(false);
  // A tab switch (or a session chosen from the list) dismisses the panel, so
  // the chat is what you land on — matching Kiro's transient session view.
  useEffect(() => {
    setShowSessionList(false);
  }, [activeSessionId]);

  // Mark the moment React commits this session's tree to the DOM.
  useLayoutEffect(() => {
    if (history.length > 0) {
      tabPerfEnd(`Chat: commit (${history.length} msgs)`);
    }
    // Only meaningful on a session switch (history array identity changes).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [history]);

  // User-message images render as thumbnails; click to view the full image.
  useImageZoom(stepsDivRef, ".kiro-user-bubble");

  useEffect(() => {
    // Cmd + Backspace to delete current step
    const listener = (e: KeyboardEvent) => {
      if (
        e.key === "Backspace" &&
        (jetbrains ? e.altKey : isMetaEquivalentKeyPressed(e)) &&
        !e.shiftKey
      ) {
        void dispatch(cancelStream());
      }
    };
    window.addEventListener("keydown", listener);

    return () => {
      window.removeEventListener("keydown", listener);
    };
  }, [isStreaming, jetbrains, isInEdit]);

  const { widget, highlights } = useFindWidget(
    stepsDivRef,
    tabsRef,
    isStreaming,
  );

  const sendInput = useCallback(
    (
      editorState: JSONContent,
      modifiers: InputModifiers,
      index?: number,
      editorToClearOnSend?: Editor,
    ) => {
      const stateSnapshot = reduxStore.getState();
      const latestPendingToolCalls = selectPendingToolCalls(stateSnapshot);
      const latestPendingApplyStates = selectDoneApplyStates(stateSnapshot);
      const isCurrentlyInEdit = selectActiveSession(stateSnapshot).isInEdit;
      const codeToEditSnapshot = stateSnapshot.editModeState.codeToEdit;
      const selectedModelByRole =
        stateSnapshot.config.config.selectedModelByRole;
      const currentMode = selectActiveSession(stateSnapshot).mode;

      // Cancel all pending tool calls
      latestPendingToolCalls.forEach((toolCallState) => {
        dispatch(
          cancelToolCall({
            toolCallId: toolCallState.toolCallId,
          }),
        );
      });

      // Reject all pending apply states
      latestPendingApplyStates.forEach((applyState) => {
        if (applyState.status !== "closed") {
          ideMessenger.post("rejectDiff", applyState);
        }
      });
      const model = isCurrentlyInEdit
        ? (selectedModelByRole.edit ?? selectedModelByRole.chat)
        : selectedModelByRole.chat;

      if (!model) {
        void ideMessenger.ide.showToast(
          "error",
          "未配置 chat 模型，消息无法发送。请先到模型设置中配置并选择一个 chat 模型。",
        );
        return;
      }

      if (isCurrentlyInEdit && codeToEditSnapshot.length === 0) {
        return;
      }

      if (isCurrentlyInEdit) {
        void dispatch(
          streamEditThunk({
            editorState,
            codeToEdit: codeToEditSnapshot,
          }),
        );
      } else {
        void dispatch(streamResponseThunk({ editorState, modifiers, index }));

        if (editorToClearOnSend) {
          editorToClearOnSend.commands.clearContent();
        }
      }

      // Increment localstorage counter for popup
      const currentCount = getLocalStorage("mainTextEntryCounter");
      if (currentCount) {
        setLocalStorage("mainTextEntryCounter", currentCount + 1);
        if (currentCount === 300) {
          dispatch(setDialogMessage(<FeedbackDialog />));
          dispatch(setShowDialog(true));
        }
      } else {
        setLocalStorage("mainTextEntryCounter", 1);
      }
    },
    [dispatch, ideMessenger, reduxStore],
  );

  useWebviewListener(
    "newSession",
    async () => {
      // unwrapResult(response) // errors if session creation failed
      mainTextInputRef.current?.focus?.();
    },
    [mainTextInputRef],
  );

  // Handle partial tool call output for streaming updates
  useWebviewListener(
    "toolCallPartialOutput",
    async (data) => {
      // Update tool call output in Redux store
      dispatch(
        updateToolCallOutput({
          toolCallId: data.toolCallId,
          contextItems: data.contextItems,
        }),
      );
    },
    [dispatch],
  );

  // DeepAgent: append incremental output chunks (or the completion signal) to
  // the per-run store keyed by runId, so each running "Run Command" card updates
  // in place (no chat re-render).
  useWebviewListener(
    "deepagentExecuteProgress",
    async (data) => {
      if (data.done) {
        finishExecuteProgress(data.runId, data.exitCode ?? null);
      } else if (typeof data.chunk === "string" && data.chunk.length > 0) {
        appendExecuteProgress(data.runId, data.chunk);
      }
    },
    [appendExecuteProgress, finishExecuteProgress],
  );

  const isLastUserInput = useCallback(
    (index: number): boolean => {
      return !history
        .slice(index + 1)
        .some((entry) => entry.message.role === "user");
    },
    [history],
  );

  // Kiro only emits the Included Steering outcome for the first turn of a
  // session. Continue stores appliedRules on every user item, so render the
  // rules peek only under the first visible user message.
  const firstUserMessageIndex = useMemo(
    () => history.findIndex((item) => item.message.role === "user"),
    [history],
  );

  // Kiro places "Included Steering" AFTER the agent avatar/name row, above the
  // reply body (see kiro_ref/steering_dom.html: agent-message-meta →
  // collapsible-container). Continue stores appliedRules on the user item, so
  // render them inside the first assistant reply of that turn, right below its
  // MessageHeader.
  const firstAssistantAfterFirstUserIndex = useMemo(() => {
    if (firstUserMessageIndex < 0) return -1;
    for (let i = firstUserMessageIndex + 1; i < history.length; i++) {
      if (history[i].message.role === "assistant") return i;
    }
    return -1;
  }, [history, firstUserMessageIndex]);

  // P1: precompute the per-item turn metadata in three O(n) passes instead of
  // scanning `history` per message (which was O(n²) on long transcripts).
  const turnMeta = useMemo(() => {
    const n = history.length;
    const showHeaderFlags = new Array<boolean>(n);
    const isTurnEndFlags = new Array<boolean>(n);
    let showHeader = true;
    for (let i = 0; i < n; i++) {
      showHeaderFlags[i] = showHeader;
      const role = history[i].message.role;
      if (role === "user") showHeader = true;
      else if (role === "assistant") showHeader = false;
    }
    let isTurnEnd = true;
    for (let i = n - 1; i >= 0; i--) {
      isTurnEndFlags[i] = isTurnEnd;
      const role = history[i].message.role;
      if (role === "user") isTurnEnd = true;
      else if (role === "assistant" || role === "tool") isTurnEnd = false;
    }
    return {
      showHeaderFlags,
      isTurnEndFlags,
      latestSummaryIndex: findLatestSummaryIndex(history),
    };
  }, [history]);

  // Kiro ConfirmStopDialog wiring: stopping a run with in-flight tool steps or
  // mid-apply edits pops the native confirm dialog (verbatim Kiro DOM/CSS);
  // plain text streaming stops immediately. `stopRun` is the shared "really
  // stop everything now" path used by both the immediate stop and the dialog's
  // dangerous confirm.
  const [confirmingStop, setConfirmingStop] = useState(false);
  const stopRun = useCallback(() => {
    void dispatch(cancelStream());
    if (isApplyingState) {
      // Abort EVERY in-flight apply of this session: cancel the owning tool
      // calls (so the later "closed" events don't resume the LLM), then reject
      // each diff with its real streamId — the empty-payload rejectDiff used
      // before fell back to the wrong file and never closed the apply state,
      // leaving the status bar stuck on 正在应用更改.
      const streamingStates = selectApplyStatesForCurrentSession(
        reduxStore.getState(),
      ).filter((s) => s.status === "streaming");
      streamingStates.forEach((applyState) => {
        if (applyState.toolCallId) {
          dispatch(cancelToolCall({ toolCallId: applyState.toolCallId }));
        }
        ideMessenger.post("rejectDiff", {
          filepath: applyState.filepath ?? "",
          streamId: applyState.streamId,
          toolCallId: applyState.toolCallId,
        });
      });
    }
  }, [dispatch, ideMessenger, isApplyingState]);

  const renderChatHistoryItem = useCallback(
    (item: ChatHistoryItemWithMessageId, index: number) => {
      const {
        message,
        editorState,
        contextItems,
        appliedRules,
        toolCallStates,
      } = item;

      const showHeader = turnMeta.showHeaderFlags[index] ?? true;
      const isTurnEnd = turnMeta.isTurnEndFlags[index] ?? true;

      // The turn is still in flight while streaming, a tool call is executing,
      // an apply is streaming into the editor, or a confirmation dialog awaits
      // the user. Suppress the credits/elapsed footer for the latest turn until
      // it has fully settled (older, completed turns keep their footer).
      const showFooter =
        isTurnEnd && !(isSessionBusy && isLastUserInput(index));
      const promptLogs = item.promptLogs ?? [];
      const modelName =
        promptLogs[promptLogs.length - 1]?.modelTitle ?? selectedModel?.title;
      const estimatedTokens = promptLogs.reduce(
        (sum, log) =>
          sum +
          Math.ceil((log.prompt?.length ?? 0) / 4) +
          Math.ceil((log.completion?.length ?? 0) / 4),
        0,
      );
      const credits =
        estimatedTokens > 0
          ? Math.max(0.01, estimatedTokens * 0.00002)
          : undefined;
      const elapsedMs = item.turnElapsedMs;

      const latestSummaryIndex = turnMeta.latestSummaryIndex;
      const isBeforeLatestSummary =
        latestSummaryIndex !== -1 && index < latestSummaryIndex;

      if (message.role === "user") {
        // P0: only the streaming bubble (rainbow border) and the single
        // user-clicked bubble mount a real TipTap editor. Every other
        // historical user message renders as static text — no ProseMirror
        // instance and no per-message Redux subscriptions.
        const isStreamingBubble = isStreaming && isLastUserInput(index);
        const isEditingBubble = editingUserMessageId === message.id;
        return (
          <>
            {/* Kiro takes a checkpoint automatically each time a prompt is
                sent: the bar sits at the top of EVERY user message (CDP live:
                .kiro-checkpoint-bar inside .user-message, before the body).
                Restore reverts all file layers from this message onward. The
                LAST (in-flight) turn has no layers to revert yet, so skip it. */}
            {!isStreamingBubble && (
              <CheckpointBar
                sessionId={activeSessionId ?? ""}
                turnId={String(index)}
              />
            )}
            <div className="kiro-user-row">
              {isStreamingBubble || isEditingBubble ? (
                <div
                  className={`kiro-user-bubble ${
                    isStreamingBubble ? "kiro-user-bubble--streaming" : ""
                  }`}
                >
                  <ContinueInputBox
                    onEnter={(newEditorState, modifiers) => {
                      // The bubble IS the user's own message rendered as an
                      // editable input. Its Send appends the text as a NEW
                      // message (index === undefined → appended at
                      // history.length, exactly like the main composer), so
                      // nothing is ever deleted: the existing reply stays and
                      // the new answer is streamed below.
                      //
                      // The bubble's editor is deliberately NOT passed as
                      // editorToClearOnSend — sendInput would clearContent()
                      // and blank out the user's own rendered message.
                      if (!editorStateToPlainText(newEditorState)) {
                        return;
                      }
                      sendInput(newEditorState, modifiers, undefined);
                      if (isEditingBubble) setEditingUserMessageId(null);
                    }}
                    isLastUserInput={isLastUserInput(index)}
                    isMainInput={false}
                    editorState={editorState ?? item.message.content}
                    inputId={message.id}
                    autoFocus={isEditingBubble}
                  />
                </div>
              ) : (
                <StaticUserBubble
                  messageId={message.id}
                  content={editorState ?? item.message.content}
                  onEdit={handleEditUserMessage}
                />
              )}
            </div>
            {/* Context items stay as a sibling outside the user bubble so the
              wide row never stretches the fit-content bubble. "Included Steering"
              (RulesPeek) is rendered below the agent avatar in the first
              assistant reply, matching Kiro's DOM order. */}
            {/* `!!` is required: without it the condition evaluates to the
              NUMBER 0 when contextItems is empty, and React renders a literal
              "0" text node right after the user bubble. */}
            {!!contextItems?.length && (
              <div className="kiro-user-peek">
                <ContextItemsPeek
                  contextItems={contextItems}
                  isCurrentContextPeek={isLastUserInput(index)}
                />
              </div>
            )}
          </>
        );
      }

      if (message.role === "tool") {
        return null;
      }

      if (message.role === "assistant") {
        return (
          <>
            {/* Always render assistant content through normal path */}
            <div className="thread-message">
              {showHeader && <MessageHeader />}
              {/* Kiro places "Included Steering" between the agent avatar row
                and the reply body (kiro_ref/steering_dom.html), not above the
                avatar. appliedRules live on the user item, so pull them from
                the first user message for this first assistant reply. */}
              {showHeader && index === firstAssistantAfterFirstUserIndex && (
                <RulesPeek
                  appliedRules={history[firstUserMessageIndex]?.appliedRules}
                />
              )}
              <TimelineItem
                item={item}
                iconElement={
                  <ChatBubbleOvalLeftIcon width="16px" height="16px" />
                }
                open={
                  typeof stepsOpen[index] === "undefined"
                    ? true
                    : stepsOpen[index]!
                }
                onToggle={() => {}}
              >
                <StepContainer
                  index={index}
                  isLast={index === history.length - 1}
                  item={item}
                  latestSummaryIndex={latestSummaryIndex}
                />
              </TimelineItem>
              {showFooter && (
                <MessageFooter
                  credits={credits}
                  elapsedMs={elapsedMs}
                  modelName={modelName}
                  copyText={
                    typeof message.content === "string" ? message.content : ""
                  }
                  conversationId={activeSessionId}
                />
              )}
            </div>

            {toolCallStates && (
              <ToolCallDiv
                toolCallStates={toolCallStates}
                historyIndex={index}
              />
            )}
          </>
        );
      }

      if (message.role === "thinking") {
        const thinkingContent = renderChatMessage(message);
        if (!thinkingContent?.trim()) {
          return null;
        }
        return (
          <div className={isBeforeLatestSummary ? "opacity-50" : ""}>
            <ThinkingBlockPeek
              content={thinkingContent}
              redactedThinking={message.redactedThinking}
              index={index}
              prevItem={index > 0 ? history[index - 1] : null}
              inProgress={index === history.length - 1 && isStreaming}
              signature={message.signature}
            />
          </div>
        );
      }

      // Default case - regular assistant message
      return (
        <div className="thread-message">
          {showHeader && <MessageHeader />}
          <TimelineItem
            item={item}
            iconElement={<ChatBubbleOvalLeftIcon width="16px" height="16px" />}
            open={
              typeof stepsOpen[index] === "undefined" ? true : stepsOpen[index]!
            }
            onToggle={() => {}}
          >
            <StepContainer
              index={index}
              isLast={index === history.length - 1}
              item={item}
              latestSummaryIndex={latestSummaryIndex}
            />
          </TimelineItem>
          {showFooter && (
            <MessageFooter
              credits={credits}
              elapsedMs={elapsedMs}
              modelName={modelName}
              copyText={
                typeof message.content === "string" ? message.content : ""
              }
              conversationId={activeSessionId}
            />
          )}
        </div>
      );
    },
    [
      sendInput,
      isLastUserInput,
      firstUserMessageIndex,
      firstAssistantAfterFirstUserIndex,
      history,
      stepsOpen,
      isStreaming,
      isApplyingState,
      hasRunningToolCall,
      hasPendingConfirmation,
      isSessionBusy,
      selectedModel,
      contextPercentage,
      activeSessionId,
      lastSessionId,
      editingUserMessageId,
      handleEditUserMessage,
      turnMeta,
      stopRun,
    ],
  );

  const showScrollbar = showChatScrollbar ?? window.innerHeight > 5000;

  return (
    <>
      <ConfirmStopDialog
        runName="the current run"
        open={confirmingStop}
        onConfirm={() => {
          setConfirmingStop(false);
          stopRun();
        }}
        onCancel={() => setConfirmingStop(false)}
      />
      {!!showSessionTabs && !isInEdit && (
        <TabBar
          ref={tabsRef}
          onSessionList={() => setShowSessionList((open) => !open)}
        />
      )}
      {showSessionList && (
        <SessionListPanel onClose={() => setShowSessionList(false)} />
      )}
      {widget}

      <StepsDiv
        ref={stepsDivRef}
        className={`kiro-chat-scroll ${isSessionHydrating ? "kiro-chat-scroll--settling" : ""} pb-[8px] pt-[8px] ${showScrollbar ? "thin-scrollbar" : "no-scrollbar"} min-h-0 min-w-0 flex-1 overflow-y-scroll`}
      >
        <DeprecationBanner dismissable={true} />
        {highlights}
        {history
          .filter((item) => item.message.role !== "system")
          .map((item, index: number) => (
            <LazyMessageItem
              key={item.message.id}
              id={`msg-${item.message.id}`}
              // The newest message is the streaming target and the scroll
              // anchor — always mount it, plus any message while streaming.
              alwaysRender={index === history.length - 1 || isSessionBusy}
            >
              <ErrorBoundary FallbackComponent={fallbackRender}>
                {renderChatHistoryItem(item, index)}
              </ErrorBoundary>
              {index === history.length - 1 && <InlineErrorMessage />}
            </LazyMessageItem>
          ))}
        {history.length === 0 && (
          <WelcomeView showOnboardingCard={onboardingCard.show} />
        )}

        {/* React session-loading mask (Kiro-style). Always mounted so the
            opacity fade can play; `data-visible` drives it. While settling,
            the CSS hides all sibling body content and this fixed overlay
            covers the screen with a spinner. The body underneath finishes
            rendering off-screen, then settles -> gate clears -> fade out. */}
        <div
          className="kiro-session-loading-overlay"
          data-visible={isSessionHydrating ? "true" : "false"}
          aria-hidden={!isSessionHydrating}
        >
          <div className="kiro-session-loading-spinner" />
          <span>Loading</span>
        </div>
      </StepsDiv>
      <div className={"kiro-chat-input relative z-10 w-full min-w-0 shrink-0"}>
        <ContinueInputBox
          isMainInput
          isLastUserInput={false}
          onEnter={(editorState, modifiers, editor) =>
            sendInput(editorState, modifiers, undefined, editor)
          }
          inputId={MAIN_EDITOR_INPUT_ID}
          aboveInput={
            (isStreaming || isApplyingState || hasRunningToolCall) &&
            !hasPendingConfirmation ? (
              /* The streaming bar lives INSIDE the main input's reserved
                 LumpSlot (see ContinueInputBox aboveInput), sharing one
                 high-water slot with the review-changes card: the slot grows
                 once when the tallest phase first appears and every later
                 bar/card swap happens inside the reserved space, so the
                 conversation is never shoved up/down mid-turn. NO extra
                 horizontal wrapper here: LumpSlot sits inside the same
                 `px-2` container as the GradientBorder input frame, so the
                 bar's edges line up pixel-perfect with the input frame — an
                 inner `px-2` would double-inset the bar by 8px. */
              /* Kiro live (CDP): the streaming status is the SAME
                 .agent-interaction-panel as the permission cards, but with NO
                 data-variant (neutral 1px #4a464f border, 40px tall) and only
                 a .agent-interaction-panel-bottom-bar: left =
                 .thinking-text "Working" (animated dots via ::after), right =
                 a small negative-outline Cancel button. Lives INSIDE the main
                 input's reserved LumpSlot (see ContinueInputBox aboveInput):
                 the slot grows once when the tallest phase first appears and
                 every later bar/card swap happens inside the reserved space,
                 so the conversation is never shoved up/down mid-turn. NO extra
                 horizontal wrapper here: LumpSlot sits inside the same
                 `px-2` container as the GradientBorder input frame, so the
                 bar's edges line up pixel-perfect with the input frame — an
                 inner `px-2` would double-inset the bar by 8px. */
              <div className="agent-interaction-panel kiro-working-panel">
                <div className="agent-interaction-panel-bottom-bar">
                  <div className="kiro-working-label">
                    <div className="thinking-text" data-is-thinking="true">
                      Working
                    </div>
                  </div>
                  <div className="agent-interaction-panel-actions">
                    <button
                      type="button"
                      className="kiro-button"
                      data-variant="outline"
                      data-severity="negative"
                      data-size="small"
                      onClick={() => {
                        // Kiro ConfirmStopDialog: only confirm when stopping a
                        // run that can leave partial changes behind (in-flight
                        // tool steps / mid-apply edits). Plain text streaming
                        // stops immediately without asking, exactly like Kiro.
                        if (
                          hasRunningToolCall ||
                          isApplyingState ||
                          hasRunningExecuteProgress()
                        ) {
                          setConfirmingStop(true);
                          return;
                        }
                        stopRun();
                      }}
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              </div>
            ) : undefined
          }
        />

        <div
          style={{
            pointerEvents: isStreaming ? "none" : "auto",
          }}
        >
          <div className="flex flex-row items-center justify-between pb-1 pl-0.5 pr-2">
            <div className="xs:inline hidden">
              {history.length === 0 && lastSessionId && !isInEdit && (
                <NewSessionButton
                  onClick={async () => {
                    await dispatch(loadLastSession());
                  }}
                  className="flex items-center gap-2"
                >
                  <ArrowLeftIcon className="h-3 w-3" />
                  <span className="text-xs">Last Session</span>
                </NewSessionButton>
              )}
            </div>
          </div>
          <FatalErrorIndicator />
          {!hasDismissedExploreDialog && <ExploreDialogWatcher />}
        </div>
      </div>

      {/* Right-edge hover history navigator disabled — it pops out on hover
          and obscures the chat. Keep the component for easy re-enable. */}
    </>
  );
}
