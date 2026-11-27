/**
 * P8 entry wiring backtest.
 *
 * The Worker's live fetch handler is now wrapped with `withMcpProxy`. These
 * checks pin the three behaviours that must hold at the seam, plus a static
 * guard that `src/index.js` actually uses the wrapper instead of re-adding a
 * second MCP route by hand.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { withMcpProxy } from "../worker/src/mcp-entry.ts";

const ENV = { MCP_SERVERS: JSON.stringify({ demo: "https://mcp.example/stream" }) };

function baseThatMustNotRun(): Promise<Response> {
  throw new Error("base handler must not run for MCP paths");
}

test("proxy route is reachable and forwards the Streamable-HTTP body", async () => {
  let upstream: string | undefined;
  const handler = withMcpProxy(baseThatMustNotRun, {
    mcp: {
      fetchImpl: async (input) => {
        upstream = String(input);
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    },
  });

  const response = await handler(
    new Request("https://w.example/api/mcp/demo", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
    ENV,
    {},
  );

  assert.equal(response.status, 200);
  assert.equal(upstream, "https://mcp.example/stream");
  assert.deepEqual(await response.json(), { jsonrpc: "2.0", id: 1, result: { tools: [] } });
});

test("invalid MCP paths are rejected instead of falling through", async () => {
  const handler = withMcpProxy(baseThatMustNotRun, { mcp: { fetchImpl: async () => new Response("x") } });

  const unknown = await handler(new Request("https://w.example/api/mcp/not-allowlisted", { method: "POST" }), ENV, {});
  assert.equal(unknown.status, 403);
  assert.equal(((await unknown.json()) as { code: string }).code, "MCP_SERVER_NOT_ALLOWED");

  const missingId = await handler(new Request("https://w.example/api/mcp", { method: "POST" }), ENV, {});
  assert.equal(missingId.status, 400);
  assert.equal(((await missingId.json()) as { code: string }).code, "MCP_BAD_TARGET");
});

test("non-MCP requests still reach the existing handler unchanged", async () => {
  const seen: string[] = [];
  const base = async (request: Request) => {
    seen.push(new URL(request.url).pathname);
    return new Response("base", { status: 200 });
  };
  const handler = withMcpProxy(base, { mcp: { fetchImpl: async () => new Response("no") } });

  for (const path of ["/health", "/api/proxy", "/api/mcpx", "/assets/index.js"]) {
    const response = await handler(new Request(`https://w.example${path}`), ENV, {});
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "base");
  }
  assert.deepEqual(seen, ["/health", "/api/proxy", "/api/mcpx", "/assets/index.js"]);
});

test("live Worker entry wires the wrapper around the original fetch", () => {
  const entry = readFileSync(fileURLToPath(new URL("../src/index.js", import.meta.url)), "utf8");
  assert.match(entry, /import \{ withMcpProxy \} from "\.\.\/worker\/src\/mcp-entry\.ts";/);
  assert.match(entry, /fetch:\s*withMcpProxy\(baseFetch\)/);
  assert.match(entry, /path === "\/api\/proxy"/, "existing /api/proxy route must stay in place");
  assert.match(entry, /path === "\/api\/github"/, "existing /api/github route must stay in place");
});