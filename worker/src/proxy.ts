/**
 * Code-network Worker proxy (blueprint Phase 9).
 *
 * Browser code fetches (npm tarballs, docs, model-catalog refresh, GitHub raw)
 * go through this handler. It:
 *   1. extracts a target from `?url=` or the `/api/code/<host>/<path>` form,
 *   2. validates it against the code-host allowlist and SSRF rules,
 *   3. rate-limits per session and caps the response size,
 *   4. strips credentials (Authorization/Cookie) before hitting the upstream,
 *   5. re-validates every redirect hop,
 *   6. returns the body with CORS headers and logs best-effort to D1.
 *
 * The allowlist comes from KV/var at request time (see allowlist.ts), so changing
 * it never requires rebuilding the browser bundle.
 */

import {
  AllowlistError,
  BadTargetError,
  SsrfError,
  loadAllowlist,
  validateProxyTarget,
  type KvLike,
} from "./allowlist.ts";
import {
  ResponseTooLargeError,
  SessionRateLimiter,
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

export interface CodeProxyEnv {
  /** Comma/JSON allowlist as a var (takes effect on redeploy). */
  CODE_ALLOWLIST?: string;
  /** KV entry CODE_ALLOWLIST overrides the var without a redeploy. */
  CODE_ALLOWLIST_KV?: KvLike;
  /** Existing logging D1 (logs table). Optional; failures are swallowed. */
  DB?: D1DatabaseLike;
  /** CORS origin for the app; defaults to "*" (no credentials are used). */
  CODE_PROXY_ORIGIN?: string;
  /** Upstream timeout in ms; defaults to 15000. */
  CODE_PROXY_TIMEOUT_MS?: string;
  /** Max redirects to follow; defaults to 3. */
  CODE_PROXY_MAX_REDIRECTS?: string;
}

export interface CodeProxyDeps {
  fetchImpl?: typeof fetch;
  now?: () => number;
  limiter?: SessionRateLimiter;
  /** Structured logger for tests / extra sinks. */
  log?: (entry: ProxyLogEntry) => void;
  /** Allow http targets and non-default ports (tests only). */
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

export interface ProxyLogEntry {
  ts: number;
  traceId: string;
  sessionKey: string;
  host: string;
  method: string;
  status: number;
  durMs: number;
  bytes: number;
  allowlistOrigin: "kv" | "env" | "default";
  code?: string;
}

const PROXY_PREFIX = "/api/code";
const ALLOWLIST_DIAG = "/api/code/_allowlist";

/** Request headers forwarded upstream. Everything else (cookies/auth) is dropped. */
const FORWARD_REQUEST_HEADERS = [
  "accept",
  "accept-language",
  "if-none-match",
  "if-modified-since",
  "range",
];

/** Upstream response headers surfaced to the browser. `set-cookie` is dropped. */
const FORWARD_RESPONSE_HEADERS = [
  "content-type",
  "etag",
  "last-modified",
  "cache-control",
  "content-disposition",
];

function json(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

function cors(env: CodeProxyEnv): Record<string, string> {
  const origin = env.CODE_PROXY_ORIGIN || "*";
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET, HEAD, OPTIONS",
    "access-control-allow-headers": "accept, content-type, x-oa-session, x-trace-id",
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

/** Extract the upstream URL from either `/api/code?url=` or `/api/code/<host>/<path>`. */
export function extractTargetUrl(requestUrl: string): string {
  const url = new URL(requestUrl);
  if (!url.pathname.startsWith(PROXY_PREFIX)) {
    throw new BadTargetError(`非代理路径: ${url.pathname}`);
  }
  const queryTarget = url.searchParams.get("url");
  if (queryTarget) return queryTarget;

  const rest = url.pathname.slice(PROXY_PREFIX.length).replace(/^\/+/, "");
  if (!rest) throw new BadTargetError("缺少目标：使用 ?url= 或 /api/code/<host>/<path>");
  const slash = rest.indexOf("/");
  const host = safeDecode(slash === -1 ? rest : rest.slice(0, slash));
  const path = slash === -1 ? "" : rest.slice(slash);
  if (!host) throw new BadTargetError("缺少目标 host");

  // Carry through query params except our control `url`.
  const passthrough = new URLSearchParams(url.searchParams);
  passthrough.delete("url");
  const qs = passthrough.toString();
  return `https://${host}${path || "/"}${qs ? `?${qs}` : ""}`;
}

function buildUpstreamHeaders(request: Request): Headers {
  const headers = new Headers();
  for (const name of FORWARD_REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  headers.set("user-agent", "one-agent-code-proxy/1");
  // Identity avoids a decompression bomb bypassing the byte cap.
  headers.set("accept-encoding", "identity");
  return headers;
}

function isRedirect(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

async function fetchFollowingRedirects(
  start: URL,
  method: string,
  headers: Headers,
  allowlist: readonly string[],
  deps: Required<Pick<CodeProxyDeps, "fetchImpl" | "allowInsecure">> & { maxRedirects: number; signal: AbortSignal },
): Promise<Response> {
  let current = start;
  let currentMethod = method;
  for (let hop = 0; hop <= deps.maxRedirects; hop++) {
    const response = await deps.fetchImpl(current.toString(), {
      method: currentMethod,
      headers,
      redirect: "manual",
      signal: deps.signal,
    });
    if (!isRedirect(response.status)) return response;

    const location = response.headers.get("location");
    if (!location) return response;
    if (hop === deps.maxRedirects) {
      throw new BadTargetError(`重定向次数超过上限 ${deps.maxRedirects}`);
    }
    const next = new URL(location, current);
    // Every hop is re-validated: an allowed host must not bounce us to an
    // internal address or a non-allowlisted host.
    validateProxyTarget(next.toString(), allowlist, {
      allowHttp: deps.allowInsecure,
      allowNonDefaultPort: deps.allowInsecure,
    });
    if (response.body) {
      try {
        await response.body.cancel();
      } catch {
        // ignore
      }
    }
    current = next;
    if (response.status === 303 && currentMethod !== "HEAD") currentMethod = "GET";
  }
  return deps.fetchImpl(current.toString(), { method: currentMethod, headers, redirect: "manual", signal: deps.signal });
}

function logToD1(
  env: CodeProxyEnv,
  entry: ProxyLogEntry,
  request: Request,
  deps: CodeProxyDeps,
): Promise<void> {
  return writeD1Log(
    env,
    {
      ts: entry.ts,
      traceId: entry.traceId,
      // Unchanged mapping (>=500 error, else info) so existing dashboards keep working.
      level: entry.status >= 500 ? "error" : "info",
      kind: "code_proxy",
      service: "code-proxy",
      env: env.CODE_PROXY_ORIGIN ? "proxy" : "default",
      route: "api/code",
      method: entry.method,
      status: entry.status,
      durMs: entry.durMs,
      msg: `proxy ${entry.host} ${entry.status}`,
      attrs: {
        host: entry.host,
        bytes: entry.bytes,
        allowlistOrigin: entry.allowlistOrigin,
        // F1: the session is a *label* inside the IP bucket, never a key.
        session: sessionLabel(request) || null,
        ...(entry.code ? { code: entry.code } : {}),
      },
      // F3: SHA-256(ip)[0..16] — the plaintext IP is never persisted.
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
async function settleLog(task: Promise<void>, deps: CodeProxyDeps): Promise<void> {
  if (deps.waitUntil) {
    deps.waitUntil(task);
    return;
  }
  await task;
}

/**
 * Emit one row for an early `return` (audit 1834 F2): 405 / 400 / 403 / 429 used to
 * leave no trace at all, so the rejects — the rows an operator actually needs —
 * were invisible in D1.
 */
function logRejection(
  env: CodeProxyEnv,
  request: Request,
  deps: CodeProxyDeps,
  fields: { started: number; traceId: string; method: string; status: number; code: string; host?: string },
): Promise<void> {
  const entry: ProxyLogEntry = {
    ts: fields.started,
    traceId: fields.traceId,
    sessionKey: sessionKey(request),
    host: fields.host ?? "",
    method: fields.method,
    status: fields.status,
    durMs: (deps.now ?? Date.now)() - fields.started,
    bytes: 0,
    allowlistOrigin: "default",
    code: fields.code,
  };
  deps.log?.(entry);
  return settleLog(logToD1(env, entry, request, deps), deps);
}

/**
 * Best-effort host for a rejected request (never throws): a 400/403 row should
 * still say *which* target was refused when the URL was parseable at all.
 */
function hostOf(request: Request): string {
  try {
    return new URL(extractTargetUrl(request.url)).hostname.slice(0, 128);
  } catch {
    return "";
  }
}

/** Isolate-wide limiter so buckets persist across requests (not per-request). */
const sharedLimiter = new SessionRateLimiter();

function resolveLimiter(deps: CodeProxyDeps): SessionRateLimiter {
  return deps.limiter ?? sharedLimiter;
}

/** Diagnostic: current allowlist and where it came from (no secrets). */
async function handleAllowlistDiag(
  env: CodeProxyEnv,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  const { allowlist, origin } = await loadAllowlist({ kv: env.CODE_ALLOWLIST_KV, env: env.CODE_ALLOWLIST });
  return json({ allowlist, origin }, 200, corsHeaders);
}

export async function handleCodeProxy(
  request: Request,
  env: CodeProxyEnv = {},
  deps: CodeProxyDeps = {},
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

  if (url.pathname === ALLOWLIST_DIAG) {
    return handleAllowlistDiag(env, corsHeaders);
  }

  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    // F2: every reject is logged (was: silent `return`, zero D1 rows).
    await logRejection(env, request, deps, { started, traceId, method, status: 405, code: "METHOD_NOT_ALLOWED" });
    return json({ code: "METHOD_NOT_ALLOWED", error: "代码代理只允许 GET/HEAD" }, 405, corsHeaders);
  }

  const { allowlist, origin: allowlistOrigin } = await loadAllowlist({
    kv: env.CODE_ALLOWLIST_KV,
    env: env.CODE_ALLOWLIST,
  });

  let target: URL;
  try {
    const rawTarget = extractTargetUrl(request.url);
    target = validateProxyTarget(rawTarget, allowlist, { allowHttp: deps.allowInsecure, allowNonDefaultPort: deps.allowInsecure });
  } catch (error) {
    if (error instanceof AllowlistError) {
      await logRejection(env, request, deps, {
        started,
        traceId,
        method,
        status: error.status,
        code: error.code,
        host: hostOf(request),
      });
      return json({ code: error.code, error: error.message, allowlist: [...allowlist] }, error.status, corsHeaders);
    }
    if (error instanceof SsrfError) {
      await logRejection(env, request, deps, {
        started,
        traceId,
        method,
        status: error.status,
        code: error.code,
        host: hostOf(request),
      });
      return json({ code: error.code, error: error.message }, error.status, corsHeaders);
    }
    if (error instanceof BadTargetError) {
      await logRejection(env, request, deps, {
        started,
        traceId,
        method,
        status: error.status,
        code: error.code,
        host: hostOf(request),
      });
      return json({ code: error.code, error: error.message }, error.status, corsHeaders);
    }
    await logRejection(env, request, deps, { started, traceId, method, status: 400, code: "BAD_TARGET", host: hostOf(request) });
    return json({ code: "BAD_TARGET", error: String(error) }, 400, corsHeaders);
  }

  const limiter = resolveLimiter(deps);
  const key = sessionKey(request);
  const decision = limiter.take(key, 1, started);
  if (!decision.allowed) {
    const retryAfter = Math.max(1, Math.ceil(decision.retryAfterMs / 1000));
    // F2: the throttled request is the one worth seeing — log it (S3/S4 trigger is
    // untouched: same limiter, same key, same retry-after).
    await logRejection(env, request, deps, {
      started,
      traceId,
      method,
      status: 429,
      code: "RATE_LIMITED",
      host: target.hostname,
    });
    return json(
      { code: "RATE_LIMITED", error: `会话限流：请 ${retryAfter}s 后重试` },
      429,
      { ...corsHeaders, "retry-after": String(retryAfter) },
    );
  }

  const timeoutMs = clampInt(env.CODE_PROXY_TIMEOUT_MS, 15_000, 1000, 60_000);
  const maxRedirects = clampInt(env.CODE_PROXY_MAX_REDIRECTS, 3, 0, 10);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  request.signal?.addEventListener?.("abort", onAbort, { once: true });

  let upstream: Response;
  let bytes = 0;
  try {
    upstream = await fetchFollowingRedirects(target, method, buildUpstreamHeaders(request), allowlist, {
      fetchImpl: deps.fetchImpl ?? fetch,
      allowInsecure: Boolean(deps.allowInsecure),
      maxRedirects,
      signal: controller.signal,
    });

    const declared = Number(upstream.headers.get("content-length") ?? "");
    if (Number.isFinite(declared) && declared > limiter.maxResponseBytes) {
      throw new ResponseTooLargeError(limiter.maxResponseBytes, declared);
    }

    const bodyBytes = method === "HEAD" ? new Uint8Array(0) : await readBodyWithLimit(upstream.body, limiter.maxResponseBytes);
    bytes = bodyBytes.byteLength;

    const headers = new Headers(corsHeaders);
    for (const name of FORWARD_RESPONSE_HEADERS) {
      const value = upstream.headers.get(name);
      if (value) headers.set(name, value);
    }
    headers.set("x-oa-proxy", "worker");
    headers.set("x-oa-allowlist-origin", allowlistOrigin);

    const entry: ProxyLogEntry = {
      ts: started,
      traceId,
      sessionKey: key,
      host: target.hostname,
      method,
      status: upstream.status,
      durMs: (deps.now ?? Date.now)() - started,
      bytes,
      allowlistOrigin,
    };
    deps.log?.(entry);
    await settleLog(logToD1(env, entry, request, deps), deps);

    const responseBody = method === "HEAD" ? null : (bodyBytes as unknown as BodyInit);
    return new Response(responseBody, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers,
    });
  } catch (error) {
    const durMs = (deps.now ?? Date.now)() - started;
    let response: Response;
    let code: string;
    if (error instanceof ResponseTooLargeError) {
      code = error.code;
      response = json({ code, error: error.message, limit: error.limit }, 413, corsHeaders);
    } else if (error instanceof AllowlistError) {
      code = error.code;
      response = json({ code, error: error.message, allowlist: [...allowlist] }, 403, corsHeaders);
    } else if (error instanceof SsrfError) {
      code = error.code;
      response = json({ code, error: error.message }, 403, corsHeaders);
    } else if (error instanceof BadTargetError) {
      code = error.code;
      response = json({ code, error: error.message }, 400, corsHeaders);
    } else if (controller.signal.aborted) {
      code = "UPSTREAM_TIMEOUT";
      response = json({ code, error: `上游超时（${timeoutMs}ms）` }, 504, corsHeaders);
    } else {
      code = "UPSTREAM_ERROR";
      const message = error instanceof Error ? error.message : String(error);
      response = json({ code, error: message }, 502, corsHeaders);
    }
    const entry: ProxyLogEntry = {
      ts: started,
      traceId,
      sessionKey: key,
      host: target.hostname,
      method,
      status: response.status,
      durMs,
      bytes,
      allowlistOrigin,
      code,
    };
    deps.log?.(entry);
    await settleLog(logToD1(env, entry, request, deps), deps);
    return response;
  } finally {
    clearTimeout(timer);
    request.signal?.removeEventListener?.("abort", onAbort);
  }
}

function clampInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/**
 * Router hook for the existing Worker. Returns null when the request is not for
 * the code proxy, so the caller can continue its normal routing untouched.
 */
export async function routeCodeProxy(
  request: Request,
  env: CodeProxyEnv = {},
  deps: CodeProxyDeps = {},
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== PROXY_PREFIX && !url.pathname.startsWith(`${PROXY_PREFIX}/`)) return null;
  return handleCodeProxy(request, env, deps);
}