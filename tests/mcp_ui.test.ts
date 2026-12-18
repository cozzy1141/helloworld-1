/**
 * Wave 7 MCP UX backtest.
 *
 * Pure Node + react-dom/server: config CRUD/persistence, failure classification
 * (timeout / HTTP / handshake), the read-only hard gate, write-call approval
 * (no call before confirmation), tool listing and search, and "no secret on the
 * wire". No real MCP server and no real credentials are used.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { McpToolRegistry } from "../src/app/mcp-registry.ts";
import {
  MCP_CONFIG_STORAGE_KEY,
  McpServerConfigStore,
  type McpStorageLike,
} from "../src/mcp/serverConfig.ts";
import type { McpToolDef } from "../src/mcp/client.ts";
import type { McpClientLike } from "../src/tools/mcpTools.ts";
import {
  McpToolsPanel,
  filterMcpUiTools,
  needsApproval,
} from "../src/ui/McpToolsPanel.tsx";
import { McpServerConfig } from "../src/ui/McpServerConfig.tsx";

class MemoryStorage implements McpStorageLike {
  private readonly rows = new Map<string, string>();
  getItem(key: string): string | null {
    return this.rows.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.rows.set(key, value);
  }
  removeItem(key: string): void {
    this.rows.delete(key);
  }
  raw(): string {
    return Array.from(this.rows.values()).join("\n");
  }
}

const DEFS: McpToolDef[] = [
  { name: "read_file", description: "读取文件内容", annotations: { readOnlyHint: true } },
  { name: "search_notes", description: "Search notes by keyword", annotations: { readOnlyHint: true } },
  { name: "write_file", description: "修改文件内容", annotations: { readOnlyHint: false } },
];

class FakeClient implements McpClientLike {
  readonly server = "demo";
  calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  constructor(private readonly defs: McpToolDef[] = DEFS) {}
  async listTools(): Promise<McpToolDef[]> {
    return this.defs;
  }
  async callTool(name: string, args: Record<string, unknown> = {}): Promise<{ content: Array<{ type: string; text: string }> }> {
    this.calls.push({ name, args });
    return { content: [{ type: "text", text: `${name}:ok` }] };
  }
}

function panelHtml(registry: McpToolRegistry, query = ""): string {
  return renderToStaticMarkup(createElement(McpToolsPanel, { tools: registry.exposed, registry, initialQuery: query }));
}

test("server config: add / edit / delete with confirmation, localStorage persistence, no secret in DOM", async () => {
  const storage = new MemoryStorage();
  const registry = new McpToolRegistry({ storage, autoConnect: false });
  const added = registry.addConfig({
    name: "Demo Server",
    url: "https://mcp.example.test/mcp",
    protocol: "2026-07-28",
    authHeader: { name: "X-Api-Key", value: "test-token" },
  });
  assert.equal(added.id, "demo_server");
  assert.equal(added.protocol, "2026-07-28");
  assert.ok(storage.raw().includes("2026-07-28"), "protocol version must be persisted");
  assert.equal(registry.getConfigs().length, 1);
  // MCP auth-header values stay out of the persisted payload: the
  // header NAME is persisted, the value never is. A store rebuilt in the same
  // session still resolves the value from the session secret sink.
  const reloaded = new McpServerConfigStore(storage).get("demo_server");
  assert.equal(reloaded?.protocol, "2026-07-28");
  assert.equal(reloaded?.authHeader?.value, "test-token");
  assert.ok(
    !storage.raw().includes("test-token"),
    "secret must NOT be persisted in localStorage (it lives in session memory only)",
  );
  assert.ok(storage.raw().includes("X-Api-Key"), "header name metadata stays in localStorage");

  const edited = registry.updateConfig("demo_server", { name: "Demo 2", url: "https://mcp.example.test/v2" });
  assert.equal(edited.name, "Demo 2");
  assert.equal(edited.url, "https://mcp.example.test/v2");
  assert.equal(edited.authHeader?.value, "test-token", "editing other fields must keep the stored secret");

  assert.equal(registry.removeConfig("demo_server"), false, "delete without confirmation must be a no-op");
  assert.equal(registry.getConfigs().length, 1);
  assert.equal(registry.removeConfig("demo_server", { confirmed: true }), true);
  assert.equal(registry.getConfigs().length, 0);
  assert.equal(new McpServerConfigStore(storage).get("demo_server"), undefined);

  registry.addConfig({
    name: "Demo Server",
    url: "https://mcp.example.test/mcp",
    authHeader: { name: "X-Api-Key", value: "test-token" },
  });
  const html = panelHtml(registry);
  assert.ok(html.includes("data-testid=\"mcp-server-config\""));
  assert.ok(!html.includes("test-token"), "secret must never be rendered into the DOM");
  // OA-STRIP-EXPLAINERS: the stdio explanation was shortened to the plain
  // label 「仅 Streamable HTTP」 (browser tabs cannot spawn stdio children).
  assert.ok(html.includes("仅 Streamable HTTP"), "stdio must be explicitly ruled out");
  assert.throws(
    () => registry.addConfig({ name: "Bad", url: "http://mcp.example.test/mcp" }),
    /仅支持 https/,
  );
  assert.throws(
    () => registry.addConfig({ name: " ", url: "https://mcp.example.test/mcp" }),
    /请填写服务器名称/,
  );
  assert.throws(
    () => registry.addConfig({ name: "Bad", url: "https://user:secret@mcp.example.test/mcp" }),
    /不得内嵌凭据/,
  );
  assert.throws(
    () => registry.addConfig({ name: "Bad", url: "https://mcp.example.test/mcp", authHeader: { name: "Authorization: Bearer", value: "test-token" } }),
    /鉴权头名称/,
  );
  assert.throws(
    () => registry.addConfig({ name: "Bad", url: "https://mcp.example.test/mcp", protocol: "2030-01-01" as unknown as "auto" }),
    /协议版本/,
  );
});

test("server config UI exposes both protocol versions and renders the saved selection", () => {
  const registry = new McpToolRegistry({ storage: new MemoryStorage(), autoConnect: false });
  registry.addConfig({ name: "Versioned", url: "https://mcp.example.test/mcp", protocol: "2026-07-28" });
  const html = renderToStaticMarkup(createElement(McpServerConfig, { registry }));
  assert.ok(html.includes('data-testid="mcp-config-protocol"'));
  assert.match(html, /<option value="auto"[^>]*>auto（2025-06-18，initialize 被拒时回落无状态）<\/option>/);
  assert.match(html, /<option value="2026-07-28"[^>]*>2026-07-28（无状态）<\/option>/);
  assert.ok(html.includes("MCP 协议：2026-07-28"));
});

test("server config hydrates legacy auto and 2025-06-18 protocol records as auto", () => {
  const storage = new MemoryStorage();
  storage.setItem(
    MCP_CONFIG_STORAGE_KEY,
    JSON.stringify([
      { id: "legacy_auto", name: "Legacy Auto", url: "https://mcp.example.test/auto", protocol: "auto" },
      { id: "legacy_2025", name: "Legacy 2025", url: "https://mcp.example.test/2025", protocol: "2025-06-18" },
      { id: "legacy_none", name: "Legacy None", url: "https://mcp.example.test/none" },
      { id: "legacy_2026", name: "Legacy 2026", url: "https://mcp.example.test/2026", protocol: "2026-07-28" },
    ]),
  );
  const store = new McpServerConfigStore(storage);
  assert.equal(store.list().length, 4, "no legacy protocol record may be dropped");
  assert.equal(store.get("legacy_auto")?.protocol, "auto");
  assert.equal(store.get("legacy_2025")?.protocol, "auto");
  assert.equal(store.get("legacy_none")?.protocol, "auto");
  assert.equal(store.get("legacy_2026")?.protocol, "2026-07-28");
});

test("connection status: timeout / HTTP error / handshake failure get distinct messages", async () => {
  const cases: Array<{ name: string; fetchImpl: typeof fetch; reason: string; fragment: string }> = [
    {
      name: "timeout",
      reason: "timeout",
      fragment: "连接失败：请求超时",
      fetchImpl: (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = (init as RequestInit | undefined)?.signal;
          const timer = setTimeout(() => reject(new Error("upstream never answered")), 200);
          signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          });
        }),
    },
    {
      name: "http",
      reason: "http",
      fragment: "连接失败：HTTP 403",
      fetchImpl: async () =>
        new Response(JSON.stringify({ code: "MCP_SERVER_NOT_ALLOWED", error: "not allowlisted" }), {
          status: 403,
          headers: { "content-type": "application/json" },
        }),
    },
    {
      name: "handshake",
      reason: "handshake",
      fragment: "握手失败",
      fetchImpl: async (_input, init) => {
        const body = JSON.parse(String((init as RequestInit).body)) as { id: number; method: string };
        if (body.method === "initialize") {
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "method not found" } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(null, { status: 202 });
      },
    },
  ];

  for (const item of cases) {
    const registry = new McpToolRegistry({
      storage: new MemoryStorage(),
      autoConnect: false,
      timeoutMs: 25,
      fetchImpl: item.fetchImpl,
    });
    registry.addConfig({ name: item.name, url: "https://mcp.example.test/mcp" });
    const status = await registry.testConnection(item.name);
    assert.equal(status.state, "failed", item.name);
    assert.equal(status.reason, item.reason, item.name);
    assert.ok(status.message?.includes(item.fragment), `${item.name}: ${status.message}`);
    const html = panelHtml(registry);
    assert.ok(html.includes(item.fragment), `panel must show ${item.name} reason`);
    assert.ok(html.includes(`data-reason="${item.reason}"`), `panel must tag ${item.name} reason`);
  }
});

test("proxy handshake uses /api/mcp/<id> only and never sends the local auth value", async () => {
  const seen: Array<{ url: string; method: string; headers: Record<string, string>; protocol?: string }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const headers: Record<string, string> = {};
    new Headers((init as RequestInit).headers).forEach((value, key) => {
      headers[key] = value;
    });
    const body = JSON.parse(String((init as RequestInit).body)) as { id: number; method: string; params?: { protocolVersion?: string; _meta?: Record<string, string> } };
    seen.push({
      url: String(input),
      method: body.method,
      headers,
      protocol: body.params?.protocolVersion ?? body.params?._meta?.["io.modelcontextprotocol/protocolVersion"],
    });
    const result =
      body.method === "server/discover"
        ? { supportedVersions: ["2026-07-28"], capabilities: {} }
        : body.method === "initialize"
          ? { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "stub", version: "1" } }
          : { tools: [] };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), {
      status: 200,
      headers: { "content-type": "application/json", "mcp-session-id": "session-1" },
    });
  };
  const registry = new McpToolRegistry({
    storage: new MemoryStorage(),
    autoConnect: false,
    fetchImpl,
  });
  registry.addConfig({
    name: "demo",
    url: "https://secret-upstream.example/mcp",
    protocol: "2026-07-28",
    authHeader: { name: "X-Api-Key", value: "test-token" },
  });
  const status = await registry.testConnection("demo");
  assert.equal(status.state, "connected");
  assert.ok(seen.every((item) => item.url.includes("/api/mcp/demo")), "browser must use the Worker route");
  assert.ok(seen.every((item) => !item.url.includes("secret-upstream.example")), "browser must not dial upstream");
  assert.ok(seen.every((item) => !Object.values(item.headers).some((value) => value.includes("test-token"))));
  assert.deepEqual(seen.map((item) => item.method), ["server/discover"], "explicit 2026 mode must discover statelessly without initialize");
  assert.equal(seen.find((item) => item.protocol)?.protocol, "2026-07-28");
});

test("read-only tool can be called directly; write tool is blocked until approved", async () => {
  const client = new FakeClient();
  const registry = new McpToolRegistry({ storage: new MemoryStorage(), autoConnect: false });
  await registry.addSource({ server: "demo", client });

  const readTool = registry.uiTools().find((tool) => tool.tool === "read_file")!;
  const writeTool = registry.uiTools().find((tool) => tool.tool === "write_file")!;
  assert.equal(readTool.readOnly, true);
  assert.equal(needsApproval(readTool), false);
  assert.equal(needsApproval(writeTool), true);

  const direct = await registry.callTool({ server: "demo", tool: "read_file", args: { path: "a.txt" } });
  assert.equal(direct.ok, true);
  assert.ok(direct.text.includes("read_file:ok"));
  assert.equal(client.calls.length, 1);

  const blocked = await registry.callTool({ server: "demo", tool: "write_file", args: { path: "a.txt" } });
  assert.equal(blocked.ok, false);
  assert.ok(blocked.error?.includes("需要用户确认"));
  assert.equal(client.calls.length, 1, "no call may be dispatched before confirmation");

  const approved = await registry.callTool({ server: "demo", tool: "write_file", args: { path: "a.txt" }, approved: true });
  assert.equal(approved.ok, true);
  assert.equal(client.calls.length, 2);

  const html = panelHtml(registry);
  assert.ok(html.includes("data-testid=\"mcp-call\""), "read-only tool shows a direct call button");
  assert.ok(html.includes("data-testid=\"mcp-call-write\""), "write tool shows an approval-gated button");
});

test("tool list shows name/description/server and search filters by name or description", async () => {
  const registry = new McpToolRegistry({ storage: new MemoryStorage(), autoConnect: false });
  await registry.addSource({ server: "demo", client: new FakeClient() });
  const all = registry.uiTools();
  assert.equal(all.length, 3);

  const html = panelHtml(registry);
  for (const fragment of [
    'data-testid="mcp-tool-name"',
    'data-testid="mcp-tool-description"',
    'data-testid="mcp-tool-server"',
    "读取文件内容",
    "Search notes by keyword",
    "data-server=\"demo\"",
  ]) {
    assert.ok(html.includes(fragment), `missing ${fragment}`);
  }
  assert.equal(registry.exposed.length, 2, "agent-facing list keeps the read-only hard gate");

  assert.deepEqual(filterMcpUiTools(all, "NOTES").map((tool) => tool.tool), ["search_notes"]);
  assert.deepEqual(filterMcpUiTools(all, "读取文件").map((tool) => tool.tool), ["read_file"]);
  assert.equal(filterMcpUiTools(all, "").length, 3);
  const filtered = panelHtml(registry, "notes");
  assert.ok(filtered.includes("search_notes"));
  assert.ok(!filtered.includes(">read_file<"));
  assert.ok(!filtered.includes("读取文件内容"));
});

test("call result is marked truncatable for long output and errors are surfaced", async () => {
  const longClient: McpClientLike = {
    server: "demo",
    listTools: async () => [{ name: "read_file", description: "read", annotations: { readOnlyHint: true } }],
    callTool: async () => ({ content: [{ type: "text", text: "x".repeat(500) }] }),
  };
  const registry = new McpToolRegistry({ storage: new MemoryStorage(), autoConnect: false });
  await registry.addSource({ server: "demo", client: longClient });
  const result = await registry.callTool({ server: "demo", tool: "read_file" });
  assert.equal(result.ok, true);
  assert.equal(result.truncated, true);
  assert.equal(result.text.length, 500);

  const failing: McpClientLike = {
    server: "broken",
    listTools: async () => [{ name: "read_file", annotations: { readOnlyHint: true } }],
    callTool: async () => {
      throw new Error("tools/call upstream exploded");
    },
  };
  await registry.addSource({ server: "broken", client: failing });
  const errorResult = await registry.callTool({ server: "broken", tool: "read_file" });
  assert.equal(errorResult.ok, false);
  assert.ok(errorResult.error?.includes("网关不可达") || errorResult.error?.includes("exploded"));
});
