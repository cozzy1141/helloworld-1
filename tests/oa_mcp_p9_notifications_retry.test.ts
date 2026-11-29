/**
 * Wave 2 P9: browser-side notifications, bounded retries and session recovery.
 *
 * Run: bash tests/run_oa_mcp_p9_notifications_retry.sh
 *
 * Fake HTTP responses below mirror the Worker proxy contract exercised for real
 * by tests/fixtures/i4-integration (official MCP SDK server). No app server,
 * no deployment, no Worker SSRF/rate-limit changes are involved.
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  McpClient,
  McpHttpError,
  McpRpcError,
  MCP_NOTIFICATION_RECONNECT,
  MCP_TRANSIENT_RETRY,
  consumeSseChunk,
  isTransientMcpError,
  type McpLogNotification,
  type McpNotificationHandlers,
  type McpSessionEvent,
  type McpToolDef,
} from "../src/mcp/client.ts";
import { McpToolRegistry } from "../src/app/mcp-registry.ts";
import { mcpToolName } from "../src/tools/mcpTools.ts";

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: { id?: number | string; method?: string; params?: Record<string, unknown> };
}

type Responder = (call: Call, index?: number) => Response | Promise<Response>;

function makeFetch(responder: Responder): { fetchImpl: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((value, key) => (headers[key] = value));
    let body: Call["body"];
    if (typeof init.body === "string") {
      try {
        body = JSON.parse(init.body) as Call["body"];
      } catch {
        body = undefined;
      }
    }
    const call: Call = { method: (init.method ?? "GET").toUpperCase(), url: String(input), headers, body };
    calls.push(call);
    return responder(call, calls.length - 1);
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function jsonRpc(id: number | string | undefined, result: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
    status: 200,
    headers: { "content-type": "application/json", ...headers },
  });
}

function rpcError(id: number | string | undefined, code: number, message: string): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function sse(messages: unknown[]): Response {
  const body = messages.map((message) => `event: message\ndata: ${JSON.stringify(message)}\n\n`).join("");
  return new Response(body || ": keepalive\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
}

function http(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const READ_TOOL: McpToolDef = {
  name: "read_note",
  description: "Read a note",
  inputSchema: { type: "object", properties: {} },
  annotations: { readOnlyHint: true },
};

interface BaseOptions {
  tools?: McpToolDef[];
  notifications?: unknown[];
  sessionId?: string;
  onToolCall?: (call: Call) => Response | undefined;
}

function baseResponder(options: BaseOptions = {}): Responder {
  return (call) => {
    if (call.method === "GET") return sse(options.notifications ?? []);
    if (call.method === "DELETE") return new Response(null, { status: 200 });
    const method = call.body?.method ?? "";
    const id = call.body?.id;
    if (method === "initialize") {
      return jsonRpc(id, {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: "p9-fixture", version: "1.0.0" },
      }, { "mcp-session-id": options.sessionId ?? "session-1" });
    }
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    if (method === "tools/list") return jsonRpc(id, { tools: options.tools ?? [READ_TOOL] });
    if (method === "tools/call") {
      return options.onToolCall?.(call) ?? jsonRpc(id, { content: [{ type: "text", text: "ok" }] });
    }
    if (method === "resources/read") {
      return jsonRpc(id, { contents: [{ uri: "fixture://x", mimeType: "text/plain", text: "resource-ok" }] });
    }
    if (method === "resources/list") return jsonRpc(id, { resources: [{ uri: "fixture://x", name: "x" }] });
    if (method === "resources/templates/list") return jsonRpc(id, { resourceTemplates: [] });
    return rpcError(id, -32601, "method not found");
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((done) => setTimeout(done, 10));
  }
}

test("P9 SSE decoder tolerates split chunks/keepalive and parses MCP notifications", () => {
  const first = consumeSseChunk("", ": ping\nevent: message\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/tools/list_changed\"}\n");
  assert.equal(first.events.length, 0);
  const second = consumeSseChunk(first.rest, "\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/message\",\"params\":{\"level\":\"notice\",\"data\":\"hi\"}}\n\n");
  assert.equal(second.events.length, 2);
  assert.equal(second.events[0].method, "notifications/tools/list_changed");
  assert.equal(second.events[1].method, "notifications/message");
  assert.deepEqual(second.rest, "");
  const third = consumeSseChunk("", "data: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/message\",\"params\":{\"level\":\"notice\",\"data\":\"hi\"}}\n\n");
  assert.equal(third.events[0].params?.level, "notice");
});

test("P9 notification constants and transient classification match the bounded policy", () => {
  assert.equal(MCP_TRANSIENT_RETRY.maxRetries, 2);
  assert.ok(MCP_TRANSIENT_RETRY.maxDelayMs <= 2_000);
  assert.ok(MCP_NOTIFICATION_RECONNECT.maxReconnects <= 10);
  assert.equal(isTransientMcpError(new McpHttpError(503, "overloaded")), true);
  assert.equal(isTransientMcpError(new McpHttpError(429, "slow down")), true);
  assert.equal(isTransientMcpError(new McpHttpError(501, "not implemented")), false);
  assert.equal(isTransientMcpError(new McpHttpError(403, "MCP_SSRF_BLOCKED")), false);
  assert.equal(isTransientMcpError(new TypeError("fetch failed")), true);
});

test("P9 client dispatches tools/resources/log notifications from the GET SSE stream", async () => {
  const notifications: unknown[] = [
    { jsonrpc: "2.0", method: "notifications/tools/list_changed" },
    { jsonrpc: "2.0", method: "notifications/resources/list_changed" },
    { jsonrpc: "2.0", method: "notifications/message", params: { level: "warning", logger: "fixture", data: "watch out" } },
    { jsonrpc: "2.0", method: "notifications/message", params: { level: "bogus", data: 42 } },
  ];
  const { fetchImpl, calls } = makeFetch(baseResponder({ notifications }));
  const toolsChanged: string[] = [];
  const resourcesChanged: string[] = [];
  const logs: McpLogNotification[] = [];
  const client = new McpClient({
    server: "alpha",
    fetchImpl,
    retryPolicy: { notificationReconnects: 0, sleep: async () => undefined },
    notifications: {
      onToolsChanged: (server) => toolsChanged.push(server),
      onResourcesChanged: (server) => resourcesChanged.push(server),
      onLog: (entry) => logs.push(entry),
    },
  });
  await client.initialize();
  client.subscribeNotifications();
  await waitFor(() => logs.length === 2);
  assert.deepEqual(toolsChanged, ["alpha"]);
  assert.deepEqual(resourcesChanged, ["alpha"]);
  assert.equal(logs[0].level, "warning");
  assert.equal(logs[0].message, "watch out");
  assert.match(logs[0].line, /\[alpha\] warning fixture: watch out/);
  assert.equal(logs[1].level, "info");
  assert.equal(logs[1].message, "42");
  assert.ok(calls.some((call) => call.method === "GET" && call.headers.accept === "text/event-stream"));
  await client.close();
});

test("P9 tools/call retries transient 503 twice with exponential backoff, same session", async () => {
  const delays: number[] = [];
  const statuses = [503, 503, 200];
  let calls = 0;
  const { fetchImpl, calls: requests } = makeFetch((call) => {
    if (call.body?.method === "tools/call") {
      const status = statuses[Math.min(calls++, statuses.length - 1)];
      if (status !== 200) return http(status, { code: "UPSTREAM_UNAVAILABLE", error: "blip" });
    }
    return baseResponder({ sessionId: "session-fixed" })(call);
  });
  const client = new McpClient({
    server: "alpha",
    fetchImpl,
    retryPolicy: { maxRetries: 2, baseDelayMs: 3, maxDelayMs: 4, sleep: async (ms) => { delays.push(ms); } },
  });
  await client.initialize();
  const result = await client.callTool("read_note");
  assert.equal(result.isError, undefined);
  const toolCalls = requests.filter((item) => item.body?.method === "tools/call");
  assert.equal(toolCalls.length, 3);
  assert.deepEqual(delays, [3, 4]);
  assert.deepEqual(Array.from(new Set(toolCalls.map((item) => item.headers["mcp-session-id"]))), ["session-fixed"]);
  await client.close();
});

test("P9 4xx (SSRF) and JSON-RPC method errors are never retried", async () => {
  const blocked = makeFetch((call) => {
    if (call.body?.method === "tools/call") return http(403, { code: "MCP_SSRF_BLOCKED", error: "blocked" });
    return baseResponder()(call);
  });
  const blockedClient = new McpClient({
    server: "alpha",
    fetchImpl: blocked.fetchImpl,
    retryPolicy: { maxRetries: 3, baseDelayMs: 1, sleep: async () => undefined },
  });
  await blockedClient.initialize();
  await assert.rejects(() => blockedClient.callTool("read_note"), McpHttpError);
  assert.equal(blocked.calls.filter((call) => call.body?.method === "tools/call").length, 1);

  const rpc = makeFetch((call) => {
    if (call.body?.method === "tools/call") return rpcError(call.body.id, -32601, "method not found");
    return baseResponder()(call);
  });
  const rpcClient = new McpClient({
    server: "alpha",
    fetchImpl: rpc.fetchImpl,
    retryPolicy: { maxRetries: 3, baseDelayMs: 1, sleep: async () => undefined },
  });
  await rpcClient.initialize();
  await assert.rejects(() => rpcClient.callTool("read_note"), McpRpcError);
  assert.equal(rpc.calls.filter((call) => call.body?.method === "tools/call").length, 1);
});

test("P9 resources/read retries a transient failure and returns resource content", async () => {
  let attempts = 0;
  const { fetchImpl, calls } = makeFetch((call) => {
    if (call.body?.method === "resources/read" && attempts++ === 0) return http(503, { error: "blip" });
    return baseResponder()(call);
  });
  const client = new McpClient({
    server: "alpha",
    fetchImpl,
    retryPolicy: { maxRetries: 2, baseDelayMs: 1, maxDelayMs: 1, sleep: async () => undefined },
  });
  const result = await client.readResource("fixture://x");
  assert.equal(String(result.contents[0]?.text), "resource-ok");
  assert.equal(calls.filter((call) => call.body?.method === "resources/read").length, 2);
});

test("P9 expired session is rebuilt once and the original call is replayed", async () => {
  const events: McpSessionEvent[] = [];
  let session = "stale-session";
  let initialized = false;
  const { fetchImpl, calls } = makeFetch((call) => {
    const method = call.body?.method ?? "";
    if (method === "initialize") {
      if (initialized) session = `fresh-${calls.length}`;
      initialized = true;
      return baseResponder({ sessionId: session })(call);
    }
    if (call.headers["mcp-session-id"] === "stale-session" && (call.method === "GET" || method === "tools/call")) {
      return http(400, { error: "Bad Request: no session / not an initialize request" });
    }
    return baseResponder({ sessionId: session })(call);
  });
  const client = new McpClient({
    server: "alpha",
    fetchImpl,
    retryPolicy: { maxRetries: 1, sessionResumeAttempts: 1, baseDelayMs: 1, sleep: async () => undefined },
    notifications: { onSessionEvent: (event) => events.push(event) },
  });
  await client.initialize();
  assert.equal(client.session, "stale-session");
  const result = await client.callTool("read_note");
  assert.equal(String(result.content[0]?.text), "ok");
  assert.notEqual(client.session, "stale-session");
  assert.equal(events.filter((item) => item.kind === "rebuilt" && item.oldSessionId === "stale-session").length, 1);
  assert.equal(calls.filter((call) => call.body?.method === "tools/call").length, 2);
  assert.ok(calls.some((call) => call.method === "GET" && call.headers["mcp-session-id"] === "stale-session"));
});

test("P9 a live session is resumed (no rebuild) after a dropped stream", async () => {
  const events: McpSessionEvent[] = [];
  const { fetchImpl, calls } = makeFetch((call) => {
    if (call.method === "GET") return jsonRpc(undefined, {}, { "mcp-session-id": "same-session" });
    return baseResponder({ sessionId: "same-session" })(call);
  });
  const client = new McpClient({
    server: "alpha",
    fetchImpl,
    retryPolicy: { sessionResumeAttempts: 1, baseDelayMs: 1, sleep: async () => undefined },
    notifications: { onSessionEvent: (event) => events.push(event) },
  });
  await client.initialize();
  await client.callTool("read_note");
  // Force recovery through the same path a 404 session error takes.
  await (client as unknown as { recoverSession(error: unknown, signal?: AbortSignal): Promise<boolean> })
    .recoverSession(new McpHttpError(404, "session not found"), undefined);
  assert.equal(client.session, "same-session");
  assert.equal(events.filter((item) => item.kind === "resumed").length, 1);
  assert.equal(events.filter((item) => item.kind === "rebuilt").length, 0);
  assert.ok(calls.some((call) => call.method === "GET" && call.headers["mcp-session-id"] === "same-session"));
});

test("P9 notification reconnect is bounded and stops after the configured attempts", async () => {
  let sleeps = 0;
  const unsub = { value: undefined as (() => void) | undefined };
  const { fetchImpl, calls } = makeFetch((call) => {
    if (call.method === "GET") return http(503, { error: "gateway blip" });
    return baseResponder()(call);
  });
  const client = new McpClient({
    server: "alpha",
    fetchImpl,
    retryPolicy: { notificationReconnects: 2, baseDelayMs: 1, sleep: async () => { sleeps += 1; } },
  });
  await client.initialize();
  unsub.value = client.subscribeNotifications();
  await waitFor(() => sleeps >= 2);
  await new Promise((done) => setTimeout(done, 30));
  assert.equal(client.hasNotificationStream, false);
  assert.equal(sleeps, 2);
  assert.ok(calls.filter((call) => call.method === "GET").length <= 3);
  unsub.value?.();
});

test("P9 registry reloads exposure on tools/list_changed, keeping P8 names/dedup", async () => {
  let sentAdd = false;
  let sentRemove = false;
  const tools = [READ_TOOL];
  const changed = [{ jsonrpc: "2.0", method: "notifications/tools/list_changed" }];
  const { fetchImpl } = makeFetch((call) => {
    if (call.method === "GET") {
      if (!tools.some((tool) => tool.name === "read_note") && !sentRemove) {
        sentRemove = true;
        return sse(changed);
      }
      if (tools.some((tool) => tool.name === "new_probe") && !sentAdd) {
        sentAdd = true;
        return sse(changed);
      }
      return sse([]);
    }
    return baseResponder({ tools })(call);
  });
  const client = new McpClient({
    server: "alpha",
    fetchImpl,
    retryPolicy: {
      notificationReconnects: 100,
      baseDelayMs: 1,
      maxDelayMs: 5,
      sleep: async () => new Promise((done) => setTimeout(done, 5)),
    },
  });
  await client.initialize();
  const registry = new McpToolRegistry({ autoConnect: false });
  await registry.addSource({ server: "alpha", client });
  const versionAtStart = registry.getSnapshot();
  assert.deepEqual(registry.exposed.map((tool) => tool.name), [mcpToolName("alpha", "read_note")]);

  tools.push({ name: "new_probe", description: "new", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } });
  await waitFor(() => registry.exposed.some((tool) => tool.name === mcpToolName("alpha", "new_probe")));
  assert.ok(registry.agentTools().some((tool) => tool.name === mcpToolName("alpha", "new_probe")));
  assert.equal(new Set(registry.exposed.map((tool) => tool.name)).size, registry.exposed.length);
  assert.ok(registry.getSnapshot() > versionAtStart);

  tools.splice(0, 1);
  await waitFor(() => !registry.exposed.some((tool) => tool.name === mcpToolName("alpha", "read_note")));
  assert.deepEqual(registry.exposed.map((tool) => tool.name), [mcpToolName("alpha", "new_probe")]);
  await client.close();
});

test("P9 registry routes log levels locally and reports error-level logs/session rebuilds", async () => {
  let wave = 0;
  let initCount = 0;
  let session = "stale";
  let expired = false;
  const { fetchImpl } = makeFetch((call) => {
    if (expired && call.headers["mcp-session-id"] === "stale" && call.method === "GET") {
      return http(400, { error: "Bad Request: no session / not an initialize request" });
    }
    if (call.method === "GET") {
      if (wave++ === 1) {
        return sse([
          { jsonrpc: "2.0", method: "notifications/message", params: { level: "debug", data: "quiet" } },
          { jsonrpc: "2.0", method: "notifications/message", params: { level: "error", data: "p9-ui-probe" } },
          { jsonrpc: "2.0", method: "notifications/resources/list_changed" },
        ]);
      }
      return sse([]);
    }
    if (call.body?.method === "initialize") {
      initCount += 1;
      if (initCount > 1) session = `new-${initCount}`;
      return baseResponder({ sessionId: session })(call);
    }
    if (call.headers["mcp-session-id"] === "stale" && (call.method === "GET" || call.body?.method === "tools/call")) {
      return http(400, { error: "Bad Request: no session / not an initialize request" });
    }
    return baseResponder({ sessionId: session })(call);
  });
  const client = new McpClient({ server: "alpha", fetchImpl, retryPolicy: { notificationReconnects: 3, sessionResumeAttempts: 0, sleep: async () => undefined } });
  await client.initialize();
  const registry = new McpToolRegistry({ autoConnect: false });
  await registry.addSource({ server: "alpha", client });
  await waitFor(() => registry.failures.some((failure) => failure.message.includes("p9-ui-probe")));
  assert.deepEqual(registry.logEntries.map((entry) => entry.level), ["debug", "error"]);
  assert.equal(registry.logEntries[1].server, "alpha");
  assert.ok(registry.resourceServers.includes("alpha"));

  expired = true;
  await client.callTool("read_note");
  assert.equal(registry.sessionEventLog.filter((event) => event.kind === "rebuilt").length, 1);
  assert.ok(registry.failures.some((failure) => failure.message.includes("会话已重建")));
  await client.close();
});
