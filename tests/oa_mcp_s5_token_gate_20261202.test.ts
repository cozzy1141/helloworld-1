/**
 * OA-MCP S5=A — gateway token gate on the *credential-attach step only*
 * (owner ruling 2026-12-02 13:43 #11, revised C2; supersedes the 1577
 * fail-open/`degraded` pass-through for credential-bearing entries).
 *
 * Rule under test:
 *   - An entry that carries configured upstream `headers` may only be called
 *     when the caller presents a valid gateway token (long-lived static token or
 *     a short-lived minted one). No token / bad token / gateway secret
 *     unconfigured ⇒ **attach is refused** and an explicit error is returned.
 *     Never "attach anyway", never "silently strip and pretend success".
 *   - Every other path stays fail-open, exactly as before: entries without
 *     configured credentials, the `_servers` listing, and `_token` minting are
 *     not gated by this rule.
 *   - The refusal must not disclose upstream credential existence *details*
 *     (header names, values, which credential, whether a secret is configured).
 *
 * Run: bash tests/run_oa_mcp_s5_token_gate_20261202.sh
 */

import test from "node:test";
import assert from "node:assert/strict";

import { McpClient } from "../src/mcp/client.ts";
import { SessionRateLimiter } from "../worker/src/ratelimit.ts";
import {
  handleMcpProxy,
  mintMcpToken,
  type McpLogEntry,
  type McpProxyEnv,
} from "../worker/src/mcp.ts";

const WORKER = "https://w.example";
const SERVER_ID = "filesystem";
const PLAIN_ID = "weather";
const UPSTREAM = "https://mcp.test/mcp";
const PLAIN_UPSTREAM = "https://plain.test/mcp";
const GATEWAY_TOKEN = "placeholder-long-term-token-not-a-real-secret";
const UPSTREAM_AUTH = "Bearer UPSTREAM";

const bigLimiter = () => new SessionRateLimiter({ capacity: 1_000_000, refillPerSecond: 1_000_000 });

function makeUpstream(body: unknown = { jsonrpc: "2.0", id: 1, result: { tools: [] } }) {
  const calls: Array<{ method: string; headers: Headers }> = [];
  const fetchImpl = (async (_input: string | URL | Request, init: RequestInit = {}) => {
    calls.push({ method: (init.method ?? "GET").toUpperCase(), headers: new Headers(init.headers) });
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

/** Credential-bearing entry + an explicitly credential-free entry. */
function credEnv(extra: Partial<McpProxyEnv> = {}): McpProxyEnv {
  return {
    MCP_SERVERS: JSON.stringify({
      [SERVER_ID]: { url: UPSTREAM, headers: { authorization: UPSTREAM_AUTH } },
      [PLAIN_ID]: PLAIN_UPSTREAM,
    }),
    ...extra,
  };
}

async function call(
  env: McpProxyEnv,
  opts: { headers?: Record<string, string>; path?: string; method?: string; limiter?: SessionRateLimiter } = {},
) {
  const { fetchImpl, calls } = makeUpstream();
  const logs: McpLogEntry[] = [];
  const method = opts.method ?? "POST";
  const request = new Request(`${WORKER}${opts.path ?? `/api/mcp/${SERVER_ID}`}`, {
    method,
    headers: { "content-type": "application/json", ...(opts.headers ?? {}) },
    ...(method === "POST" ? { body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) } : {}),
  });
  const res = await handleMcpProxy(request, env, {
    fetchImpl,
    limiter: opts.limiter ?? bigLimiter(),
    log: (e) => logs.push(e),
  });
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { res, calls, logs, body, text };
}

/** Every shape of "caller did not prove the gateway token". */
function denialCases(): Array<{ name: string; env: McpProxyEnv; headers: Record<string, string> }> {
  return [
    { name: "secret-unconfigured/no-token", env: credEnv(), headers: {} },
    { name: "secret-unconfigured/any-bearer", env: credEnv(), headers: { authorization: "Bearer whatever" } },
    { name: "secret-configured/no-token", env: credEnv({ MCP_GATEWAY_TOKEN: GATEWAY_TOKEN }), headers: {} },
    { name: "secret-configured/wrong-token", env: credEnv({ MCP_GATEWAY_TOKEN: GATEWAY_TOKEN }), headers: { authorization: "Bearer wrong" } },
    { name: "secret-configured/empty-bearer", env: credEnv({ MCP_GATEWAY_TOKEN: GATEWAY_TOKEN }), headers: { authorization: "Bearer " } },
    {
      name: "secret-configured/token-for-other-server",
      env: credEnv({ MCP_GATEWAY_TOKEN: GATEWAY_TOKEN }),
      // signed, well-formed, but bound to a different server id
      headers: { authorization: "Bearer __MINTED_OTHER__" },
    },
    {
      name: "secret-configured/expired-token",
      env: credEnv({ MCP_GATEWAY_TOKEN: GATEWAY_TOKEN }),
      headers: { authorization: "Bearer __MINTED_EXPIRED__" },
    },
  ];
}

// ---------------------------------------------------------------------------
// F3 red->green: the attach step is gated
// ---------------------------------------------------------------------------

test("S5-1 anonymous call to a credential entry is REFUSED and never attaches (no silent attach)", async () => {
  const { res, calls, body, logs } = await call(credEnv({ MCP_GATEWAY_TOKEN: GATEWAY_TOKEN }));
  assert.equal(res.status, 401, "a credential-bearing call without a gateway token must not succeed");
  assert.equal(calls.length, 0, "no upstream socket: refusal happens before credential attach");
  assert.equal(body.code, "MCP_AUTH_REQUIRED");
  assert.match(res.headers.get("www-authenticate") ?? "", /^Bearer /);
  assert.equal(res.headers.get("x-oa-mcp-auth"), "denied");
  assert.equal(logs[0]?.status, 401);
  assert.equal(logs[0]?.auth, "denied");
});

test("S5-2 gateway secret unconfigured ⇒ attach refused explicitly (fail-closed on attach only)", async () => {
  const { res, calls, body } = await call(credEnv());
  assert.equal(res.status, 401, "unconfigured secret must not fall back to unauthenticated attach");
  assert.equal(calls.length, 0);
  assert.deepEqual(Object.keys(body).sort(), ["code", "error"]);
  assert.equal(body.code, "MCP_AUTH_REQUIRED");
});

test("S5-3 refusal is identical across every denial reason and leaks no credential detail", async () => {
  const now = Date.now();
  const expired = await mintMcpToken(GATEWAY_TOKEN, { now: now - 600_000, ttlS: 60 });
  const other = await mintMcpToken(GATEWAY_TOKEN, { now, ttlS: 60, servers: ["some-other-server"] });
  assert.ok(expired && other);

  const seen: Array<{ name: string; status: number; text: string; headers: Record<string, string> }> = [];
  for (const c of denialCases()) {
    const headers = { ...c.headers };
    if (headers.authorization === "Bearer __MINTED_EXPIRED__") headers.authorization = `Bearer ${expired!.token}`;
    if (headers.authorization === "Bearer __MINTED_OTHER__") headers.authorization = `Bearer ${other!.token}`;
    const out = await call(c.env, { headers });
    seen.push({
      name: c.name,
      status: out.res.status,
      text: out.text,
      headers: {
        "www-authenticate": out.res.headers.get("www-authenticate") ?? "",
        "x-oa-mcp-auth": out.res.headers.get("x-oa-mcp-auth") ?? "",
        "content-type": out.res.headers.get("content-type") ?? "",
      },
    });
    assert.equal(out.calls.length, 0, `${c.name}: must not reach the upstream`);
  }

  const [first, ...rest] = seen;
  for (const entry of rest) {
    assert.equal(entry.status, first.status, `${entry.name}: status must not vary with the failure mode`);
    assert.equal(entry.text, first.text, `${entry.name}: body must be byte-identical (no oracle)`);
    assert.deepEqual(entry.headers, first.headers, `${entry.name}: headers must not vary`);
  }

  assert.deepEqual(Object.keys(JSON.parse(first.text)).sort(), ["code", "error"]);
  // The auth *scheme* must appear on the 401 (RFC 7235); nothing else may.
  for (const secret of [GATEWAY_TOKEN, UPSTREAM_AUTH, "UPSTREAM", UPSTREAM, "authorization", "headers"]) {
    const haystack = `${first.text} ${JSON.stringify(first.headers)}`.toLowerCase();
    assert.equal(haystack.includes(secret.toLowerCase()), false, `refusal must not echo ${secret}`);
  }
});

// ---------------------------------------------------------------------------
// Green side: a valid token attaches as before
// ---------------------------------------------------------------------------

test("S5-4 valid static token ⇒ attach happens, browser token never reaches upstream", async () => {
  const { res, calls, body } = await call(credEnv({ MCP_GATEWAY_TOKEN: GATEWAY_TOKEN }), {
    headers: { authorization: `Bearer ${GATEWAY_TOKEN}`, cookie: "sid=1" },
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-oa-mcp-auth"), "ok");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers.get("authorization"), UPSTREAM_AUTH, "configured credential is attached");
  assert.notEqual(calls[0].headers.get("authorization"), `Bearer ${GATEWAY_TOKEN}`, "gateway token is not the upstream credential");
  assert.equal(calls[0].headers.get("cookie"), null);
  assert.equal(body.result.tools.length, 0);
});

test("S5-5 short-lived minted token works; expired and wrong-server-bound ones are refused", async () => {
  const now = Date.now();
  const good = await mintMcpToken(GATEWAY_TOKEN, { now, ttlS: 60, servers: [SERVER_ID] });
  const expired = await mintMcpToken(GATEWAY_TOKEN, { now: now - 600_000, ttlS: 60 });
  const other = await mintMcpToken(GATEWAY_TOKEN, { now, ttlS: 60, servers: ["other"] });
  assert.ok(good && expired && other);

  const ok = await call(credEnv({ MCP_GATEWAY_TOKEN: GATEWAY_TOKEN }), {
    headers: { authorization: `Bearer ${good!.token}` },
  });
  assert.equal(ok.res.status, 200);
  assert.equal(ok.calls[0].headers.get("authorization"), UPSTREAM_AUTH);
  assert.equal(ok.calls[0].headers.get("content-type"), "application/json");

  const bad = await call(credEnv({ MCP_GATEWAY_TOKEN: GATEWAY_TOKEN }), {
    headers: { authorization: `Bearer ${expired!.token}` },
  });
  assert.equal(bad.res.status, 401);
  assert.equal(bad.calls.length, 0);

  const wrongServer = await call(credEnv({ MCP_GATEWAY_TOKEN: GATEWAY_TOKEN }), {
    headers: { authorization: `Bearer ${other!.token}` },
  });
  assert.equal(wrongServer.res.status, 401);
  assert.equal(wrongServer.calls.length, 0);
});

// ---------------------------------------------------------------------------
// Fail-open everywhere else (unchanged)
// ---------------------------------------------------------------------------

test("S5-6 credential-free entry stays fail-open: no token, no gate, no auth header", async () => {
  for (const extra of [{}, { MCP_GATEWAY_TOKEN: GATEWAY_TOKEN }, { MCP_AUTH_MODE: "closed" }]) {
    const out = await call(credEnv(extra), { path: `/api/mcp/${PLAIN_ID}` });
    assert.equal(out.res.status, 200, `credential-free entry must stay callable (env ${JSON.stringify(extra)})`);
    assert.equal(out.res.headers.get("x-oa-mcp-auth"), null);
    assert.equal(out.calls.length, 1);
  }
});

test("S5-7 _servers listing and _token minting keep their previous behaviour", async () => {
  const listing = await call(credEnv({ MCP_GATEWAY_TOKEN: GATEWAY_TOKEN }), {
    path: "/api/mcp/_servers",
    method: "GET",
  });
  assert.equal(listing.res.status, 200, "enumeration is not gated by the attach rule");
  assert.equal(listing.body.serverCount, 2);

  const mintOpen = await call(credEnv(), { path: "/api/mcp/_token" });
  assert.equal(mintOpen.res.status, 200);
  assert.equal(mintOpen.body.auth, "open");
});

// ---------------------------------------------------------------------------
// Sealed S3/S4 ordering must survive: gate before limiter, refusal costs nothing
// ---------------------------------------------------------------------------

test("S5-8 a refused call does not consume the session rate-limit budget (S4 order kept)", async () => {
  const limiter = new SessionRateLimiter({ capacity: 1, refillPerSecond: 0 }, () => 0);
  const denied = await call(credEnv({ MCP_GATEWAY_TOKEN: GATEWAY_TOKEN }), { limiter });
  assert.equal(denied.res.status, 401);
  const deniedAgain = await call(credEnv({ MCP_GATEWAY_TOKEN: GATEWAY_TOKEN }), { limiter });
  assert.equal(deniedAgain.res.status, 401, "still 401, not 429: the refusal never took a token");

  const allowed = await call(credEnv({ MCP_GATEWAY_TOKEN: GATEWAY_TOKEN }), {
    limiter,
    headers: { authorization: `Bearer ${GATEWAY_TOKEN}` },
  });
  assert.equal(allowed.res.status, 200, "the single budget unit is still available afterwards");

  const throttled = await call(credEnv({ MCP_GATEWAY_TOKEN: GATEWAY_TOKEN }), {
    limiter,
    headers: { authorization: `Bearer ${GATEWAY_TOKEN}` },
  });
  assert.equal(throttled.res.status, 429, "the limiter is still enforced for allowed calls");
});

// ---------------------------------------------------------------------------
// Browser half
// ---------------------------------------------------------------------------

test("S5-9 McpClient presents the token; without one the Worker refuses instead of attaching", async () => {
  const wire: Array<{ auth: string | null }> = [];
  const upstream = makeUpstream().fetchImpl;
  const gatewayFetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const request = new Request(url, init);
    wire.push({ auth: request.headers.get("authorization") });
    return handleMcpProxy(request, credEnv({ MCP_GATEWAY_TOKEN: GATEWAY_TOKEN }), {
      fetchImpl: upstream,
      limiter: bigLimiter(),
    });
  }) as unknown as typeof fetch;

  const withToken = new McpClient({ server: SERVER_ID, workerBase: WORKER, fetchImpl: gatewayFetch, authToken: GATEWAY_TOKEN });
  assert.ok(await withToken.initialize());
  assert.equal(wire[0]?.auth, `Bearer ${GATEWAY_TOKEN}`);

  const anonymous = new McpClient({ server: SERVER_ID, workerBase: WORKER, fetchImpl: gatewayFetch });
  const result = await anonymous.initialize().catch((error: Error) => error);
  assert.ok(result instanceof Error, "an anonymous credential call must fail loudly, not silently degrade");
  assert.equal(wire[wire.length - 1]?.auth, null);
});
