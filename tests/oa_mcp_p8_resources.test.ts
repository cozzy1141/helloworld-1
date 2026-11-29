/**
 * Wave 2 P8: MCP resource parity, collision-safe names and exposure.
 *
 * Run: bash tests/run_oa_mcp_p8_resources.sh
 *
 * The fake upstream below speaks Streamable HTTP JSON-RPC on the browser side,
 * mirroring the Wire behavior of the official MCP SDK. No server is deployed.
 */

import test from "node:test";
import assert from "node:assert/strict";

import { McpClient, type McpToolDef } from "../src/mcp/client.ts";
import { McpToolRegistry } from "../src/app/mcp-registry.ts";
import {
  createMcpResourceTools,
  isMcpAppResource,
  limitMcpResourceText,
  type McpResourceSource,
} from "../src/tools/mcpResources.ts";

const TOOLS: McpToolDef[] = [
  {
    name: "read_text_file",
    description: "Read a file",
    inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    annotations: { readOnlyHint: true },
  },
  {
    name: "write_file",
    description: "Write a file",
    inputSchema: { type: "object", properties: { path: { type: "string" } } },
    annotations: { readOnlyHint: false },
  },
];

interface Call {
  method: string;
  params: Record<string, unknown> | undefined;
}

function fakeFetch(server: string, calls: Call[]): typeof fetch {
  return (async (_input: string | URL | Request, init: RequestInit = {}) => {
    const method = (init.method ?? "GET").toUpperCase();
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: body?.method ?? method, params: body?.params });
    const respond = (result: unknown) =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: body?.id, result }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    if (method === "DELETE") return new Response(null, { status: 200 });
    switch (body?.method) {
      case "initialize":
        return respond({
          protocolVersion: "2025-06-18",
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: server, version: "1.0.0" },
        });
      case "notifications/initialized":
        return new Response(null, { status: 202 });
      case "tools/list":
        return respond({ tools: TOOLS });
      case "tools/call":
        return respond({ content: [{ type: "text", text: `ok:${body.params?.name}` }] });
      case "resources/list": {
        const cursor = String(body.params?.cursor ?? "");
        if (!cursor) {
          return respond({
            resources: [
              { uri: `${server}://doc/a`, name: "a", mimeType: "text/plain", _meta: { secret: 1 } },
              { uri: "ui://widget", name: "widget", mimeType: "text/html;profile=mcp-app" },
            ],
            nextCursor: "p2",
          });
        }
        assert.equal(cursor, "p2");
        return respond({ resources: [{ uri: `${server}://doc/b`, name: "b", mimeType: "text/plain" }] });
      }
      case "resources/templates/list":
        return respond({
          resourceTemplates: [{ uriTemplate: `${server}://doc/{id}`, name: "doc", mimeType: "text/plain" }],
        });
      case "resources/read": {
        const uri = String(body.params?.uri ?? "");
        if (uri.endsWith("/bin")) {
          return respond({ contents: [{ uri, mimeType: "image/png", blob: "AAECAw==" }] });
        }
        return respond({ contents: [{ uri, mimeType: "text/plain", text: `hello from ${server}` }] });
      }
      default:
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: body?.id, error: { code: -32601, message: "method not found" } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
    }
  }) as unknown as typeof fetch;
}

function makeClient(server: string): { client: McpClient; calls: Call[] } {
  const calls: Call[] = [];
  const client = new McpClient({ server, fetchImpl: fakeFetch(server, calls) });
  return { client, calls };
}

test("browser client lists paged resources/templates and reads a resource via JSON-RPC", async () => {
  const { client, calls } = makeClient("alpha");
  const first = await client.listResources();
  assert.equal(first.items.length, 2);
  assert.equal(first.nextCursor, "p2");
  assert.deepEqual(
    first.items.map((item) => item.uri),
    ["alpha://doc/a", "ui://widget"],
  );
  const all = await client.allResources();
  assert.deepEqual(
    all.map((item) => item.uri),
    ["alpha://doc/a", "ui://widget", "alpha://doc/b"],
  );
  const templates = await client.allResourceTemplates();
  assert.equal(templates[0].uriTemplate, "alpha://doc/{id}");
  const read = await client.readResource("alpha://doc/a");
  assert.equal(read.contents[0].text, "hello from alpha");
  assert.ok(calls.some((call) => call.method === "resources/list" && call.params?.cursor === "p2"));
  assert.ok(calls.some((call) => call.method === "resources/read" && call.params?.uri === "alpha://doc/a"));
  assert.deepEqual(client.serverCapabilities, { tools: {}, resources: {} });
  await client.close();
});

test("resource tools mirror Pi names, strip MCP App resources and keep structured details", async () => {
  const { client } = makeClient("alpha");
  await client.initialize();
  const tools = createMcpResourceTools([client as McpResourceSource]);
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"],
  );

  const listed = await tools[0].execute("1", {});
  const payload = JSON.parse(listed.content[0].text) as { resources: Array<Record<string, unknown>> };
  assert.deepEqual(
    payload.resources.map((item) => item.uri),
    ["alpha://doc/a", "alpha://doc/b"],
  );
  assert.equal(payload.resources[0]._meta, undefined);
  assert.equal(listed.details?.tool, "list_mcp_resources");

  const read = await tools[2].execute("2", { server: "alpha", uri: "alpha://doc/a" });
  assert.match(read.content[0].text, /hello from alpha/);
  assert.equal((read.details?.payload as { server: string }).server, "alpha");

  const binary = await tools[2].execute("3", { server: "alpha", uri: "alpha://doc/bin" });
  assert.match(binary.content[0].text, /\[image image\/png\] base64:AAECAw==/);

  const bad = await tools[2].execute("4", { server: "missing", uri: "x" });
  assert.equal(bad.isError, true);
  assert.match(bad.content[0].text, /no resources/);
  await client.close();
});

test("MCP App resources are excluded and long payloads keep head, tail and full text", () => {
  assert.equal(isMcpAppResource({ uri: "ui://widget" }), true);
  assert.equal(isMcpAppResource({ uri: "x://a", mimeType: "text/html;profile=mcp-app" }), true);
  assert.equal(isMcpAppResource({ uri: "x://a", mimeType: "text/plain" }), false);
  const long = "a".repeat(12_000) + "MARKER" + "b".repeat(12_000);
  const limited = limitMcpResourceText(long);
  assert.ok(limited.text.length < long.length);
  assert.match(limited.text, /chars truncated/);
  assert.equal(limited.fullText, long);
});

test("registry registers resource tools, dedupes colliding names and honors exposure", async () => {
  const a = makeClient("alpha");
  const b = makeClient("beta");
  const registry = new McpToolRegistry({ readOnlyMode: true });
  await registry.addSource({ server: "alpha", client: a.client });
  await registry.addSource({ server: "beta", client: b.client });

  assert.deepEqual(registry.resourceServers, ["alpha", "beta"]);
  assert.ok(registry.tools.some((tool) => tool.name === "list_mcp_resources"));
  assert.ok(registry.agentTools().some((tool) => tool.name === "list_mcp_resource_templates"));
  assert.ok(!registry.agentTools().some((tool) => tool.name === "mcp__alpha__write_file"));

  const readTools = registry.agentTools().filter((tool) => tool.name.endsWith("read_text_file"));
  assert.deepEqual(readTools.map((tool) => tool.name).sort(), ["mcp__alpha__read_text_file", "mcp__beta__read_text_file"]);

  const listed = await registry.tools.find((tool) => tool.name === "list_mcp_resources")!.execute("1", {});
  const payload = JSON.parse(listed.content[0].text) as { resources: Array<{ server: string; uri: string }> };
  assert.deepEqual(
    payload.resources.map((item) => `${item.server}:${item.uri}`),
    ["alpha:alpha://doc/a", "alpha:alpha://doc/b", "beta:beta://doc/a", "beta:beta://doc/b"],
  );

  await a.client.close();
  await b.client.close();
});

test("hidden / codemode servers keep tools registered but out of the model tool list", async () => {
  const { client } = makeClient("alpha");
  const registry = new McpToolRegistry({
    exposure: "hidden",
    toolExposure: { "mcp__alpha__read_text_file": "direct" },
  });
  await registry.addSource({ server: "alpha", client });
  assert.equal(registry.effectiveExposure("mcp__alpha__read_text_file"), "direct");
  assert.equal(registry.effectiveExposure("mcp__alpha__write_file"), "hidden");
  assert.deepEqual(
    registry.agentTools().map((tool) => tool.name).sort(),
    ["mcp__alpha__read_text_file"],
  );
  // Write tools are excluded by the earlier read-only hard gate, not by exposure.
  assert.ok(!registry.tools.some((tool) => tool.name === "mcp__alpha__write_file"));
  assert.ok(registry.tools.some((tool) => tool.name === "list_mcp_resources"));
  await client.close();
});
