/**
 * OA S3 + S4 regression (`reports/oa-cors-servers-audit-20261202.md` §7-S3 / §7-S4).
 *
 * S3 (`?server=` narrowing, F4): the query override is honoured **only** when the
 * pathname is exactly `/api/mcp` (i.e. it carries no id segment). A path that has
 * an id segment wins over the query, and extra path segments (`/api/mcp/<id>/extra`)
 * are refused with `400 MCP_BAD_TARGET` instead of being silently truncated.
 *
 * S4 (rate-limit key, F5): the bucket key is derived from the platform client IP,
 * never from the client-controlled `x-oa-session` header, so rotating that header
 * can no longer mint a fresh bucket. `x-oa-session` stays as a *label* inside the
 * same IP bucket (second level, never a first level). `_token` and `_servers` now
 * take a token from the same limiter (before the credential comparison on
 * `_token`, so online guessing of the long-term secret is throttled too).
 *
 * Run: see `reports/oa-s3s4-impl-20261202.md` §4 (inline tsc + node --test).
 */

import test from "node:test";
import assert from "node:assert/strict";

import { SessionRateLimiter, sessionKey, sessionLabel } from "../worker/src/ratelimit.ts";
import { extractMcpServerId, handleMcpProxy, type McpProxyEnv } from "../worker/src/mcp.ts";

const WORKER = "https://worker.example";
const APP = "https://app.example";
const SERVER_ID = "filesystem";
const UPSTREAM = "https://mcp.test/mcp";
const FAKE_GATEWAY_TOKEN = "placeholder-fake-gateway-token-not-a-real-secret";

function makeUpstream() {
  const calls: Array<{ method: string; headers: Headers }> = [];
  const fetchImpl = (async (_input: string | URL | Request, init: RequestInit = {}) => {
    calls.push({ method: (init.method ?? "GET").toUpperCase(), headers: new Headers(init.headers) });
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [] } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function env(extra: Partial<McpProxyEnv> = {}): McpProxyEnv {
  return { MCP_SERVERS: JSON.stringify({ [SERVER_ID]: UPSTREAM }), ...extra };
}

const fixedLimiter = (capacity: number) => new SessionRateLimiter({ capacity, refillPerSecond: 0 }, () => 0);

async function call(
  options: {
    path?: string;
    method?: string;
    origin?: string;
    headers?: Record<string, string>;
    env?: McpProxyEnv;
    limiter?: SessionRateLimiter;
  } = {},
): Promise<{ response: Response; calls: Array<{ method: string; headers: Headers }>; body: any }> {
  const { fetchImpl, calls } = makeUpstream();
  const headers: Record<string, string> = { "content-type": "application/json", ...(options.headers ?? {}) };
  if (options.origin !== undefined) headers.origin = options.origin;
  const method = options.method ?? "POST";
  const request = new Request(`${WORKER}${options.path ?? `/api/mcp/${SERVER_ID}`}`, {
    method,
    headers,
    ...(method === "POST" ? { body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) } : {}),
  });
  const response = await handleMcpProxy(request, options.env ?? env(), {
    fetchImpl,
    limiter: options.limiter ?? new SessionRateLimiter({ capacity: 1_000_000, refillPerSecond: 1_000_000 }),
    now: () => 0,
  });
  const text = await response.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { response, calls, body };
}

// ===========================================================================
// S3 — `?server=` may only address a target on the bare `/api/mcp` path
// ===========================================================================

test("S3-1 extractMcpServerId keeps the legal query form (and normalises it)", () => {
  assert.equal(extractMcpServerId(`${WORKER}/api/mcp?server=GitHub`), "github");
  assert.equal(extractMcpServerId(`${WORKER}/api/mcp?server=${SERVER_ID}`), SERVER_ID);
  assert.equal(extractMcpServerId(`${WORKER}/api/mcp/${SERVER_ID}`), SERVER_ID);
});

test("S3-2 extractMcpServerId: query must not override a path id", () => {
  // §7-S3: the query is read *only* when pathname === MCP_ROUTE, so a path id
  // wins. `/api/mcp/other?server=github` addresses `other`, never `github`.
  assert.equal(extractMcpServerId(`${WORKER}/api/mcp/other?server=github`), "other");
  assert.notEqual(extractMcpServerId(`${WORKER}/api/mcp/other?server=github`), "github");
});

test("S3-3 extractMcpServerId: extra path segments are refused", () => {
  assert.throws(() => extractMcpServerId(`${WORKER}/api/mcp/${SERVER_ID}/extra`));
  assert.throws(() => extractMcpServerId(`${WORKER}/api/mcp/${SERVER_ID}/`));
  assert.throws(() => extractMcpServerId(`${WORKER}/api/mcp/`));
});

test("S3-4 POST /api/mcp/typed-id?server=filesystem ⇒ path id wins (403, not proxied)", async () => {
  const { response, calls, body } = await call({ path: `/api/mcp/typed-id?server=${SERVER_ID}` });
  // Not in the allowlist ⇒ the query did NOT redirect the call to `filesystem`.
  assert.equal(response.status, 403);
  assert.equal(body.code, "MCP_SERVER_NOT_ALLOWED");
  assert.ok(String(body.error).includes("typed-id"), "the path id is the one that was resolved");
  assert.equal(calls.length, 0);
});

test("S3-5 POST /api/mcp/filesystem/extra ⇒ 400, zero upstream calls", async () => {
  const { response, calls, body } = await call({ path: `/api/mcp/${SERVER_ID}/extra` });
  assert.equal(response.status, 400);
  assert.equal(body.code, "MCP_BAD_TARGET");
  assert.equal(calls.length, 0);
});

test("S3-6 POST /api/mcp?server=filesystem still works (legal form preserved)", async () => {
  const { response, calls, body } = await call({ path: `/api/mcp?server=${SERVER_ID}` });
  assert.equal(response.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(body.result.tools.length, 0);
  assert.equal(response.headers.get("x-oa-mcp-server"), SERVER_ID);
});

test("S3-7 trailing slash is not the bare route: /api/mcp/?server=… ⇒ 400", async () => {
  const { response, calls, body } = await call({ path: `/api/mcp/?server=${SERVER_ID}` });
  assert.equal(response.status, 400);
  assert.equal(body.code, "MCP_BAD_TARGET");
  assert.equal(calls.length, 0);
});

test("S3-8 empty ?server= is still 400 (no silent fallback)", async () => {
  const { response, body } = await call({ path: "/api/mcp?server=" });
  assert.equal(response.status, 400);
  assert.equal(body.code, "MCP_BAD_TARGET");
});

test("S3-9 S1/S2 ordering is unchanged: a foreign Origin is 403 before the 400", async () => {
  const denied = await call({ path: `/api/mcp/typed-id?server=${SERVER_ID}`, origin: "https://evil.example" });
  assert.equal(denied.response.status, 403);
  assert.equal(denied.body.code, "CROSS_ORIGIN_DENIED");
  assert.equal(denied.calls.length, 0);
  assert.equal(denied.response.headers.get("access-control-allow-origin"), null);
});

test("S3-10 whitelist still applies to the query form (__proto__ ⇒ 403, no pollution)", async () => {
  const { response, calls, body } = await call({ path: "/api/mcp?server=__proto__" });
  assert.equal(response.status, 403);
  assert.equal(body.code, "MCP_SERVER_NOT_ALLOWED");
  assert.equal(body.servers, undefined);
  assert.equal(calls.length, 0);
});

// ===========================================================================
// S4 — bucket key is IP-first; `x-oa-session` is only a sub-label
// ===========================================================================

test("S4-1 sessionKey ignores x-oa-session when the client IP is known", () => {
  const withHeader = (session: string) =>
    new Request(`${WORKER}/api/mcp/${SERVER_ID}`, {
      headers: { "cf-connecting-ip": "203.0.113.7", "x-oa-session": session },
    });
  assert.equal(sessionKey(withHeader("alpha")), "ip:203.0.113.7");
  assert.equal(sessionKey(withHeader("beta")), "ip:203.0.113.7");
  assert.equal(sessionKey(withHeader("alpha")), sessionKey(withHeader("beta")));
  // the header stays available as a *label* for logs, not as a bucket key
  assert.equal(sessionLabel(withHeader("alpha")), "alpha");
  assert.equal(sessionLabel(withHeader("beta")), "beta");
});

test("S4-2 sessionKey never derives a bucket from the header alone", () => {
  const headerOnly = (session: string) =>
    new Request(`${WORKER}/api/mcp/${SERVER_ID}`, { headers: { "x-oa-session": session } });
  assert.equal(sessionKey(headerOnly("alpha")), sessionKey(headerOnly("beta")));
  assert.ok(!sessionKey(headerOnly("alpha")).includes("alpha"), "header value must not reach the bucket key");
});

test("S4-3 x-forwarded-for first hop is used for local dev (cf-connecting-ip wins)", () => {
  const xff = new Request(`${WORKER}/api/mcp/${SERVER_ID}`, { headers: { "x-forwarded-for": "198.51.100.9, 10.0.0.1" } });
  assert.equal(sessionKey(xff), "ip:198.51.100.9");
  const both = new Request(`${WORKER}/api/mcp/${SERVER_ID}`, {
    headers: { "cf-connecting-ip": "203.0.113.7", "x-forwarded-for": "198.51.100.9" },
  });
  assert.equal(sessionKey(both), "ip:203.0.113.7");
});

test("S4-4 rotating x-oa-session on one IP shares one bucket (41st ⇒ 429)", async () => {
  const limiter = fixedLimiter(40);
  const statuses: number[] = [];
  for (let i = 0; i < 41; i += 1) {
    const { response } = await call({
      limiter,
      headers: { "cf-connecting-ip": "203.0.113.7", "x-oa-session": `sess-${i}` },
    });
    statuses.push(response.status);
  }
  assert.deepEqual(statuses.slice(0, 40), new Array(40).fill(200));
  assert.equal(statuses[40], 429);

  const limited = await call({
    limiter,
    headers: { "cf-connecting-ip": "203.0.113.7", "x-oa-session": "fresh-again" },
  });
  assert.equal(limited.response.status, 429);
  assert.equal(limited.body.code, "RATE_LIMITED");
  assert.ok(Number(limited.response.headers.get("retry-after")) >= 1);
});

test("S4-5 different IPs keep separate buckets", async () => {
  const limiter = fixedLimiter(1);
  const first = await call({ limiter, headers: { "cf-connecting-ip": "203.0.113.7" } });
  const other = await call({ limiter, headers: { "cf-connecting-ip": "203.0.113.8" } });
  const again = await call({ limiter, headers: { "cf-connecting-ip": "203.0.113.7" } });
  assert.equal(first.response.status, 200);
  assert.equal(other.response.status, 200);
  assert.equal(again.response.status, 429);
});

const tokenEnv = (extra: Partial<McpProxyEnv> = {}): McpProxyEnv =>
  env({ MCP_GATEWAY_TOKEN: FAKE_GATEWAY_TOKEN, ...extra });

test("S4-6 _token takes a token before the credential comparison (brute force ⇒ 429)", async () => {
  const limiter = fixedLimiter(1);
  const first = await call({
    limiter,
    path: "/api/mcp/_token",
    env: tokenEnv(),
    headers: { authorization: `Bearer ${FAKE_GATEWAY_TOKEN}`, "cf-connecting-ip": "203.0.113.7" },
  });
  assert.equal(first.response.status, 200);
  assert.equal(first.body.auth, "token");

  // wrong (guessed) credential: must be throttled, not answered with 401
  const second = await call({
    limiter,
    path: "/api/mcp/_token",
    env: tokenEnv(),
    headers: { authorization: "Bearer wrong-guess-1", "cf-connecting-ip": "203.0.113.7" },
  });
  assert.equal(second.response.status, 429);
  assert.equal(second.body.code, "RATE_LIMITED");
  assert.ok(Number(second.response.headers.get("retry-after")) >= 1);
  assert.equal(second.response.headers.get("www-authenticate"), 'Bearer realm="mcp-gateway"');
});

test("S4-7 rotating x-oa-session cannot reset the _token brute-force budget", async () => {
  const limiter = fixedLimiter(2);
  const attempt = (session: string) =>
    call({
      limiter,
      path: "/api/mcp/_token",
      env: tokenEnv(),
      headers: { authorization: `Bearer wrong-${session}`, "cf-connecting-ip": "203.0.113.7", "x-oa-session": session },
    });
  assert.equal((await attempt("a")).response.status, 401);
  assert.equal((await attempt("b")).response.status, 401);
  assert.equal((await attempt("c")).response.status, 429);
});

test("S4-8 _servers takes a token from the same limiter (over-limit ⇒ 429)", async () => {
  const limiter = fixedLimiter(1);
  const first = await call({
    limiter,
    path: "/api/mcp/_servers",
    method: "GET",
    headers: { "cf-connecting-ip": "203.0.113.7" },
  });
  assert.equal(first.response.status, 200);
  assert.equal(first.body.serverCount, 1);
  assert.equal(first.body.servers, undefined, "anonymous ⇒ count only (S2 unchanged)");

  const second = await call({
    limiter,
    path: "/api/mcp/_servers",
    method: "GET",
    headers: { "cf-connecting-ip": "203.0.113.7" },
  });
  assert.equal(second.response.status, 429);
  assert.equal(second.body.code, "RATE_LIMITED");
});

test("S4-9 _servers method gate still wins over the limiter (POST ⇒ 405, S2 unchanged)", async () => {
  const limiter = fixedLimiter(1);
  const post = await call({ limiter, path: "/api/mcp/_servers", method: "POST", headers: { "cf-connecting-ip": "203.0.113.7" } });
  assert.equal(post.response.status, 405);
  const get = await call({ limiter, path: "/api/mcp/_servers", method: "GET", headers: { "cf-connecting-ip": "203.0.113.7" } });
  assert.equal(get.response.status, 200, "the 405 must not have consumed the only token");
});
