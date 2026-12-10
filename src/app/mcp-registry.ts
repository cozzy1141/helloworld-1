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
 * Wave 7 adds the UI half: localStorage-backed server configs, a Worker-proxy
 * handshake test, a write-capable tool catalogue that stays OUT of the
 * agent-facing tools, and human approval before a UI tool call is dispatched.
 * The default `readOnlyMode: true` hard gate is unchanged: write tools are
 * hidden from the model unless explicitly allowlisted, and the UI never calls
 * one without a confirmed approval.
 *
 * Nothing here opens a transport to the upstream URL. The shell injects
 * sources; a source that fails to list contributes no tools (same contract as
 * `createMcpTools`).
 *
 * Ownership: App shell (Wave 3) + MCP UX (Wave 7).
 */

import type { Tool } from "../contracts/tool.ts";
import {
  McpClient,
  type McpInitializeResult,
  type McpInputSchema,
  type McpLogNotification,
  type McpNotificationHandlers,
  type McpRetryPolicy,
  type McpSessionEvent,
} from "../mcp/client.ts";
import {
  McpServerConfigStore,
  classifyMcpError,
  mcpServerId,
  normalizeMcpProtocolMode,
  type McpFailureReason,
  type McpServerConfig,
  type McpServerConfigInput,
  type McpServerStatus,
  type McpStorageLike,
  type McpUiCallRequest,
  type McpUiCallResult,
  type McpUiRegistryApi,
  type McpWriteState,
  type UiMcpTool,
} from "../mcp/serverConfig.ts";
import {
  createMcpTools,
  isReadOnlyTool,
  mcpToolName,
  selectExposedTools,
  type McpClientLike,
  type McpToolSource,
} from "../tools/mcpTools.ts";
import {
  createMcpResourceTools,
  isMcpResourceSource,
  LIST_MCP_RESOURCES_TOOL,
  LIST_MCP_RESOURCE_TEMPLATES_TOOL,
  READ_MCP_RESOURCE_TOOL,
  type McpResourceSource,
} from "../tools/mcpResources.ts";
import type { McpToolDef } from "../mcp/client.ts";

export interface ExposedMcpTool {
  server: string;
  /** Agent-facing name (`mcp__<server>__<tool>`). */
  name: string;
  readOnly: boolean;
  /** Raw server-side tool name (added in Wave 7; optional for old callers). */
  tool?: string;
  description?: string;
  inputSchema?: McpInputSchema;
}

/** Pi-style exposure: only `direct` tools are declared to the model. */
export type McpToolExposure = "direct" | "codemode" | "deferred" | "hidden";

export interface McpRegistryOptions {
  /** When true (default), write tools are never exposed. */
  readOnlyMode?: boolean;
  /** Server-wide exposure. Default `direct` (declared to the model). */
  exposure?: McpToolExposure;
  /** Exact tool name or `*` pattern overrides, first matching pattern wins. */
  toolExposure?: Record<string, McpToolExposure>;
  /** Explicit allowlist of write tools; ignored while readOnlyMode is true. */
  allowWriteTools?: string[];
  /** localStorage adapter for UI server configs (in-memory no-op under SSR). */
  storage?: McpStorageLike;
  /** localStorage key; defaults to `oa.mcp.servers.v1`. */
  configKey?: string;
  /** fetch used by the proxy client; defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Worker origin/prefix; "" for same-origin. */
  workerBase?: string;
  /** Gateway route; defaults to `/api/mcp`. */
  route?: string;
  /** Per-request proxy timeout in ms (tests can shorten). */
  timeoutMs?: number;
  /** Bounded transient-retry / SSE reconnect policy for created clients (P9). */
  retryPolicy?: McpRetryPolicy;
  /** Immediately refresh newly added/edited configs. Default true. */
  autoConnect?: boolean;
}

const RESULT_PREVIEW_CHARS = 240;
const RESOURCE_TOOL_NAMES = [LIST_MCP_RESOURCES_TOOL, LIST_MCP_RESOURCE_TEMPLATES_TOOL, READ_MCP_RESOURCE_TOOL];
const MAX_SERVER_LOG_ENTRIES = 200;
const MAX_SESSION_EVENTS = 50;

/** FNV-1a suffix: stable across reloads, used only for genuine name collisions. */
function nameHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function exposurePatternMatch(pattern: string, toolName: string): boolean {
  if (!pattern.includes("*")) return pattern.toLowerCase() === toolName.toLowerCase();
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`, "i").test(toolName);
}

function formatResult(result: { content?: Array<{ type: string; text?: string }>; isError?: boolean; structuredContent?: unknown }): {
  text: string;
  truncated: boolean;
} {
  const blocks = Array.isArray(result?.content) ? result.content : [];
  const parts: string[] = [];
  for (const block of blocks) {
    if (block?.type === "text" && typeof block.text === "string") parts.push(block.text);
    else if (block) {
      try {
        parts.push(`[${block.type}] ${JSON.stringify(block).slice(0, 400)}`);
      } catch {
        parts.push(`[${block.type}]`);
      }
    }
  }
  let text = parts.filter(Boolean).join("\n\n");
  if (!text && result?.structuredContent !== undefined) {
    try {
      text = JSON.stringify(result.structuredContent);
    } catch {
      text = String(result.structuredContent);
    }
  }
  if (!text) text = result?.isError ? "MCP tool reported an error" : "(empty MCP result)";
  return { text, truncated: text.length > RESULT_PREVIEW_CHARS };
}

function toUiTools(server: string, defs: McpToolDef[], source: UiMcpTool["source"]): UiMcpTool[] {
  const out: UiMcpTool[] = [];
  const used = new Set<string>();
  for (const def of defs ?? []) {
    if (!def || typeof def.name !== "string" || !def.name) continue;
    if (used.has(def.name)) continue;
    used.add(def.name);
    out.push({
      name: mcpToolName(server, def.name),
      tool: def.name,
      server,
      description: typeof def.description === "string" ? def.description : "",
      readOnly: isReadOnlyTool(def),
      source,
    });
  }
  return out;
}

export class McpToolRegistry implements McpUiRegistryApi {
  private readonly readOnlyMode: boolean;
  private readonly allowWriteTools: string[];
  private readonly exposure: McpToolExposure;
  private readonly toolExposure: Record<string, McpToolExposure>;
  private readonly toolsByName = new Map<string, Tool>();
  private readonly exposedList: ExposedMcpTool[] = [];
  private readonly errors: Array<{ server: string; message: string; reason?: McpFailureReason }> = [];
  private readonly listeners = new Set<() => void>();
  private readonly configStore: McpServerConfigStore;
  private readonly fetchImpl?: typeof fetch;
  private readonly workerBase: string;
  private readonly route: string;
  private readonly timeoutMs: number;
  private readonly autoConnect: boolean;
  private readonly retryPolicy?: McpRetryPolicy;
  private readonly clients = new Map<string, McpClient>();
  private readonly toolSubscriptions = new Map<string, () => void>();
  /** P9: one notification subscription per client; injected clients are supported too. */
  private readonly notificationSubscriptions = new Map<string, () => void>();
  private readonly watchedClients = new WeakSet<object>();
  private readonly reportedSessionRebuilds = new Set<string>();
  private serverLogs: McpLogNotification[] = [];
  private sessionEvents: McpSessionEvent[] = [];
  private readonly sources = new Map<string, McpToolSource>();
  private readonly resourceSources = new Map<string, McpResourceSource>();
  /** `${server}\u0000${tool}` -> collision-free agent-facing name. */
  private readonly assignedNames = new Map<string, string>();
  private readonly connectedUiTools = new Map<string, UiMcpTool[]>();
  private readonly sharedUiTools = new Map<string, UiMcpTool[]>();
  private readonly statuses = new Map<string, McpServerStatus>();
  private version = 0;

  constructor(options: McpRegistryOptions = {}) {
    this.readOnlyMode = options.readOnlyMode ?? true;
    this.allowWriteTools = (options.allowWriteTools ?? []).slice();
    this.exposure = options.exposure ?? "direct";
    this.toolExposure = { ...(options.toolExposure ?? {}) };
    this.configStore = new McpServerConfigStore(options.storage, options.configKey);
    // Bind the default: an unbound global `fetch` throws "Illegal invocation"
    // when called as `this.fetchImpl(...)` inside McpClient in a browser.
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.workerBase = (options.workerBase ?? "").replace(/\/+$/, "");
    this.route = options.route ?? "/api/mcp";
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.autoConnect = options.autoConnect ?? true;
    // OBS-1: the registry owns the config store but must also *observe* it.
    // Without this subscription a store-side add/edit/remove leaves stale
    // status, tools and — crucially — the failure ("retry") banner on screen
    // until some unrelated refresh happens. Funnel every store change through
    // one reconcile path so the banner clears promptly (≤1.8s budget).
    this.configStore.subscribe(() => this.onConfigStoreChanged());
    this.retryPolicy = options.retryPolicy;
  }

  get tools(): Tool[] {
    return Array.from(this.toolsByName.values());
  }

  get exposed(): ExposedMcpTool[] {
    return this.exposedList.slice();
  }

  get failures(): Array<{ server: string; message: string }> {
    return this.errors.map(({ server, message }) => ({ server, message }));
  }

  /** Servers currently offering MCP resources (registered only when connected). */
  get resourceServers(): string[] {
    return Array.from(this.resourceSources.keys()).sort();
  }

  /** Effective exposure of a registered agent tool (exact names beat `*` patterns). */
  effectiveExposure(name: string): McpToolExposure {
    const exact = this.toolExposure[name] ?? this.toolExposure[name.toLowerCase()];
    if (exact) return exact;
    for (const [pattern, value] of Object.entries(this.toolExposure)) {
      if (pattern.includes("*") && exposurePatternMatch(pattern, name)) return value;
    }
    return this.exposure;
  }

  /** Tools declared to the model: read-only hard gate first, then exposure. */
  agentTools(): Tool[] {
    return this.tools.filter((tool) => this.effectiveExposure(tool.name) === "direct");
  }

  private assignToolName(server: string, tool: string): string {
    const key = `${mcpServerId(server)}\u0000${tool}`;
    const existing = this.assignedNames.get(key);
    if (existing) return existing;
    const canonical = mcpToolName(server, tool);
    const taken = Array.from(this.assignedNames.entries()).some(([otherKey, name]) => name === canonical && otherKey !== key);
    const assigned = taken ? `${canonical}_${nameHash(key)}` : canonical;
    this.assignedNames.set(key, assigned);
    return assigned;
  }

  private forgetServerNames(server: string): void {
    const id = mcpServerId(server);
    for (const [key, name] of Array.from(this.assignedNames.entries())) {
      if (!key.startsWith(`${id}\u0000`)) continue;
      this.toolsByName.delete(name.toLowerCase());
      // A renamed tool may also have left the un-hashed canonical name behind.
      this.toolsByName.delete(key.slice(`${id}\u0000`.length).toLowerCase());
      this.assignedNames.delete(key);
    }
    for (let i = this.exposedList.length - 1; i >= 0; i--) {
      if (this.exposedList[i].server === id) this.exposedList.splice(i, 1);
    }
  }

  /** Resource tools are shared across servers and rebuilt whenever sources change. */
  private rebuildResourceTools(): void {
    for (const name of RESOURCE_TOOL_NAMES) this.toolsByName.delete(name.toLowerCase());
    for (const tool of createMcpResourceTools(Array.from(this.resourceSources.values()))) {
      this.toolsByName.set(tool.name.toLowerCase(), tool);
    }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Stable scalar for `useSyncExternalStore` (no new object identity per read). */
  getSnapshot(): number {
    return this.version;
  }

  private notify(): void {
    this.version++;
    for (const listener of this.listeners) listener();
  }

  /** P9: bound, browser-local accounting of server notifications (never persisted). */
  get logEntries(): ReadonlyArray<McpLogNotification> {
    return this.serverLogs.slice();
  }

  get sessionEventLog(): ReadonlyArray<McpSessionEvent> {
    return this.sessionEvents.slice();
  }

  private clientNotifications(id: string): McpNotificationHandlers {
    return {
      onToolsChanged: () => {
        // Re-list on the same client: names are re-derived with the P8
        // collision logic and the registry version bumps for the UI panel.
        void this.reloadTools(id);
      },
      onResourcesChanged: () => this.handleResourcesChanged(id),
      onLog: (entry) => this.handleLogNotification(id, entry),
      onSessionEvent: (event) => this.handleSessionEvent(id, event),
    };
  }

  /** Subscribe once per client, including clients injected by the app/tests. */
  private ensureNotificationWatch(id: string, client: McpClientLike): void {
    if (this.watchedClients.has(client)) return;
    const candidate = client as McpClientLike & {
      setNotificationHandlers?: (handlers: McpNotificationHandlers) => void;
      subscribeNotifications?: () => () => void;
    };
    if (typeof candidate.subscribeNotifications !== "function") return;
    candidate.setNotificationHandlers?.(this.clientNotifications(id));
    this.watchedClients.add(client);
    this.notificationSubscriptions.set(id, candidate.subscribeNotifications());
  }

  private handleResourcesChanged(id: string): void {
    const client = this.clients.get(id) ?? this.sources.get(id)?.client;
    if (client && isMcpResourceSource(client)) this.resourceSources.set(id, client);
    // Resource tools read through the client at call time; rebuilding the
    // shared tool set is enough, no new server-side write path is introduced.
    this.rebuildResourceTools();
    this.notify();
  }

  private handleLogNotification(id: string, entry: McpLogNotification): void {
    const withServer: McpLogNotification = { ...entry, server: id };
    this.serverLogs.push(withServer);
    if (this.serverLogs.length > MAX_SERVER_LOG_ENTRIES) this.serverLogs.shift();
    const sink = entry.level === "debug" ? console.debug
      : entry.level === "warning" ? console.warn
      : entry.level === "error" ? console.error
      : console.info;
    try {
      sink.call(console, `[mcp/${id}] ${entry.line}`);
    } catch {
      // Logging is best effort, same as Pi's log writer.
    }
    if (entry.level === "error") {
      // Existing MCP failure list in the panel is the error-level entry point;
      // no new UI surface is introduced.
      this.pushFailure(id, `MCP 日志[error] ${entry.message.slice(0, RESULT_PREVIEW_CHARS)}`);
    }
    this.notify();
  }

  private handleSessionEvent(id: string, event: McpSessionEvent): void {
    this.sessionEvents.push(event);
    if (this.sessionEvents.length > MAX_SESSION_EVENTS) this.sessionEvents.shift();
    if (event.kind === "rebuilt") {
      const key = `${id}\u0000${event.oldSessionId ?? ""}`;
      if (!this.reportedSessionRebuilds.has(key)) {
        this.reportedSessionRebuilds.add(key);
        this.pushFailure(id, `MCP 会话已重建（${event.reason.slice(0, 160)}）`);
      }
    }
    this.notify();
  }

  /** List a source through the Worker, then register its exposed tools. */
  async addSource(source: McpToolSource): Promise<ExposedMcpTool[]> {
    let defs;
    try {
      defs = await source.client.listTools();
    } catch (error) {
      this.errors.push({
        server: source.server,
        message: error instanceof Error ? error.message : String(error),
      });
      this.notify();
      return [];
    }
    return this.registerSource(source, defs);
  }

  /**
   * Re-register a source's tool set from a fresh `tools/list`. Used by the P9
   * `notifications/tools/list_changed` handler so both the model (next turn)
   * and the existing UI panel see additions/removals without a config edit.
   */
  private async reloadTools(server: string): Promise<void> {
    const id = mcpServerId(server);
    const source = this.sources.get(id) ?? (this.clients.get(id) ? { server: id, client: this.clients.get(id)! } : undefined);
    if (!source) return;
    try {
      const defs = await source.client.listTools();
      await this.registerSource(source, defs, { connected: this.clients.get(id) === source.client });
    } catch (error) {
      this.pushFailure(id, `刷新工具失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async registerSource(
    source: McpToolSource,
    defs: McpToolDef[],
    options: { connected?: boolean } = {},
  ): Promise<ExposedMcpTool[]> {
    const exposed = selectExposedTools(source.server, defs, {
      readOnlyMode: this.readOnlyMode,
      allowWriteTools: this.allowWriteTools,
    });
    const tools = await createMcpTools({
      sources: [source],
      readOnlyMode: this.readOnlyMode,
      allowWriteTools: this.allowWriteTools,
    });
    // Clear after the await: concurrent list_changed refreshes must not
    // interleave a clear between another refresh's registration.
    this.forgetServerNames(source.server);
    for (const tool of tools) this.toolsByName.set(tool.name.toLowerCase(), tool);
    const byName = new Map(exposed.map((item) => [item.name, item]));
    const added: ExposedMcpTool[] = [];
    for (const tool of tools) {
      const item = byName.get(tool.name);
      if (!item) continue;
      const name = this.assignToolName(source.server, item.def.name);
      const registered = name === tool.name ? tool : { ...tool, name, label: tool.label };
      this.toolsByName.set(name.toLowerCase(), registered);
      if (added.some((existing) => existing.name === name)) continue;
      const record: ExposedMcpTool = {
        server: source.server,
        name,
        readOnly: item.readOnly,
        tool: item.def.name,
        description: item.def.description ?? "",
        inputSchema: item.def.inputSchema,
      };
      this.exposedList.push(record);
      added.push(record);
    }
    const id = mcpServerId(source.server);
    this.sources.set(id, source);
    if (isMcpResourceSource(source.client)) this.resourceSources.set(id, source.client);
    else this.resourceSources.delete(id);
    this.rebuildResourceTools();
    this.sharedUiTools.set(id, toUiTools(source.server, defs, "shared"));
    if (options.connected) {
      this.connectedUiTools.set(id, toUiTools(source.server, defs, "connected"));
    } else if (!this.statuses.has(id)) {
      this.statuses.set(id, { state: "connected", message: "已连接（注入源）" });
    }
    this.ensureNotificationWatch(id, source.client);
    this.notify();
    return added;
  }

  async addSources(sources: ReadonlyArray<McpToolSource>): Promise<ExposedMcpTool[]> {
    const added: ExposedMcpTool[] = [];
    for (const source of sources) added.push(...(await this.addSource(source)));
    return added;
  }

  // ---- Wave 7: localStorage-backed server configs ------------------------

  getConfigs(): McpServerConfig[] {
    return this.configStore.list();
  }

  /** A4 R-b/R-b2: surface the config store's last failed write to the panel. */
  getWriteState(): McpWriteState | undefined {
    return this.configStore.getWriteState();
  }

  /**
   * A4 R-b: retry the failed config write (no-op when the last write landed).
   *
   * B4 (2674 §B4): the panel renders from *registry* snapshots, so the retry
   * must publish through this registry's `notify()`. A store-only broadcast is
   * not a registry contract: when it is the only channel the red "not saved"
   * banner stays on screen after the bytes actually landed (verified FAIL at
   * 9339828 — operator reads it as "the retry failed again"). Notifying on both
   * outcomes is deliberate: success clears the banner, failure re-renders the
   * same alert with its retry affordance, so A4 write-failure visibility is
   * unchanged.
   */
  retryWriteConfig(): boolean {
    const landed = this.configStore.retryWrite();
    this.notify();
    return landed;
  }

  getStatus(server: string): McpServerStatus {
    return this.statuses.get(mcpServerId(server)) ?? { state: "idle" };
  }

  addConfig(input: McpServerConfigInput): McpServerConfig {
    const config = this.configStore.add(input);
    this.statuses.set(config.id, { state: "idle" });
    this.notify();
    if (this.autoConnect) void this.refreshServer(config.id).catch(() => undefined);
    return config;
  }

  updateConfig(server: string, patch: Partial<McpServerConfigInput>): McpServerConfig {
    const id = mcpServerId(server);
    const config = this.configStore.update(id, patch);
    this.clearServerTools(id);
    this.statuses.set(id, { state: "idle" });
    this.notify();
    if (this.autoConnect) void this.refreshServer(id).catch(() => undefined);
    return config;
  }

  removeConfig(server: string, options: { confirmed?: boolean } = {}): boolean {
    if (options.confirmed !== true) return false;
    const id = mcpServerId(server);
    if (!this.configStore.remove(id, options)) return false;
    this.clearServerTools(id);
    this.statuses.delete(id);
    this.notify();
    return true;
  }

  /** Handshake through the Worker proxy only; never dials the upstream URL. */
  async testConnection(server: string): Promise<McpServerStatus> {
    const id = mcpServerId(server);
    const config = this.configStore.get(id);
    if (!config) {
      return this.setStatus(id, {
        state: "failed",
        reason: "invalid",
        message: "连接失败：服务器配置不存在",
      });
    }
    // Reuse a healthy client so its notification stream survives UI refreshes.
    const existing = this.clients.get(id);
    if (existing?.isInitialized) {
      this.ensureNotificationWatch(id, existing);
      return this.setStatus(id, { state: "connected", message: "已连接（复用会话）" });
    }
    this.setStatus(id, { state: "testing", message: "正在通过 /api/mcp 握手…" });
    const protocolMode = normalizeMcpProtocolMode(config.protocol) ?? "auto";
    const client = new McpClient({
      server: id,
      workerBase: this.workerBase,
      route: this.route,
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
      protocol: protocolMode,
      protocolVersion: protocolMode === "2026-07-28" ? "2026-07-28" : "2025-06-18",
      retryPolicy: this.retryPolicy,
      notifications: this.clientNotifications(id),
    });
    try {
      const info = await client.initialize();
      this.assertHandshake(info);
      this.stopToolSubscription(id);
      this.clients.set(id, client);
      // OBS-1/OBS-2: a successful retry clears that server's failure banner at
      // once, so the settings "重试" control discharges the red banner instead
      // of leaving it up until the next full refresh.
      this.clearFailures(id);
      this.ensureNotificationWatch(id, client);
      return this.setStatus(id, {
        state: "connected",
        message: `已连接 · ${info.protocolVersion}（经 /api/mcp 代理）`,
      });
    } catch (error) {
      this.clients.delete(id);
      const failure = classifyMcpError(error);
      return this.setStatus(id, { state: "failed", ...failure });
    }
  }

  private assertHandshake(info: McpInitializeResult | undefined): void {
    if (!info || typeof info.protocolVersion !== "string" || !info.protocolVersion) {
      throw new Error("握手失败：initialize 响应缺少 protocolVersion");
    }
  }

  /** Refresh the tool catalogue after a config change / successful handshake. */
  async refreshServer(server: string): Promise<UiMcpTool[]> {
    const id = mcpServerId(server);
    const status = await this.testConnection(id);
    if (status.state !== "connected") {
      this.connectedUiTools.delete(id);
      this.pushFailure(id, status.message ?? "连接失败");
      return [];
    }
    const client = this.clients.get(id);
    if (!client) return [];
    try {
      const defs = await client.listTools();
      const tools = toUiTools(id, defs, "connected");
      this.connectedUiTools.set(id, tools);
      this.errors.splice(0, this.errors.length, ...this.errors.filter((item) => item.server !== id));
      await this.addSource({ server: id, client });
      this.startToolSubscription(id, client);
      this.notify();
      return tools;
    } catch (error) {
      const failure = classifyMcpError(error);
      this.setStatus(id, { state: "failed", ...failure });
      this.connectedUiTools.delete(id);
      this.pushFailure(id, failure.message);
      return [];
    }
  }

  /** All tools visible to the UI (write tools included, but never auto-called). */
  uiTools(): UiMcpTool[] {
    const out: UiMcpTool[] = [];
    const seen = new Set<string>();
    for (const [server, tools] of [...this.connectedUiTools, ...this.sharedUiTools]) {
      for (const tool of tools) {
        const key = `${server}\u0000${tool.tool}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(tool);
      }
    }
    return out;
  }

  /**
   * Dispatch a UI tool call. Write-capable tools require `approved: true`; the
   * confirmation is supplied by the modal only after the human clicks it.
   */
  async callTool(request: McpUiCallRequest): Promise<McpUiCallResult> {
    const id = mcpServerId(request.server);
    const found = this.uiTools().find(
      (tool) =>
        tool.server === id &&
        (tool.tool === request.tool || tool.name === request.tool || tool.name.toLowerCase() === String(request.tool).toLowerCase()),
    );
    if (!found) {
      return { ok: false, text: "", error: "工具未注册或服务器未连接", truncated: false };
    }
    if (!found.readOnly && request.approved !== true) {
      return {
        ok: false,
        text: "",
        error: `写操作 ${found.name} 需要用户确认，确认前不会发出调用`,
        truncated: false,
      };
    }
    const client = this.clients.get(id) ?? this.sources.get(id)?.client;
    if (!client) {
      return { ok: false, text: "", error: `服务器 ${id} 未连接，请先测试连接`, truncated: false };
    }
    try {
      const result = await client.callTool(found.tool, request.args ?? {});
      const formatted = formatResult(result);
      return {
        ok: result?.isError !== true,
        text: formatted.text,
        isError: result?.isError === true,
        error: result?.isError === true ? formatted.text : undefined,
        truncated: formatted.truncated,
      };
    } catch (error) {
      const failure = classifyMcpError(error);
      return { ok: false, text: "", error: failure.message, truncated: false };
    }
  }

  private setStatus(server: string, status: McpServerStatus): McpServerStatus {
    this.statuses.set(server, { ...status, at: Date.now() });
    this.notify();
    return this.getStatus(server);
  }

  private pushFailure(server: string, message: string, reason?: McpFailureReason): void {
    this.errors.push({ server, message, ...(reason ? { reason } : {}) });
    // Repeated error-level notifications must not grow the UI failure list without bound.
    if (this.errors.length > 50) this.errors.shift();
    this.notify();
  }

  /** Drop a server's failure entries (the "retry" banner) without a full notify. */
  private clearFailures(server: string): void {
    const id = mcpServerId(server);
    let changed = false;
    for (let i = this.errors.length - 1; i >= 0; i--) {
      if (this.errors[i].server === id) {
        this.errors.splice(i, 1);
        changed = true;
      }
    }
    if (changed) this.version++;
  }

  /**
   * Reconcile derived state whenever the owned config store changes. Removed
   * servers drop their status/tools/failures; an edit to a still-present server
   * invalidates its previous connection failure. Then notify UI subscribers.
   */
  private onConfigStoreChanged(): void {
    const live = new Set(this.configStore.list().map((config) => config.id));
    for (const id of Array.from(this.statuses.keys())) {
      if (live.has(id)) continue;
      this.clearServerTools(id);
      this.statuses.delete(id);
    }
    for (const id of Array.from(live)) this.clearFailures(id);
    this.notify();
  }

  private startToolSubscription(server: string, client: McpClient): void {
    this.stopToolSubscription(server);
    this.toolSubscriptions.set(server, client.subscribeToolsChanged(() => {
      void this.refreshServer(server).catch(() => undefined);
    }));
  }

  private stopToolSubscription(server: string): void {
    const unsubscribe = this.toolSubscriptions.get(server);
    if (!unsubscribe) return;
    this.toolSubscriptions.delete(server);
    unsubscribe();
  }

  private clearServerTools(server: string): void {
    const id = mcpServerId(server);
    this.stopToolSubscription(id);
    const prefix = `mcp__${id}__`;
    for (let i = this.exposedList.length - 1; i >= 0; i--) {
      if (this.exposedList[i].server === id || this.exposedList[i].name.toLowerCase().startsWith(prefix)) {
        this.exposedList.splice(i, 1);
      }
    }
    for (const name of Array.from(this.toolsByName.keys())) {
      if (name.startsWith(prefix)) this.toolsByName.delete(name);
    }
    this.connectedUiTools.delete(id);
    this.sharedUiTools.delete(id);
    this.notificationSubscriptions.get(id)?.();
    this.notificationSubscriptions.delete(id);
    for (const key of Array.from(this.reportedSessionRebuilds)) {
      if (key.startsWith(`${id}\u0000`)) this.reportedSessionRebuilds.delete(key);
    }
    this.serverLogs = this.serverLogs.filter((item) => item.server !== id);
    this.sessionEvents = this.sessionEvents.filter((item) => item.server !== id);
    this.clients.delete(id);
    this.sources.delete(id);
    this.resourceSources.delete(id);
    this.rebuildResourceTools();
    this.errors.splice(0, this.errors.length, ...this.errors.filter((item) => item.server !== id));
  }
}

/** Lazy, SSR-safe singleton used by the mounted panel (Wave 3 mount passes no registry prop). */
let sharedUiRegistry: McpToolRegistry | undefined;
export function getSharedMcpRegistry(): McpToolRegistry {
  if (!sharedUiRegistry) sharedUiRegistry = new McpToolRegistry();
  return sharedUiRegistry;
}

export type {
  McpFailureReason,
  McpServerConfig,
  McpServerConfigInput,
  McpServerStatus,
  McpStorageLike,
  McpUiCallRequest,
  McpUiCallResult,
  UiMcpTool,
} from "../mcp/serverConfig.ts";
export { McpServerConfigStore, classifyMcpError, maskMcpSecret } from "../mcp/serverConfig.ts";
