/**
 * 段3 定向测试：MCP 白名单登记（2026-12-04/05 lane）。
 *
 * 登记条目（纯 URL 字符串，不 attach 凭据，S5=A 保持 fail-open）：
 *   deepwiki -> https://mcp.deepwiki.com/mcp   （段2实测免鉴权 initialize+tools/list 通过）
 *   context7 -> https://mcp.context7.com/mcp   （段2实测免鉴权 initialize+tools/list 通过）
 *
 * 覆盖面：
 *   正向面 — 登记 id 的 tools/list 与 tools/call 经代理面透传（fetchImpl 拦截断言上游 URL）；
 *   拒绝面 — 未登记 id 403 MCP_SERVER_NOT_ALLOWED（含 serverCount）；
 *   诊断面 — GET /api/mcp/_servers 同源返回 serverCount 与 ids；
 *   SSRF 面 — 白名单混入私有地址仍 403 MCP_SSRF_BLOCKED（护栏不动）；
 *   配置面 — KV 键 MCP_SERVERS 覆盖环境变量 MCP_SERVERS。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { withMcpProxy } from "../worker/src/mcp-entry.ts";
import { loadMcpServers } from "../worker/src/mcp.ts";

const REGISTERED = {
  deepwiki: "https://mcp.deepwiki.com/mcp",
  context7: "https://mcp.context7.com/mcp",
};
const ENV = { MCP_SERVERS: JSON.stringify(REGISTERED) };

function baseThatMustNotRun(): Promise<Response> {
  throw new Error("base handler must not run for MCP paths");
}

/** 代理面入口；fetchImpl 拦截上游调用并记录目标 URL。 */
function makeHandler(upstreamReply: unknown, captured: { url?: string; body?: string }) {
  return withMcpProxy(baseThatMustNotRun, {
    mcp: {
      fetchImpl: (async (input: unknown, init?: RequestInit) => {
        captured.url = String(input);
        captured.body = typeof init?.body === "string" ? init.body : new TextDecoder().decode((init?.body as Uint8Array) ?? new Uint8Array());
        return new Response(JSON.stringify(upstreamReply), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch,
    },
  });
}

function postRpc(
  id: string,
  rpc: unknown,
  captured: { url?: string; body?: string },
  env: unknown = ENV,
  reply?: unknown,
) {
  const fallback = { jsonrpc: "2.0", id: (rpc as { id: number }).id, result: {} };
  const handler = makeHandler(reply ?? fallback, captured);
  return handler(
    new Request(`https://w.example/api/mcp/${id}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(rpc),
    }),
    env,
    {},
  );
}

// ---------- 正向面：登记上游经代理面透传 ----------

test("deepwiki: tools/list 经代理面到达登记上游并透传响应", async () => {
  const captured: { url?: string; body?: string } = {};
  const reply = { jsonrpc: "2.0", id: 1, result: { tools: [{ name: "ask_question" }] } };
  const response = await postRpc(
    "deepwiki",
    { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
    captured,
    ENV,
    reply,
  );
  assert.equal(response.status, 200);
  assert.equal(captured.url, "https://mcp.deepwiki.com/mcp");
  assert.match(captured.body ?? "", /tools\/list/);
  assert.deepEqual(await response.json(), reply);
});

test("deepwiki: tools/call 经代理面透传（正向调用链完整）", async () => {
  const captured: { url?: string; body?: string } = {};
  const reply = { jsonrpc: "2.0", id: 7, result: { content: [{ type: "text", text: "ok" }] } };
  const response = await postRpc(
    "deepwiki",
    { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "ask_question", arguments: { repoName: "a/b", question: "q" } } },
    captured,
    ENV,
    reply,
  );
  assert.equal(response.status, 200);
  assert.equal(captured.url, "https://mcp.deepwiki.com/mcp");
  assert.match(captured.body ?? "", /tools\/call/);
  assert.deepEqual(await response.json(), reply);
});

test("context7: tools/list 经代理面到达登记上游", async () => {
  const captured: { url?: string; body?: string } = {};
  const reply = { jsonrpc: "2.0", id: 2, result: { tools: [{ name: "get-library-docs" }] } };
  const response = await postRpc(
    "context7",
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    captured,
    ENV,
    reply,
  );
  assert.equal(response.status, 200);
  assert.equal(captured.url, "https://mcp.context7.com/mcp");
  assert.deepEqual(await response.json(), reply);
});

test("纯 URL 登记不触发 MCP_AUTH_REQUIRED（S5=A fail-open 不变）", async () => {
  const captured: { url?: string; body?: string } = {};
  const response = await postRpc(
    "context7",
    { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} },
    captured,
  );
  assert.equal(response.status, 200);
  assert.notEqual(response.headers.get("x-oa-mcp-auth"), "denied");
});

// ---------- 拒绝面：未登记 id ----------

test("未登记 id 返回 403 MCP_SERVER_NOT_ALLOWED 且携带 serverCount", async () => {
  const handler = makeHandler({}, {});
  const response = await handler(
    new Request("https://w.example/api/mcp/not-registered", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
    ENV,
    {},
  );
  assert.equal(response.status, 403);
  const body = (await response.json()) as { code: string; serverCount: number };
  assert.equal(body.code, "MCP_SERVER_NOT_ALLOWED");
  assert.equal(body.serverCount, 2);
});

// ---------- 诊断面：_servers ----------

test("GET /api/mcp/_servers 同源返回 serverCount 与已登记 ids", async () => {
  const handler = makeHandler({}, {});
  const response = await handler(
    new Request("https://w.example/api/mcp/_servers", {
      method: "GET",
      headers: { origin: "https://w.example" },
    }),
    ENV,
    {},
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { serverCount: number; servers: string[] };
  assert.equal(body.serverCount, 2);
  assert.deepEqual([...body.servers].sort(), ["context7", "deepwiki"]);
});

// ---------- SSRF 面：护栏不动 ----------

test("白名单混入私有地址仍 403 MCP_SSRF_BLOCKED（SSRF 护栏不受登记影响）", async () => {
  const env = {
    MCP_SERVERS: JSON.stringify({
      ...REGISTERED,
      evil: "https://169.254.169.254/latest/meta-data",
    }),
  };
  const captured: { url?: string; body?: string } = {};
  const response = await postRpc(
    "evil",
    { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
    captured,
    env,
  );
  assert.equal(response.status, 403);
  assert.equal(((await response.json()) as { code: string }).code, "MCP_SSRF_BLOCKED");
  assert.equal(captured.url, undefined); // 上游零字节
});

test("白名单混入非 https 目标返回 400 MCP_BAD_TARGET", async () => {
  const env = { MCP_SERVERS: JSON.stringify({ plain: "http://mcp.example/mcp" }) };
  const response = await postRpc(
    "plain",
    { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
    {},
    env,
  );
  assert.equal(response.status, 400);
  assert.equal(((await response.json()) as { code: string }).code, "MCP_BAD_TARGET");
});

// ---------- 配置面：KV 覆盖 env ----------

test("KV 键 MCP_SERVERS 优先于环境变量 MCP_SERVERS", async () => {
  const kv = {
    get: async (key: string) =>
      key === "MCP_SERVERS" ? JSON.stringify({ deepwiki: "https://mcp.deepwiki.com/mcp" }) : null,
  };
  const loaded = await loadMcpServers({ kv, env: JSON.stringify(REGISTERED) });
  assert.equal(loaded.origin, "kv");
  assert.deepEqual(Object.keys(loaded.servers), ["deepwiki"]);
});
