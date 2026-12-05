import test from "node:test";
import assert from "node:assert/strict";
import { McpClient } from "../src/mcp/client.ts";

test("McpClient listens for tools/list_changed over the Streamable HTTP SSE channel", async () => {
  const calls: string[] = [];
  let release!: () => void;
  const changed = new Promise<void>((resolve) => { release = resolve; });
  const fetchImpl: typeof fetch = async (_input, init) => {
    const method = String(init?.method ?? "GET");
    if (method === "GET") {
      calls.push("GET");
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          setTimeout(() => {
            controller.enqueue(new TextEncoder().encode(
              "event: message\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/tools/list_changed\"}\n\n",
            ));
            controller.close();
          }, 0);
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method?: string };
    calls.push(body.method ?? "");
    if (body.method === "initialize") {
      return new Response(JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        result: {
          protocolVersion: "2025-06-18",
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: "fixture", version: "1" },
        },
      }), { status: 200, headers: { "content-type": "application/json", "mcp-session-id": "s1" } });
    }
    return new Response(null, { status: 202, headers: { "mcp-session-id": "s1" } });
  };

  const client = new McpClient({ server: "fixture", fetchImpl, timeoutMs: 100 });
  await client.initialize();
  let notifications = 0;
  const unsubscribe = client.subscribeToolsChanged(() => { notifications++; release(); });
  await changed;
  unsubscribe();
  await client.close();
  assert.equal(notifications, 1);
  assert.deepEqual(calls.slice(0, 2), ["initialize", "notifications/initialized"]);
  assert.ok(calls.includes("GET"));
});
