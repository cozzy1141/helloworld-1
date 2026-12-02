/**
 * INDEPENDENT verification (lane oa-mcp-s5-verify-20261202) — NOT the 1977
 * author's S5-1..9 suite. Written from the owner ruling (S5=A, 2026-12-02
 * 13:43 #11): only the credential-attach step requires a gateway token; every
 * other path stays fail-open; a refusal must be byte-identical regardless of
 * cause and must never reveal upstream credential details.
 *
 * All tokens / upstream credentials below are synthetic placeholders. The
 * upstream spy records only booleans, never the values it received.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";

import { SessionRateLimiter } from "../../worker/src/ratelimit.ts";
import {
  handleMcpProxy,
  mintMcpToken,
  type McpLogEntry,
  type McpProxyEnv,
} from "../../worker/src/mcp.ts";

const WORKER = "https://w.example";
const SERVER_ID = "filesystem";
const PLAIN_ID = "weather";
const EMPTY_ID = "emptyhdr";
const UPSTREAM = "https://mcp.test/mcp";
const GATEWAY_TOKEN = "oa-s5-verify-synthetic-gateway-token-NOT-REAL";
const UPSTREAM_SECRET = "Bearer S5-VERIFY-SYNTHETIC-UPSTREAM-NOT-REAL";
const NOW = 1_790_000_000_000; // fixed clock

const bigLimiter = () => new SessionRateLimiter({ capacity: 1_000_000, refillPerSecond: 1_000_000 });

interface SpyCall {
  url: string;
  method: string;
  /** true iff the upstream received exactly the configured credential. */
  sawConfigured: boolean;
  /** true iff the upstream received the gateway token as Authorization. */
  sawGatewayToken: boolean;
  /** true iff any Authorization header was present at all. */
  sawAnyAuth: boolean;
}

function makeUpstream() {
  const calls: SpyCall[] = [];
  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    const auth = headers.get("authorization");
    calls.push({
      url: String(input),
      method: (init.method ?? "GET").toUpperCase(),
      sawConfigured: auth === UPSTREAM_SECRET,
      sawGatewayToken: auth === `Bearer ${GATEWAY_TOKEN}`,
      sawAnyAuth: auth !== null,
    });
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [] } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function serversJson() {
  return JSON.stringify({
    [SERVER_ID]: { url: UPSTREAM, headers: { authorization: UPSTREAM_SECRET, "x-tenant": "fixture" } },
    [PLAIN_ID]: UPSTREAM,
    [EMPTY_ID]: { url: UPSTREAM, headers: {} },
  });
}

function env(extra: Partial<McpProxyEnv> = {}): McpProxyEnv {
  return { MCP_SERVERS: serversJson(), ...extra };
}

async function call(
  e: McpProxyEnv,
  opts: { server?: string; headers?: Record<string, string>; method?: string; path?: string } = {},
) {
  const { fetchImpl, calls } = makeUpstream();
  const logs: McpLogEntry[] = [];
  const path = opts.path ?? `/api/mcp/${opts.server ?? SERVER_ID}`;
  const request = new Request(`${WORKER}${path}`, {
    method: opts.method ?? "POST",
    headers: { "content-type": "application/json", ...(opts.headers ?? {}) },
    ...(opts.method === "GET" || opts.method === "DELETE"
      ? {}
      : { body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) }),
  });
  const res = await handleMcpProxy(request, e, {
    fetchImpl,
    limiter: bigLimiter(),
    now: () => NOW,
    log: (x) => logs.push(x),
  });
  const bytes = new Uint8Array(await res.arrayBuffer());
  return { res, bytes, calls, logs };
}

function sha(bytes: Uint8Array): string {
  return createHash("sha256").update(Buffer.from(bytes)).digest("hex");
}

function b64url(buf: Buffer | Uint8Array): string {
  return Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Hand-forge a signed token so wrong-scope / wrong-exp cases are independent of mintMcpToken. */
function forge(claims: unknown, secret = GATEWAY_TOKEN): string {
  const body = b64url(Buffer.from(JSON.stringify(claims)));
  const sig = createHmac("sha256", secret).update(`oa1.${body}`).digest();
  return `oa1.${body}.${b64url(sig)}`;
}

const future = Math.floor(NOW / 1000) + 300;
const past = Math.floor(NOW / 1000) - 300;

test("V3.1 anonymous + credential entry ⇒ 401 fixed body, zero upstream calls", async () => {
  const { res, bytes, calls, logs } = await call(env({ MCP_GATEWAY_TOKEN: GATEWAY_TOKEN }));
  assert.equal(res.status, 401);
  assert.equal(res.headers.get("x-oa-mcp-auth"), "denied");
  assert.equal(calls.length, 0, "no upstream socket may be opened before the attach is proven");
  const body = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
  assert.equal(body.code, "MCP_AUTH_REQUIRED");
  assert.deepEqual(Object.keys(body).sort(), ["code", "error"]);
  assert.equal(logs.at(-1)?.auth, "denied");
  assert.equal(logs.at(-1)?.authReason, "token_missing");
});

test("V3.2 every denial cause is byte-identical (sha256 of raw body)", async () => {
  const valid = await mintMcpToken(GATEWAY_TOKEN, { now: NOW, ttlS: 300 });
  assert.ok(valid);

  const seen: Array<{ label: string; sha: string; bytes: Uint8Array; reason?: string }> = [];

  const cases: Array<{ label: string; e: McpProxyEnv; token?: string; path?: string }> = [
    { label: "anon+secret", e: env({ MCP_GATEWAY_TOKEN: GATEWAY_TOKEN }) },
    { label: "anon+no-secret", e: env() },
    { label: "token+no-secret", e: env(), token: `Bearer ${GATEWAY_TOKEN}` },
    { label: "bad-signature", e: env({ MCP_GATEWAY_TOKEN: GATEWAY_TOKEN }), token: `Bearer ${valid!.token.slice(0, -2)}AA` },
    { label: "expired", e: env({ MCP_GATEWAY_TOKEN: GATEWAY_TOKEN }), token: `Bearer ${forge({ exp: past, scope: ["mcp:call"] })}` },
    { label: "wrong-scope", e: env({ MCP_GATEWAY_TOKEN: GATEWAY_TOKEN }), token: `Bearer ${forge({ exp: future, scope: ["other:scope"] })}` },
    { label: "wrong-srv", e: env({ MCP_GATEWAY_TOKEN: GATEWAY_TOKEN }), token: `Bearer ${forge({ exp: future, scope: ["mcp:call"], srv: ["other-server"] })}` },
    { label: "garbage", e: env({ MCP_GATEWAY_TOKEN: GATEWAY_TOKEN }), token: "Bearer not-a-token" },
  ];

  for (const c of cases) {
    const r = await call(c.e, { headers: c.token ? { authorization: c.token } : {} });
    assert.equal(r.res.status, 401, `${c.label} must be 401`);
    assert.equal(r.calls.length, 0, `${c.label} must not reach upstream`);
    seen.push({ label: c.label, sha: sha(r.bytes), bytes: r.bytes, reason: r.logs.at(-1)?.authReason });
  }

  const first = seen[0].sha;
  for (const s of seen) assert.equal(s.sha, first, `${s.label} body differs from anon: ${s.sha} != ${first}`);

  // No upstream credential detail may appear in any refusal body.
  const text = new TextDecoder().decode(seen[0].bytes);
  assert.ok(!text.includes(UPSTREAM_SECRET));
  assert.ok(!text.includes("S5-VERIFY-SYNTHETIC-UPSTREAM"));
  assert.ok(!text.includes(GATEWAY_TOKEN));
  assert.equal(JSON.parse(text).error, "该 MCP server 需要网关凭据");

  // The cause is still observable server-side (log only), proving it is not an oracle.
  const reasons = new Set(seen.map((s) => s.reason));
  for (const expected of ["token_missing", "gateway_token_unconfigured", "token_signature", "token_expired", "token_scope", "token_server", "token_format"]) {
    assert.ok(reasons.has(expected), `expected server-side reason ${expected}, got ${[...reasons].join(",")}`);
  }
});

test("V3.3 valid signed token ⇒ 200 and upstream gets configured credential, never the gateway token", async () => {
  const valid = await mintMcpToken(GATEWAY_TOKEN, { now: NOW, ttlS: 300, servers: [SERVER_ID] });
  assert.ok(valid);
  const { res, calls } = await call(env({ MCP_GATEWAY_TOKEN: GATEWAY_TOKEN }), {
    headers: { authorization: `Bearer ${valid.token}` },
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-oa-mcp-auth"), "ok");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sawConfigured, true, "configured upstream credential must be attached");
  assert.equal(calls[0].sawGatewayToken, false, "the gateway token must never reach upstream");
});

test("V3.4 static long-term token also attaches (200)", async () => {
  const { res, calls } = await call(env({ MCP_GATEWAY_TOKEN: GATEWAY_TOKEN }), {
    headers: { authorization: `Bearer ${GATEWAY_TOKEN}` },
  });
  assert.equal(res.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sawConfigured, true);
  assert.equal(calls[0].sawGatewayToken, false);
});

test("V3.5 credential-free entry + anonymous ⇒ 200 fail-open unchanged", async () => {
  const { res, calls } = await call(env({ MCP_GATEWAY_TOKEN: GATEWAY_TOKEN }), { server: PLAIN_ID });
  assert.equal(res.status, 200, "S5=A gates only the attach step");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sawAnyAuth, false);
});

test("V3.5b entry with empty headers map {} ⇒ not gated (200 fail-open)", async () => {
  const { res, calls } = await call(env({ MCP_GATEWAY_TOKEN: GATEWAY_TOKEN }), { server: EMPTY_ID });
  assert.equal(res.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sawAnyAuth, false);
});

test("V3.6 GET /api/mcp/_servers anonymous ⇒ 200 and no credential values leaked", async () => {
  const { res, bytes } = await call(env(), { path: "/api/mcp/_servers", method: "GET" });
  assert.equal(res.status, 200);
  const text = new TextDecoder().decode(bytes);
  assert.ok(!text.includes(UPSTREAM_SECRET), "server list must not echo configured header values");
  assert.ok(!text.includes("S5-VERIFY-SYNTHETIC-UPSTREAM"));
});

test("V3.7 secret unconfigured ⇒ only the credential step flips; credential-free stays 200", async () => {
  const denied = await call(env(), { server: SERVER_ID });
  assert.equal(denied.res.status, 401);
  assert.equal(denied.calls.length, 0);

  const plain = await call(env(), { server: PLAIN_ID });
  assert.equal(plain.res.status, 200);
  assert.equal(plain.calls.length, 1);
});

test("V3.8 secret configured but anonymous on credential-free entry ⇒ no auth header emitted", async () => {
  const { res, calls } = await call(env({ MCP_GATEWAY_TOKEN: GATEWAY_TOKEN }), { server: PLAIN_ID });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-oa-mcp-auth"), null, "credential-free entries are not marked as gated");
  assert.equal(calls.length, 1);
});
