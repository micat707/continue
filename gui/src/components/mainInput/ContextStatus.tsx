import { selectActiveSession } from "../../redux/slices/sessionSlice";
import { useMemo, useRef } from "react";
import { useAppDispatch, useAppSelector } from "../../redux/hooks";
import { saveCurrentSession } from "../../redux/thunks/session";
import { useCompactConversation } from "../../util/compactConversation";
import { ToolTip } from "../gui/Tooltip";

const RADIUS = 6;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;
const SUMMARIZATION_THRESHOLD = 80;
const TRUNCATION_THRESHOLD = 95;

type HealthTier = "normal" | "warning" | "critical";

function classifyUsageTier(pct: number): HealthTier {
  if (pct >= TRUNCATION_THRESHOLD) return "critical";
  if (pct >= SUMMARIZATION_THRESHOLD) return "warning";
  return "normal";
}

// Kiro's context usage indicator (bundle `bke`/`fke` + 9223 live DOM):
// a 21x21 ring with r=6, dasharray=2πr, dashoffset=circumference*(1-pct/100),
// health tiers at 80% (auto-summarization soon) / 95% (nearly full), and a
// warning triangle once a threshold is crossed. The hover tooltip keeps our
// Compact / New session actions (Kiro's breakdown popover needs per-source
// conversation/MCP/steering percentages we don't track).
const ContextStatus = () => {
  const dispatch = useAppDispatch();
  const contextPercentage = useAppSelector(
    (state) => selectActiveSession(state).contextPercentage,
  );
  const selectedChatModel = useAppSelector(
    (state) => state.config.config.selectedModelByRole.chat?.model,
  );
  const previousHistoryLength = useRef<number | null>(null);
  const previousSelectedChatModel = useRef<string | null>(null);
  const history = useAppSelector((state) => selectActiveSession(state).history);

  const isDifferentModelAndSameHistory = useMemo(() => {
    if (!selectedChatModel) return false;
    if (previousHistoryLength.current !== history.length) {
      previousHistoryLength.current = history.length;
      previousSelectedChatModel.current = selectedChatModel;
      return false;
    }
    return previousSelectedChatModel.current !== selectedChatModel;
  }, [history.length, selectedChatModel]);

  const compactConversation = useCompactConversation();
  if (isDifferentModelAndSameHistory) return null;

  const available = contextPercentage !== undefined;
  const pct = Math.min(Math.max((contextPercentage ?? 0) * 100, 0), 100);
  const rounded = Math.round(pct);
  const tier = classifyUsageTier(pct);
  const suffix =
    tier === "critical"
      ? " - context nearly full"
      : tier === "warning"
        ? " - auto-summarization soon"
        : "";
  const ariaLabel = available
    ? `${rounded}% context used${suffix}`
    : "Context usage unavailable";

  const content = (
    <div className="context-usage-indicator-wrapper">
      <div
        className={`context-usage-indicator${available ? "" : "context-usage-indicator-empty"}`}
        data-health-tier={tier}
        role="meter"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={available ? pct : undefined}
        aria-label={ariaLabel}
      >
        {tier === "normal" ? (
          <svg viewBox="0 0 16 16" className="context-usage-indicator-svg">
            <circle
              cx="8"
              cy="8"
              r={RADIUS}
              className="context-usage-indicator-track"
            />
            {available && (
              <circle
                cx="8"
                cy="8"
                r={RADIUS}
                strokeDasharray={CIRCUMFERENCE}
                strokeDashoffset={CIRCUMFERENCE - (pct / 100) * CIRCUMFERENCE}
                className="context-usage-indicator-progress"
              />
            )}
          </svg>
        ) : (
          <svg
            width="14"
            height="14"
            viewBox="0 0 16 16"
            xmlns="http://www.w3.org/2000/svg"
            className="context-usage-indicator-warning"
          >
            <path
              d="M7.56 1.53a.5.5 0 0 1 .88 0l6.5 12A.5.5 0 0 1 14.5 14.5h-13a.5.5 0 0 1-.44-.97l6.5-12Z"
              fill="var(--vscode-agentInputNeededIcon-foreground, #ffcc00)"
            />
            <text
              x="8"
              y="12.5"
              textAnchor="middle"
              fill="currentColor"
              fontSize="9"
              fontWeight="bold"
            >
              !
            </text>
          </svg>
        )}
      </div>
    </div>
  );

  return (
    <ToolTip
      closeEvents={{ mouseleave: true, click: true, mouseup: false }}
      clickable
      content={
        <div className="flex flex-col gap-0 text-left text-xs">
          <span className="inline-block">{ariaLabel}.</span>
          <span className="inline-block">
            Auto-summarization at {SUMMARIZATION_THRESHOLD}%
          </span>
          {history.length > 0 && (
            <div className="flex flex-col gap-1 whitespace-pre">
              <div>
                <span
                  className="hover:text-link inline-block cursor-pointer underline"
                  onClick={() => compactConversation(history.length - 1)}
                >
                  Compact conversation
                </span>
                {"\n"}
                <span
                  className="hover:text-link inline-block cursor-pointer underline"
                  onClick={() => {
                    void dispatch(
                      saveCurrentSession({
                        openNewSession: true,
                        generateTitle: false,
                      }),
                    );
                  }}
                >
                  Start a new session
                </span>
              </div>
            </div>
          )}
        </div>
      }
    >
      {content}
    </ToolTip>
  );
};

export default ContextStatus;
