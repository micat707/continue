import { selectActiveSession } from "../../redux/slices/sessionSlice";
import { ChatHistoryItem } from "core";
import { renderChatMessage, stripImages } from "core/util/messageContent";
import { useEffect, useMemo, useState } from "react";
import { useDispatch } from "react-redux";
import { useAppSelector } from "../../redux/hooks";
import { selectUIConfig } from "../../redux/slices/configSlice";
import { deleteMessage } from "../../redux/slices/sessionSlice";
import ThinkingBlockPeek from "../mainInput/belowMainInput/ThinkingBlockPeek";
import StyledMarkdownPreview from "../StyledMarkdownPreview";
import { SessionChangesSummary } from "../../pages/gui/SessionChangesSummary";
import ConversationSummary from "./ConversationSummary";
import ResponseActions from "./ResponseActions";
import ThinkingIndicator from "./ThinkingIndicator";

interface StepContainerProps {
  item: ChatHistoryItem;
  index: number;
  isLast: boolean;
  latestSummaryIndex?: number;
}

export default function StepContainer(props: StepContainerProps) {
  const dispatch = useDispatch();
  const [isTruncated, setIsTruncated] = useState(false);
  const isStreaming = useAppSelector(
    (state) => selectActiveSession(state).isStreaming,
  );
  const activeSessionId = useAppSelector(
    (state) => selectActiveSession(state).id,
  );
  const history = useAppSelector((state) => selectActiveSession(state).history);
  const uiConfig = useAppSelector(selectUIConfig);

  // Calculate dimming and indicator state based on latest summary index
  const latestSummaryIndex = props.latestSummaryIndex ?? -1;
  const isBeforeLatestSummary =
    latestSummaryIndex !== -1 && props.index <= latestSummaryIndex;
  const isLatestSummary =
    latestSummaryIndex !== -1 && props.index === latestSummaryIndex;

  const historyItemAfterThis = useAppSelector(
    (state) => selectActiveSession(state).history[props.index + 1],
  );
  const showResponseActions =
    (props.isLast || historyItemAfterThis?.message.role === "user") &&
    !(props.isLast && (isStreaming || props.item.toolCallStates));

  // Kiro-style code blocks render their own outer border/background. The
  // `bg-background p-1` message shell would wrap them in a second frame, so
  // drop it when the message contains a fenced code block.
  const hasFencedCodeBlock = /```/.test(props.item.message?.content ?? "");

  useEffect(() => {
    if (!isStreaming) {
      const content = renderChatMessage(props.item.message).trim();
      const endingPunctuation = [".", "?", "!", "```", ":"];

      // If not ending in punctuation or emoji, we assume the response got truncated
      if (
        content.trim() !== "" &&
        !(
          endingPunctuation.some((p) => content.endsWith(p)) ||
          /\p{Emoji}/u.test(content.slice(-2))
        )
      ) {
        setIsTruncated(true);
      } else {
        setIsTruncated(false);
      }
    }
  }, [props.item.message.content, isStreaming]);

  // Files actually written/edited by THIS turn (not the whole session). The
  // backend's getSessionChangedFiles accumulates every file changed across the
  // entire conversation, so showing it under every last assistant reply made a
  // plain "hi" appear to modify earlier files. Derive this turn's paths from
  // tool call states, matching DeepAgentLLM's write tools.
  //
  // DeepAgent splits one turn into multiple assistant history items (thinking /
  // tool call / final text reply), so the write tool may live on an earlier
  // item than the final reply under which the summary is rendered. Determine
  // this item's turn by walking back to the preceding user message (index =
  // stable `turnId`, matching streamNormalInput's messageOptions.turnId), then
  // collect write paths from the whole turn up to the next user message.
  const { changedPaths, turnId, isTurnEnd } = useMemo(() => {
    const writeTools = new Set([
      "fs_write",
      "fs_append",
      "str_replace",
      "delete_file",
    ]);
    const paths: string[] = [];
    let from = props.index;
    while (from > 0 && history[from]?.message?.role !== "user") from--;
    const userIdx = history[from]?.message?.role === "user" ? from : -1;
    const start = userIdx >= 0 ? userIdx + 1 : props.index;
    let end = props.index + 1;
    while (end < history.length && history[end]?.message?.role !== "user") {
      end++;
    }
    for (let i = start; i < end; i++) {
      for (const state of history[i]?.toolCallStates ?? []) {
        const name = state.toolCall?.function?.name;
        if (!name || !writeTools.has(name)) continue;
        try {
          const args = JSON.parse(state.toolCall?.function?.arguments || "{}");
          const p =
            typeof args.filepath === "string"
              ? args.filepath
              : typeof args.path === "string"
                ? args.path
                : typeof args.targetFile === "string"
                  ? args.targetFile
                  : undefined;
          if (p) paths.push(p);
        } catch {
          /* unparseable args — skip */
        }
      }
    }
    return {
      changedPaths: paths,
      turnId: userIdx >= 0 ? String(userIdx) : undefined,
      // Render the summary once at the end of each turn: the very next item is
      // a user message or the end of history (no more assistant items in turn).
      isTurnEnd: end === props.index + 1,
    };
  }, [props.index, history]);

  function onDelete() {
    dispatch(deleteMessage(props.index));
  }

  function onContinueGeneration() {
    window.postMessage(
      {
        messageType: "userInput",
        data: {
          input: "Continue your response exactly where you left off:",
        },
      },
      "*",
    );
  }

  return (
    <div>
      <div
        className={`${hasFencedCodeBlock ? "" : "bg-background p-1"} ${isBeforeLatestSummary ? "opacity-35" : ""}`}
      >
        {uiConfig?.displayRawMarkdown ? (
          <pre className="text-2xs max-w-full overflow-x-auto whitespace-pre-wrap break-words p-4">
            {renderChatMessage(props.item.message)}
          </pre>
        ) : (
          <>
            {props.item.reasoning?.text?.trim() && (
              <ThinkingBlockPeek
                content={props.item.reasoning.text}
                index={props.index}
                prevItem={props.index > 0 ? props.item : null}
                inProgress={!props.item.reasoning?.endAt}
              />
            )}

            <StyledMarkdownPreview
              isRenderingInStepContainer
              source={stripImages(props.item.message.content)}
              itemIndex={props.index}
              isStreaming={isStreaming && props.isLast}
            />
          </>
        )}
        {props.isLast && <ThinkingIndicator historyItem={props.item} />}
      </div>

      {/* Kiro-style: the end-of-answer "file changes" collapsed strip sits
          directly under the reply text, BEFORE the response action icons. Shown
          at the end of EVERY turn (including historical ones) that wrote/edited
          files, addressing that turn's own layer via `turnId`. */}
      {isTurnEnd &&
        !(isStreaming && props.isLast) &&
        changedPaths.length > 0 && (
          <SessionChangesSummary
            visible
            sessionKey={activeSessionId ?? ""}
            onlyPaths={changedPaths}
            turnId={turnId}
          />
        )}

      {showResponseActions && (
        <div
          className={`mt-2 h-7 transition-opacity duration-300 ease-in-out ${isBeforeLatestSummary || isStreaming ? "opacity-35" : ""} ${isStreaming && "pointer-events-none cursor-not-allowed"}`}
        >
          <ResponseActions
            isTruncated={isTruncated}
            onDelete={onDelete}
            onContinueGeneration={onContinueGeneration}
            index={props.index}
            item={props.item}
            isLast={props.isLast}
          />
        </div>
      )}

      {/* Show compaction indicator for the latest summary */}
      {isLatestSummary && (
        <div className="mx-1.5 my-5">
          <div className="flex items-center">
            <div className="border-border flex-1 border-t border-solid"></div>
            <span className="text-description mx-3 text-xs">
              Previous Conversation Compacted
            </span>
            <div className="border-border flex-1 border-t border-solid"></div>
          </div>
        </div>
      )}

      {/* ConversationSummary is outside the dimmed container so it's always at full opacity */}
      <ConversationSummary item={props.item} index={props.index} />
    </div>
  );
}
