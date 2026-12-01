/**
 * OA-CORS-S1 regression (`reports/oa-cors-servers-audit-20261202.md` §7-S1).
 *
 * F2/F6-facing contract: the gateway no longer advertises `ACAO: *`. By default
 * no `access-control-allow-origin` is emitted at all (the only legitimate
 * consumer is the same-origin app page, which needs none). `MCP_PROXY_ORIGIN`
 * may hold a comma-separated allowlist (`*` stays as the emergency escape
 * hatch). A request that carries an `Origin` outside that set is refused
 * **server-side** with `403 CROSS_ORIGIN_DENIED` before any upstream fetch.
 *
 * `access-control-allow-credentials` must never appear on any response: this
 * gateway has no credentials mode (it never reads or forwards cookies).
 *
 * Run: see `reports/oa-cors-servers-fix-20261202.md` §2 (inline tsc + node --test).
 */

import test from "node:test";
import assert from "node:assert/strict";

import { SessionRateLimiter } from "../worker/src/ratelimit.ts";
import { handleMcpProxy, type McpProxyEnv } from "../worker/src/mcp.ts";

const WORKER = "https://worker.example";
const APP = "https://app.example";
const SERVER_ID = "filesystem";
const UPSTREAM = "https://mcp.test/mcp";

const bigLimiter = () => new SessionRateLimiter({ capacity: 1_000_000, refillPerSecond: 1_000_000 });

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

/** Every response this file can produce, so the "no ACAC anywhere" claim is enforced globally. */
const seen: Array<{ label: string; response: Response }> = [];

async function call(
  label: string,
  options: { method?: string; origin?: string; path?: string; env?: McpProxyEnv },
): Promise<{ response: Response; calls: Array<{ method: string; headers: Headers }> }> {
  const { fetchImpl, calls } = makeUpstream();
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (options.origin !== undefined) headers.origin = options.origin;
  const method = options.method ?? "POST";
  const request = new Request(`${WORKER}${options.path ?? `/api/mcp/${SERVER_ID}`}`, {
    method,
    headers,
    ...(method === "POST" ? { body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) } : {}),
  });
  const response = await handleMcpProxy(request, options.env ?? env(), { fetchImpl, limiter: bigLimiter() });
  seen.push({ label, response });
  return { response, calls };
}

// --- 1. default: no ACAO at all --------------------------------------------

test("S1-1 request without Origin ⇒ 200 and no access-control-allow-origin", async () => {
  const { response, calls } = await call("S1-1", {});
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("access-control-allow-origin"), null);
  assert.equal(calls.length, 1, "same-origin/no-Origin callers still reach the upstream");
  assert.equal(response.headers.get("vary"), "origin");
});

test("S1-2 explicit same-origin Origin is allowed and still emits no ACAO (not needed)", async () => {
  const { response, calls } = await call("S1-2", { origin: WORKER });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("access-control-allow-origin"), null);
  assert.equal(calls.length, 1);
});

// --- 2. foreign origin: server-side refusal, zero upstream calls ------------

test("S1-3 Origin=https://evil.example ⇒ 403 CROSS_ORIGIN_DENIED and upstream calls.length===0", async () => {
  const { response, calls } = await call("S1-3", { origin: "https://evil.example" });
  assert.equal(response.status, 403);
  const body = (await response.json()) as { code: string; error: string };
  assert.equal(body.code, "CROSS_ORIGIN_DENIED");
  assert.ok(body.error.length > 0);
  assert.equal(response.headers.get("access-control-allow-origin"), null);
  assert.equal(calls.length, 0, "the gate must run before any upstream fetch");
});

test("S1-4 unusable Origin (sandboxed `null`, garbage) ⇒ 403, no upstream call", async () => {
  for (const origin of ["null", "not a url"]) {
    const { response, calls } = await call(`S1-4:${origin}`, { origin });
    assert.equal(response.status, 403, `Origin=${origin} must be refused`);
    assert.equal(((await response.json()) as { code: string }).code, "CROSS_ORIGIN_DENIED");
    assert.equal(calls.length, 0);
  }
});

// --- 3. configured allowlist ------------------------------------------------

test("S1-5 Origin echoed only when MCP_PROXY_ORIGIN matches", async () => {
  const hit = await call("S1-5:hit", { origin: APP, env: env({ MCP_PROXY_ORIGIN: APP }) });
  assert.equal(hit.response.status, 200);
  assert.equal(hit.response.headers.get("access-control-allow-origin"), APP);
  assert.equal(hit.calls.length, 1);

  const miss = await call("S1-5:miss", { origin: APP, env: env({ MCP_PROXY_ORIGIN: "https://other.example" }) });
  assert.equal(miss.response.status, 403);
  assert.equal(miss.response.headers.get("access-control-allow-origin"), null);
  assert.equal(miss.calls.length, 0);
});

test("S1-6 comma-separated allowlist: any entry matches, unlisted is refused", async () => {
  const list = `${APP}, https://second.example`;
  const first = await call("S1-6:first", { origin: APP, env: env({ MCP_PROXY_ORIGIN: list }) });
  assert.equal(first.response.status, 200);
  assert.equal(first.response.headers.get("access-control-allow-origin"), APP);

  const second = await call("S1-6:second", { origin: "https://second.example", env: env({ MCP_PROXY_ORIGIN: list }) });
  assert.equal(second.response.status, 200);
  assert.equal(second.response.headers.get("access-control-allow-origin"), "https://second.example");

  const third = await call("S1-6:third", { origin: "https://third.example", env: env({ MCP_PROXY_ORIGIN: list }) });
  assert.equal(third.response.status, 403);
  assert.equal(third.calls.length, 0);
});

test("S1-7 MCP_PROXY_ORIGIN='*' keeps working as the emergency escape hatch", async () => {
  const { response, calls } = await call("S1-7", { origin: "https://evil.example", env: env({ MCP_PROXY_ORIGIN: "*" }) });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  assert.equal(calls.length, 1);
});

// --- 4. preflight -----------------------------------------------------------

test("S1-8 OPTIONS: 204 everywhere, ACAO only for same-origin/allowlisted/wildcard", async () => {
  const bare = await call("S1-8:bare", { method: "OPTIONS" });
  assert.equal(bare.response.status, 204);
  assert.equal(bare.response.headers.get("access-control-allow-origin"), null);

  const evil = await call("S1-8:evil", { method: "OPTIONS", origin: "https://evil.example" });
  assert.equal(evil.response.status, 204, "preflight stays 204; the ACAO is what is withheld");
  assert.equal(evil.response.headers.get("access-control-allow-origin"), null);
  assert.equal(evil.calls.length, 0);

  const allowed = await call("S1-8:allowed", { method: "OPTIONS", origin: APP, env: env({ MCP_PROXY_ORIGIN: APP }) });
  assert.equal(allowed.response.status, 204);
  assert.equal(allowed.response.headers.get("access-control-allow-origin"), APP);
  assert.match(allowed.response.headers.get("access-control-allow-headers") ?? "", /authorization/);
  assert.match(allowed.response.headers.get("access-control-expose-headers") ?? "", /x-oa-mcp-auth/);

  const wildcard = await call("S1-8:wildcard", {
    method: "OPTIONS",
    origin: "https://evil.example",
    env: env({ MCP_PROXY_ORIGIN: "*" }),
  });
  assert.equal(wildcard.response.status, 204);
  assert.equal(wildcard.response.headers.get("access-control-allow-origin"), "*");
});

test("S1-9 OPTIONS on the unsupported method path still resolves before the Origin gate", async () => {
  // A preflight must never turn into a 403: browsers surface that as a network error
  // and the operator loses the diagnostic.
  const { response, calls } = await call("S1-9", { method: "OPTIONS", origin: "https://evil.example", path: "/api/mcp/_servers" });
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("access-control-allow-origin"), null);
  assert.equal(calls.length, 0);
});

// --- 5. credentials are never advertised ------------------------------------

test("S1-10 no response in this file carries access-control-allow-credentials", () => {
  assert.ok(seen.length >= 10);
  for (const entry of seen) {
    assert.equal(
      entry.response.headers.get("access-control-allow-credentials"),
      null,
      `${entry.label} must not advertise credentials`,
    );
  }
});
