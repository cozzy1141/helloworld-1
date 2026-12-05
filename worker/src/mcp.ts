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
 *   GET    /api/mcp/_servers          diagnostic: server count + origin (ids only same-origin)
 *   *      /api/mcp?server=<id>       id may come from the query **only on the bare
 *                                    `/api/mcp` path** (audit 1708 §7-S3)
 *
 * Everything not on the allowlist returns 403 with code
 * `MCP_SERVER_NOT_ALLOWED`; a target that is not https / is a private address
 * returns 403 `MCP_SSRF_BLOCKED`; a redirect returns 502 (never followed).
 *
 * Credential attach (S5=A, owner ruling 2026-12-02 13:43 #11): an allowlisted
 * entry that carries configured upstream `headers` is callable only with a valid
 * gateway token; otherwise 401 `MCP_AUTH_REQUIRED` and zero upstream bytes. All
 * other routes/entries stay fail-open.
 *
 * Cross-origin policy (audit 1708 / `oa-cors-servers-audit-20261202` §7-S1+S2):
 * no `access-control-allow-origin` is emitted unless `MCP_PROXY_ORIGIN` names the
 * caller's origin (comma-separated list; `*` = escape hatch), and a request
 * whose `Origin` is not same-origin/allowlisted is refused here with 403
 * `CROSS_ORIGIN_DENIED` **before** any config load or upstream fetch.
 */

import { blockedHostReason, type KvLike } from "./allowlist.ts";
import {
  ResponseTooLargeError,
  SessionRateLimiter,
  type RateDecision,
  readBodyWithLimit,
  sessionKey,
  sessionLabel,
} from "./ratelimit.ts";
import { clientHashFor, writeD1Log } from "./d1log.ts";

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
  /**
   * Comma-separated allowlist of origins allowed to read this gateway's
   * responses. Unset/empty ⇒ same-origin only (no `access-control-allow-origin`
   * is emitted; the app page is same-origin and needs none). `*` is kept as the
   * emergency escape hatch and restores the old wide-open behaviour.
   */
  MCP_PROXY_ORIGIN?: string;
  /** Upstream timeout in ms; defaults to 30000 (MCP tools can be slow). */
  MCP_PROXY_TIMEOUT_MS?: string;
  /**
   * Long-term gateway secret (Worker secret, or entered by the operator at
   * runtime). Model B: the browser holds this credential and presents it as
   * `Authorization: Bearer <token>`; the Worker validates it before attaching
   * the configured upstream `headers`.
   *
   * S5=A (owner ruling 2026-12-02 13:43 #11, revised C2): the token is required
   * **for the credential-attach step only**. Unset ⇒ attach is refused (401
   * `MCP_AUTH_REQUIRED`); it is never a licence to attach unauthenticated, and
   * it never blocks entries that carry no configured credentials.
   */
  MCP_GATEWAY_TOKEN?: string;
  /**
   * S5=A: the attach gate is unconditional, so this switch no longer widens the
   * call path (`closed` used to deny *all* calls, 1528 fail-closed). It is still
   * read by `POST /api/mcp/_token` for its pre-existing 401/200 answer, so the
   * env contract is unchanged for operators.
   */
  MCP_AUTH_MODE?: string;
  /** TTL for minted browser tokens in seconds; default 300, clamped 30..3600. */
  MCP_AUTH_TOKEN_TTL_S?: string;
}

export interface McpProxyDeps {
  fetchImpl?: typeof fetch;
  now?: () => number;
  limiter?: SessionRateLimiter;
  /** Structured logger for tests / extra sinks. */
  log?: (entry: McpLogEntry) => void;
  /** Allow http + non-default handling (tests / local fixtures only). */
  allowInsecure?: boolean;
  /** Sink for D1 logging trouble (audit 1834 F4); defaults to a `pi_log` warn. */
  warn?: (message: string, attrs: Record<string, unknown>) => void;
  /**
   * `ExecutionContext.waitUntil`. Pass it from the Worker entry: a D1 write's
   * rejection is only observable while the runtime keeps the isolate alive, so
   * without this slot F4's warning can be dropped (measured in miniflare).
   */
  waitUntil?: (task: Promise<unknown>) => void;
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
  /**
   * Auth outcome for credential-bearing entries: `ok` (token proved, configured
   * credentials attached) or `denied` (attach refused, zero upstream bytes).
   * `authReason` is the machine-readable cause and stays server-side only.
   */
  auth?: string;
  authReason?: string;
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

/** Canonical origin (`scheme://host[:port]`) or null when the value is unusable. */
function normalizeOrigin(raw: string): string | null {
  const value = raw.trim().replace(/\/+$/, "");
  if (!value) return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

interface CorsPolicy {
  /** `MCP_PROXY_ORIGIN` contained `*`: every origin may read and call (escape hatch). */
  wildcard: boolean;
  /** Explicitly allowlisted origins (normalised). */
  origins: string[];
}

/** Parse `MCP_PROXY_ORIGIN` (comma-separated). Unparseable entries are dropped ⇒ fail closed. */
export function mcpCorsPolicy(env: McpProxyEnv): CorsPolicy {
  const policy: CorsPolicy = { wildcard: false, origins: [] };
  for (const part of (env.MCP_PROXY_ORIGIN ?? "").split(",")) {
    const value = part.trim();
    if (!value) continue;
    if (value === "*") {
      policy.wildcard = true;
      continue;
    }
    const origin = normalizeOrigin(value);
    if (origin && !policy.origins.includes(origin)) policy.origins.push(origin);
  }
  return policy;
}

/**
 * The request's `Origin` header, normalised.
 * `undefined` = header absent (non-browser / same-origin navigation, allowed);
 * `null` = present but unusable (e.g. `Origin: null` from a sandboxed frame) ⇒ deny.
 */
function requestOrigin(request: Request): string | null | undefined {
  const raw = request.headers.get("origin");
  if (raw === null) return undefined;
  return normalizeOrigin(raw);
}

/**
 * Server-side cross-origin gate (mirrors `sameOrigin()` in `src/index.js`).
 * Runs before the allowlist load and before any upstream `fetch`, so a foreign
 * origin costs the upstream nothing.
 */
export function isCrossOriginAllowed(request: Request, env: McpProxyEnv): boolean {
  const policy = mcpCorsPolicy(env);
  if (policy.wildcard) return true;
  const origin = requestOrigin(request);
  if (origin === undefined) return true;
  if (origin === null) return false;
  if (origin === new URL(request.url).origin) return true;
  return policy.origins.includes(origin);
}

/**
 * ACAO value to echo for this request, or null when the response must carry none.
 * Same-origin callers get no ACAO (they do not need CORS at all); this is the
 * default and the reason `MCP_PROXY_ORIGIN` may stay unset.
 */
function allowOriginHeader(request: Request, env: McpProxyEnv): string | null {
  const policy = mcpCorsPolicy(env);
  if (policy.wildcard) return "*";
  const origin = requestOrigin(request);
  if (!origin) return null;
  if (origin === new URL(request.url).origin) return null;
  return policy.origins.includes(origin) ? origin : null;
}

/**
 * Positive same-origin evidence for the diagnostic endpoint: the caller sent an
 * `Origin` header that equals this Worker's origin. A missing header is *not*
 * evidence (curl, server-side callers, and any `no-cors` request fail it).
 */
function isExplicitlySameOrigin(request: Request): boolean {
  const origin = requestOrigin(request);
  return typeof origin === "string" && origin === new URL(request.url).origin;
}

function cors(env: McpProxyEnv, request: Request): Record<string, string> {
  const headers: Record<string, string> = {
    "access-control-allow-methods": "POST, GET, DELETE, OPTIONS",
    "access-control-allow-headers":
      "content-type, accept, authorization, mcp-session-id, mcp-protocol-version, last-event-id, x-oa-session, x-trace-id",
    "access-control-expose-headers":
      "mcp-session-id, mcp-protocol-version, x-oa-mcp, x-oa-mcp-server, x-oa-mcp-auth, www-authenticate",
    "access-control-max-age": "86400",
    vary: "origin",
  };
  // Deliberately no `access-control-allow-credentials`: this gateway has no
  // credentials mode (it never reads or forwards cookies), and it must never
  // start advertising one.
  const allowOrigin = allowOriginHeader(request, env);
  if (allowOrigin) headers["access-control-allow-origin"] = allowOrigin;
  return headers;
}

/** Constant-time string compare (mirrors `src/log-api.js:timingSafeEqual`). */
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** `Authorization: Bearer <token>` (RFC 7235: scheme is case-insensitive). Empty when absent. */
function bearerToken(request: Request): string {
  const raw = (request.headers.get("authorization") ?? "").trim();
  const match = /^Bearer[ \t]+(.+)$/i.exec(raw);
  return match ? match[1].trim() : "";
}

/** Model B token format: `oa1.<b64url(claims)>.<b64url(hmac-sha256)>`. */
const MCP_TOKEN_PREFIX = "oa1";
const MCP_TOKEN_SCOPE = "mcp:call";
const DEFAULT_TOKEN_TTL_S = 300;
const MIN_TOKEN_TTL_S = 30;
const MAX_TOKEN_TTL_S = 3600;

export interface McpTokenClaims {
  /** Unix seconds. */
  exp: number;
  scope: string[];
  /** Optional server-id binding; absent ⇒ any allowlisted server. */
  srv?: string[];
}

/**
 * S5=A: the only two outcomes that matter for a credential-bearing entry.
 * `degraded` (forward with credentials silently stripped) and `open` (attach
 * without any proof) were removed by the owner ruling — both were silent.
 */
export type McpAuthState = "ok" | "denied";

export interface McpAuthDecision {
  state: McpAuthState;
  /** Machine-readable reason, logged (never returned to the caller). */
  reason: string;
}

function toB64url(bytes: Uint8Array): string {
  let bin = "";
  for (const byte of bytes) bin += String.fromCharCode(byte);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(text: string): Uint8Array | undefined {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) return undefined;
  try {
    const bin = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return undefined;
  }
}

async function hmacSha256(secret: string, data: string): Promise<Uint8Array | undefined> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return undefined;
  try {
    const key = await subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    return new Uint8Array(await subtle.sign("HMAC", key, new TextEncoder().encode(data)));
  } catch {
    return undefined;
  }
}

/**
 * Mint a short-lived, least-privilege browser token (model B). The caller must
 * already hold the long-term secret; this only narrows it in time and scope.
 */
export async function mintMcpToken(
  secret: string,
  options: { now: number; ttlS?: number; servers?: string[] },
): Promise<{ token: string; exp: number; ttlS: number; scope: string[] } | undefined> {
  const ttlS = clampInt(
    String(options.ttlS ?? DEFAULT_TOKEN_TTL_S),
    DEFAULT_TOKEN_TTL_S,
    MIN_TOKEN_TTL_S,
    MAX_TOKEN_TTL_S,
  );
  const exp = Math.floor(options.now / 1000) + ttlS;
  const servers = (options.servers ?? []).map((id) => cleanServerId(id)).filter(Boolean);
  const claims: McpTokenClaims = { exp, scope: [MCP_TOKEN_SCOPE], ...(servers.length ? { srv: servers } : {}) };
  const body = toB64url(new TextEncoder().encode(JSON.stringify(claims)));
  const signature = await hmacSha256(secret, `${MCP_TOKEN_PREFIX}.${body}`);
  if (!signature) return undefined;
  return { token: `${MCP_TOKEN_PREFIX}.${body}.${toB64url(signature)}`, exp, ttlS, scope: claims.scope };
}

/** Verify a model-B browser token (expiry, scope, optional server binding). */
export async function verifyMcpToken(
  token: string,
  secret: string,
  nowMs: number,
  serverId?: string,
): Promise<{ ok: boolean; reason: string; claims?: McpTokenClaims }> {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== MCP_TOKEN_PREFIX) return { ok: false, reason: "token_format" };
  const [, body, signature] = parts;
  const expected = await hmacSha256(secret, `${MCP_TOKEN_PREFIX}.${body}`);
  if (!expected) return { ok: false, reason: "crypto_unavailable" };
  if (!timingSafeEqual(signature, toB64url(expected))) return { ok: false, reason: "token_signature" };
  const bytes = fromB64url(body);
  if (!bytes) return { ok: false, reason: "token_payload" };
  let claims: McpTokenClaims;
  try {
    claims = JSON.parse(new TextDecoder().decode(bytes)) as McpTokenClaims;
  } catch {
    return { ok: false, reason: "token_payload" };
  }
  if (typeof claims?.exp !== "number" || claims.exp * 1000 <= nowMs) return { ok: false, reason: "token_expired" };
  if (!Array.isArray(claims.scope) || !claims.scope.includes(MCP_TOKEN_SCOPE)) {
    return { ok: false, reason: "token_scope" };
  }
  if (claims.srv && serverId && !claims.srv.includes(serverId)) return { ok: false, reason: "token_server" };
  return { ok: true, reason: "token", claims };
}

/**
 * S5=A gate decision for a credential-bearing entry: attach, or refuse.
 *
 * Called only when the target entry actually carries configured upstream
 * `headers` (that is F1's attach point). Every other path — enumeration, and
 * calls to entries without configured credentials — never reaches this
 * function and therefore keeps the old fail-open behaviour.
 *
 * - valid static or signed token ⇒ `ok` (attach);
 * - secret unset / token missing / signature, expiry, scope or server binding
 *   wrong ⇒ `denied` (refuse to attach, explicit 401, zero upstream bytes).
 *
 * The returned `reason` is for the audit log only: the response body is a fixed
 * string so that no failure mode can be used as an oracle for which upstream
 * credentials exist or how the check failed.
 */
async function resolveMcpAuth(
  request: Request,
  env: McpProxyEnv,
  nowMs: number,
  serverId: string,
): Promise<McpAuthDecision> {
  const secret = env.MCP_GATEWAY_TOKEN?.trim() ?? "";
  if (!secret) return { state: "denied", reason: "gateway_token_unconfigured" };
  const token = bearerToken(request);
  if (!token) return { state: "denied", reason: "token_missing" };
  if (timingSafeEqual(token, secret)) return { state: "ok", reason: "token_static" };
  const verified = await verifyMcpToken(token, secret, nowMs, serverId);
  if (verified.ok) return { state: "ok", reason: verified.reason };
  return { state: "denied", reason: verified.reason };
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
/**
 * Extract the server id from `/api/mcp/<id>`, or — **only** when the pathname is
 * exactly `/api/mcp` — from `?server=<id>`.
 *
 * Audit 1708 §7-S3 (F4): the query used to win over the path segment and extra
 * path segments were silently truncated, so `/api/mcp/<anything>?server=<id>`
 * reached the same handler as `/api/mcp/<id>`. That does not bypass the
 * allowlist, but it defeats any future policy keyed on the path. Now:
 *   - bare `/api/mcp`      ⇒ id comes from `?server=` (legal form kept);
 *   - `/api/mcp/<id>`      ⇒ id comes from the path, the query is ignored;
 *   - extra segments       ⇒ `400 MCP_BAD_TARGET` (behaviour change, §7-S3).
 */
export function extractMcpServerId(requestUrl: string): string {
  const url = new URL(requestUrl);
  if (!url.pathname.startsWith(MCP_ROUTE)) {
    throw new McpTargetError(`非 MCP 路径: ${url.pathname}`);
  }
  const rest = url.pathname.slice(MCP_ROUTE.length).replace(/^\/+/, "");
  if (url.pathname === MCP_ROUTE) {
    const fromQuery = url.searchParams.get("server");
    if (fromQuery) return cleanServerId(fromQuery);
    throw new McpTargetError("缺少 server id：使用 /api/mcp/<id> 或 ?server=<id>");
  }
  if (!rest) throw new McpTargetError("缺少 server id：使用 /api/mcp/<id>");
  if (rest.includes("/")) {
    throw new McpTargetError(`MCP 路径只允许一个 id 段：/api/mcp/<id>（收到 ${url.pathname}）`);
  }
  return cleanServerId(safeDecode(rest));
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

function buildUpstreamHeaders(request: Request, entry: McpServerEntry, includeConfigured = true): Headers {
  const headers = new Headers();
  for (const name of FORWARD_REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  // Identity avoids a decompression bomb bypassing the byte cap.
  headers.set("accept-encoding", "identity");
  headers.set("user-agent", "one-agent-mcp-gateway/1");
  if (entry.headers && includeConfigured) {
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

/**
 * Write one row to the shared `logs` table (audit 1834 F2/F3/F4).
 *
 * `request` is only used for attribution: `client_hash = SHA-256(ip)[0..16]` and
 * the app session id as a *label* in `attrs.session` (F3). Nothing here can change
 * the gateway response; a missing table warns instead of vanishing (F4).
 */
function logToD1(env: McpProxyEnv, entry: McpLogEntry, request: Request, deps: McpProxyDeps): Promise<void> {
  return writeD1Log(
    env,
    {
      ts: entry.ts,
      traceId: entry.traceId,
      // Unchanged mapping (>=500 error, else info) so existing dashboards keep working.
      level: entry.status >= 500 ? "error" : "info",
      kind: "mcp_proxy",
      service: "mcp-gateway",
      env: env.MCP_PROXY_ORIGIN ? "gateway" : "default",
      route: "api/mcp",
      method: entry.method,
      status: entry.status,
      durMs: entry.durMs,
      msg: `mcp ${entry.server} ${entry.rpcMethod ?? entry.method} ${entry.status}`,
      attrs: {
        server: entry.server,
        bytes: entry.bytes,
        // F1: the session is a *label* inside the IP bucket, never a key.
        session: sessionLabel(request) || null,
        ...(entry.rpcMethod ? { rpcMethod: entry.rpcMethod } : {}),
        ...(entry.code ? { code: entry.code } : {}),
        ...(entry.auth ? { auth: entry.auth } : {}),
      },
      clientHash: clientHashFor(request),
      ingestSrc: "worker",
    },
    { warn: deps.warn, waitUntil: deps.waitUntil },
  );
}

/**
 * Hand a log task to the runtime's deferred slot, or await it when there is none.
 * Awaiting costs one D1 round-trip, but it is the only way a rejected write becomes
 * visible (F4); `waitUntil` keeps that cost off the response path in production.
 */
async function settleLog(task: Promise<void>, deps: McpProxyDeps): Promise<void> {
  if (deps.waitUntil) {
    deps.waitUntil(task);
    return;
  }
  await task;
}

/**
 * Emit one row for an early `return` (audit 1834 F2): 429 / 400 / 405 used to leave
 * no trace, so throttled and rejected MCP traffic was invisible in D1.
 */
function logRejection(
  env: McpProxyEnv,
  request: Request,
  deps: McpProxyDeps,
  fields: { started: number; traceId: string; method: string; status: number; code: string; server?: string; bytes?: number },
): Promise<void> {
  const entry: McpLogEntry = {
    ts: fields.started,
    traceId: fields.traceId,
    sessionKey: sessionKey(request),
    server: fields.server ?? "",
    method: fields.method,
    status: fields.status,
    durMs: (deps.now ?? Date.now)() - fields.started,
    bytes: fields.bytes ?? 0,
    code: fields.code,
  };
  deps.log?.(entry);
  return settleLog(logToD1(env, entry, request, deps), deps);
}

/** Isolate-wide limiter so buckets persist across requests (not per-request). */
const sharedLimiter = new SessionRateLimiter();

function resolveLimiter(deps: McpProxyDeps): SessionRateLimiter {
  return deps.limiter ?? sharedLimiter;
}

/** Shared 429 body/headers for every rate-limited entry point (audit 1708 §7-S4). */
function rateLimited(decision: RateDecision, corsHeaders: Record<string, string>, extra: Record<string, string> = {}): Response {
  const retryAfter = Math.max(1, Math.ceil(decision.retryAfterMs / 1000));
  return json(
    { code: "RATE_LIMITED", error: `会话限流：请 ${retryAfter}s 后重试` },
    429,
    { ...corsHeaders, "retry-after": String(retryAfter), ...extra },
  );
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
  const corsHeaders = cors(env, request);
  const traceId =
    request.headers.get("x-trace-id") ||
    (globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID() : `trace-${started}`);
  const url = new URL(request.url);

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  // Audit 1708 §7-S1: refuse foreign origins *server-side* and *before* any
  // allowlist load / upstream call. Without this a cross-origin page could not
  // read the response (no ACAO) but could still land a simple-request POST of
  // its own (CSRF-style blind write).
  if (!isCrossOriginAllowed(request, env)) {
    // F2: a refused cross-origin call is logged (it used to leave no row).
    await logRejection(env, request, deps, {
      started,
      traceId,
      method: request.method.toUpperCase(),
      status: 403,
      code: "CROSS_ORIGIN_DENIED",
    });
    return json(
      { code: "CROSS_ORIGIN_DENIED", error: "拒绝跨源请求：Origin 不在 MCP_PROXY_ORIGIN 白名单内" },
      403,
      corsHeaders,
    );
  }

  // Model B: the browser exchanges its long-term credential for a short-lived,
  // least-privilege token (5 min, scope `mcp:call`, optional server binding).
  if (new URL(request.url).pathname === `${MCP_ROUTE}/_token`) {
    if (request.method.toUpperCase() !== "POST") {
      return json({ code: "METHOD_NOT_ALLOWED", error: "令牌签发只允许 POST" }, 405, corsHeaders);
    }
    // Audit 1708 §7-S4 / N6: `_token` used to sit in front of every limiter, so
    // the long-term secret could be guessed at unbounded rate. Take the token
    // *before* the credential comparison: a guessed bearer is throttled (429)
    // instead of answered (401), and the auth challenge stays on the 429 so a
    // legitimate client still learns which scheme to use.
    const mintLimiter = resolveLimiter(deps);
    const mintDecision = mintLimiter.take(sessionKey(request), 1, started);
    if (!mintDecision.allowed) {
      // F2: throttled token minting is logged too (dev caveat: raylimit.ts clientIp).
      await logRejection(env, request, deps, {
        started,
        traceId,
        method: "POST",
        status: 429,
        code: "RATE_LIMITED",
        server: "_token",
      });
      return rateLimited(mintDecision, corsHeaders, { "www-authenticate": 'Bearer realm="mcp-gateway"' });
    }
    const mintSecret = env.MCP_GATEWAY_TOKEN?.trim() ?? "";
    const mintMode = (env.MCP_AUTH_MODE ?? "open").trim().toLowerCase();
    if (!mintSecret) {
      if (mintMode === "closed") {
        return json(
          { code: "MCP_AUTH_REQUIRED", error: "网关未配置 MCP_GATEWAY_TOKEN" },
          401,
          { ...corsHeaders, "www-authenticate": 'Bearer realm="mcp-gateway"' },
        );
      }
      // Fail-open: no secret ⇒ nothing to mint, calls are already let through.
      return json({ auth: "open", token: null, expires_in: 0, scope: [MCP_TOKEN_SCOPE] }, 200, corsHeaders);
    }
    const presented = bearerToken(request);
    if (!presented || !timingSafeEqual(presented, mintSecret)) {
      return json(
        { code: "MCP_AUTH_REQUIRED", error: "签发短时令牌需要长期网关凭据" },
        401,
        { ...corsHeaders, "www-authenticate": 'Bearer realm="mcp-gateway"' },
      );
    }
    const rawBody = await request.text().catch(() => "");
    let boundServers: string[] = [];
    try {
      const parsed = rawBody ? (JSON.parse(rawBody) as { srv?: unknown }) : undefined;
      if (Array.isArray(parsed?.srv)) {
        boundServers = parsed.srv.filter((id): id is string => typeof id === "string");
      }
    } catch {
      boundServers = [];
    }
    const minted = await mintMcpToken(mintSecret, {
      now: started,
      ttlS: clampInt(env.MCP_AUTH_TOKEN_TTL_S, DEFAULT_TOKEN_TTL_S, MIN_TOKEN_TTL_S, MAX_TOKEN_TTL_S),
      servers: boundServers,
    });
    if (!minted) {
      return json({ code: "MCP_AUTH_UNAVAILABLE", error: "当前运行时无法完成 HMAC 签发" }, 503, corsHeaders);
    }
    return json(
      { auth: "token", token: minted.token, expires_in: minted.ttlS, exp: minted.exp, scope: minted.scope },
      200,
      corsHeaders,
    );
  }

  const { servers, origin } = await loadMcpServers({ kv: env.MCP_SERVERS_KV, env: env.MCP_SERVERS });

  if (url.pathname === `${MCP_ROUTE}/_servers`) {
    // Audit 1708 §7-S2: the method gate belongs in front of the body (it used to
    // sit after it, so POST/DELETE on a read-only diagnostic answered 200).
    if (request.method.toUpperCase() !== "GET") {
      return json({ code: "METHOD_NOT_ALLOWED", error: "诊断端点只允许 GET" }, 405, corsHeaders);
    }
    // Audit 1708 §7-S4: the diagnostic used to be outside the limiter entirely,
    // which made it a free enumeration/amplification probe. The 405 gate above
    // stays first so S2's "POST ⇒ 405" contract cannot turn into a 429.
    const diagLimiter = resolveLimiter(deps);
    const diagDecision = diagLimiter.take(sessionKey(request), 1, started);
    if (!diagDecision.allowed) {
      await logRejection(env, request, deps, {
        started,
        traceId,
        method: "GET",
        status: 429,
        code: "RATE_LIMITED",
        server: "_servers",
      });
      return rateLimited(diagDecision, corsHeaders);
    }
    const ids = Object.keys(servers);
    // §7-S2: only the app page (explicit same-origin Origin) sees the id list;
    // anonymous/cross-origin callers get counts, which is enough to diagnose an
    // empty allowlist without handing out the enumeration surface.
    return json(
      isExplicitlySameOrigin(request)
        ? { serverCount: ids.length, origin, servers: ids }
        : { serverCount: ids.length, origin },
      200,
      corsHeaders,
    );
  }

  const method = request.method.toUpperCase();
  if (method !== "POST" && method !== "GET" && method !== "DELETE") {
    await logRejection(env, request, deps, { started, traceId, method, status: 405, code: "METHOD_NOT_ALLOWED" });
    return json({ code: "METHOD_NOT_ALLOWED", error: "MCP 网关只允许 POST/GET/DELETE" }, 405, corsHeaders);
  }

  const session = sessionKey(request);

  let serverId: string;
  try {
    serverId = extractMcpServerId(request.url);
  } catch (error) {
    await logRejection(env, request, deps, { started, traceId, method, status: 400, code: "MCP_BAD_TARGET" });
    return json({ code: "MCP_BAD_TARGET", error: (error as Error).message }, 400, corsHeaders);
  }

  const entry = servers[serverId];
  if (!entry) {
    const allowed = Object.keys(servers);
    const response = json(
      {
        code: "MCP_SERVER_NOT_ALLOWED",
        error: `拒绝 MCP server "${serverId}"：不在白名单内`,
        serverCount: allowed.length,
      },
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
    await settleLog(logToD1(env, log, request, deps), deps);
    return response;
  }

  let authState: McpAuthState | "none" = "none";
  // F1/F2 (S5=A): the credential-attach point. Only entries that actually carry
  // configured upstream credentials are gated; anything else is untouched and
  // stays fail-open.
  const attachesCredentials = Boolean(entry.headers && Object.keys(entry.headers).length > 0);
  if (attachesCredentials) {
    const decision = await resolveMcpAuth(request, env, started, serverId);
    authState = decision.state;
    if (decision.state === "denied") {
      // Refuse the attach. The body/headers below are identical for every cause
      // (unconfigured secret, missing token, bad signature, expired, wrong scope
      // or wrong server binding) so a denied caller cannot learn which upstream
      // credentials exist or why the check failed. The cause is logged instead.
      const response = json(
        { code: "MCP_AUTH_REQUIRED", error: "该 MCP server 需要网关凭据" },
        401,
        { ...corsHeaders, "www-authenticate": 'Bearer realm="mcp-gateway"', "x-oa-mcp-auth": "denied" },
      );
      const log: McpLogEntry = {
        ts: started,
        traceId,
        sessionKey: session,
        server: serverId,
        method,
        status: 401,
        durMs: (deps.now ?? Date.now)() - started,
        bytes: 0,
        code: "MCP_AUTH_REQUIRED",
        auth: "denied",
        authReason: decision.reason,
      };
      deps.log?.(log);
      await settleLog(logToD1(env, log, request, deps), deps);
      return response;
    }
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
    await settleLog(logToD1(env, log, request, deps), deps);
    return response;
  }

  const limiter = resolveLimiter(deps);
  const decision = limiter.take(session, 1, started);
  if (!decision.allowed) {
    // F2: the throttled MCP call is the row worth keeping (S3/S4 trigger unchanged).
    await logRejection(env, request, deps, {
      started,
      traceId,
      method,
      status: 429,
      code: "RATE_LIMITED",
      server: serverId,
    });
    return rateLimited(decision, corsHeaders);
  }

  let bodyBytes = new Uint8Array(0);
  if (method === "POST") {
    const raw = await request.arrayBuffer().catch(() => new ArrayBuffer(0));
    if (raw.byteLength > MAX_MCP_BODY) {
      await logRejection(env, request, deps, {
        started,
        traceId,
        method,
        status: 413,
        code: "REQUEST_TOO_LARGE",
        server: serverId,
        bytes: raw.byteLength,
      });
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
      // S5=A: configured credentials are attached only after a proven token.
      // `authState === "ok"` (never "denied") for gated entries; credential-free
      // entries keep "none" and have nothing to attach.
      headers: buildUpstreamHeaders(request, entry, !attachesCredentials || authState === "ok"),
      ...(method === "POST" ? { body: bodyBytes as unknown as BodyInit } : {}),
      redirect: "manual",
      signal: controller.signal,
    });

    // MCP endpoints do not redirect; a 3xx would be an SSRF escape hatch.
    if (upstream.status >= 300 && upstream.status < 400) {
      throw new McpForbiddenError("MCP_REDIRECT_BLOCKED", `拒绝跟随上游重定向（${upstream.status}）`);
    }

    // GET is the Streamable HTTP notification channel. Keep its SSE body
    // streaming so the browser can receive tools/list_changed notifications;
    // POST responses remain bounded and buffered for the JSON-RPC client.
    const outBytes = method === "GET"
      ? undefined
      : method === "DELETE"
        ? new Uint8Array(0)
        : await readBodyWithLimit(upstream.body, limiter.maxResponseBytes);

    const headers = new Headers(corsHeaders);
    for (const name of FORWARD_RESPONSE_HEADERS) {
      const value = upstream.headers.get(name);
      if (value) headers.set(name, value);
    }
    headers.set("x-oa-mcp", "worker");
    headers.set("x-oa-mcp-server", serverId);
    if (authState !== "none") headers.set("x-oa-mcp-auth", authState);

    const log: McpLogEntry = {
      ts: started,
      traceId,
      sessionKey: session,
      server: serverId,
      method,
      status: upstream.status,
      durMs: (deps.now ?? Date.now)() - started,
      bytes: outBytes?.byteLength ?? 0,
      ...(rpcMethod ? { rpcMethod } : {}),
      ...(authState !== "none" ? { auth: authState } : {}),
    };
    deps.log?.(log);
    await settleLog(logToD1(env, log, request, deps), deps);

    return new Response(method === "GET" ? upstream.body : outBytes as unknown as BodyInit, {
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
    await settleLog(logToD1(env, log, request, deps), deps);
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