import { ToolCallState } from "core";
import { useEffect, useRef, useState } from "react";
import StyledMarkdownPreview from "../../../components/StyledMarkdownPreview";
import { GenericToolCallCard } from "./GenericToolCallCard";
import { GroupedToolCallHeader } from "./GroupedToolCallHeader";
import { UserInputCard } from "./UserInputCard";
import { isAgentSubtaskCard } from "./subtaskGrouping";
import { getKiroToolStatusClass, isKiroToolInProgress } from "./utils";

interface SubtaskToolCallProps {
  /** The parent invoke_sub_agent card (kind=agent-subtask). */
  toolCallState: ToolCallState;
  /** Flat children tagged with agentSubtaskId === toolCallState.toolCallId. */
  subtaskEntries: ToolCallState[];
  /** All groups, so nested subtask parents can find their grandchildren. */
  allGroups: Map<string, ToolCallState[]>;
  /** Unused placeholder kept for API symmetry; recursion uses allGroups. */
  toolCallStates?: ToolCallState[];
}

type SubagentArgs = {
  name?: string;
  subagent_type?: string;
  prompt?: string;
  description?: string;
  explanation?: string;
};

type SubagentResult = {
  __subagentV2?: boolean;
  name?: string;
  reasoning?: string;
  final?: string;
};

function parseSubagentResult(content: string): SubagentResult {
  try {
    const parsed = JSON.parse(content);
    if (parsed && typeof parsed === "object" && parsed.__subagentV2 === true) {
      return parsed as SubagentResult;
    }
  } catch {
    /* plain text result from older sessions */
  }
  return { final: content };
}

/**
 * Kiro SubtaskToolCall: an `invoke_sub_agent` card whose Details renders the
 * subagent's flat tool entries as a recursive nested group. Mirrors Kiro's
 * `SubtaskToolCall` component (`kiro-ui-agent-chat`): the children arrive as
 * independent tool_calls tagged with `_meta.kiro.agentSubtaskId`, are grouped
 * by the store, and render recursively (arbitrary depth).
 */
export function SubtaskToolCall({
  toolCallState,
  subtaskEntries,
  allGroups,
}: SubtaskToolCallProps) {
  const isDone = toolCallState.status === "done";
  const statusClass = getKiroToolStatusClass(toolCallState.status);
  const inProgress = isKiroToolInProgress(toolCallState.status);
  const args = toolCallState.parsedArgs as SubagentArgs | undefined;
  const name =
    (typeof args?.name === "string" && args.name) ||
    (typeof args?.subagent_type === "string" && args.subagent_type) ||
    toolCallState._meta?.kiro?.title ||
    "sub-agent";
  const prompt =
    (typeof args?.prompt === "string" && args.prompt) ||
    (typeof args?.description === "string" && args.description) ||
    (typeof args?.explanation === "string" && args.explanation) ||
    "";
  const result = parseSubagentResult(toolCallState.output?.[0]?.content ?? "");
  const reasoning = result.reasoning ?? "";
  const final = result.final ?? "";
  const children = subtaskEntries ?? [];
  const running = !isDone && children.length > 0;
  const hasTrace = Boolean(prompt || reasoning || final || children.length);

  // Kiro `Z0e`: the subtask Details render inside the outer collapsible and
  // stay visible while the sub-agent is streaming; no per-card chevron. Our
  // outer `expanded` therefore follows `running` until the user overrides it.
  // Kiro keeps the card OPEN once the run started — even after the sub-agent
  // finishes (CDP 实测：完成态的 Sub-agent 卡仍展示子工具列表), so we only
  // ever auto-OPEN, never auto-collapse.
  const [expanded, setExpanded] = useState(running);
  const [groupOpen, setGroupOpen] = useState(running);
  const userToggledDetails = useRef(false);
  const userToggledGroup = useRef(false);

  // Kiro's nested tool group follows the same rule: open while the parent
  // sub-agent is running and stay open after its result arrives.
  useEffect(() => {
    if (userToggledGroup.current) return;
    if (running) setGroupOpen(true);
  }, [running]);
  useEffect(() => {
    if (userToggledDetails.current) return;
    if (running) setExpanded(true);
  }, [running]);

  const renderChild = (child: ToolCallState) => {
    const fnName = child.toolCall?.function?.name;
    if (isAgentSubtaskCard(child)) {
      return (
        <SubtaskToolCall
          key={child.toolCallId}
          toolCallState={child}
          subtaskEntries={allGroups.get(child.toolCallId) ?? []}
          allGroups={allGroups}
        />
      );
    }
    if (fnName === "user_input") {
      return <UserInputCard key={child.toolCallId} toolCallState={child} />;
    }
    return <GenericToolCallCard key={child.toolCallId} toolCallState={child} />;
  };

  return (
    <div className="agent-outcome">
      <div
        className="agent-outcome-summary cursor-pointer"
        onClick={() => {
          userToggledDetails.current = true;
          setExpanded(!expanded);
        }}
        title="Toggle sub-agent details"
      >
        <span className={`agent-outcome-status ${statusClass}`}>
          <i
            className={`kiro-icon codicon ${
              inProgress ? "codicon-loading" : "codicon-eye"
            }`}
          />
        </span>
        {/* Kiro 实测（CDP）：summary title = "Sub-agent: <name>"，无 chevron。 */}
        <span className="tool-call-title">Sub-agent: {name}</span>
      </div>

      {hasTrace && (
        <div
          className="collapsible-content-wrapper"
          data-open={expanded ? "true" : "false"}
          aria-hidden={!expanded}
        >
          {/* Kiro `Z0e` details: a chronological stream — task prompt, then the
              grouped tool calls ("Running N tools"), then thought/result text.
              No Task/Thinking/Result labels; `.subtask-entries` spaces them. */}
          <div className="agent-outcome-details subtask-entries">
            {prompt && (
              <div className="whitespace-pre-wrap break-words">{prompt}</div>
            )}
            {children.length > 0 && (
              <div
                className="collapsible-container"
                data-open={groupOpen ? "true" : "false"}
              >
                <GroupedToolCallHeader
                  toolCallStates={children}
                  open={groupOpen}
                  running={running}
                  onToggle={() => {
                    userToggledGroup.current = true;
                    setGroupOpen(!groupOpen);
                  }}
                />
                <div
                  className="collapsible-content-wrapper"
                  data-open={groupOpen ? "true" : "false"}
                  aria-hidden={!groupOpen}
                >
                  {/* Kiro 实测（CDP）：`.collapsible-content`（pad 4px 8px 0px）
                      内层才是 `.tool-call-group-content`（flex column gap 4px），
                      两个 class 必须分属两层，合在一层会互相覆盖 padding/gap。 */}
                  <div className="collapsible-content">
                    <div className="tool-call-group-content">
                      {children.map((child) => (
                        <div className="tool-call-view" key={child.toolCallId}>
                          {renderChild(child)}
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              </div>
            )}
            {reasoning && (
              <div className="whitespace-pre-wrap break-words">{reasoning}</div>
            )}
            {final && (
              /* Kiro 实测（CDP）：final 报告是 details 末尾的 `.agent-message`
                 markdown 块（kiro-streaming-text），不是纯文本。 */
              <div className="agent-message">
                <StyledMarkdownPreview source={final} />
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export default SubtaskToolCall;
