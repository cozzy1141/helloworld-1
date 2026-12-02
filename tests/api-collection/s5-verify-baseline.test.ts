/**
 * V2 RED BASELINE (independent verification lane oa-mcp-s5-verify-20261202).
 *
 * Compiled against `worker/src/mcp.ts` from main `1048ba0` (pre-S5=A), NOT
 * against the tested head. Purpose: prove the old fail-open leak was real —
 * an anonymous caller of a credential-bearing entry caused the configured
 * upstream credential to be attached, and a credential-free entry still
 * answered 200. All credentials are synthetic placeholders; the spy records
 * booleans only.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { SessionRateLimiter } from "../../worker/src/ratelimit.ts";
import { handleMcpProxy, type McpProxyEnv } from "../../worker/src/mcp.ts";

const WORKER = "https://w.example";
const SERVER_ID = "filesystem";
const PLAIN_ID = "weather";
const UPSTREAM = "https://mcp.test/mcp";
const UPSTREAM_SECRET = "Bearer S5-VERIFY-SYNTHETIC-UPSTREAM-NOT-REAL";

const bigLimiter = () => new SessionRateLimiter({ capacity: 1_000_000, refillPerSecond: 1_000_000 });

function makeUpstream() {
  const calls: Array<{ sawConfigured: boolean; sawAnyAuth: boolean }> = [];
  const fetchImpl = (async (_input: string | URL | Request, init: RequestInit = {}) => {
    const auth = new Headers(init.headers).get("authorization");
    calls.push({ sawConfigured: auth === UPSTREAM_SECRET, sawAnyAuth: auth !== null });
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [] } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function env(extra: Partial<McpProxyEnv> = {}): McpProxyEnv {
  return {
    MCP_SERVERS: JSON.stringify({
      [SERVER_ID]: { url: UPSTREAM, headers: { authorization: UPSTREAM_SECRET } },
      [PLAIN_ID]: UPSTREAM,
    }),
    ...extra,
  };
}

async function call(e: McpProxyEnv, server = SERVER_ID) {
  const { fetchImpl, calls } = makeUpstream();
  const request = new Request(`${WORKER}/api/mcp/${server}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  const res = await handleMcpProxy(request, e, { fetchImpl, limiter: bigLimiter() });
  return { res, calls };
}

test("V2.1 baseline + secret unset + anonymous credential entry ⇒ 200 AND upstream received configured credential", async () => {
  const { res, calls } = await call(env());
  assert.equal(res.status, 200, "baseline was fail-open");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sawConfigured, true, "RED BASELINE: anonymous caller leaked the configured upstream credential");
});

test("V2.2 baseline + secret unset + anonymous credential-free entry ⇒ 200", async () => {
  const { res, calls } = await call(env(), PLAIN_ID);
  assert.equal(res.status, 200);
  assert.equal(calls.length, 1);
});

test("V2.3 baseline + secret set + no token ⇒ 200 degraded (credentials stripped, but call proceeds)", async () => {
  const { res, calls } = await call(env({ MCP_GATEWAY_TOKEN: "synthetic-gateway-token-NOT-REAL" }));
  assert.equal(res.status, 200, "baseline open mode degraded instead of blocking");
  assert.equal(calls.length, 1, "baseline still opened an upstream socket");
  assert.equal(calls[0].sawConfigured, false, "degraded stripped the configured credential");
});
