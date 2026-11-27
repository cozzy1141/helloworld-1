/**
 * MCP Streamable-HTTP gateway (Wave 2, Phase 8).
 *
 * The browser never dials an MCP server directly. It POSTs JSON-RPC to
 * `/api/mcp/<serverId>`; this Worker maps the opaque id to an allowlisted
 * upstream URL (data, not code), validates the target (https + SSRF guard),
 * rate-limits per session, proxies the body through unchanged (JSON or
 * `text/event-stream`), and writes a best-effort D1 log row. The Worker never
 * executes code — it is only a proxy/gateway.
 *
 * Shape mirrors `worker/src/proxy.ts`: an allowlist loaded from KV/var at
 * request time, a `routeXxx()` hook that returns `null` when the path is not
 * ours (so the existing entry can keep routing untouched), and D1 logging that
 * can never affect the response.
 *
 * Route forms:
 *   POST   /api/mcp/<serverId>        proxy one Streamable-HTTP request
 *   GET    /api/mcp/<serverId>        server -> client SSE stream (passthrough)
 *   DELETE /api/mcp/<serverId>        terminate an MCP session (passthrough)
 *   GET    /api/mcp/_servers          diagnostic: allowlisted ids + origin
 *   *      /api/mcp?server=<id>       id may come from the query too
 *
 * Everything not on the allowlist returns 403 with code
 * `MCP_SERVER_NOT_ALLOWED`; a target that is not https / is a private address
 * returns 403 `MCP_SSRF_BLOCKED`; a redirect returns 502 (never followed).
 */

import { blockedHostReason, type KvLike } from "./allowlist.ts";
import {
  ResponseTooLargeError,
  SessionRateLimiter,
  readBodyWithLimit,
  sessionKey,
} from "./ratelimit.ts";

interface D1Prepared {
  bind(...values: unknown[]): D1Prepared;
  run(): Promise<unknown>;
}

interface D1DatabaseLike {
  prepare(sql: string): D1Prepared;
}

/** One allowlisted MCP server: its Streamable-HTTP endpoint and optional static headers. */
export interface McpServerEntry {
  /** Absolute https URL of the MCP endpoint. */
  url: string;
  /**
   * Headers the Worker adds on the way upstream (trusted, e.g. an upstream
   * bearer token stored as a Worker secret). Browser-supplied Authorization /
   * Cookie are never forwarded; only what is configured here reaches upstream.
   */
  headers?: Record<string, string>;
}

export interface McpProxyEnv {
  /** JSON allowlist: `{ "<id>": "<url>" | { "url": "...", "headers": { ... } } }`. */
  MCP_SERVERS?: string;
  /** KV entry `MCP_SERVERS` overrides the var without a redeploy. */
  MCP_SERVERS_KV?: KvLike;
  /** Existing logging D1 (logs table). Optional; failures are swallowed. */
  DB?: D1DatabaseLike;
  /** CORS origin for the app; defaults to "*" (no credentials are used). */
  MCP_PROXY_ORIGIN?: string;
  /** Upstream timeout in ms; defaults to 30000 (MCP tools can be slow). */
  MCP_PROXY_TIMEOUT_MS?: string;
}

export interface McpProxyDeps {
  fetchImpl?: typeof fetch;
  now?: () => number;
  limiter?: SessionRateLimiter;
  /** Structured logger for tests / extra sinks. */
  log?: (entry: McpLogEntry) => void;
  /** Allow http + non-default handling (tests / local fixtures only). */
  allowInsecure?: boolean;
}

export interface McpLogEntry {
  ts: number;
  traceId: string;
  sessionKey: string;
  server: string;
  method: string;
  status: number;
  durMs: number;
  bytes: number;
  /** JSON-RPC method parsed from the request body when available. */
  rpcMethod?: string;
  code?: string;
}

export const MCP_ROUTE = "/api/mcp";
export const MCP_SERVERS_KV_KEY = "MCP_SERVERS";

const MAX_MCP_BODY = 2e6;
const DEFAULT_TIMEOUT_MS = 30_000;

/** Request headers forwarded upstream. Everything else (cookies/auth) is dropped. */
const FORWARD_REQUEST_HEADERS = [
  "content-type",
  "accept",
  "mcp-session-id",
  "mcp-protocol-version",
  "last-event-id",
];

/** Upstream response headers surfaced to the browser. */
const FORWARD_RESPONSE_HEADERS = [
  "content-type",
  "mcp-session-id",
  "mcp-protocol-version",
  "cache-control",
  "retry-after",
];

class McpTargetError extends Error {
  readonly code = "MCP_BAD_TARGET";
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = "McpTargetError";
  }
}

class McpForbiddenError extends Error {
  readonly code: string;
  readonly status = 403;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = "McpForbiddenError";
  }
}

function json(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

function cors(env: McpProxyEnv): Record<string, string> {
  return {
    "access-control-allow-origin": env.MCP_PROXY_ORIGIN || "*",
    "access-control-allow-methods": "POST, GET, DELETE, OPTIONS",
    "access-control-allow-headers":
      "content-type, accept, mcp-session-id, mcp-protocol-version, last-event-id, x-oa-session, x-trace-id",
    "access-control-expose-headers": "mcp-session-id, mcp-protocol-version, x-oa-mcp, x-oa-mcp-server",
    "access-control-max-age": "86400",
    vary: "origin",
  };
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function cleanServerId(raw: string): string {
  return raw.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
}

function normalizeEntry(value: unknown): McpServerEntry | undefined {
  if (typeof value === "string") {
    const url = value.trim();
    return url ? { url } : undefined;
  }
  if (value && typeof value === "object") {
    const record = value as { url?: unknown; headers?: unknown };
    if (typeof record.url !== "string" || !record.url.trim()) return undefined;
    const headers: Record<string, string> = {};
    if (record.headers && typeof record.headers === "object" && !Array.isArray(record.headers)) {
      for (const [key, val] of Object.entries(record.headers as Record<string, unknown>)) {
        if (typeof val === "string") headers[key] = val;
      }
    }
    return { url: record.url.trim(), ...(Object.keys(headers).length ? { headers } : {}) };
  }
  return undefined;
}

/** Parse an `{ id: url | {url, headers} }` JSON map into normalized entries. */
export function parseMcpServers(raw: string | null | undefined): Record<string, McpServerEntry> {
  if (!raw) return {};
  const text = raw.trim();
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const servers: Record<string, McpServerEntry> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    const id = cleanServerId(key);
    if (!id) continue;
    const entry = normalizeEntry(value);
    if (entry) servers[id] = entry;
  }
  return servers;
}

/**
 * Resolve the active MCP servers: KV first, then a var, then empty. An empty
 * allowlist means every server id is refused — widen it with a KV write (no
 * redeploy) or a var change (redeploy), never a browser rebuild.
 */
export async function loadMcpServers(source: {
  kv?: KvLike;
  env?: string;
} = {}): Promise<{ servers: Record<string, McpServerEntry>; origin: "kv" | "env" | "default" }> {
  if (source.kv) {
    try {
      const fromKv = parseMcpServers(await source.kv.get(MCP_SERVERS_KV_KEY));
      if (Object.keys(fromKv).length > 0) return { servers: fromKv, origin: "kv" };
    } catch {
      // A broken KV read must not open the gateway; fall through.
    }
  }
  const fromEnv = parseMcpServers(source.env);
  if (Object.keys(fromEnv).length > 0) return { servers: fromEnv, origin: "env" };
  return { servers: {}, origin: "default" };
}

/** Extract the server id from `/api/mcp/<id>` or `/api/mcp?server=<id>`. */
export function extractMcpServerId(requestUrl: string): string {
  const url = new URL(requestUrl);
  const fromQuery = url.searchParams.get("server");
  if (fromQuery) return cleanServerId(fromQuery);
  if (!url.pathname.startsWith(MCP_ROUTE)) {
    throw new McpTargetError(`非 MCP 路径: ${url.pathname}`);
  }
  const rest = url.pathname.slice(MCP_ROUTE.length).replace(/^\/+/, "");
  if (!rest) throw new McpTargetError("缺少 server id：使用 /api/mcp/<id> 或 ?server=<id>");
  return cleanServerId(safeDecode(rest.split("/")[0]));
}

/** Validate an allowlisted target URL. The id→url map is trusted config, so SSRF is the guard. */
function validateTarget(entry: McpServerEntry, allowInsecure: boolean): URL {
  let url: URL;
  try {
    url = new URL(entry.url);
  } catch {
    throw new McpTargetError(`目标 URL 非法: ${entry.url.slice(0, 200)}`);
  }
  if (url.protocol !== "https:" && !(allowInsecure && url.protocol === "http:")) {
    throw new McpTargetError(`只允许 https 目标（收到 ${url.protocol}）`);
  }
  if (url.username || url.password) throw new McpTargetError("目标 URL 不得内嵌凭据");
  if (!url.hostname) throw new McpTargetError("目标 URL 缺少 host");
  const blocked = blockedHostReason(url.hostname);
  if (blocked) throw new McpForbiddenError("MCP_SSRF_BLOCKED", `拒绝代理 ${url.hostname}：${blocked}`);
  return url;
}

function buildUpstreamHeaders(request: Request, entry: McpServerEntry): Headers {
  const headers = new Headers();
  for (const name of FORWARD_REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  // Identity avoids a decompression bomb bypassing the byte cap.
  headers.set("accept-encoding", "identity");
  headers.set("user-agent", "one-agent-mcp-gateway/1");
  if (entry.headers) {
    for (const [key, value] of Object.entries(entry.headers)) headers.set(key, value);
  }
  return headers;
}

function bestEffortRpcMethod(raw: Uint8Array): string | undefined {
  if (raw.byteLength === 0) return undefined;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(raw)) as { method?: unknown };
    return typeof parsed?.method === "string" ? parsed.method : undefined;
  } catch {
    return undefined;
  }
}

function logToD1(env: McpProxyEnv, entry: McpLogEntry): void {
  const db = env.DB;
  if (!db) return;
  try {
    const statement = db
      .prepare(
        `INSERT INTO logs (ts_ms, ts, trace_id, level, kind, service, env, route, method, status, dur_ms, msg, attrs, ingest_src)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        entry.ts,
        new Date(entry.ts).toISOString(),
        entry.traceId,
        entry.status >= 500 ? "error" : "info",
        "mcp_proxy",
        "mcp-gateway",
        env.MCP_PROXY_ORIGIN ? "gateway" : "default",
        "api/mcp",
        entry.method,
        entry.status,
        entry.durMs,
        `mcp ${entry.server} ${entry.rpcMethod ?? entry.method} ${entry.status}`,
        JSON.stringify({
          server: entry.server,
          bytes: entry.bytes,
          ...(entry.rpcMethod ? { rpcMethod: entry.rpcMethod } : {}),
          ...(entry.code ? { code: entry.code } : {}),
        }),
        "worker",
      );
    void statement.run().catch(() => {});
  } catch {
    // Logging must never affect the gateway response.
  }
}

/** Isolate-wide limiter so buckets persist across requests (not per-request). */
const sharedLimiter = new SessionRateLimiter();

function resolveLimiter(deps: McpProxyDeps): SessionRateLimiter {
  return deps.limiter ?? sharedLimiter;
}

function clampInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

export async function handleMcpProxy(
  request: Request,
  env: McpProxyEnv = {},
  deps: McpProxyDeps = {},
): Promise<Response> {
  const started = (deps.now ?? Date.now)();
  const corsHeaders = cors(env);
  const traceId =
    request.headers.get("x-trace-id") ||
    (globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID() : `trace-${started}`);
  const url = new URL(request.url);

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  const { servers, origin } = await loadMcpServers({ kv: env.MCP_SERVERS_KV, env: env.MCP_SERVERS });

  if (url.pathname === `${MCP_ROUTE}/_servers`) {
    return json({ servers: Object.keys(servers), origin }, 200, corsHeaders);
  }

  const method = request.method.toUpperCase();
  if (method !== "POST" && method !== "GET" && method !== "DELETE") {
    return json({ code: "METHOD_NOT_ALLOWED", error: "MCP 网关只允许 POST/GET/DELETE" }, 405, corsHeaders);
  }

  const session = sessionKey(request);

  let serverId: string;
  try {
    serverId = extractMcpServerId(request.url);
  } catch (error) {
    return json({ code: "MCP_BAD_TARGET", error: (error as Error).message }, 400, corsHeaders);
  }

  const entry = servers[serverId];
  if (!entry) {
    const allowed = Object.keys(servers);
    const response = json(
      { code: "MCP_SERVER_NOT_ALLOWED", error: `拒绝 MCP server "${serverId}"：不在白名单内`, servers: allowed },
      403,
      corsHeaders,
    );
    const log: McpLogEntry = {
      ts: started,
      traceId,
      sessionKey: session,
      server: serverId,
      method,
      status: 403,
      durMs: (deps.now ?? Date.now)() - started,
      bytes: 0,
      code: "MCP_SERVER_NOT_ALLOWED",
    };
    deps.log?.(log);
    logToD1(env, log);
    return response;
  }

  let target: URL;
  try {
    target = validateTarget(entry, Boolean(deps.allowInsecure));
  } catch (error) {
    const status = error instanceof McpForbiddenError ? 403 : 400;
    const code = error instanceof McpForbiddenError ? error.code : "MCP_BAD_TARGET";
    const response = json({ code, error: (error as Error).message }, status, corsHeaders);
    const log: McpLogEntry = {
      ts: started,
      traceId,
      sessionKey: session,
      server: serverId,
      method,
      status,
      durMs: (deps.now ?? Date.now)() - started,
      bytes: 0,
      code,
    };
    deps.log?.(log);
    logToD1(env, log);
    return response;
  }

  const limiter = resolveLimiter(deps);
  const decision = limiter.take(session, 1, started);
  if (!decision.allowed) {
    const retryAfter = Math.max(1, Math.ceil(decision.retryAfterMs / 1000));
    return json(
      { code: "RATE_LIMITED", error: `会话限流：请 ${retryAfter}s 后重试` },
      429,
      { ...corsHeaders, "retry-after": String(retryAfter) },
    );
  }

  let bodyBytes = new Uint8Array(0);
  if (method === "POST") {
    const raw = await request.arrayBuffer().catch(() => new ArrayBuffer(0));
    if (raw.byteLength > MAX_MCP_BODY) {
      return json({ code: "REQUEST_TOO_LARGE", error: `请求超过上限 ${MAX_MCP_BODY} 字节` }, 413, corsHeaders);
    }
    bodyBytes = new Uint8Array(raw);
  }
  const rpcMethod = bestEffortRpcMethod(bodyBytes);

  const timeoutMs = clampInt(env.MCP_PROXY_TIMEOUT_MS, DEFAULT_TIMEOUT_MS, 1000, 120_000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  request.signal?.addEventListener?.("abort", onAbort, { once: true });

  try {
    const upstream = await (deps.fetchImpl ?? fetch)(target.toString(), {
      method,
      headers: buildUpstreamHeaders(request, entry),
      ...(method === "POST" ? { body: bodyBytes as unknown as BodyInit } : {}),
      redirect: "manual",
      signal: controller.signal,
    });

    // MCP endpoints do not redirect; a 3xx would be an SSRF escape hatch.
    if (upstream.status >= 300 && upstream.status < 400) {
      throw new McpForbiddenError("MCP_REDIRECT_BLOCKED", `拒绝跟随上游重定向（${upstream.status}）`);
    }

    const outBytes = method === "DELETE" ? new Uint8Array(0) : await readBodyWithLimit(upstream.body, limiter.maxResponseBytes);

    const headers = new Headers(corsHeaders);
    for (const name of FORWARD_RESPONSE_HEADERS) {
      const value = upstream.headers.get(name);
      if (value) headers.set(name, value);
    }
    headers.set("x-oa-mcp", "worker");
    headers.set("x-oa-mcp-server", serverId);

    const log: McpLogEntry = {
      ts: started,
      traceId,
      sessionKey: session,
      server: serverId,
      method,
      status: upstream.status,
      durMs: (deps.now ?? Date.now)() - started,
      bytes: outBytes.byteLength,
      ...(rpcMethod ? { rpcMethod } : {}),
    };
    deps.log?.(log);
    logToD1(env, log);

    return new Response(outBytes as unknown as BodyInit, {
      status: upstream.status,
      headers,
    });
  } catch (error) {
    const durMs = (deps.now ?? Date.now)() - started;
    let response: Response;
    let code: string;
    if (error instanceof ResponseTooLargeError) {
      code = error.code;
      response = json({ code, error: error.message, limit: error.limit }, 413, corsHeaders);
    } else if (error instanceof McpForbiddenError) {
      code = error.code;
      response = json({ code, error: error.message }, 403, corsHeaders);
    } else if (controller.signal.aborted) {
      code = "UPSTREAM_TIMEOUT";
      response = json({ code, error: `上游超时（${timeoutMs}ms）` }, 504, corsHeaders);
    } else {
      code = "UPSTREAM_ERROR";
      const message = error instanceof Error ? error.message : String(error);
      response = json({ code, error: message }, 502, corsHeaders);
    }
    const log: McpLogEntry = {
      ts: started,
      traceId,
      sessionKey: session,
      server: serverId,
      method,
      status: response.status,
      durMs,
      bytes: bodyBytes.byteLength,
      ...(rpcMethod ? { rpcMethod } : {}),
      code,
    };
    deps.log?.(log);
    logToD1(env, log);
    return response;
  } finally {
    clearTimeout(timer);
    request.signal?.removeEventListener?.("abort", onAbort);
  }
}

/**
 * Router hook for the existing Worker entry (mirrors `routeCodeProxy`). Returns
 * null when the request is not for the MCP gateway, so the caller can continue
 * its normal routing untouched.
 */
export async function routeMcpProxy(
  request: Request,
  env: McpProxyEnv = {},
  deps: McpProxyDeps = {},
): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  if (path !== MCP_ROUTE && !path.startsWith(`${MCP_ROUTE}/`)) return null;
  return handleMcpProxy(request, env, deps);
}