/**
 * `user_input` tool — Kiro-aligned interactive user input.
 *
 * Model-facing name / description / schema are verbatim from Kiro's
 * `extension.js` (jFr definition, ~line 14557). The executor does NOT answer
 * the question itself: it asks the GUI (via the shared HITL protocol bridge) to
 * render the question inline in the chat and suspends until the user replies.
 *
 * Flow:
 *   1. Model calls `user_input` with { question, options?, reason?, metadata? }.
 *   2. `requestUserInput()` posts a `userInputRequested` message carrying a
 *      requestId + parsed options, and registers a pending promise.
 *   3. GUI renders an inline QuestionCard in the tool-call row; the user picks
 *      an option (and optional sub-options), types a free-form answer, or skips.
 *   4. GUI posts `userInputResponse` with the same requestId; the bridge
 *      resolves the promise; the tool returns Kiro's answer format.
 */

import { z } from "zod";
import { randomUUID } from "crypto";
import type { VsCodeWebviewProtocol } from "../webviewProtocol";

// ---- Model-facing schema (verbatim field names/descriptions from Kiro) ----

const subOptionSchema = z
  .object({
    title: z.string().describe("The display title for this sub-option"),
    description: z
      .string()
      .describe("Optional description of this sub-option")
      .optional(),
  })
  .describe("Nested toggle options shown when this option is selected");

const optionObjectSchema = z.object({
  title: z.string().describe("The display title for this option"),
  description: z
    .string()
    .describe("Optional detailed description of this option")
    .optional(),
  recommended: z
    .boolean()
    .describe("Whether this option is recommended")
    .optional(),
  subOptions: z
    .array(subOptionSchema)
    .describe("Nested toggle options shown when this option is selected")
    .optional(),
  subOptionsLabel: z
    .string()
    .describe("Label for the sub-options section")
    .optional(),
});

export const USER_INPUT_DESCRIPTION = [
  "This tool allows you to get input from the user. You should use this tool if you are stuck and need user input to move forward, or if you want to get more details in addition to the user's request.",
  "  The user has a free text box that they are able to reply to your questions in.",
  "",
  "    * Tool Behavior:*",
  "- This tool enables interactive user input collection during execution",
  "- Use this tool when additional information is needed to proceed with a task",
  "- The user will be forced to answer or skip the question to proceed",
  "- If the user is ready to move on to the next phase, consider them to have answered your previous question in the affirmative and proceed",
  "    ",
  "    * Question Formatting:*",
  "- Format your questions using markdown bold syntax (**question text**) to make them stand out to the user",
  "- This helps users quickly identify what you're asking them",
  "- CRITICAL: the interactive card can only render choices from `questions` or `options`. If you need several answers (e.g. a numbered list of '?'), you MUST use the `questions` array — one item per question, each with its own `options`. NEVER put multiple questions into a single `question` string without `options`.",
  "    ",
  "    * Options Support:*",
  "- You can optionally provide predefined choices using the 'options' parameter",
  "- Users will see these as selectable options but can also provide free text responses",
  "- Use options when you want to guide the user toward specific choices while still allowing flexibility",
  "    ",
  "    * Sub-Options Support:*",
  "- Options can have nested 'subOptions' that appear as toggles when the parent option is selected",
  "- Use subOptions to collect additional preferences when a specific option is chosen",
  '- The response will include selected sub-options in brackets, e.g., "Option [SubOption1, SubOption2]"',
  "    ",
  "    * Size Limits (IMPORTANT):*",
  "- Keep the WHOLE call compact: question text short (**bold**), option titles a few words, option descriptions one short sentence",
  "- Very long tool-call arguments can be truncated by the provider mid-JSON, which aborts the entire turn",
  "- For many questions (e.g. spec clarification intake), do NOT stack 8+ verbose questions into one call — split into 2-3 smaller user_input calls, or cap the `questions` array at 5 items with terse options",
].join("\n");

/** One question inside a multi-question card (Kiro-style batched intake). */
const questionItemSchema = z.object({
  question: z
    .string()
    .describe("The question text, in markdown bold (**...**) to stand out."),
  options: z
    .array(z.union([z.string(), optionObjectSchema]))
    .min(1, "At least one option is required to render a choice card")
    .describe("2-5 choices for THIS question (strings or option objects)."),
  multiple: z
    .boolean()
    .optional()
    .describe(
      "Set true to allow selecting several options for THIS question (e.g. 'core features (multi-select)'). Defaults to single-select.",
    ),
});

export const userInputSchema = z.object({
  question: z
    .string()
    .describe(
      "Describe the question you would like to ask the user. This question will be presented to the user when you use this tool. Format questions in bold using markdown syntax (**question text**) to make them stand out. For multi-question intake, put a short heading here (e.g. '**Confirm spec setup**') and fill `questions` with the actual items.",
    ),
  options: z
    .array(z.union([z.string(), optionObjectSchema]))
    .min(1, "At least one option is required — the UI needs choices to render")
    .describe(
      "REQUIRED when `questions` is absent: 2-5 predefined choices for the user to select from. Can be simple strings or objects with title, description, recommended, and subOptions fields. You MUST provide options for every question — including a sensible default plus 'Other (type below)' or 'Skip questions' for open-ended ones. A call without options cannot be rendered as an interactive card.",
    )
    .optional(),
  questions: z
    .array(questionItemSchema)
    .min(1)
    .optional()
    .describe(
      "OPTIONAL: multiple questions gathered in ONE interactive card. Each item has its own `question` + `options`; the GUI renders them stacked and scrollable with a single Submit. Prefer this over several sequential user_input calls. When present, the top-level `question`/`options` are ignored.",
    ),
  reason: z
    .enum(["general-question"])
    .describe("The reason the user is being asked for input")
    .optional(),
  metadata: z
    .object({
      featureName: z
        .string()
        .nullish()
        .describe(
          'The feature name in kebab-case format (e.g., "user-authentication")',
        ),
    })
    .describe("Optional metadata for specific question types")
    .optional(),
});

export type UserInputAnswer = {
  /** Selected option title (or free-form text). In multi-question mode this is
   * the joined "Q1: ...\nQ2: ..." string built by the GUI. */
  answer: string;
  /** Sub-option titles selected under the chosen option. */
  subOptions?: string[];
  /** True when the user clicked Cancel/Skip instead of answering. */
  skipped?: boolean;
};

// ---- Bridge: pending requests keyed by requestId ----

type Pending = {
  resolve: (a: UserInputAnswer) => void;
  reject: (e: Error) => void;
};
const pending = new Map<string, Pending>();
let protocol: VsCodeWebviewProtocol | null = null;

/**
 * Kiro `handleUserInputAction` emits a synthetic `tool_call` sessionUpdate
 * BEFORE asking the user, so the GUI always has a toolCallState to mount the
 * question card on. Our `user_input` can run inside a sub-agent, where the real
 * toolCall chunk never reaches the GUI stream (subagentProducer runs after
 * toolProducer, which is blocked waiting for this tool's output) — the card
 * would never mount and the turn hangs until the 180s watchdog aborts it.
 *
 * The active DeepAgent turn registers an emitter here; requestUserInput calls
 * it first to push that synthetic card. This is a no-op outside DeepAgent
 * turns (ChatPanel, tests), where the normal toolCall stream already mounts it.
 */
export type UserInputCardEmitter = (info: {
  requestId: string;
  input: z.infer<typeof userInputSchema>;
}) => void;
let cardEmitter: UserInputCardEmitter | null = null;

export function setUserInputCardEmitter(
  emitter: UserInputCardEmitter | null,
): void {
  cardEmitter = emitter;
}

/** Notified when a question settles (answer / skip / abort), so the DeepAgent
 * turn can stop the keep-alive heartbeat it started when emitting the card. */
let settleHook: ((requestId: string) => void) | null = null;
export function setUserInputSettleHook(
  hook: ((requestId: string) => void) | null,
): void {
  settleHook = hook;
}

/**
 * Mirrors Kiro's "next-phase" fallback: if the question can never reach the
 * user (no webview or send failure), advance the agent instead of leaving the
 * run stalled forever. formatUserInputResult maps `skipped` to Kiro's exact
 * "User is ready to move on to the next phase" text.
 */
const NEXT_PHASE_ANSWER: UserInputAnswer = {
  answer: "",
  subOptions: [],
  skipped: true,
};

/** Settle a pending question exactly once. */
function settlePending(
  requestId: string,
  outcome: { resolve: UserInputAnswer } | { reject: Error },
): void {
  const p = pending.get(requestId);
  if (!p) return;
  pending.delete(requestId);
  try {
    settleHook?.(requestId);
  } catch {
    /* hook is best-effort bookkeeping (heartbeat stop) */
  }
  if ("resolve" in outcome) p.resolve(outcome.resolve);
  else p.reject(outcome.reject);
}

export function setUserInputProtocol(p: VsCodeWebviewProtocol): void {
  protocol = p;
}

/**
 * A bare call: `question` text present but NEITHER `questions` nor `options`.
 * The interactive card needs choices; Kiro's models always send options, so
 * these get a soft retry asking the model for CONCRETE choices.
 */
export function isBareUserInput(
  input: z.infer<typeof userInputSchema>,
): boolean {
  const hasQuestions =
    Array.isArray(input.questions) && input.questions.length > 0;
  if (hasQuestions || input.options?.length) return false;
  return !!(input.question ?? "").trim();
}

/**
 * LAST-RESORT coercion for a bare question (used only when the model ignored
 * the retry hint — see isBareUserInput). Splits a numbered / newline /
 * full-width-？ list into individual questions with generic answer options.
 * The generic options carry no real recommendations, which is why this is a
 * fallback and not the primary behavior.
 */
export function coerceBareUserInput(
  input: z.infer<typeof userInputSchema>,
): z.infer<typeof userInputSchema> | null {
  const raw = (input.question ?? "").trim();
  if (!raw) return null;

  const parts = raw
    .split(/\n+|(?<=[？?])\s*(?=\d+[.、)])/)
    .map((s) =>
      s
        .replace(/^\s*\d+\s*[.、)]\s*/, "")
        .replace(/^\s*[-*]\s*/, "")
        .trim(),
    )
    .filter((s) => s.length > 0);

  const items = (parts.length > 1 ? parts : [raw])
    .filter((s) => s.length > 0)
    .slice(0, 8)
    .map((q) => ({
      question: `**${q.replace(/^\*\*|\*\*$/g, "")}**`,
      options: ["我来一起说明", "我来分别说明", "跳过此问题"],
    }));

  return {
    question: input.question,
    questions: items,
    reason: input.reason,
    metadata: input.metadata,
  };
}

/**
 * Soft error (returned as a ToolMessage, never thrown) for a bare question
 * call: teaches the model the exact shape so the RETRY carries real,
 * decision-ready options instead of the generic placeholders.
 */
export const USER_INPUT_OPTIONS_REQUIRED_MESSAGE =
  "user_input was called with a bare `question` but NO `options`/`questions`, " +
  "so the interactive card has no real answer choices to show. Call user_input " +
  "AGAIN with the same question plus 2-5 CONCRETE options derived from it, e.g. " +
  '{"question": "**技术栈偏好?**", "options": ["Electron 跨平台", "Tauri 轻量", "原生 Win32"]}. ' +
  "Options must be real, decision-ready choices — never generic placeholders. " +
  "For several questions use the `questions` array instead: " +
  '[{"question": "**...**", "options": ["A", "B"]}, ...].';

/** Soft error text (returned as a ToolMessage, never thrown) for a malformed
 * call that could not be normalized — lets the model retry without aborting. */
export const USER_INPUT_MALFORMED_MESSAGE =
  "user_input had no 'questions'/'options' and the question text was empty. " +
  "Call user_input again with either `questions` ([{question, options}]) or " +
  "2-5 `options` that fit the question.";

/** Ask the GUI to render the question inline and wait for the user's answer. */
export function requestUserInput(
  input: z.infer<typeof userInputSchema>,
  sessionId: string | undefined,
  signal?: AbortSignal,
): Promise<UserInputAnswer> {
  // Reject calls with neither `questions` nor `options` BEFORE creating the
  // pending promise (which would otherwise hang forever). The thrown error
  // flows back to the agent as a ToolMessage so the model can retry with
  // concrete options.
  const hasQuestions =
    Array.isArray(input.questions) && input.questions.length > 0;
  if (!hasQuestions && !input.options?.length) {
    console.error(
      "[userInputTool] REJECT malformed user_input (no questions/options) | session=" +
        String(sessionId ?? "none") +
        " | input=" +
        JSON.stringify(input).slice(0, 500),
    );
    throw new Error(
      "user_input was called WITHOUT 'questions' or the required 'options' array. " +
        "Call user_input AGAIN and pass either `questions` (an array of " +
        "{question, options} to gather several answers in one card) or 2-5 " +
        "concrete `options` that fit the question. The interactive card " +
        "cannot render choices otherwise.",
    );
  }

  const requestId = randomUUID();
  const promise = new Promise<UserInputAnswer>((resolve, reject) => {
    pending.set(requestId, { resolve, reject });
    if (signal) {
      const onAbort = () => {
        if (!pending.has(requestId)) return;
        // Kiro `tryCancel()` on abort: unblock the waiting question as a
        // next-phase skip so the agent loop can unwind instead of hanging on
        // a rejected tool call after the user pressed Stop.
        settlePending(requestId, { resolve: NEXT_PHASE_ANSWER });
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
  });

  const normalizeOptions = (
    opts: Array<string | z.infer<typeof optionObjectSchema>>,
  ) =>
    opts.map((o) =>
      typeof o === "string"
        ? { title: o }
        : {
            title: o.title,
            description: o.description,
            recommended: o.recommended,
            subOptions: o.subOptions,
            subOptionsLabel: o.subOptionsLabel,
          },
    );
  const normalizedOptions = normalizeOptions(input.options ?? []);
  const normalizedQuestions = hasQuestions
    ? input.questions!.map((q) => ({
        question: q.question,
        options: normalizeOptions(q.options),
        multiple: q.multiple,
      }))
    : undefined;

  if (!protocol) {
    console.warn(
      "[userInputTool] !! no webview protocol — auto-advancing | requestId=" +
        requestId,
    );
    settlePending(requestId, { resolve: NEXT_PHASE_ANSWER });
    return promise;
  }

  console.log(
    "[userInputTool] >>> question sent to GUI | requestId=" +
      requestId +
      (normalizedQuestions ? ` questions=${normalizedQuestions.length}` : ""),
    input.question.slice(0, 200),
  );
  // Kiro `handleUserInputAction`: emit the tool_call card FIRST, then ask.
  // Without this, a sub-agent's user_input has no chunk to mount the card on
  // and the question message lands in the GUI with no listener to render it.
  cardEmitter?.({ requestId, input });
  void protocol
    .request("userInputRequested", {
      requestId,
      sessionId,
      question: input.question,
      options: normalizedOptions,
      questions: normalizedQuestions,
      reason: input.reason,
    })
    .catch((e) => {
      const err = e instanceof Error ? e : new Error(String(e));
      // Do NOT settle pending here. The inline card registers its
      // `userInputRequested` listener in useEffect — one frame AFTER the
      // streamed toolCall chunk mounts it — so `respond` can legitimately be
      // absent even though the card is rendered and the user will answer via
      // `userInputResponse`. Settling here would clear the real pending
      // request and make that answer look "unknown/stale".
      console.warn(
        "[userInputTool] userInputRequested had no responder |",
        err.message,
      );
    });
  return promise;
}

/** Resolve a pending question (called from VsCodeMessenger on GUI response). */
export function resolveUserInput(
  requestId: string,
  answer: UserInputAnswer,
  _sessionId?: string,
): void {
  let id = requestId;
  if (!pending.has(id)) {
    // When the event/useEffect race is lost, the inline card falls back to the
    // synthetic "pending" requestId, and stale aborted questions can also
    // leave entries behind. A user_input tool is awaited one at a time, so the
    // OLDEST pending entry is the one the visible card is answering — settle
    // it rather than leaving the agent blocked forever (which looked like a
    // hang after Submit).
    if (pending.size >= 1) {
      id = [...pending.keys()][0];
      console.warn(
        `[userInputTool] requestId '${requestId}' unknown; using oldest pending '${id}' (pending.size=${pending.size})`,
      );
    } else {
      console.warn(
        "[userInputTool] !! answer for unknown/stale requestId (no pending)",
        requestId,
      );
      return;
    }
  }
  console.log("[userInputTool] <<< answer from GUI |", JSON.stringify(answer));
  settlePending(id, { resolve: answer });
}

/** Abort all pending questions (e.g. user pressed Stop). */
export function cancelUserInput(reason: string, sessionId?: string): void {
  // When sessionId is provided callers pass it only for filtering at a higher
  // level; here cancel all pending to avoid dangling tool calls.
  for (const requestId of [...pending.keys()]) {
    settlePending(requestId, { reject: new Error(reason) });
  }
}

/** Format Kiro's tool result text from the user's answer. */
export function formatUserInputResult(
  input: z.infer<typeof userInputSchema>,
  answer: UserInputAnswer,
): string {
  if (answer.skipped) {
    return "Question ID: 0\nResponse: User is ready to move on to the next phase";
  }
  let response = answer.answer;
  if (answer.subOptions && answer.subOptions.length > 0) {
    response += ` [${answer.subOptions.join(", ")}]`;
  }
  return `Question ID: 0\nResponse: ${response}`;
}
