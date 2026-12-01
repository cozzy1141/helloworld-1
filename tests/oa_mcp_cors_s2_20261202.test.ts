/**
 * OA-CORS-S2 regression (`reports/oa-cors-servers-audit-20261202.md` §7-S2).
 *
 * F3: `GET /api/mcp/_servers` used to answer any caller with the full allowlist
 * id list plus where it came from (`env` / `kv` / `default`), and the
 * `403 MCP_SERVER_NOT_ALLOWED` body repeated the same list. Both are enumeration
 * surfaces: ids are the only handle the browser needs.
 *
 * New contract:
 *   - `_servers` answers `{ serverCount, origin }` for anonymous / cross-origin
 *     callers and `{ serverCount, origin, servers: [...] }` only when the caller
 *     proves it is the app itself (explicit same-origin `Origin` header);
 *   - `_servers` accepts `GET` only (everything else 405, gate before the body);
 *   - the 403 allowlist-miss body carries `serverCount`, never the ids.
 *
 * Run: see `reports/oa-cors-servers-fix-20261202.md` §2 (inline tsc + node --test).
 */

import test from "node:test";
import assert from "node:assert/strict";

import { SessionRateLimiter } from "../worker/src/ratelimit.ts";
import { handleMcpProxy, type McpProxyEnv } from "../worker/src/mcp.ts";

const WORKER = "https://worker.example";
const ID_A = "github";
const ID_B = "pub";
const UPSTREAM = "https://mcp.test/mcp";

const bigLimiter = () => new SessionRateLimiter({ capacity: 1_000_000, refillPerSecond: 1_000_000 });

function makeUpstream() {
  const calls: Array<{ method: string; headers: Headers }> = [];
  const fetchImpl = (async (_input: string | URL | Request, init: RequestInit = {}) => {
    calls.push({ method: (init.method ?? "GET").toUpperCase(), headers: new Headers(init.headers) });
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function env(extra: Partial<McpProxyEnv> = {}): McpProxyEnv {
  return {
    MCP_SERVERS: JSON.stringify({ [ID_A]: UPSTREAM, [ID_B]: "https://pub.test/mcp" }),
    ...extra,
  };
}

async function call(options: {
  method?: string;
  origin?: string;
  path?: string;
  env?: McpProxyEnv;
}): Promise<{ response: Response; body: any; raw: string; calls: Array<{ method: string; headers: Headers }> }> {
  const { fetchImpl, calls } = makeUpstream();
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (options.origin !== undefined) headers.origin = options.origin;
  const method = options.method ?? "GET";
  const request = new Request(`${WORKER}${options.path ?? "/api/mcp/_servers"}`, {
    method,
    headers,
    ...(method === "POST" ? { body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) } : {}),
  });
  const response = await handleMcpProxy(request, options.env ?? env(), { fetchImpl, limiter: bigLimiter() });
  const raw = await response.text();
  let body: any = null;
  try {
    body = JSON.parse(raw);
  } catch {
    body = null;
  }
  return { response, body, raw, calls };
}

// --- 1. enumeration surface ------------------------------------------------

test("S2-1 anonymous GET _servers ⇒ serverCount + origin, no allowlist id in the body", async () => {
  const { response, body, raw, calls } = await call({});
  assert.equal(response.status, 200);
  assert.equal(body.serverCount, 2);
  assert.equal(body.origin, "env");
  assert.equal(body.servers, undefined);
  assert.equal(JSON.stringify(body).includes(ID_A), false, "ids must not leak to anonymous callers");
  assert.equal(raw.includes(ID_B), false);
  assert.equal(calls.length, 0);
  assert.equal(response.headers.get("access-control-allow-origin"), null);
});

test("S2-2 cross-origin _servers ⇒ 403 whose body carries no allowlist id", async () => {
  const { response, body, raw } = await call({ origin: "https://evil.example" });
  assert.equal(response.status, 403);
  assert.equal(body.code, "CROSS_ORIGIN_DENIED");
  assert.equal(JSON.stringify(body).includes(ID_A), false);
  assert.equal(raw.includes(ID_B), false);
});

test("S2-3 same-origin GET _servers still returns the full id list (operator diagnosis)", async () => {
  const { response, body } = await call({ origin: WORKER });
  assert.equal(response.status, 200);
  assert.equal(body.serverCount, 2);
  assert.deepEqual(body.servers, [ID_A, ID_B]);
  assert.equal(body.origin, "env");
});

test("S2-4 an allowlisted cross-origin consumer gets counts only (no id list)", async () => {
  const { response, body } = await call({ origin: "https://app.example", env: env({ MCP_PROXY_ORIGIN: "https://app.example" }) });
  assert.equal(response.status, 200);
  assert.equal(body.serverCount, 2);
  assert.equal(body.servers, undefined);
  assert.equal(JSON.stringify(body).includes(ID_A), false);
});

// --- 2. method gate --------------------------------------------------------

test("S2-5 POST _servers ⇒ 405 (method gate runs before the body), upstream untouched", async () => {
  const { response, body, calls } = await call({ method: "POST" });
  assert.equal(response.status, 405);
  assert.equal(body.code, "METHOD_NOT_ALLOWED");
  assert.equal(calls.length, 0);
});

test("S2-6 DELETE _servers ⇒ 405 as well", async () => {
  const { response } = await call({ method: "DELETE" });
  assert.equal(response.status, 405);
});

test("S2-7 proxy routes keep the POST/GET/DELETE methods (no collateral narrowing)", async () => {
  const post = await call({ method: "POST", path: `/api/mcp/${ID_A}` });
  assert.equal(post.response.status, 200);
  assert.equal(post.calls.length, 1);
});

// --- 3. the second leak: 403 allowlist miss --------------------------------

test("S2-8 403 MCP_SERVER_NOT_ALLOWED body carries serverCount, not the ids", async () => {
  const { response, body, raw, calls } = await call({ path: "/api/mcp/not-a-server" });
  assert.equal(response.status, 403);
  assert.equal(body.code, "MCP_SERVER_NOT_ALLOWED");
  assert.equal(body.servers, undefined);
  assert.equal(body.serverCount, 2);
  assert.equal(JSON.stringify(body).includes(ID_A), false);
  assert.equal(raw.includes(ID_B), false);
  assert.equal(calls.length, 0);
});

test("S2-9 empty allowlist still answers with a count (no fingerprint of ids)", async () => {
  const { response, body } = await call({ env: { MCP_SERVERS: "{}" } });
  assert.equal(response.status, 200);
  assert.equal(body.serverCount, 0);
  assert.equal(body.origin, "default");
  assert.equal(body.servers, undefined);
});
