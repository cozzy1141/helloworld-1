/**
 * OA OBS-1 / OBS-2 backtest (2026-12-02).
 *
 * OBS-1: the registry owns its configStore but did not observe it, so a
 * successful retry left the failure ("retry") banner on screen. Acceptance:
 * the banner clears within ≤1.8s of a successful retry.
 *
 * OBS-2: the MCP server settings surface had no independent retry control.
 *
 * Assertions compare scalars / serialized-HTML strings only — never jsdom
 * node handles (a failed node assertion makes node:test util.inspect the whole
 * DOM, which OOMs the cgroup here).
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { McpToolRegistry } from "../src/app/mcp-registry.ts";
import type { McpStorageLike } from "../src/mcp/serverConfig.ts";
import { McpToolsPanel } from "../src/ui/McpToolsPanel.tsx";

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
}

function okFetch(): typeof fetch {
  return async (_input, init) => {
    const body = JSON.parse(String((init as RequestInit | undefined)?.body ?? "{}")) as {
      id: number;
      method: string;
    };
    const result =
      body.method === "initialize"
        ? { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "stub", version: "1" } }
        : { tools: [] };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), {
      status: 200,
      headers: { "content-type": "application/json", "mcp-session-id": "session-1" },
    });
  };
}

function failFetch(): typeof fetch {
  return async () => {
    throw new Error("gateway unreachable (worker route 502)");
  };
}

test("OBS-1: a successful retry clears the failure banner within ≤1.8s", async () => {
  let failing = true;
  const fetchImpl: typeof fetch = (input, init) => (failing ? failFetch() : okFetch())(input, init);

  const registry = new McpToolRegistry({
    storage: new MemoryStorage(),
    autoConnect: false,
    fetchImpl,
    timeoutMs: 50,
  });
  registry.addConfig({ name: "demo", url: "https://mcp.example.test/mcp" });

  // First attempt fails → the failure banner is populated.
  await registry.refreshServer("demo");
  assert.equal(registry.failures.length, 1, "banner must show after a failed connect");

  // Retry now succeeds; the banner must clear promptly.
  failing = false;
  const startedAt = Date.now();
  const status = await registry.testConnection("demo");
  assert.equal(status.state, "connected", "retry must succeed");

  const deadline = startedAt + 1800;
  while (registry.failures.length > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const clearDelayMs = Date.now() - startedAt;

  // Scalar assertions only.
  assert.equal(registry.failures.length, 0, "failure banner must clear after a successful retry");
  assert.ok(clearDelayMs <= 1800, `banner clear delay ${clearDelayMs}ms must be <= 1800ms`);

  const html = renderToStaticMarkup(
    createElement(McpToolsPanel, { tools: registry.exposed, failures: registry.failures, registry }),
  );
  assert.equal(
    html.includes('data-testid="mcp-failures"'),
    false,
    "serialized panel must not render the failure banner after a clean retry",
  );
});

test("OBS-2: settings expose an independent retry control for a failed server", async () => {
  const registry = new McpToolRegistry({
    storage: new MemoryStorage(),
    autoConnect: false,
    fetchImpl: failFetch(),
    timeoutMs: 50,
  });
  registry.addConfig({ name: "demo", url: "https://mcp.example.test/mcp" });
  await registry.refreshServer("demo");

  assert.equal(registry.getStatus("demo").state, "failed", "server must be in failed state");

  const html = renderToStaticMarkup(
    createElement(McpToolsPanel, { tools: registry.exposed, failures: registry.failures, registry }),
  );
  assert.equal(
    html.includes('data-testid="mcp-server-retry"'),
    true,
    "settings must render an independent retry control for a failed server",
  );
  // Scalar: exactly one retry control in the serialized HTML.
  const retryControls = html.split('data-testid="mcp-server-retry"').length - 1;
  assert.equal(retryControls, 1, "exactly one independent retry control per failed server");
});
