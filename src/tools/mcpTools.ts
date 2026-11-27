/**
 * MCP tools for the agent (Wave 2, Phase 8).
 *
 * Each MCP tool is exposed to the model under a namespaced name
 * `mcp__<server>__<tool>` so it can never collide with the Skills loader's
 * `skill_<name>` tools (and `combineTools` still dedupes by name as a belt).
 *
 * Read-only first: a tool is exposed only when the server annotates it
 * `readOnlyHint: true`. Tools whose annotation is missing or false are treated
 * as write-capable and stay hidden until named in `allowWriteTools` — mirroring
 * the reference filesystem server's `--read-only` (it registers only
 * `readOnlyHint: true` tools) and the GitHub MCP server's rule that
 * `--read-only` beats an explicit `--tools` request. `readOnlyMode` is a hard
 * switch that hides write tools even when allowlisted (defense in depth).
 *
 * Metering: an MCP tool call's result tokens (and any server-reported cost) can
 * be recorded into the turn ledger via `accountMcpToolUsage`, or surfaced through
 * `onUsage`. Provider-attempt usage is still counted by the provider layer; this
 * only adds the tool-side text that lands in context, so the turn panel reflects
 * the full turn.
 *
 * Shapes follow the frozen `src/contracts/tool.ts`, so the host hands these to
 * `adaptTool()` in `src/agent/agent.ts` unchanged.
 */

import type { JsonValue, ParamsSchema, Tool, ToolResult, ToolResultText } from "../contracts/tool.ts";
import type { LedgerEntry, UsageLedger } from "../providers/metering.ts";
import type { McpCallToolResult, McpToolDef } from "../mcp/client.ts";
import { sanitizeToolName } from "../skills/loader.ts";

/** The subset of `McpClient` this adapter needs (keeps tests dependency-light). */
export interface McpClientLike {
  readonly server: string;
  listTools(signal?: AbortSignal): Promise<McpToolDef[]>;
  callTool(
    name: string,
    args?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<McpCallToolResult>;
}

export interface McpToolSource {
  /** Allowlisted server id (already lower-case-safe). */
  server: string;
  client: McpClientLike;
}

export interface McpToolUsage {
  server: string;
  /** Server-side tool name. */
  tool: string;
  /** Namespaced agent tool name. */
  name: string;
  toolCallId: string;
  /** Estimated tokens of the result text fed back to the model. */
  tokens: number;
  /** Cost reported by the server via `_meta`, else 0. */
  cost: number;
  isError: boolean;
}

export interface CreateMcpToolsOptions {
  sources: McpToolSource[];
  /** Hard gate: when true, write tools are never exposed, even if allowlisted. */
  readOnlyMode?: boolean;
  /**
   * Explicit allowlist of write-capable tools to expose. Accepts the server-side
   * tool name, the namespaced name, or `server:tool` (case-insensitive).
   */
  allowWriteTools?: string[];
  /** Record tool usage into a turn ledger (optional). */
  ledger?: UsageLedger;
  /** Turn id for ledger accounting; required together with `ledger`. */
  turnId?: string;
  /** Usage callback fired for every tool call (optional). */
  onUsage?: (usage: McpToolUsage) => void;
  /** Token estimator for the result text. Default `ceil(chars / 4)`. */
  estimateTokens?: (text: string) => number;
  /** Clock for ledger entries. */
  now?: () => number;
}

const MCP_PREFIX = "mcp";
/** Synthetic attempt base so MCP tool rows sort after real provider attempts. */
const MCP_ATTEMPT_BASE = 1_000_000;

/** Build the agent-facing name: `mcp__<server>__<tool>` (collapsed, lower-case). */
export function mcpToolName(server: string, tool: string): string {
  const s = sanitizeToolName(server) || "server";
  const t = sanitizeToolName(tool) || "tool";
  return `${MCP_PREFIX}__${s}__${t}`;
}

export function isReadOnlyTool(tool: McpToolDef): boolean {
  return tool.annotations?.readOnlyHint === true;
}

function asStringSet(list: string[] | undefined): Set<string> {
  return new Set((list ?? []).map((item) => item.trim().toLowerCase()).filter(Boolean));
}

function writeAllowed(server: string, tool: string, name: string, allow: Set<string>): boolean {
  return (
    allow.has(tool.toLowerCase()) ||
    allow.has(name.toLowerCase()) ||
    allow.has(`${server}:${tool}`.toLowerCase())
  );
}

function toParamsSchema(inputSchema: unknown): ParamsSchema {
  if (inputSchema && typeof inputSchema === "object") {
    const schema = inputSchema as Record<string, unknown>;
    if (schema.type === "object") return schema as unknown as ParamsSchema;
  }
  // Unknown/absent schema: accept any object so the call is not rejected locally.
  return { type: "object", additionalProperties: true };
}

function blockToText(block: { type: string; text?: string; [key: string]: unknown }): string {
  if (block.type === "text" && typeof block.text === "string") return block.text;
  try {
    return `[${block.type}] ${JSON.stringify(block).slice(0, 4000)}`;
  } catch {
    return `[${block.type}]`;
  }
}

function contentToText(result: McpCallToolResult): string {
  const blocks = Array.isArray(result?.content) ? result.content : [];
  const text = blocks.map(blockToText).filter((part) => part.length > 0).join("\n\n");
  if (text.trim()) return text;
  if (result?.structuredContent !== undefined) {
    try {
      return JSON.stringify(result.structuredContent);
    } catch {
      return String(result.structuredContent);
    }
  }
  return result?.isError ? "MCP tool reported an error" : "(empty MCP result)";
}

function serverCost(result: McpCallToolResult): number {
  const meta = result?._meta as { cost?: unknown; usage?: { cost?: unknown } } | undefined;
  const direct = meta?.cost;
  if (typeof direct === "number" && Number.isFinite(direct) && direct >= 0) return direct;
  const nested = meta?.usage?.cost;
  if (typeof nested === "number" && Number.isFinite(nested) && nested >= 0) return nested;
  return 0;
}

function defaultEstimate(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * Record one MCP tool call into a turn ledger. The entry lives under the turn's
 * `kind: "turn"` rows so `turn(turnId).total` includes the tool spend; its
 * synthetic attempt number keeps it after real provider attempts.
 */
export function accountMcpToolUsage(
  ledger: UsageLedger,
  options: {
    turnId: string;
    server: string;
    tool: string;
    toolCallId: string;
    tokens: number;
    cost?: number;
    at?: number;
  },
): void {
  const mcpRows =
    ledger.turn(options.turnId)?.attempts.filter((attempt) => attempt.provider.startsWith("mcp:")).length ?? 0;
  const entry: LedgerEntry = {
    usageId: `turn:${options.turnId}:mcp:${options.server}:${options.tool}:${options.toolCallId}`,
    kind: "turn",
    turnId: options.turnId,
    provider: `mcp:${options.server}`,
    model: options.tool,
    attempt: MCP_ATTEMPT_BASE + mcpRows,
    usage: {
      input: Math.max(0, Math.trunc(options.tokens)),
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cost: Math.max(0, options.cost ?? 0),
    },
    costSource: (options.cost ?? 0) > 0 ? "provider" : "none",
    at: options.at ?? Date.now(),
  };
  ledger.record(entry);
}

/** Merge tool sources (e.g. Skills + MCP) into one list, dropping duplicate names (first wins). */
export function combineTools(...sources: ReadonlyArray<readonly Tool[]>): Tool[] {
  const seen = new Set<string>();
  const out: Tool[] = [];
  for (const source of sources) {
    for (const tool of source) {
      const key = tool.name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(tool);
    }
  }
  return out;
}

/**
 * List the MCP tools that will be exposed for a source, applying the read-only
 * gate. Useful for UI / diagnostics without building execute closures.
 */
export function selectExposedTools(
  server: string,
  tools: McpToolDef[],
  options: Pick<CreateMcpToolsOptions, "readOnlyMode" | "allowWriteTools"> = {},
): Array<{ def: McpToolDef; name: string; readOnly: boolean }> {
  const allow = asStringSet(options.allowWriteTools);
  const out: Array<{ def: McpToolDef; name: string; readOnly: boolean }> = [];
  const used = new Set<string>();
  for (const def of tools) {
    if (!def || typeof def.name !== "string" || !def.name) continue;
    const name = mcpToolName(server, def.name);
    if (used.has(name)) continue;
    const readOnly = isReadOnlyTool(def);
    if (!readOnly) {
      if (options.readOnlyMode) continue;
      if (!writeAllowed(server, def.name, name, allow)) continue;
    }
    used.add(name);
    out.push({ def, name, readOnly });
  }
  return out;
}

function buildTool(
  source: McpToolSource,
  def: McpToolDef,
  name: string,
  options: CreateMcpToolsOptions,
  estimate: (text: string) => number,
): Tool {
  const server = source.server;
  const readOnly = isReadOnlyTool(def);
  const readOnlyNote = readOnly ? "Read-only." : "Write-capable (explicitly allowlisted).";
  return {
    name,
    label: `MCP: ${server}/${def.name}`,
    description: `${def.description ?? `MCP tool ${def.name}`} (via ${server}; ${readOnlyNote})`,
    paramsSchema: toParamsSchema(def.inputSchema),
    async execute(toolCallId, params, signal): Promise<ToolResult> {
      const args = (params ?? {}) as Record<string, unknown>;
      let result: McpCallToolResult;
      try {
        result = await source.client.callTool(def.name, args, signal);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const code =
          error && typeof error === "object" && "code" in error
            ? String((error as { code: unknown }).code)
            : "MCP_ERROR";
        return {
          content: [{ type: "text", text: `${code}: ${message}` }],
          details: { server, tool: def.name, code } as Record<string, JsonValue>,
          isError: true,
        };
      }

      const text = contentToText(result);
      const isError = result?.isError === true;
      const tokens = estimate(text);
      const cost = serverCost(result);

      const usage: McpToolUsage = {
        server,
        tool: def.name,
        name,
        toolCallId,
        tokens,
        cost,
        isError,
      };
      options.onUsage?.(usage);
      if (options.ledger && options.turnId) {
        accountMcpToolUsage(options.ledger, {
          turnId: options.turnId,
          server,
          tool: def.name,
          toolCallId,
          tokens,
          cost,
          at: options.now?.() ?? Date.now(),
        });
      }

      const content: ToolResultText[] = [{ type: "text", text }];
      return {
        content,
        details: {
          server,
          tool: def.name,
          readOnly,
          isError,
          tokens,
          cost,
        } as Record<string, JsonValue>,
        ...(isError ? { isError: true } : {}),
      };
    },
  };
}

/**
 * Connect each source, list its tools, apply the read-only gate, and return the
 * agent-facing contract tools. Name collisions across servers are resolved
 * first-wins; the namespaces make that practically impossible.
 */
export async function createMcpTools(options: CreateMcpToolsOptions): Promise<Tool[]> {
  const estimate = options.estimateTokens ?? defaultEstimate;
  const tools: Tool[] = [];
  const used = new Set<string>();
  for (const source of options.sources) {
    let defs: McpToolDef[];
    try {
      defs = await source.client.listTools();
    } catch {
      // A server that fails to list contributes no tools but must not break others.
      continue;
    }
    for (const exposed of selectExposedTools(source.server, defs, options)) {
      if (used.has(exposed.name)) continue;
      used.add(exposed.name);
      tools.push(buildTool(source, exposed.def, exposed.name, options, estimate));
    }
  }
  return tools;
}