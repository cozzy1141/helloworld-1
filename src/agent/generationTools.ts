/**
 * Generation-surface tool registry assembly (OA-GAP-Q1).
 *
 * Pi keeps one live registry per session: tools registered after startup are
 * refreshed immediately, `setActiveTools` changes the active set during a
 * run, and the new loadout reaches the next model request (see Pi docs
 * "Dynamic Tool Loading" / `prepareNextTurn` context replacement in
 * pi-agent-core). This module is the one-agent equivalent for the browser
 * shell: every generation turn assembles its declared tools from the live
 * sources at send time instead of pinning a snapshot at service creation.
 *
 * Sources, in priority order (first name wins, case-insensitive):
 *   1. base tools      — the ToolLoop `execute` tool over the browser-only
 *                        WebContainer/Pyodide/QuickJS backends (unchanged).
 *   2. task tools      — the goal-ledger tools (`create_task` … `list_tasks`)
 *                        bound to the shell's `TaskStore`. These run in the
 *                        browser against the local store; no backend needed.
 *   3. MCP tools       — whatever the MCP registry currently exposes
 *                        (`mcp__<server>__<tool>`, read-only gate already
 *                        applied by the registry). Read live on every
 *                        assembly, so servers connected, refreshed (tool
 *                        list changes) or removed after startup are reflected
 *                        from the next request on — no reload, no restart.
 *
 * Pure assembly only: this module executes nothing, opens no transport and
 * adds no server-side surface. Approval gating stays where it was
 * (`beforeToolCall` in the shell), so newly admitted tools do not bypass the
 * human decision point.
 */

import type { Tool } from "../contracts/tool.ts";
import { combineTools } from "../tools/mcpTools.ts";
import { TASK_TOOL_GUIDE, TASK_TOOL_NAMES, createTaskTools } from "../tools/taskTools.ts";
import type { TaskStore } from "./taskStore.ts";

export interface AssembleGenerationToolsOptions {
  /** Host tools that keep priority on name collisions (e.g. ToolLoop `execute`). */
  baseTools?: readonly Tool[];
  /** Goal-ledger store; task tools are assembled only when one is supplied. */
  taskStore?: TaskStore;
  /**
   * Session the task tools bind to. `create_task` links new tasks to it and
   * `list_tasks` filters to it (see `src/tools/taskTools.ts`). Defaults to
   * the session captured when the registry was created.
   */
  sessionId?: string;
  /** Live MCP tool source; invoked on every assembly, never cached here. */
  getMcpTools?: () => readonly Tool[];
  /** Static MCP snapshot alternative to `getMcpTools` (tests / fixed hosts). */
  mcpTools?: readonly Tool[];
  /** Set false to keep task tools out even when a store is supplied. Default true. */
  includeTaskTools?: boolean;
}

function taskToolsFor(
  options: AssembleGenerationToolsOptions,
  sessionIdOverride?: string,
): Tool[] {
  if (options.includeTaskTools === false || !options.taskStore) return [];
  return createTaskTools({
    store: options.taskStore,
    sessionId: sessionIdOverride ?? options.sessionId,
  });
}

/**
 * Assemble the tools declared to one generation request from the live
 * sources. `sessionIdOverride` lets the shell bind task tools to the session
 * active at send time (which may differ from the services-creation session
 * after a restore / new-session switch).
 */
export function assembleGenerationTools(
  options: AssembleGenerationToolsOptions,
  sessionIdOverride?: string,
): Tool[] {
  const mcpTools = options.getMcpTools ? options.getMcpTools() : (options.mcpTools ?? []);
  return combineTools(
    options.baseTools ?? [],
    taskToolsFor(options, sessionIdOverride),
    mcpTools,
  );
}

/**
 * A live generation-tool source for the shell: `tools()` re-assembles from
 * the underlying stores/registries on every call, so MCP servers added,
 * refreshed or removed after startup — and task-ledger writes — are visible
 * to the next generation request without recreating services.
 */
export interface GenerationToolSource {
  tools(sessionId?: string): Tool[];
}

export function createGenerationToolSource(
  options: AssembleGenerationToolsOptions,
): GenerationToolSource {
  return {
    tools(sessionId?: string): Tool[] {
      return assembleGenerationTools(options, sessionId);
    },
  };
}

/** True when the assembled set carries the goal-ledger tools. */
export function hasTaskTools(tools: readonly Tool[]): boolean {
  return tools.some((tool) => (TASK_TOOL_NAMES as readonly string[]).includes(tool.name));
}

/**
 * Pi appends an active tool's prompt guidelines to the system prompt only
 * while the tool is active. Mirror that for the ledger: append
 * `TASK_TOOL_GUIDE` exactly when task tools are in the assembled set, and
 * never twice.
 */
export function withTaskToolGuide(systemPrompt: string, tools: readonly Tool[]): string {
  if (!hasTaskTools(tools)) return systemPrompt;
  if (systemPrompt.includes(TASK_TOOL_GUIDE)) return systemPrompt;
  return systemPrompt ? `${systemPrompt}\n${TASK_TOOL_GUIDE}` : TASK_TOOL_GUIDE;
}

/**
 * Change-detection signature for the per-turn refresh in `runGenerationTurn`:
 * names, descriptions and parameter schemas decide identity. `execute`
 * closures are deliberately excluded — re-adapting on every turn is cheap,
 * redeploying the context on every call is not.
 */
export function generationToolsSignature(tools: readonly Tool[]): string {
  return tools
    .map((tool) => `${tool.name}\n${tool.description}\n${JSON.stringify(tool.paramsSchema ?? {})}`)
    .join("\n---\n");
}

export { TASK_TOOL_GUIDE, TASK_TOOL_NAMES };
