/**
 * MCP tool registry for the App shell.
 *
 * Runtime MCP in this project is Streamable HTTP only, reached through the
 * Cloudflare Worker proxy (`worker/src/mcp.ts` → `routeMcpProxy`); stdio is not
 * adopted. This registry is the client-side half: given one or more
 * `McpToolSource`s (each a connected `McpClientLike` speaking to the Worker),
 * it exposes agent-facing tools via `createMcpTools`, with the read-only hard
 * gate from `selectExposedTools` applied consistently.
 *
 * Nothing here opens a transport. The shell injects sources; a source that fails
 * to list contributes no tools (same contract as `createMcpTools`).
 *
 * Ownership: App shell (Wave 3).
 */

import type { Tool } from "../contracts/tool.ts";
import { createMcpTools, selectExposedTools, type McpToolSource } from "../tools/mcpTools.ts";

export interface ExposedMcpTool {
  server: string;
  /** Agent-facing name (`mcp__<server>__<tool>`). */
  name: string;
  readOnly: boolean;
}

export interface McpRegistryOptions {
  /** When true (default), write-capable tools are never exposed. */
  readOnlyMode?: boolean;
  /** Explicit allowlist of write tools; ignored while readOnlyMode is true. */
  allowWriteTools?: string[];
}

export class McpToolRegistry {
  private readonly readOnlyMode: boolean;
  private readonly allowWriteTools: string[];
  private readonly toolsByName = new Map<string, Tool>();
  private readonly exposedList: ExposedMcpTool[] = [];
  private readonly errors: Array<{ server: string; message: string }> = [];
  private readonly listeners = new Set<() => void>();

  constructor(options: McpRegistryOptions = {}) {
    this.readOnlyMode = options.readOnlyMode ?? true;
    this.allowWriteTools = (options.allowWriteTools ?? []).slice();
  }

  get tools(): Tool[] {
    return Array.from(this.toolsByName.values());
  }

  get exposed(): ExposedMcpTool[] {
    return this.exposedList.slice();
  }

  get failures(): Array<{ server: string; message: string }> {
    return this.errors.slice();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** List a source through the Worker, then register its exposed tools. */
  async addSource(source: McpToolSource): Promise<ExposedMcpTool[]> {
    let defs;
    try {
      defs = await source.client.listTools();
    } catch (error) {
      this.errors.push({ server: source.server, message: error instanceof Error ? error.message : String(error) });
      this.notify();
      return [];
    }
    const exposed = selectExposedTools(source.server, defs, {
      readOnlyMode: this.readOnlyMode,
      allowWriteTools: this.allowWriteTools,
    });
    const tools = await createMcpTools({
      sources: [source],
      readOnlyMode: this.readOnlyMode,
      allowWriteTools: this.allowWriteTools,
    });
    for (const tool of tools) this.toolsByName.set(tool.name.toLowerCase(), tool);
    const added: ExposedMcpTool[] = [];
    for (const item of exposed) {
      if (this.exposedList.some((existing) => existing.name === item.name)) continue;
      const record: ExposedMcpTool = { server: source.server, name: item.name, readOnly: item.readOnly };
      this.exposedList.push(record);
      added.push(record);
    }
    this.notify();
    return added;
  }

  async addSources(sources: ReadonlyArray<McpToolSource>): Promise<ExposedMcpTool[]> {
    const added: ExposedMcpTool[] = [];
    for (const source of sources) added.push(...(await this.addSource(source)));
    return added;
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }
}