/**
 * OA-MCP-AUTH-B regression (owner decision 2026-12-01 12:54).
 *
 * Model B: the browser holds the gateway credential and calls the Worker with
 * `Authorization: Bearer <token>`; the Worker validates it and only then
 * attaches the configured upstream `headers`.
 *
 * SUPERSEDED IN PART by S5=A (owner ruling 2026-12-02 13:43 #11, revised C2):
 * the `degraded` pass-through (forward the call with the configured credentials
 * silently stripped) and the `open` unauthenticated attach are gone. A
 * credential-bearing entry now requires a valid token; otherwise the attach is
 * refused with 401 `MCP_AUTH_REQUIRED` and zero upstream bytes. B1/B4/B5/B9
 * are rewritten below to assert the new rule (each one is *stronger*: zero
 * upstream calls instead of "still works without credentials"). B6 — the
 * credential-free entry that must stay fail-open — is unchanged.
 *
 * Run: bash tests/run_oa_mcp_auth_b_20261201.sh
 */

import test from "node:test";
import assert from "node:assert/strict";

import { McpClient } from "../src/mcp/client.ts";
import { SessionRateLimiter } from "../worker/src/ratelimit.ts";
import {
  handleMcpProxy,
  mintMcpToken,
  verifyMcpToken,
  type McpLogEntry,
  type McpProxyEnv,
} from "../worker/src/mcp.ts";

const WORKER = "https://w.example";
const SERVER_ID = "filesystem";
const UPSTREAM = "https://mcp.test/mcp";
const GATEWAY_TOKEN = "placeholder-long-term-token-not-a-real-secret";
const UPSTREAM_AUTH = "Bearer UPSTREAM";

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

function credEnv(extra: Partial<McpProxyEnv> = {}): McpProxyEnv {
  return {
    MCP_SERVERS: JSON.stringify({ [SERVER_ID]: { url: UPSTREAM, headers: { authorization: UPSTREAM_AUTH } } }),
    ...extra,
  };
}

function call(env: McpProxyEnv, headers: Record<string, string> = {}, path = `/api/mcp/${SERVER_ID}`) {
  const { fetchImpl, calls } = makeUpstream();
  const logs: McpLogEntry[] = [];
  const request = new Request(`${WORKER}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  return handleMcpProxy(request, env, { fetchImpl, limiter: bigLimiter(), log: (e) => logs.push(e) }).then(
    (res) => ({ res, calls, logs }),
  );
}

// --- S5=A: credential entries require a token (was: fail-open attach) ------

test("B1 unset MCP_GATEWAY_TOKEN ⇒ attach refused, zero upstream calls (S5=A)", async () => {
  const { res, calls, logs } = await call(credEnv());
  assert.equal(res.status, 401, "an unconfigured gateway must not attach unauthenticated");
  assert.equal(res.headers.get("x-oa-mcp-auth"), "denied");
  assert.equal(calls.length, 0, "no upstream socket, so no configured credential can leak");
  assert.equal(((await res.json()) as { code: string }).code, "MCP_AUTH_REQUIRED");
  assert.equal(logs[0]?.auth, "denied");
});

test("B2 unset secret + MCP_AUTH_MODE=closed ⇒ 401 with zero upstream calls", async () => {
  const { res, calls } = await call(credEnv({ MCP_AUTH_MODE: "closed" }));
  assert.equal(res.status, 401);
  assert.equal(calls.length, 0, "denied requests must not open an upstream socket");
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.code, "MCP_AUTH_REQUIRED");
  assert.deepEqual(Object.keys(body).sort(), ["code", "error"]);
  assert.match(res.headers.get("www-authenticate") ?? "", /^Bearer /);
});

// --- model B: browser-held credential --------------------------------------

test("B3 static browser token ⇒ ok: upstream gets configured header, never the gateway token", async () => {
  const { res, calls, logs } = await call(credEnv({ MCP_GATEWAY_TOKEN: GATEWAY_TOKEN }), {
    authorization: `Bearer ${GATEWAY_TOKEN}`,
    cookie: "sid=1",
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-oa-mcp-auth"), "ok");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers.get("authorization"), UPSTREAM_AUTH);
  assert.notEqual(calls[0].headers.get("authorization"), `Bearer ${GATEWAY_TOKEN}`);
  assert.equal(calls[0].headers.get("cookie"), null, "browser cookie is never forwarded");
  assert.equal(logs[0]?.auth, "ok");
});

test("B4 secret set + no token ⇒ 401, credentials never attached (S5=A replaced degrade)", async () => {
  const { res, calls, logs } = await call(credEnv({ MCP_GATEWAY_TOKEN: GATEWAY_TOKEN }));
  assert.equal(res.status, 401, "a silent credential-stripping pass-through is no longer allowed");
  assert.equal(res.headers.get("x-oa-mcp-auth"), "denied");
  assert.equal(calls.length, 0, "zero upstream bytes: nothing was forwarded without credentials");
  assert.equal(logs[0]?.auth, "denied");
  assert.equal(logs[0]?.authReason, "token_missing", "the cause is logged, never returned");
});

test("B5 secret set + wrong/expired token ⇒ 401 in open mode too (no mode can attach)", async () => {
  const open = await call(credEnv({ MCP_GATEWAY_TOKEN: GATEWAY_TOKEN }), { authorization: "Bearer nope" });
  assert.equal(open.res.status, 401, "MCP_AUTH_MODE=open is not a licence to attach");
  assert.equal(open.calls.length, 0);

  const closed = await call(credEnv({ MCP_GATEWAY_TOKEN: GATEWAY_TOKEN, MCP_AUTH_MODE: "closed" }), {
    authorization: "Bearer nope",
  });
  assert.equal(closed.res.status, 401);
  assert.equal(closed.calls.length, 0);
});

test("B6 non-credential entry is untouched by the gate in every mode", async () => {
  const env: McpProxyEnv = {
    MCP_SERVERS: JSON.stringify({ [SERVER_ID]: UPSTREAM }),
    MCP_GATEWAY_TOKEN: GATEWAY_TOKEN,
    MCP_AUTH_MODE: "closed",
  };
  const { res, calls } = await call(env);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-oa-mcp-auth"), null, "no auth state for identity-free entries");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers.get("authorization"), null);
});

// --- short-lived, least-privilege minted tokens ----------------------------

test("B7 minted token: TTL/scope/server-binding verified; bad ones degrade", async () => {
  const secret = GATEWAY_TOKEN;
  const now = 1_800_000_000_000;
  const minted = await mintMcpToken(secret, { now, ttlS: 120, servers: [SERVER_ID] });
  assert.ok(minted);
  assert.ok(minted!.exp * 1000 > now);

  assert.equal((await verifyMcpToken(minted!.token, secret, now, SERVER_ID)).ok, true);
  assert.equal((await verifyMcpToken(minted!.token, secret, now + 121_000, SERVER_ID)).reason, "token_expired");
  assert.equal((await verifyMcpToken(minted!.token, secret, now, "other-server")).reason, "token_server");
  assert.equal((await verifyMcpToken(minted!.token, "another-secret", now, SERVER_ID)).reason, "token_signature");
  assert.equal((await verifyMcpToken("oa1.abc.def", secret, now, SERVER_ID)).ok, false);

  const accepted = await call(credEnv({ MCP_GATEWAY_TOKEN: secret }), { authorization: `Bearer ${minted!.token}` });
  assert.equal(accepted.res.status, 200);
  assert.equal(accepted.res.headers.get("x-oa-mcp-auth"), "ok");
  assert.equal(accepted.calls[0].headers.get("authorization"), UPSTREAM_AUTH);
});

test("B8 POST /api/mcp/_token: no secret ⇒ open; bad bearer ⇒ 401; good bearer ⇒ short-lived token", async () => {
  const open = await handleMcpProxy(new Request(`${WORKER}/api/mcp/_token`, { method: "POST" }), credEnv(), {});
  assert.equal(open.status, 200);
  assert.equal(((await open.json()) as { auth: string }).auth, "open");

  const bad = await handleMcpProxy(
    new Request(`${WORKER}/api/mcp/_token`, { method: "POST", headers: { authorization: "Bearer nope" } }),
    credEnv({ MCP_GATEWAY_TOKEN: GATEWAY_TOKEN }),
    {},
  );
  assert.equal(bad.status, 401);

  const good = await handleMcpProxy(
    new Request(`${WORKER}/api/mcp/_token`, {
      method: "POST",
      headers: { authorization: `Bearer ${GATEWAY_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ srv: [SERVER_ID] }),
    }),
    credEnv({ MCP_GATEWAY_TOKEN: GATEWAY_TOKEN, MCP_AUTH_TOKEN_TTL_S: "60" }),
    {},
  );
  assert.equal(good.status, 200);
  const minted = (await good.json()) as { auth: string; token: string; expires_in: number; scope: string[] };
  assert.equal(minted.auth, "token");
  assert.equal(minted.expires_in, 60);
  assert.deepEqual(minted.scope, ["mcp:call"]);
  assert.equal((await verifyMcpToken(minted.token, GATEWAY_TOKEN, Date.now(), SERVER_ID)).ok, true);

  const get = await handleMcpProxy(
    new Request(`${WORKER}/api/mcp/_token`, { method: "GET", headers: { authorization: `Bearer ${GATEWAY_TOKEN}` } }),
    credEnv({ MCP_GATEWAY_TOKEN: GATEWAY_TOKEN }),
    {},
  );
  assert.equal(get.status, 405);
});

// --- browser half (model B sits in the client, not the server) -------------

test("B9 McpClient sends the browser credential; the Worker strips it before upstream", async () => {
  const seen: Array<{ url: string; auth: string | null }> = [];
  const upstream = makeUpstream().fetchImpl;
  const gatewayFetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const request = new Request(url, init);
    seen.push({ url, auth: request.headers.get("authorization") });
    return handleMcpProxy(request, credEnv({ MCP_GATEWAY_TOKEN: GATEWAY_TOKEN }), {
      fetchImpl: upstream,
      limiter: bigLimiter(),
    });
  }) as unknown as typeof fetch;

  const client = new McpClient({ server: SERVER_ID, workerBase: WORKER, fetchImpl: gatewayFetch, authToken: GATEWAY_TOKEN });
  const info = await client.initialize();
  assert.ok(info);
  assert.equal(seen[0]?.auth, `Bearer ${GATEWAY_TOKEN}`, "client must present the browser-held token");

  // Anonymous browser (no credential) ⇒ no Authorization on the wire; the
  // Worker refuses the attach (S5=A) instead of silently degrading.
  const anonClient = new McpClient({ server: SERVER_ID, workerBase: WORKER, fetchImpl: gatewayFetch });
  await assert.rejects(() => anonClient.initialize(), /MCP|401|unauthor/i);
  assert.equal(seen[seen.length - 1]?.auth, null);
  client.setAuthToken("rotated-in-memory");
});

test("B10 preflight allows the authorization header (browser sends it now)", async () => {
  const res = await handleMcpProxy(
    new Request(`${WORKER}/api/mcp/${SERVER_ID}`, { method: "OPTIONS" }),
    credEnv({ MCP_GATEWAY_TOKEN: GATEWAY_TOKEN }),
    {},
  );
  assert.equal(res.status, 204);
  assert.match(res.headers.get("access-control-allow-headers") ?? "", /authorization/);
  assert.match(res.headers.get("access-control-expose-headers") ?? "", /x-oa-mcp-auth/);
});
