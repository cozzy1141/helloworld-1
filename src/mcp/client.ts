/**
 * Browser-side MCP client over Streamable HTTP (Wave 2, Phase 8).
 *
 * Every request goes to the Worker gateway (`/api/mcp/<serverId>` by default);
 * the browser never dials an MCP server directly and never learns its URL — it
 * only knows an opaque allowlisted id. The Worker maps the id to the upstream
 * endpoint, so this module stays a thin, dependency-free JSON-RPC client.
 *
 * Implemented protocol surface (the minimum the agent needs):
 *   - `initialize` + `notifications/initialized` handshake (captures
 *     `Mcp-Session-Id`, negotiates `protocolVersion`)
 *   - `tools/list` (follows `nextCursor`, bounded)
 *   - `tools/call`
 *   - `resources/list`, `resources/templates/list`, `resources/read` (Pi parity)
 *   - P9: server notifications (`tools/list_changed`, `resources/list_changed`,
 *     `notifications/message`), bounded transient retries and Streamable HTTP
 *     session recovery/reconnect — all over the same Worker-only route
 *
 * Wire behavior follows the MCP Streamable HTTP transport as implemented by the
 * official `@modelcontextprotocol/sdk` (MIT) `StreamableHTTPClientTransport`:
 * POST JSON-RPC with `Accept: application/json, text/event-stream`, echo
 * `Mcp-Session-Id` and `MCP-Protocol-Version` after the handshake, and accept
 * either a JSON body or an SSE (`text/event-stream`) response. We do not vendor
 * the SDK here because the allowed-files constraint forbids new runtime
 * dependencies and the browser bundle only needs this small surface.
 */

/** JSON Schema-ish shape of an MCP tool's `inputSchema`. */
export type McpInputSchema = Record<string, unknown>;

export interface McpToolAnnotations {
  readOnlyHint?: boolean;
  idempotentHint?: boolean;
  destructiveHint?: boolean;
  openWorldHint?: boolean;
  [key: string]: unknown;
}

export interface McpToolDef {
  name: string;
  description?: string;
  inputSchema?: McpInputSchema;
  annotations?: McpToolAnnotations;
  [key: string]: unknown;
}

export interface McpContentBlock {
  type: string;
  text?: string;
  [key: string]: unknown;
}

export interface McpCallToolResult {
  content: McpContentBlock[];
  isError?: boolean;
  structuredContent?: unknown;
  _meta?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface McpServerInfo {
  name: string;
  version: string;
  [key: string]: unknown;
}

export interface McpInitializeResult {
  protocolVersion: string;
  capabilities: Record<string, unknown>;
  serverInfo: McpServerInfo;
  [key: string]: unknown;
}

/** Canonical internal protocol mode: stateful first (with stateless fallback), or stateless only. */
export type McpProtocolMode = "auto" | "2026-07-28";

/** Wire protocol versions a server may negotiate. */
export type McpProtocolVersion = "2025-06-18" | "2026-07-28";

export type McpToolsChangedListener = () => void;

/** MCP resource listed by `resources/list` (2025-06-18 shape). */
export interface McpResource {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
  size?: number;
  [key: string]: unknown;
}

/** MCP URI template listed by `resources/templates/list`. */
export interface McpResourceTemplate {
  uriTemplate: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
  [key: string]: unknown;
}

/** One content block returned by `resources/read`. */
export interface McpResourceContents {
  uri: string;
  mimeType?: string;
  text?: string;
  blob?: string;
  [key: string]: unknown;
}

export interface McpReadResourceResult {
  contents: McpResourceContents[];
  [key: string]: unknown;
}

export interface McpResourcePage<T> {
  items: T[];
  nextCursor?: string;
}

/** MCP `loggingLevel` values, plus the Pi/`notifications/message` alias `notice`. */
export type McpLogLevel = "debug" | "info" | "notice" | "warning" | "error";

/** Browser-side rendering of one `notifications/message` from a server. */
export interface McpLogNotification {
  server: string;
  level: McpLogLevel;
  logger?: string;
  message: string;
  data?: unknown;
  at: number;
  /** Pi-style line: `<ISO time> [<server>] <level> <logger>: <message>`. */
  line: string;
}

/** Session lifecycle change reported to the host (rebuild is reported once per old id). */
export interface McpSessionEvent {
  server: string;
  kind: "resumed" | "rebuilt";
  reason: string;
  oldSessionId?: string;
  sessionId?: string;
  at: number;
}

export interface McpNotificationHandlers {
  onToolsChanged?: (server: string) => void;
  onResourcesChanged?: (server: string) => void;
  onLog?: (entry: McpLogNotification) => void;
  onSessionEvent?: (event: McpSessionEvent) => void;
}

/** Bounded, testable retry policy — all delays are exponential with a hard cap. */
export interface McpRetryPolicy {
  /** Retries after the first transient failure. Default 2 (no infinite loops). */
  maxRetries?: number;
  /** First backoff in ms. Default 100. */
  baseDelayMs?: number;
  /** Never sleep longer than this per attempt. Default 2000. */
  maxDelayMs?: number;
  /** Attempts to re-attach the existing session before rebuilding. Default 1. */
  sessionResumeAttempts?: number;
  /** Bounded reconnect attempts for the server -> client SSE stream. Default 4. */
  notificationReconnects?: number;
  /** Injected for deterministic tests; honors `signal` when provided. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** Pi parity: 408/429/5xx except 501 (Pi's `isTransientError`). */
export const MCP_TRANSIENT_RETRY = {
  maxRetries: 2,
  baseDelayMs: 100,
  maxDelayMs: 2_000,
  retryableStatuses: [408, 429, 500, 502, 503, 504] as readonly number[],
} as const;

export const MCP_SESSION_RECOVERY = {
  resumeAttempts: 1,
  baseDelayMs: 250,
  maxDelayMs: 2_000,
  probeTimeoutMs: 5_000,
} as const;

export const MCP_NOTIFICATION_RECONNECT = {
  maxReconnects: 4,
  baseDelayMs: 250,
  maxDelayMs: 2_000,
  /** One quiet stream counts as healthy and resets the reconnect counter. */
  stableStreamMs: 2_000,
} as const;

/** True for network blips, timeouts and overloaded/5xx gateway responses. Never 4xx/JSON-RPC errors. */
export function isTransientMcpError(error: unknown): boolean {
  if (error instanceof McpHttpError) return MCP_TRANSIENT_RETRY.retryableStatuses.includes(error.status);
  return error instanceof McpTimeoutError ||
    (error instanceof TypeError && !isAbortLike(error));
}

/** Only an explicit session loss is recoverable; ordinary 4xx (403 SSRF, 404 route, …) is terminal. */
export function isSessionExpiredMcpError(error: unknown): boolean {
  if (!(error instanceof McpHttpError)) return false;
  if (error.status !== 400 && error.status !== 404) return false;
  return /session|MCP_SESSION/i.test(`${error.code} ${error.body}`);
}

function isAbortLike(error: unknown): boolean {
  return error instanceof McpAbortError ||
    (error instanceof Error && (error.name === "AbortError" || /aborted/i.test(error.message)));
}

export interface McpClientOptions {
  /** Allowlisted server id. The browser only ever sends this id. */
  server: string;
  /** Worker origin/prefix; "" for same-origin, or e.g. "https://agent.example". */
  workerBase?: string;
  /** Gateway route on the Worker. Default `/api/mcp`. */
  route?: string;
  /** Injected for tests; defaults to global `fetch`. */
  fetchImpl?: typeof fetch;
  /** Per-request timeout in ms. Default 30000. */
  timeoutMs?: number;
  /** Protocol version requested in `initialize`. Default `2025-06-18`. */
  protocolVersion?: McpProtocolVersion;
  /** Protocol selection. `auto` preserves the stateful handshake and falls back to stateless MCP. */
  protocol?: McpProtocolMode;
  /** Client identity sent in `initialize`. */
  clientInfo?: { name: string; version: string };
  /** Capabilities advertised in `initialize`. Default `{}`. */
  capabilities?: Record<string, unknown>;
  /**
   * Model B: the gateway credential this browser holds (long-term token, or the
   * short-lived token minted by `POST /api/mcp/_token`). Sent as
   * `Authorization: Bearer <token>` on every gateway call; the Worker decides
   * whether to attach its own upstream credentials. Omit for anonymous calls
   * (the gateway's fail-open/`degraded` path).
   */
  authToken?: string;
  /** Bounded transient-retry / reconnect policy (defaults are the exported constants). */
  retryPolicy?: McpRetryPolicy;
  /** Server notification sinks. `subscribeNotifications()` installs the GET SSE stream. */
  notifications?: McpNotificationHandlers;
}

export class McpError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = "McpError";
  }
}

/** Worker/rechability failure (non-2xx) — carries the gateway error code when present. */
export class McpHttpError extends McpError {
  readonly status: number;
  readonly body: string;
  constructor(status: number, body: string, code = "MCP_HTTP_ERROR") {
    super(code, `MCP 网关返回 ${status}: ${body.slice(0, 200)}`);
    this.status = status;
    this.body = body;
    this.name = "McpHttpError";
  }
}

/** JSON-RPC error returned by the MCP server. */
export class McpRpcError extends McpError {
  readonly rpcCode: number;
  readonly data: unknown;
  constructor(rpcCode: number, message: string, data?: unknown) {
    super("MCP_RPC_ERROR", `MCP JSON-RPC 错误 ${rpcCode}: ${message}`);
    this.rpcCode = rpcCode;
    this.data = data;
    this.name = "McpRpcError";
  }
}

export class McpTimeoutError extends McpError {
  constructor(timeoutMs: number) {
    super("MCP_TIMEOUT", `MCP 请求超时（${timeoutMs}ms）`);
    this.name = "McpTimeoutError";
  }
}

export class McpAbortError extends McpError {
  constructor() {
    super("MCP_ABORTED", "MCP 请求已取消");
    this.name = "McpAbortError";
  }
}

export class McpProtocolError extends McpError {
  constructor(message: string) {
    super("MCP_PROTOCOL_ERROR", message);
    this.name = "McpProtocolError";
  }
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

const DEFAULT_ROUTE = "/api/mcp";
const DEFAULT_PROTOCOL: McpProtocolVersion = "2025-06-18";
const STATELESS_PROTOCOL = "2026-07-28";
const SUPPORTED_PROTOCOLS: readonly McpProtocolVersion[] = ["2025-06-18", "2026-07-28"];
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_LIST_PAGES = 50;

function sanitizeServerId(raw: string): string {
  const id = raw.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(id)) {
    throw new McpProtocolError(`非法 server id: ${raw}`);
  }
  return id;
}

/** Parse an SSE body into the JSON-RPC envelopes it carries (keeps JSON payloads only). */
export function parseSseMessages(text: string): JsonRpcResponse[] {
  const out: JsonRpcResponse[] = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
    }
    if (dataLines.length === 0) continue;
    const data = dataLines.join("\n").trim();
    if (!data) continue;
    try {
      out.push(JSON.parse(data) as JsonRpcResponse);
    } catch {
      // Keepalive comments / non-JSON data are ignored.
    }
  }
  return out;
}

/** Incremental SSE decoding for the long-lived server -> client notification stream. */
export function consumeSseChunk(buffer: string, chunk: string): { events: JsonRpcResponse[]; rest: string } {
  let text = `${buffer}${chunk}`.replace(/\r\n/g, "\n");
  const events: JsonRpcResponse[] = [];
  let split = text.indexOf("\n\n");
  while (split >= 0) {
    const block = text.slice(0, split);
    events.push(...parseSseMessages(`${block}\n\n`));
    text = text.slice(split + 2);
    split = text.indexOf("\n\n");
  }
  return { events, rest: text };
}

function normalizeLogLevel(value: unknown): McpLogLevel {
  const level = typeof value === "string" ? value.toLowerCase() : "";
  return level === "debug" || level === "info" || level === "notice" || level === "warning" || level === "error"
    ? level
    : "info";
}

function clampRetry(value: number | undefined, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.trunc(value))) : fallback;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new McpAbortError());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new McpAbortError());
    };
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

function logText(data: unknown): string {
  if (typeof data === "string") return data;
  try {
    return JSON.stringify(data) ?? String(data);
  } catch {
    return String(data);
  }
}

function unwrap(message: JsonRpcResponse | undefined, what: string): unknown {
  if (!message) throw new McpProtocolError(`${what}：响应缺少 JSON-RPC 消息`);
  if (message.error) {
    throw new McpRpcError(
      typeof message.error.code === "number" ? message.error.code : -32603,
      message.error.message ?? "unknown",
      message.error.data,
    );
  }
  return message.result;
}

export class McpClient {
  readonly server: string;
  private readonly workerBase: string;
  private readonly route: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly clientInfo: { name: string; version: string };
  private readonly capabilities: Record<string, unknown>;
  private readonly maxRetries: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly sessionResumeAttempts: number;
  private readonly notificationReconnects: number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private notificationHandlers: McpNotificationHandlers;
  private readonly rebuiltSessions = new Set<string>();
  private notificationController?: AbortController;
  private notificationPromise?: Promise<void>;
  private recoveryPromise?: Promise<boolean>;
  private protocolVersion: string;
  private readonly protocol: McpProtocolMode;
  private stateless = false;
  /** Browser-held gateway credential (model B). Never logged or persisted here. */
  private authToken?: string;

  private nextId = 1;
  private sessionId?: string;
  private initResult?: McpInitializeResult;
  private initPromise?: Promise<McpInitializeResult>;
  private readonly toolsChangedListeners = new Set<McpToolsChangedListener>();
  private toolsChangedAbort?: AbortController;
  private toolsChangedPromise?: Promise<void>;

  constructor(options: McpClientOptions) {
    if (!options || typeof options.server !== "string") {
      throw new McpProtocolError("McpClient 需要 server id");
    }
    this.server = sanitizeServerId(options.server);
    this.workerBase = (options.workerBase ?? "").replace(/\/+$/, "");
    this.route = (options.route ?? DEFAULT_ROUTE).replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
    const requestedVersion = options.protocolVersion ?? DEFAULT_PROTOCOL;
    if (!(SUPPORTED_PROTOCOLS as readonly string[]).includes(requestedVersion)) {
      throw new McpProtocolError(`不支持的 MCP 协议版本: ${requestedVersion}`);
    }
    this.protocolVersion = requestedVersion;
    this.protocol = options.protocol ?? "auto";
    if (this.protocol !== "auto" && this.protocol !== STATELESS_PROTOCOL) {
      throw new McpProtocolError(`不支持的 MCP 协议模式: ${this.protocol}`);
    }
    this.clientInfo = options.clientInfo ?? { name: "one-agent", version: "1.0.0" };
    this.capabilities = options.capabilities ?? {};
    this.authToken = options.authToken?.trim() || undefined;
    const retry = options.retryPolicy ?? {};
    this.maxRetries = clampRetry(retry.maxRetries, MCP_TRANSIENT_RETRY.maxRetries, 0, 5);
    this.baseDelayMs = clampRetry(retry.baseDelayMs, MCP_TRANSIENT_RETRY.baseDelayMs, 0, 5_000);
    this.maxDelayMs = clampRetry(retry.maxDelayMs, MCP_TRANSIENT_RETRY.maxDelayMs, this.baseDelayMs, 30_000);
    this.sessionResumeAttempts = clampRetry(retry.sessionResumeAttempts, MCP_SESSION_RECOVERY.resumeAttempts, 0, 5);
    this.notificationReconnects = clampRetry(retry.notificationReconnects, MCP_NOTIFICATION_RECONNECT.maxReconnects, 0, 20);
    this.sleep = retry.sleep ?? defaultSleep;
    this.notificationHandlers = options.notifications ?? {};
  }

  /** Replace the gateway credential (e.g. after `POST /api/mcp/_token`). */
  setAuthToken(token: string | undefined): void {
    this.authToken = token?.trim() || undefined;
  }

  get isInitialized(): boolean {
    return Boolean(this.initResult);
  }

  get session(): string | undefined {
    return this.sessionId;
  }

  get negotiatedVersion(): string {
    return this.protocolVersion;
  }

  /** Negotiated server capabilities (`{}` before the handshake). */
  get serverCapabilities(): Record<string, unknown> {
    return (this.initResult?.capabilities as Record<string, unknown> | undefined) ?? {};
  }

  private endpoint(): string {
    return `${this.workerBase}${this.route}/${encodeURIComponent(this.server)}`;
  }

  /** initialize + notifications/initialized, or stateless server discovery. Idempotent and concurrency-safe. */
  async initialize(signal?: AbortSignal): Promise<McpInitializeResult> {
    if (this.initResult) return this.initResult;
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      if (this.protocol === STATELESS_PROTOCOL) return this.discover(signal);
      try {
        const result = (await this.request(
          "initialize",
          {
            protocolVersion: this.protocolVersion,
            capabilities: this.capabilities,
            clientInfo: this.clientInfo,
          },
          signal,
          { beforeInit: true },
        )) as McpInitializeResult;
        if (result && typeof result.protocolVersion === "string") {
          if (!(SUPPORTED_PROTOCOLS as readonly string[]).includes(result.protocolVersion)) {
            throw new McpProtocolError(`服务器返回不支持的 MCP 协议版本: ${result.protocolVersion}`);
          }
          this.protocolVersion = result.protocolVersion as McpProtocolVersion;
        }
        this.initResult = result;
        await this.notify("notifications/initialized", {}, signal);
        return result;
      } catch (error) {
        if (!this.isStatelessInitializationRejection(error)) throw error;
        return this.discover(signal);
      }
    })().finally(() => {
      this.initPromise = undefined;
    });
    return this.initPromise;
  }

  private isStatelessInitializationRejection(error: unknown): boolean {
    return error instanceof McpRpcError || (error instanceof McpHttpError && error.status === 400);
  }

  private async discover(signal?: AbortSignal): Promise<McpInitializeResult> {
    this.stateless = true;
    this.protocolVersion = STATELESS_PROTOCOL;
    const result = (await this.request("server/discover", {}, signal, { beforeInit: true, stateless: true })) as {
      supportedVersions?: unknown;
      capabilities?: Record<string, unknown>;
      instructions?: string;
      _meta?: Record<string, unknown>;
    };
    if (!Array.isArray(result?.supportedVersions) || !result.supportedVersions.includes(STATELESS_PROTOCOL)) {
      throw new McpProtocolError("MCP server/discover 不支持 2026-07-28");
    }
    const serverInfo = result._meta?.["io.modelcontextprotocol/serverInfo"];
    const info: McpServerInfo =
      serverInfo && typeof serverInfo === "object" && typeof (serverInfo as any).name === "string" && typeof (serverInfo as any).version === "string"
        ? (serverInfo as McpServerInfo)
        : { name: this.server, version: "stateless" };
    const discovered: McpInitializeResult = {
      protocolVersion: STATELESS_PROTOCOL,
      capabilities: result.capabilities ?? {},
      serverInfo: info,
      ...(typeof result.instructions === "string" ? { instructions: result.instructions } : {}),
    };
    this.initResult = discovered;
    return discovered;
  }

  private async ensureInitialized(signal?: AbortSignal): Promise<void> {
    if (this.initResult) return;
    await this.initialize(signal);
  }

  /** List every tool, following `nextCursor` up to a bounded number of pages. */
  async listTools(signal?: AbortSignal): Promise<McpToolDef[]> {
    await this.ensureInitialized(signal);
    const tools: McpToolDef[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const result = (await this.request("tools/list", cursor ? { cursor } : {}, signal)) as {
        tools?: McpToolDef[];
        nextCursor?: string;
      };
      if (Array.isArray(result?.tools)) tools.push(...result.tools);
      if (!result?.nextCursor) break;
      cursor = result.nextCursor;
    }
    return tools;
  }

  /** One page of `resources/list`; pass `nextCursor` from the previous page. */
  async listResources(cursor?: string, signal?: AbortSignal): Promise<McpResourcePage<McpResource>> {
    await this.ensureInitialized(signal);
    const result = (await this.request("resources/list", cursor ? { cursor } : {}, signal)) as {
      resources?: McpResource[];
      nextCursor?: string;
    };
    return {
      items: Array.isArray(result?.resources) ? result.resources : [],
      ...(result?.nextCursor ? { nextCursor: result.nextCursor } : {}),
    };
  }

  /** One page of `resources/templates/list`. */
  async listResourceTemplates(cursor?: string, signal?: AbortSignal): Promise<McpResourcePage<McpResourceTemplate>> {
    await this.ensureInitialized(signal);
    const result = (await this.request("resources/templates/list", cursor ? { cursor } : {}, signal)) as {
      resourceTemplates?: McpResourceTemplate[];
      nextCursor?: string;
    };
    return {
      items: Array.isArray(result?.resourceTemplates) ? result.resourceTemplates : [],
      ...(result?.nextCursor ? { nextCursor: result.nextCursor } : {}),
    };
  }

  private async allPages<T>(first: (cursor?: string) => Promise<McpResourcePage<T>>): Promise<T[]> {
    const items: T[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const result = await first(cursor);
      items.push(...result.items);
      if (!result.nextCursor) break;
      cursor = result.nextCursor;
    }
    return items;
  }

  /** Follow `nextCursor` for resource/template listings, with the same page bound as tools/list. */
  async allResources(signal?: AbortSignal): Promise<McpResource[]> {
    return this.allPages((cursor) => this.listResources(cursor, signal));
  }

  async allResourceTemplates(signal?: AbortSignal): Promise<McpResourceTemplate[]> {
    return this.allPages((cursor) => this.listResourceTemplates(cursor, signal));
  }

  /** Read one resource URI; the server may return text and/or base64 blobs. */
  async readResource(uri: string, signal?: AbortSignal): Promise<McpReadResourceResult> {
    await this.ensureInitialized(signal);
    const result = (await this.request("resources/read", { uri }, signal)) as McpReadResourceResult;
    return { contents: Array.isArray(result?.contents) ? result.contents : [] };
  }

  /**
   * Subscribe to server-initiated notifications on the Streamable HTTP GET SSE
   * stream. The stream is re-opened with bounded exponential backoff after a
   * disconnect; `unsubscribe` (or `close`) stops it. Safe to call repeatedly.
   */
  subscribeNotifications(): () => void {
    if (!this.notificationController || this.notificationController.signal.aborted) {
      const controller = new AbortController();
      this.notificationController = controller;
      this.notificationPromise = this.notificationLoop(controller.signal)
        .catch(() => undefined)
        .finally(() => {
          if (this.notificationController === controller) {
            this.notificationController = undefined;
            this.notificationPromise = undefined;
          }
        });
    }
    return () => this.stopNotifications();
  }

  get hasNotificationStream(): boolean {
    return Boolean(this.notificationController && !this.notificationController.signal.aborted);
  }

  /** Let a host (e.g. the app registry) attach sinks to an injected client. */
  setNotificationHandlers(handlers: McpNotificationHandlers): void {
    this.notificationHandlers = { ...handlers };
  }

  private stopNotifications(): void {
    this.notificationController?.abort();
    this.notificationController = undefined;
  }

  private restartNotifications(): void {
    if (!this.notificationController) return;
    this.stopNotifications();
    this.subscribeNotifications();
  }

  private async notificationLoop(signal: AbortSignal): Promise<void> {
    let reconnects = 0;
    while (!signal.aborted) {
      const started = Date.now();
      let healthy = false;
      try {
        await this.ensureInitialized(signal);
        const response = await this.fetchImpl(this.endpoint(), {
          method: "GET",
          headers: {
            accept: "text/event-stream",
            ...(this.sessionId ? { "mcp-session-id": this.sessionId } : {}),
            "mcp-protocol-version": this.protocolVersion,
          },
          signal,
        });
        if (!response.ok) {
          const text = await response.text().catch(() => "");
          throw new McpHttpError(response.status, text);
        }
        const sid = response.headers.get("mcp-session-id");
        if (sid) this.sessionId = sid;
        const reader = response.body?.getReader();
        if (!reader) throw new McpProtocolError("通知订阅响应缺少 SSE body");
        const decoder = new TextDecoder();
        let buffer = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          const { events, rest } = consumeSseChunk(buffer, decoder.decode(value, { stream: true }));
          buffer = rest;
          for (const event of events) this.dispatchNotification(event);
          if (events.length > 0) healthy = true;
        }
        healthy = healthy || Date.now() - started >= MCP_NOTIFICATION_RECONNECT.stableStreamMs;
      } catch (error) {
        if (signal.aborted || isAbortLike(error)) break;
        if (isSessionExpiredMcpError(error)) await this.recoverSession(error, signal);
      }
      if (signal.aborted) break;
      if (healthy) reconnects = 0;
      if (reconnects >= this.notificationReconnects) break;
      await this.sleep(
        this.backoff(reconnects, MCP_NOTIFICATION_RECONNECT.baseDelayMs, MCP_NOTIFICATION_RECONNECT.maxDelayMs),
        signal,
      ).catch(() => undefined);
      reconnects += 1;
    }
  }

  private dispatchNotification(message: JsonRpcResponse): void {
    if (message.id !== undefined || typeof message.method !== "string") return;
    const method = message.method;
    if (!method.startsWith("notifications/")) return;
    if (method === "notifications/tools/list_changed") {
      if (this.serverCapabilities.tools) this.notificationHandlers.onToolsChanged?.(this.server);
    } else if (method === "notifications/resources/list_changed") {
      if (this.serverCapabilities.resources !== undefined) this.notificationHandlers.onResourcesChanged?.(this.server);
    } else if (method === "notifications/message") {
      const params = message.params ?? {};
      const level = normalizeLogLevel(params.level);
      const text = logText(params.data);
      const logger = typeof params.logger === "string" && params.logger ? params.logger : undefined;
      const at = Date.now();
      this.notificationHandlers.onLog?.({
        server: this.server,
        level,
        ...(logger ? { logger } : {}),
        message: text,
        ...(params.data !== undefined ? { data: params.data } : {}),
        at,
        line: `${new Date(at).toISOString()} [${this.server}] ${level}${logger ? ` ${logger}:` : ""} ${text}`,
      });
    }
  }

  private backoff(attempt: number, base: number, cap: number): number {
    return Math.min(cap, base * 2 ** attempt);
  }

  private async withTransientRetry<T>(run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await run();
      } catch (error) {
        if (attempt >= this.maxRetries || !isTransientMcpError(error) || signal?.aborted) throw error;
        await this.sleep(this.backoff(attempt, this.baseDelayMs, this.maxDelayMs), signal);
      }
    }
  }

  /**
   * Streamable HTTP session recovery: first re-attach with the session id from
   * `initialize` (bounded GET probe + backoff); if the server no longer knows it,
   * reset cleanly, initialize a new session and retry once. A rebuild is
   * reported through `onSessionEvent` exactly once per old session id.
   */
  private async recoverSession(error: unknown, signal: AbortSignal | undefined): Promise<boolean> {
    const old = this.sessionId;
    if (!old) return false;
    if (this.recoveryPromise) return this.recoveryPromise;
    this.recoveryPromise = (async () => {
      let resumed = false;
      for (let attempt = 0; attempt <= this.sessionResumeAttempts; attempt++) {
        try {
          const response = await this.withTimeout(signal ?? undefined, async (combined) =>
            this.fetchImpl(this.endpoint(), {
              method: "GET",
              headers: {
                accept: "text/event-stream",
                "mcp-session-id": old,
                "mcp-protocol-version": this.protocolVersion,
              },
              signal: combined,
            }),
          );
          if (response.ok) {
            resumed = true;
            const sid = response.headers.get("mcp-session-id");
            if (sid) this.sessionId = sid;
            void response.body?.cancel().catch(() => undefined);
            break;
          }
          const text = await response.text().catch(() => "");
          const failure = new McpHttpError(response.status, text);
          if (isSessionExpiredMcpError(failure) || response.status === 409) break;
          if (attempt === this.sessionResumeAttempts) throw failure;
        } catch (cause) {
          if (signal?.aborted || isAbortLike(cause)) return false;
          if (attempt === this.sessionResumeAttempts) break;
        }
        await this.sleep(
          this.backoff(attempt, MCP_SESSION_RECOVERY.baseDelayMs, MCP_SESSION_RECOVERY.maxDelayMs),
          signal,
        ).catch(() => undefined);
      }
      if (resumed) {
        this.emitSessionEvent({
          kind: "resumed",
          reason: "stream re-attached with saved session id",
          oldSessionId: old,
          sessionId: this.sessionId,
        });
        this.restartNotifications();
        return true;
      }
      this.reset();
      try {
        await this.initialize(signal);
      } catch {
        return false;
      }
      if (!this.rebuiltSessions.has(old)) {
        this.rebuiltSessions.add(old);
        this.emitSessionEvent({
          kind: "rebuilt",
          reason: error instanceof Error ? error.message : String(error),
          oldSessionId: old,
          sessionId: this.sessionId,
        });
      }
      this.restartNotifications();
      return true;
    })().finally(() => {
      this.recoveryPromise = undefined;
    });
    return this.recoveryPromise;
  }

  private emitSessionEvent(event: Omit<McpSessionEvent, "server" | "at">): void {
    try {
      this.notificationHandlers.onSessionEvent?.({ ...event, server: this.server, at: Date.now() });
    } catch {
      // Reporting must never break a tool call or a reconnect.
    }
  }

  /** Call a tool by its server-side name (not the namespaced agent name). */
  async callTool(
    name: string,
    args: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<McpCallToolResult> {
    await this.ensureInitialized(signal);
    return (await this.request("tools/call", { name, arguments: args }, signal)) as McpCallToolResult;
  }

  /**
   * Listen for Streamable HTTP `notifications/tools/list_changed` events.
   * One GET SSE stream is shared by all listeners and reconnects after close.
   */
  subscribeToolsChanged(listener: McpToolsChangedListener): () => void {
    this.toolsChangedListeners.add(listener);
    if (this.toolsChangedListeners.size === 1) void this.startToolsChangedStream();
    return () => {
      this.toolsChangedListeners.delete(listener);
      if (!this.toolsChangedListeners.size) {
        this.toolsChangedAbort?.abort();
        this.toolsChangedAbort = undefined;
      }
    };
  }

  private async startToolsChangedStream(): Promise<void> {
    if (this.toolsChangedPromise || !this.toolsChangedListeners.size) return;
    this.toolsChangedPromise = (async () => {
      let delay = 250;
      while (this.toolsChangedListeners.size) {
        try {
          await this.ensureInitialized();
          const controller = new AbortController();
          this.toolsChangedAbort = controller;
          const response = await this.fetchImpl(this.endpoint(), {
            method: "GET",
            headers: {
              accept: "text/event-stream",
              "mcp-session-id": this.sessionId ?? "",
              "mcp-protocol-version": this.protocolVersion,
              ...(this.authToken ? { authorization: `Bearer ${this.authToken}` } : {}),
            },
            signal: controller.signal,
          });
          if (!response.ok || !response.body) {
            throw new McpHttpError(response.status, await response.text().catch(() => ""));
          }
          delay = 250;
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          while (this.toolsChangedListeners.size) {
            const chunk = await reader.read();
            if (chunk.done) break;
            buffer += decoder.decode(chunk.value, { stream: true });
            const blocks = buffer.split(/\r?\n\r?\n/);
            buffer = blocks.pop() ?? "";
            for (const message of parseSseMessages(blocks.join("\n\n"))) {
              if (message.method !== "notifications/tools/list_changed") continue;
              for (const callback of this.toolsChangedListeners) callback();
            }
          }
          try { await reader.cancel(); } catch { /* stream already closed */ }
        } catch (error) {
          if (this.toolsChangedAbort?.signal.aborted || !this.toolsChangedListeners.size) break;
          void error;
        } finally {
          this.toolsChangedAbort = undefined;
        }
        if (!this.toolsChangedListeners.size) break;
        await new Promise((resolve) => setTimeout(resolve, delay));
        delay = Math.min(delay * 2, 5_000);
      }
    })().finally(() => {
      this.toolsChangedPromise = undefined;
    });
    await this.toolsChangedPromise;
  }

  /** Best-effort session termination (Streamable HTTP DELETE). Never throws. */
  async close(signal?: AbortSignal): Promise<void> {
    this.toolsChangedListeners.clear();
    this.toolsChangedAbort?.abort();
    this.toolsChangedAbort = undefined;
    this.stopNotifications();
    if (!this.sessionId) {
      this.reset();
      return;
    }
    const headers: Record<string, string> = {
      "mcp-session-id": this.sessionId,
      "mcp-protocol-version": this.protocolVersion,
    };
    if (this.authToken) headers["authorization"] = `Bearer ${this.authToken}`;
    try {
      await this.withTimeout(signal, async (combined) => {
        await this.fetchImpl(this.endpoint(), { method: "DELETE", headers, signal: combined });
      });
    } catch {
      // Closing is advisory; ignore failures.
    } finally {
      this.reset();
    }
  }

  private reset(): void {
    this.sessionId = undefined;
    this.initResult = undefined;
    this.initPromise = undefined;
    this.stateless = false;
  }

  private async request(
    method: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    options: { beforeInit?: boolean; stateless?: boolean } = {},
  ): Promise<unknown> {
    if (!options.beforeInit) await this.ensureInitialized(signal);
    const id = this.nextId++;
    const requestParams = options.stateless || this.stateless
      ? {
          ...params,
          _meta: {
            ...(params._meta && typeof params._meta === "object" ? params._meta : {}),
            "io.modelcontextprotocol/protocolVersion": STATELESS_PROTOCOL,
            "io.modelcontextprotocol/clientInfo": this.clientInfo,
            "io.modelcontextprotocol/clientCapabilities": this.capabilities,
          },
        }
      : params;
    const body = JSON.stringify({ jsonrpc: "2.0", id, method, params: requestParams });
    const what = `${method} (id=${id})`;
    try {
      const message = await this.post(body, id, signal, Boolean(options.beforeInit));
      return unwrap(message, what);
    } catch (error) {
      // Ordinary 4xx / JSON-RPC errors are terminal. Only an explicit session
      // loss or an exhausted transient blip may trigger one bounded recovery.
      if (!options.beforeInit && this.sessionId && (isSessionExpiredMcpError(error) || isTransientMcpError(error))) {
        if (await this.recoverSession(error, signal)) {
          const message = await this.post(body, id, signal, Boolean(options.beforeInit));
          return unwrap(message, what);
        }
      }
      throw error;
    }
  }

  private async notify(
    method: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const body = JSON.stringify({ jsonrpc: "2.0", method, params });
    await this.post(body, undefined, signal, false);
  }

  private buildHeaders(beforeInit: boolean): Record<string, string> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    if (!beforeInit && this.sessionId) headers["mcp-session-id"] = this.sessionId;
    if (!beforeInit || this.stateless) headers["mcp-protocol-version"] = this.protocolVersion;
    if (this.authToken) headers["authorization"] = `Bearer ${this.authToken}`;
    return headers;
  }

  private async post(
    body: string,
    requestId: number | undefined,
    signal: AbortSignal | undefined,
    beforeInit: boolean,
  ): Promise<JsonRpcResponse | undefined> {
    return this.withTransientRetry(() => this.postOnce(body, requestId, signal, beforeInit), signal);
  }

  private async postOnce(
    body: string,
    requestId: number | undefined,
    signal: AbortSignal | undefined,
    beforeInit: boolean,
  ): Promise<JsonRpcResponse | undefined> {
    return this.withTimeout(signal, async (combined) => {
      const response = await this.fetchImpl(this.endpoint(), {
        method: "POST",
        headers: this.buildHeaders(beforeInit),
        body,
        signal: combined,
      });

      const sid = response.headers.get("mcp-session-id");
      if (sid) this.sessionId = sid;

      if (!response.ok) {
        const text = await response.text().catch(() => "");
        let code = "MCP_HTTP_ERROR";
        try {
          const parsed = JSON.parse(text) as { code?: unknown };
          if (typeof parsed?.code === "string") code = parsed.code;
        } catch {
          // Non-JSON error body; keep the generic code.
        }
        throw new McpHttpError(response.status, text, code);
      }

      // Notification (no id): the server acknowledges with 202 and no body.
      if (requestId === undefined) {
        if (response.body) {
          try {
            await response.body.cancel();
          } catch {
            // ignore
          }
        }
        return undefined;
      }

      const contentType = response.headers.get("content-type") ?? "";
      const text = await response.text();

      if (contentType.includes("text/event-stream")) {
        const messages = parseSseMessages(text);
        for (const message of messages) this.dispatchNotification(message);
        const match = messages.find((message) => String(message.id) === String(requestId)) ??
          (messages.length === 1 ? messages[0] : undefined);
        return match;
      }

      if (!text.trim()) return undefined;
      return JSON.parse(text) as JsonRpcResponse;
    });
  }

  /** Run `fn` with a timeout-bounded signal that also honors the caller's abort. */
  private async withTimeout<T>(
    external: AbortSignal | undefined,
    fn: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);

    const onAbort = () => controller.abort();
    if (external) {
      if (external.aborted) controller.abort();
      else external.addEventListener("abort", onAbort, { once: true });
    }

    try {
      return await fn(controller.signal);
    } catch (error) {
      if (timedOut) throw new McpTimeoutError(this.timeoutMs);
      if (controller.signal.aborted) throw new McpAbortError();
      throw error;
    } finally {
      clearTimeout(timer);
      external?.removeEventListener?.("abort", onAbort);
    }
  }
}