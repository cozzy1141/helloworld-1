/**
 * OA-Wave2-P8 backtest: Streamable-HTTP MCP via the Worker.
 *
 * Run (Node 22, no tsx needed):
 *   bash tests/run_oa_wave2_p8_backtest.sh
 *
 * Exercises the real modules end-to-end with a local fake MCP upstream and a
 * fake Worker env (no Worker is deployed):
 *   - Worker gateway allowlists servers, returns 403 for non-allowlisted ids,
 *     blocks SSRF targets, and writes D1 log rows;
 *   - the browser client speaks Streamable HTTP through the Worker (JSON and
 *     SSE responses), with timeout + abort cancellation;
 *   - MCP tools reach the agent in a real faux-provider turn, read-only tools
 *     first (write tools stay hidden until explicitly allowlisted);
 *   - MCP tool spend is recorded into the turn ledger; MCP/skills tools dedupe.
 *
 * D1 assertion note: rows asserted here are the INSERT calls the Worker handler
 * makes; the actual production rows must be verified in the Cloudflare Worker D1
 * panel after deploy (this task does not deploy).
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";

import {
  McpClient,
  McpTimeoutError,
  McpAbortError,
  McpHttpError,
  McpRpcError,
  parseSseMessages,
  type McpToolDef,
} from "../src/mcp/client.ts";
import {
  extractMcpServerId,
  handleMcpProxy,
  loadMcpServers,
  parseMcpServers,
  routeMcpProxy,
  type McpProxyEnv,
} from "../worker/src/mcp.ts";
import { SessionRateLimiter } from "../worker/src/ratelimit.ts";
import {
  accountMcpToolUsage,
  combineTools,
  createMcpTools,
  isReadOnlyTool,
  mcpToolName,
  selectExposedTools,
} from "../src/tools/mcpTools.ts";
import { WaveAgent } from "../src/agent/agent.ts";
import { UsageLedger } from "../src/providers/metering.ts";
import type { Tool as ContractTool } from "../src/contracts/tool.ts";

const WORKER = "http://worker.test";
const SERVER_ID = "filesystem";
const UPSTREAM = "https://mcp.test/mcp";

const TOOLS: McpToolDef[] = [
  {
    name: "read_text_file",
    description: "Read a file as text",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "write_file",
    description: "Write a file",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" } },
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: "mystery_tool",
    description: "No annotation, treated as write-capable",
    inputSchema: { type: "object" },
  },
];

interface UpstreamCall {
  method: string;
  body: any;
  headers: Headers;
}

/** Decode the body the Worker forwards upstream (Uint8Array) or a raw string. */
function parseRpcBody(raw: unknown): any {
  if (raw == null) return undefined;
  if (typeof raw === "string") return JSON.parse(raw);
  const text =
    raw instanceof Uint8Array
      ? new TextDecoder().decode(raw)
      : raw instanceof ArrayBuffer
        ? new TextDecoder().decode(new Uint8Array(raw))
        : String(raw);
  return JSON.parse(text);
}

/** Fresh high-capacity limiter per test so the module-level one never drains. */
const bigLimiter = () => new SessionRateLimiter({ capacity: 1_000_000, refillPerSecond: 1_000_000 });

/** A fake MCP server speaking Streamable HTTP JSON-RPC (JSON or SSE replies). */
function makeUpstream(options: { sse?: boolean; text?: string } = {}) {
  const calls: UpstreamCall[] = [];
  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const method = (init.method ?? "GET").toUpperCase();
    const headers = new Headers(init.headers);
    const body = init.body ? parseRpcBody(init.body) : undefined;
    calls.push({ method, body, headers });

    const respond = (result: unknown, extraHeaders: Record<string, string> = {}) => {
      const envelope = JSON.stringify({ jsonrpc: "2.0", id: body?.id, result });
      if (options.sse) {
        return new Response(`event: message\ndata: ${envelope}\n\n`, {
          status: 200,
          headers: { "content-type": "text/event-stream", ...extraHeaders },
        });
      }
      return new Response(envelope, {
        status: 200,
        headers: { "content-type": "application/json", ...extraHeaders },
      });
    };

    if (method === "DELETE") return new Response(null, { status: 200, headers: { "mcp-session-id": "sess-1" } });

    switch (body?.method) {
      case "initialize":
        return respond(
          {
            protocolVersion: "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "fake-fs", version: "1.0.0" },
          },
          { "mcp-session-id": "sess-1" },
        );
      case "notifications/initialized":
        return new Response(null, { status: 202, headers: { "mcp-session-id": "sess-1" } });
      case "tools/list":
        return respond({ tools: TOOLS });
      case "tools/call": {
        const name = body.params?.name;
        const args = body.params?.arguments ?? {};
        if (name === "read_text_file") {
          return respond({ content: [{ type: "text", text: `content of ${args.path}: hello` }] });
        }
        return respond({ content: [{ type: "text", text: options.text ?? `ok:${name}` }] });
      }
      default:
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: body?.id, error: { code: -32601, message: "method not found" } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
    }
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function fakeDB() {
  interface PreparedLike {
    bind(...values: unknown[]): PreparedLike;
    run(): Promise<unknown>;
  }
  const inserted: Array<{ sql: string; values: unknown[] }> = [];
  const DB: { prepare(sql: string): PreparedLike } = {
    prepare(sql: string): PreparedLike {
      const statement: PreparedLike = {
        bind(...values: unknown[]) {
          inserted.push({ sql, values });
          return statement;
        },
        async run() {},
      };
      return statement;
    },
  };
  return { inserted, DB };
}

function makeEnv(extra: Partial<McpProxyEnv> = {}): McpProxyEnv {
  return { MCP_SERVERS: JSON.stringify({ [SERVER_ID]: UPSTREAM }), ...extra };
}

/** A fetch impl that routes through the Worker handler (client -> Worker -> upstream). */
function workerFetch(env: McpProxyEnv, upstream: typeof fetch, deps: { allowInsecure?: boolean } = {}) {
  return (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const request = new Request(url, init);
    return handleMcpProxy(request, env, { fetchImpl: upstream, limiter: bigLimiter(), ...deps });
  }) as unknown as typeof fetch;
}

function mcpClient(env: McpProxyEnv, upstream: typeof fetch, timeoutMs = 1000) {
  return new McpClient({
    server: SERVER_ID,
    workerBase: WORKER,
    fetchImpl: workerFetch(env, upstream),
    timeoutMs,
  });
}

// ---------------------------------------------------------------------------
// 1. Worker gateway
// ---------------------------------------------------------------------------

test("W1 allowlisted server: Worker proxies JSON-RPC, forwards session only, logs D1", async () => {
  const { fetchImpl, calls } = makeUpstream();
  const { DB, inserted } = fakeDB();
  const env: McpProxyEnv = {
    MCP_SERVERS: JSON.stringify({
      [SERVER_ID]: { url: UPSTREAM, headers: { authorization: "Bearer UPSTREAM" } },
    }),
    // S5=A: a credential-bearing entry is only callable with a proven gateway
    // token. Before S5=A this test relied on the unauthenticated attach.
    MCP_GATEWAY_TOKEN: "p8-gateway-token",
    DB,
  };

  const request = new Request(`${WORKER}/api/mcp/${SERVER_ID}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: "Bearer p8-gateway-token",
      cookie: "sid=1",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });

  const res = await handleMcpProxy(request, env, { fetchImpl, limiter: bigLimiter() });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-oa-mcp"), "worker");
  assert.equal(res.headers.get("x-oa-mcp-server"), SERVER_ID);

  const body = (await res.json()) as any;
  assert.equal(body.result.tools.length, 3);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "POST");
  // Browser credentials never reach upstream; configured header does.
  assert.equal(calls[0].headers.get("authorization"), "Bearer UPSTREAM");
  assert.equal(calls[0].headers.get("cookie"), null);
  assert.equal(calls[0].body.method, "tools/list");

  assert.equal(inserted.length, 1);
  assert.ok(inserted[0].sql.includes("INSERT INTO logs"));
  assert.ok(inserted[0].values.includes("mcp_proxy"));
  assert.ok(JSON.stringify(inserted[0].values).includes("tools/list"));
});

test("W2 non-allowlisted server returns 403 and is logged", async () => {
  const { fetchImpl, calls } = makeUpstream();
  const { DB, inserted } = fakeDB();
  const logs: string[] = [];
  const request = new Request(`${WORKER}/api/mcp/evil`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });

  const res = await handleMcpProxy(request, makeEnv({ DB }), {
    fetchImpl,
    limiter: bigLimiter(),
    log: (entry) => logs.push(`${entry.server}:${entry.status}:${entry.code}`),
  });

  assert.equal(res.status, 403);
  const body = (await res.json()) as any;
  assert.equal(body.code, "MCP_SERVER_NOT_ALLOWED");
  // Audit 1708 §7-S2 also removes the copy of the allowlist from this 403 body
  // (it was the second enumeration exit); a count is all a caller needs.
  assert.equal(body.serverCount, 1);
  assert.equal(body.servers, undefined);
  assert.equal(calls.length, 0, "must not dial upstream for a non-allowlisted server");
  assert.equal(inserted.length, 1);
  assert.equal(inserted[0].values.includes("mcp_proxy"), true);
  assert.deepEqual(logs, ["evil:403:MCP_SERVER_NOT_ALLOWED"]);
});

test("W3 empty allowlist refuses every server (default has no servers)", async () => {
  const { fetchImpl } = makeUpstream();
  const res = await handleMcpProxy(
    new Request(`${WORKER}/api/mcp/${SERVER_ID}`, { method: "POST", body: "{}" }),
    {},
    { fetchImpl, limiter: bigLimiter() },
  );
  assert.equal(res.status, 403);
  assert.equal(((await res.json()) as any).code, "MCP_SERVER_NOT_ALLOWED");
});

test("W4 SSRF, non-https and redirect targets are refused", async () => {
  const { fetchImpl } = makeUpstream();

  const ssrf = await handleMcpProxy(
    new Request(`${WORKER}/api/mcp/priv`, { method: "POST", body: "{}" }),
    { MCP_SERVERS: JSON.stringify({ priv: "https://127.0.0.1/mcp" }) },
    { fetchImpl, limiter: bigLimiter() },
  );
  assert.equal(ssrf.status, 403);
  assert.equal(((await ssrf.json()) as any).code, "MCP_SSRF_BLOCKED");

  const httpEnv: McpProxyEnv = { MCP_SERVERS: JSON.stringify({ plain: "http://mcp.test/mcp" }) };
  const insecure = await handleMcpProxy(
    new Request(`${WORKER}/api/mcp/plain`, { method: "POST", body: "{}" }),
    httpEnv,
    { fetchImpl, limiter: bigLimiter() },
  );
  assert.equal(insecure.status, 400);
  assert.equal(((await insecure.json()) as any).code, "MCP_BAD_TARGET");

  const redirectFetch = (async () =>
    new Response(null, { status: 302, headers: { location: "https://evil.test/x" } })) as unknown as typeof fetch;
  const redirect = await handleMcpProxy(
    new Request(`${WORKER}/api/mcp/${SERVER_ID}`, { method: "POST", body: "{}" }),
    makeEnv(),
    { fetchImpl: redirectFetch, limiter: bigLimiter() },
  );
  assert.equal(redirect.status, 403);
  assert.equal(((await redirect.json()) as any).code, "MCP_REDIRECT_BLOCKED");
});

test("W5 route hook + diagnostic + parsing helpers", async () => {
  const env = makeEnv();
  const { fetchImpl } = makeUpstream();
  assert.equal(await routeMcpProxy(new Request(`${WORKER}/api/other`), env), null);
  // Audit 1708 §7-S3 (behaviour change, registered in
  // reports/oa-s3s4-impl-20261202.md §3): the router still claims the path, but
  // an extra path segment is no longer truncated to `<id>` — it is a 400.
  const routed = await routeMcpProxy(new Request(`${WORKER}/api/mcp/${SERVER_ID}/x`), env, {
    fetchImpl,
    limiter: bigLimiter(),
  });
  assert.ok(routed instanceof Response);
  assert.equal(routed!.status, 400);
  assert.equal(((await routed!.json()) as { code: string }).code, "MCP_BAD_TARGET");

  const diag = await handleMcpProxy(new Request(`${WORKER}/api/mcp/_servers`), { ...env, MCP_SERVERS: JSON.stringify({ [SERVER_ID]: UPSTREAM }) });
  assert.equal(diag.status, 200);
  // Audit 1708 §7-S2: an anonymous caller gets a count + origin, not the id list
  // (the enumeration surface); `servers` requires an explicit same-origin Origin.
  const diagBody = (await diag.json()) as { serverCount: number; origin: string; servers?: string[] };
  assert.equal(diagBody.serverCount, 1);
  assert.equal(diagBody.origin, "env");
  assert.equal(diagBody.servers, undefined);

  assert.equal(extractMcpServerId(`${WORKER}/api/mcp/${SERVER_ID}`), SERVER_ID);
  assert.equal(extractMcpServerId(`${WORKER}/api/mcp?server=GitHub`), "github");
  assert.deepEqual(Object.keys(parseMcpServers('{"fs":"https://x/mcp"}')), ["fs"]);

  const loaded = await loadMcpServers({ env: JSON.stringify({ a: "https://a/mcp" }) });
  assert.equal(loaded.origin, "env");
  assert.equal(loaded.servers.a.url, "https://a/mcp");
});

// ---------------------------------------------------------------------------
// 2. Browser client over Streamable HTTP (through the Worker)
// ---------------------------------------------------------------------------

test("C1 client initialize + listTools + callTool over JSON through the Worker", async () => {
  const { fetchImpl, calls } = makeUpstream();
  const client = mcpClient(makeEnv(), fetchImpl);

  const tools = await client.listTools();
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["read_text_file", "write_file", "mystery_tool"],
  );
  assert.equal(client.isInitialized, true);
  assert.equal(client.session, "sess-1");

  const result = await client.callTool("read_text_file", { path: "/a.txt" });
  assert.equal((result.content[0] as any).text, "content of /a.txt: hello");

  // Handshake then session/version headers on subsequent calls.
  assert.equal(calls[0].body.method, "initialize");
  assert.equal(calls[1].body.method, "notifications/initialized");
  const callReq = calls.find((call) => call.body.method === "tools/call")!;
  assert.equal(callReq.headers.get("mcp-session-id"), "sess-1");
  assert.equal(callReq.headers.get("mcp-protocol-version"), "2025-06-18");
});

test("C2 client parses an SSE (text/event-stream) response", async () => {
  const { fetchImpl } = makeUpstream({ sse: true });
  const client = mcpClient(makeEnv(), fetchImpl);
  const tools = await client.listTools();
  assert.equal(tools.length, 3);
  const result = await client.callTool("read_text_file", { path: "/b.txt" });
  assert.equal((result.content[0] as any).text, "content of /b.txt: hello");
});

test("C2b client matches string-echoed JSON-RPC ids among multiple SSE messages", async () => {
  const calls: Array<{ method: string; id?: number }> = [];
  const fetchImpl = (async (_url: string | URL | Request, init: RequestInit = {}) => {
    const body = parseRpcBody(init.body);
    calls.push({ method: body.method, id: body.id });
    if (body.method === "initialize") {
      return new Response(JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "echo", version: "1" } },
      }), { status: 200, headers: { "content-type": "application/json", "mcp-session-id": "echo-session" } });
    }
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    const responseId = String(body.id);
    const sse = [
      { jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } },
      { jsonrpc: "2.0", id: responseId, result: { content: [{ type: "text", text: "matched" }] } },
    ].map((message) => `event: message\ndata: ${JSON.stringify(message)}\n\n`).join("");
    return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;

  const client = new McpClient({ server: SERVER_ID, workerBase: WORKER, fetchImpl });
  const result = await client.callTool("read_text_file", { path: "/echo.txt" });
  assert.equal((result.content[0] as any).text, "matched");
  assert.equal(calls.find((call) => call.method === "tools/call")?.id, 2);
});

test("C2c client falls back to stateless discovery when initialize is rejected", async () => {
  const calls: Array<{ method: string; body: any; headers: Headers }> = [];
  const fetchImpl = (async (_url: string | URL | Request, init: RequestInit = {}) => {
    const body = parseRpcBody(init.body);
    const headers = new Headers(init.headers);
    calls.push({ method: body.method, body, headers });
    if (body.method === "initialize") {
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "initialize is not supported" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (body.method === "server/discover") {
      return new Response(JSON.stringify({
        jsonrpc: "2.0", id: body.id,
        result: { supportedVersions: ["2026-07-28"], capabilities: {}, _meta: { "io.modelcontextprotocol/serverInfo": { name: "stateless", version: "1" } } },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    assert.equal(body.method, "tools/list");
    assert.equal(body.params._meta["io.modelcontextprotocol/protocolVersion"], "2026-07-28");
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: TOOLS } }), {
      status: 200, headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  const client = new McpClient({ server: SERVER_ID, workerBase: WORKER, fetchImpl });
  const tools = await client.listTools();
  assert.equal(tools.length, 3);
  assert.equal(client.negotiatedVersion, "2026-07-28");
  assert.equal(client.session, undefined);
  assert.deepEqual(calls.map((call) => call.method), ["initialize", "server/discover", "tools/list"]);
  assert.equal(calls[1].headers.get("mcp-protocol-version"), "2026-07-28");
  assert.equal(calls[2].headers.get("mcp-protocol-version"), "2026-07-28");
});

test("C2d client can select stateless mode without sending initialize", async () => {
  const methods: string[] = [];
  const fetchImpl = (async (_url: string | URL | Request, init: RequestInit = {}) => {
    const body = parseRpcBody(init.body);
    methods.push(body.method);
    if (body.method === "server/discover") {
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { supportedVersions: ["2026-07-28"], capabilities: {} } }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [] } }), {
      status: 200, headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  const client = new McpClient({ server: SERVER_ID, workerBase: WORKER, fetchImpl, protocol: "2026-07-28" });
  assert.deepEqual(await client.listTools(), []);
  assert.deepEqual(methods, ["server/discover", "tools/list"]);
});

test("C3 client surfaces JSON-RPC and HTTP errors", async () => {
  const rpcErrorFetch = (async (_url: string | URL | Request, init: RequestInit = {}) => {
    const body = parseRpcBody(init.body);
    if (body.method === "initialize") {
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "x", version: "1" } } }),
        { status: 200, headers: { "content-type": "application/json", "mcp-session-id": "s" } },
      );
    }
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32000, message: "nope" } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  await assert.rejects(
    () => mcpClient(makeEnv(), rpcErrorFetch).listTools(),
    (error: unknown) => error instanceof McpRpcError && error.rpcCode === -32000,
  );

  const deniedFetch = (async () =>
    new Response(JSON.stringify({ code: "MCP_SERVER_NOT_ALLOWED", error: "no" }), { status: 403 })) as unknown as typeof fetch;
  await assert.rejects(
    () => mcpClient(makeEnv(), deniedFetch).listTools(),
    (error: unknown) => error instanceof McpHttpError && error.status === 403 && error.code === "MCP_SERVER_NOT_ALLOWED",
  );
});

test("C4 timeout and abort both cancel the in-flight fetch", async () => {
  let aborted = false;
  const hangingFetch = (async (_url: string | URL | Request, init: RequestInit = {}) => {
    const signal = init.signal as AbortSignal | undefined;
    return await new Promise<Response>((_resolve, reject) => {
      if (!signal) return;
      const fail = () => {
        aborted = true;
        reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      };
      if (signal.aborted) fail();
      else signal.addEventListener("abort", fail, { once: true });
    });
  }) as unknown as typeof fetch;

  await assert.rejects(
    () => mcpClient(makeEnv(), hangingFetch, 40).listTools(),
    (error: unknown) => error instanceof McpTimeoutError,
  );
  assert.equal(aborted, true, "timeout must abort the underlying request");

  aborted = false;
  const controller = new AbortController();
  const client = mcpClient(makeEnv(), hangingFetch, 5000);
  const pending = client.initialize(controller.signal);
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(pending, (error: unknown) => error instanceof McpAbortError);
  assert.equal(aborted, true, "external abort must cancel the request");

  assert.deepEqual(parseSseMessages("event: message\ndata: {\"id\":1,\"result\":{}}\n\n"), [{ id: 1, result: {} }]);
});

// ---------------------------------------------------------------------------
// 3. MCP tools reach the agent (real faux turn) + read-only gating
// ---------------------------------------------------------------------------

test("T1 read-only gate hides write tools by default; allowlist reveals them", () => {
  const exposed = selectExposedTools(SERVER_ID, TOOLS);
  assert.deepEqual(exposed.map((entry) => entry.def.name), ["read_text_file"]);

  const withWrite = selectExposedTools(SERVER_ID, TOOLS, { allowWriteTools: ["write_file"] });
  assert.deepEqual(withWrite.map((entry) => entry.def.name).sort(), ["read_text_file", "write_file"]);

  const hardGate = selectExposedTools(SERVER_ID, TOOLS, { allowWriteTools: ["write_file"], readOnlyMode: true });
  assert.deepEqual(hardGate.map((entry) => entry.def.name), ["read_text_file"]);

  assert.equal(isReadOnlyTool(TOOLS[0]), true);
  assert.equal(isReadOnlyTool(TOOLS[1]), false);
  assert.equal(mcpToolName("filesystem", "read_text_file"), "mcp__filesystem__read_text_file");
});

test("T2 a real agent turn calls a read-only MCP tool through the Worker and gets the result", async () => {
  const { fetchImpl, calls } = makeUpstream();
  const client = mcpClient(makeEnv(), fetchImpl);
  const tools = await createMcpTools({ sources: [{ server: SERVER_ID, client }] });
  assert.deepEqual(tools.map((tool) => tool.name), ["mcp__filesystem__read_text_file"]);

  const faux = createFauxCore({
    models: [{ id: "faux-1", contextWindow: 128000, maxTokens: 512 }],
    tokensPerSecond: 0,
  });
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("mcp__filesystem__read_text_file", { path: "/notes.txt" })], {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("read complete"),
  ]);

  const agent = new WaveAgent({
    model: faux.getModel() as any,
    streamFn: faux.streamSimple as any,
    tools,
  });
  await agent.prompt("Read /notes.txt via the MCP filesystem server, then reply.");

  const toolResults = agent.messages.filter((message) => message.role === "toolResult") as Array<{
    content: Array<{ type: string; text?: string }>;
    toolName?: string;
  }>;
  assert.equal(toolResults.length, 1);
  assert.equal(toolResults[0].toolName, "mcp__filesystem__read_text_file");
  const text = toolResults[0].content.map((block) => block.text ?? "").join("");
  assert.match(text, /content of \/notes.txt: hello/);

  const callReq = calls.find((call) => call.body.method === "tools/call");
  assert.ok(callReq, "the tool call must reach the MCP upstream via the Worker");
  assert.equal(callReq!.body.params.name, "read_text_file");
  assert.equal(callReq!.body.params.arguments.path, "/notes.txt");
});

test("T3 MCP tool spend is recorded into the turn ledger", async () => {
  const { fetchImpl } = makeUpstream();
  const client = mcpClient(makeEnv(), fetchImpl);
  const ledger = new UsageLedger();
  const usages: number[] = [];
  const tools = await createMcpTools({
    sources: [{ server: SERVER_ID, client }],
    ledger,
    turnId: "turn-9",
    onUsage: (usage) => usages.push(usage.tokens),
  });

  const read = tools.find((tool) => tool.name === "mcp__filesystem__read_text_file")!;
  const result = await read.execute("call-1", { path: "/ledger.txt" });
  assert.equal(result.isError, undefined);

  assert.equal(usages.length, 1);
  assert.ok(usages[0] > 0);
  const turn = ledger.turn("turn-9");
  assert.ok(turn);
  assert.ok(turn!.total.input > 0, "turn ledger input includes MCP tool tokens");
  assert.ok(turn!.attempts.some((attempt) => attempt.provider === "mcp:filesystem"));

  // Standalone helper also records a row.
  accountMcpToolUsage(ledger, { turnId: "turn-9", server: SERVER_ID, tool: "read_text_file", toolCallId: "call-2", tokens: 7 });
  assert.ok((ledger.turn("turn-9")?.total.input ?? 0) >= 7);
});

test("T4 MCP tools never collide with Skills tools; combineTools dedupes", () => {
  const skillTool: ContractTool = {
    name: "skill_code_review",
    label: "Skill: code-review",
    description: "x",
    paramsSchema: { type: "object" },
    async execute() {
      return { content: [{ type: "text", text: "skill" }] };
    },
  };
  const mcpNamed = mcpToolName("github", "search");
  assert.notEqual(mcpNamed, skillTool.name);
  assert.ok(mcpNamed.startsWith("mcp__"));

  const mcpTool: ContractTool = {
    name: mcpNamed,
    label: "MCP",
    description: "y",
    paramsSchema: { type: "object" },
    async execute() {
      return { content: [{ type: "text", text: "mcp" }] };
    },
  };
  const dup: ContractTool = { ...mcpTool };
  const combined = combineTools([skillTool, mcpTool], [dup]);
  assert.deepEqual(
    combined.map((tool) => tool.name).sort(),
    [mcpNamed, "skill_code_review"].sort(),
  );
});