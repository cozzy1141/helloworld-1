/**
 * Wave 3 App-shell backtest.
 *
 * Proves the composition actually mounts every Wave 1/2 surface (SSR render),
 * that the budget/gate strip reflects exhaustion, and that the MCP registry
 * applies the read-only gate over a Streamable-HTTP-shaped client.
 *
 * No browser: this is a static render + pure-state test. Browser E2E is reported
 * separately as "not run" when no browser is available.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { McpToolRegistry } from "../src/app/mcp-registry.ts";
import { Wave3App, createWave3Services } from "../src/app/wave3-app.tsx";
import { Budget } from "../src/execution/budget.ts";
import type { McpClientLike } from "../src/tools/mcpTools.ts";
import type { McpToolDef } from "../src/mcp/client.ts";
import { BudgetGate } from "../src/ui/BudgetGate.tsx";
import { isMcpPath, withMcpProxy } from "../worker/src/mcp-entry.ts";

const SURFACES = [
  "wave3-app",
  "budget-gate",
  "composer",
  "session-tree",
  "approval",
  "diff-preview",
  "mcp-tools",
  "terminal",
];

test("wave3 shell mounts Composer/SessionTree/TaskPanel/Approval/DiffPreview/CronPanel/McpTools/Terminal", async () => {
  const services = await createWave3Services({
    proposedChanges: [{ path: "src/demo.ts", oldText: "const a = 1;\n", newText: "const a = 2;\n" }],
  });
  const html = renderToStaticMarkup(createElement(Wave3App, { services, devMode: true }));

  for (const id of SURFACES) assert.ok(html.includes(`data-testid="${id}"`), `missing surface ${id}`);
  assert.ok(html.includes("任务账本"), "TaskPanel (Wave 1) not mounted");
  assert.ok(html.includes("定时任务"), "CronPanel (Wave 2) not mounted");
  // The audit found a seeded demo assistant and a fake bundle banner. A fresh
  // app must now start with an empty tree and an honest setup prompt.
  assert.ok(!html.includes("Wave 3 App 外壳已挂载"), "seeded demo assistant still present");
  assert.ok(!html.includes("首页已切换至新 bundle"), "fake bundle banner still present");
  assert.ok(html.includes("data-testid=\"empty-state\""), "empty-state prompt missing");
  assert.ok(html.includes("data-testid=\"recent-empty\""), "fake recent tasks still rendered");
  assert.ok(html.includes("data-testid=\"session-tree-empty\""), "fresh session tree is not empty");

  services.ticker.stop();
});

/**
 * OA-HIDE-DEBUG: 开发者模式默认关闭时，内部/调试面不得出现在默认界面上。
 * 这是「默认界面只留普通用户需要的元素」的锁：默认渲染（devMode 未传且
 * 无 localStorage）必须没有 session ID / 会话树 / 详情 / 高级调试入口，
 * 而开关本身必须在设置里可见——否则用户无处找回来。
 */
test("dev surfaces are absent by default and the toggle stays reachable in settings", async () => {
  const services = await createWave3Services();
  const hidden = renderToStaticMarkup(createElement(Wave3App, { services }));
  for (const id of [
    "active-session-id",
    "sidebar-advanced",
    "session-tree",
    "session-tree-empty",
    "advanced-panel",
  ]) {
    assert.ok(!hidden.includes(`data-testid="${id}"`), `dev surface ${id} leaked into the default shell`);
  }
  assert.ok(hidden.includes('data-dev-mode="false"'), "default shell must report dev mode off");
  assert.ok(hidden.includes('data-testid="dev-mode-section"'), "settings must offer the developer-mode switch");
  assert.ok(hidden.includes('data-testid="dev-mode-toggle"'), "the switch itself must be renderable without dev mode");
  assert.ok(!hidden.includes("更多 · 开发者"), "tree disclosure must not show up by default");
  // 导入不是调试面（它收在侧栏 ⋯ 菜单里），但也不能作为主界面按钮出现。
  assert.ok(!hidden.includes('class="oa-session-import"'), "import must not be a prime-UI button");

  const shown = renderToStaticMarkup(createElement(Wave3App, { services, devMode: true }));
  for (const id of ["active-session-id", "sidebar-advanced", "session-tree", "session-import", "session-export-current", "advanced-panel"]) {
    assert.ok(shown.includes(`data-testid="${id}"`), `dev mode must bring back ${id}`);
  }
  assert.ok(shown.includes('data-dev-mode="true"'));

  services.ticker.stop();
});

test("budget gate marks the exhausted dimension", () => {
  const budget = new Budget({ maxToolCalls: 1 });
  budget.recordToolCall();
  budget.recordToolCall();
  const html = renderToStaticMarkup(
    createElement(BudgetGate, {
      budget: budget.snapshot(),
      approval: { pending: 0, approved: 0, rejected: 0 },
    }),
  );
  assert.ok(html.includes('data-exhausted="true"'), "exhaustion not surfaced");
  assert.ok(html.includes("data-testid=\"budget-exhausted\""), "exhausted badge missing");
  assert.ok(html.includes("2/1"), "tool-call usage not shown");
});

class FakeClient implements McpClientLike {
  readonly server = "demo";
  constructor(private readonly defs: McpToolDef[]) {}
  async listTools(): Promise<McpToolDef[]> {
    return this.defs;
  }
  async callTool(name: string): Promise<{ content: Array<{ type: string; text: string }> }> {
    return { content: [{ type: "text", text: `${name}:ok` }] };
  }
}

const DEFS: McpToolDef[] = [
  { name: "read_file", annotations: { readOnlyHint: true } },
  { name: "write_file", annotations: { readOnlyHint: false } },
];

test("MCP registry exposes read-only tools and hides writes by default", async () => {
  const registry = new McpToolRegistry({ readOnlyMode: true });
  const added = await registry.addSource({ server: "demo", client: new FakeClient(DEFS) });
  assert.equal(added.length, 1);
  assert.equal(added[0].name, "mcp__demo__read_file");
  assert.equal(added[0].readOnly, true);
  assert.equal(registry.tools.length, 1);
  assert.deepEqual(registry.failures, []);
});

test("MCP registry can expose an explicitly allowlisted write tool", async () => {
  const registry = new McpToolRegistry({ readOnlyMode: false, allowWriteTools: ["write_file"] });
  const added = await registry.addSource({ server: "demo", client: new FakeClient(DEFS) });
  assert.deepEqual(added.map((tool) => tool.name).sort(), ["mcp__demo__read_file", "mcp__demo__write_file"]);
});

test("MCP registry records a failing source instead of throwing", async () => {
  const registry = new McpToolRegistry();
  const broken: McpClientLike = {
    server: "down",
    listTools: async () => {
      throw new Error("worker route 502");
    },
    callTool: async () => ({ content: [] }),
  };
  const added = await registry.addSource({ server: "down", client: broken });
  assert.equal(added.length, 0);
  assert.equal(registry.failures.length, 1);
  assert.equal(registry.failures[0].server, "down");
});

test("withMcpProxy routes /api/mcp and delegates everything else", async () => {
  assert.equal(isMcpPath("/api/mcp"), true);
  assert.equal(isMcpPath("/api/mcp/demo"), true);
  assert.equal(isMcpPath("/api/mcpx"), false);

  const base = async () => new Response("base", { status: 200 });
  const handler = withMcpProxy(base);
  const pass = await handler(new Request("https://w.example/health"), {}, {});
  assert.equal(await pass.text(), "base");

  const preflight = await handler(new Request("https://w.example/api/mcp/demo", { method: "OPTIONS" }), {}, {});
  assert.equal(preflight.status, 204);

  const listed = await handler(
    new Request("https://w.example/api/mcp/_servers"),
    { MCP_SERVERS: '{"demo":{"url":"https://mcp.example/sse"}}' },
    {},
  );
  assert.equal(listed.status, 200);
  // Audit 1708 §7-S2: anonymous callers get the count only; the id list is
  // returned solely for an explicit same-origin Origin.
  const body = (await listed.json()) as { serverCount: number; servers?: string[] };
  assert.equal(body.serverCount, 1);
  assert.equal(body.servers, undefined);
});