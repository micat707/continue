/**
 * Shared tool assembly for every surface.
 *
 * Mirrors Kiro's split: a single tool list built from surface-independent
 * definitions + surface-registered executors. Previously `DeepAgentLLM.ts` and
 * `DeepAgentChatPanel.ts` each duplicated the same array; both now call this
 * factory with their own `AcpSurface`, so adding/aligning a tool happens once.
 *
 * Tools migrated to the ACP bridge are registered here. Un-migrated tools keep
 * their self-contained factories and are simply appended — the bridge is
 * additive and does not require a big-bang rewrite.
 */

import type { StructuredToolInterface } from "@langchain/core/tools";
import { DynamicStructuredTool } from "@langchain/core/tools";
import { z } from "zod";
import { AcpToolRegistry, type AcpSurface } from "./acpToolBridge";
import { WEB_FETCH_DEFINITION, webFetchExecutor } from "./webFetchTool";
import {
  createBackgroundProcessTools,
  getActiveTurnAbort,
} from "./workspaceBackend";
import { createWebSearchTools } from "./webSearchTool";
import { createSpecTools } from "./specTools";
import {
  createStartSpecWorkflowTool,
  createRunSpecTasksTool,
  type SpecWorkflowController,
} from "./specWorkflow";
import {
  createKiroExtraTools,
  type KiroExtraToolsDeps,
} from "./kiroExtraTools";
import {
  USER_INPUT_DESCRIPTION,
  USER_INPUT_MALFORMED_MESSAGE,
  USER_INPUT_OPTIONS_REQUIRED_MESSAGE,
  userInputSchema,
  requestUserInput,
  formatUserInputResult,
  isBareUserInput,
  coerceBareUserInput,
} from "./userInputTool";

/** Two-strike tracker for bare `question`-only user_input calls (see the
 * tool func): first strike → soft retry teaching the options shape; second
 * strike for the same question → generic coercion fallback. Entries are
 * pruned after 10 minutes. */
const bareRetries = new Map<string, { count: number; ts: number }>();
import type { ContinueConfig } from "core";
import { buildMcpLangChainTools } from "./toolAdapter";

export interface AcpToolKitOptions {
  surface: AcpSurface;
  sessionId: string;
  rootOverride?: string;
  specController: SpecWorkflowController;
  kiroExtraDeps: KiroExtraToolsDeps;
  /** IDE-only: reads the unified tool catalogue (config.tools); absent in ChatPanel. */
  getConfig?: () => Promise<ContinueConfig | undefined>;
}

export function createDeepAgentTools(
  options: AcpToolKitOptions,
): StructuredToolInterface[] {
  const registry = new AcpToolRegistry({
    surface: options.surface,
    sessionId: options.sessionId,
    workspaceRoot: options.rootOverride,
  });

  // ACP-bridged tools: one definition, surface-registered executor.
  registry.define(WEB_FETCH_DEFINITION, webFetchExecutor);

  // Self-contained tools (not yet on the bridge).
  const userInputTool = new DynamicStructuredTool({
    name: "user_input",
    title: "User Input",
    description: USER_INPUT_DESCRIPTION,
    schema: userInputSchema,
    func: async (input: z.infer<typeof userInputSchema>) => {
      // Bare `question`-only calls (no options/questions — a Qwen3-Coder quirk)
      // get a soft retry that teaches the exact shape, so the NEXT call carries
      // REAL, decision-ready options. If the model sends the SAME bare
      // question again (ignored the hint), fall back to the generic coercion
      // so the user is never stuck on a loop. Malformed-but-empty input always
      // returns the soft malformed message. Nothing here throws (a throw used
      // to surface as "DeepAgent interrupted" and end the turn).
      if (isBareUserInput(input)) {
        const key = (input.question ?? "").trim().slice(0, 160);
        const prev = bareRetries.get(key);
        const now = Date.now();
        // Prune stale entries (10 min) so the map cannot grow unbounded.
        for (const [k, v] of bareRetries) {
          if (now - v.ts > 600_000) bareRetries.delete(k);
        }
        const fresh = prev && now - prev.ts <= 600_000;
        if (fresh) {
          // Second strike for the same bare question: the model ignored the
          // hint — fall back to the generic coercion instead of looping.
          const coerced = coerceBareUserInput(input);
          if (coerced) {
            const answer = await requestUserInput(
              coerced,
              options.sessionId,
              getActiveTurnAbort(),
            );
            return formatUserInputResult(coerced, answer);
          }
          return USER_INPUT_MALFORMED_MESSAGE;
        }
        bareRetries.set(key, { count: (prev?.count ?? 0) + 1, ts: now });
        return USER_INPUT_OPTIONS_REQUIRED_MESSAGE;
      }
      const answer = await requestUserInput(
        input,
        options.sessionId,
        getActiveTurnAbort(),
      );
      return formatUserInputResult(input, answer);
    },
  });

  return [
    ...registry.tools(),
    userInputTool,
    ...createBackgroundProcessTools(),
    ...createWebSearchTools(),
    ...createSpecTools(),
    createStartSpecWorkflowTool(options.specController),
    createRunSpecTasksTool(options.specController),
    ...createKiroExtraTools(options.kiroExtraDeps),
  ];
}

/**
 * Async variant used by the IDE harness: appends MCP tools discovered through
 * the LangChain adapter so they execute inside the DeepAgent agent loop rather
 * than Continue's `tools/call` path. The ChatPanel keeps the synchronous
 * factory because it has no MCP config to honour.
 */
export async function createDeepAgentToolsAsync(
  options: AcpToolKitOptions,
): Promise<{
  tools: StructuredToolInterface[];
  mcpInfo: Array<{ name: string; requiresApproval: boolean }>;
}> {
  const base = createDeepAgentTools(options);
  if (!options.getConfig) return { tools: base, mcpInfo: [] };

  const config = await options.getConfig();
  if (!config) return { tools: base, mcpInfo: [] };

  // MCP tools come from the unified catalogue (config.tools), not a second
  // discovery pass. Continue has already connected to each server.
  const mcpTools = buildMcpLangChainTools(config);
  const protectedServerIds = new Set(
    (config.mcpServerStatuses ?? [])
      .filter((s) => s.isProtectedResource)
      .map((s) => s.id),
  );
  const mcpInfo = mcpTools.map((t) => ({
    name: t.name,
    requiresApproval: [...protectedServerIds].some((id) =>
      t.name.startsWith(`mcp__${id.replace(/[^a-zA-Z0-9_-]/g, "_")}__`),
    ),
  }));
  return { tools: [...base, ...mcpTools], mcpInfo };
}
