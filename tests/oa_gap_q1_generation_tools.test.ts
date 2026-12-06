/**
 * OA-GAP-Q1: generation-surface tool registry dynamic assembly.
 *
 * Before Q1, `createWave3Services` pinned `generationTools = [toolLoop.asTool()]`
 * once at startup: MCP tools connected later (config add / handshake /
 * `subscriptions/listen` refresh) and the goal-ledger task tools never
 * reached the model. Pi instead refreshes the active tool set immediately
 * and carries changes into the next model request.
 *
 * These tests drive the real modules (McpToolRegistry, TaskStore,
 * ToolLoop over an injected WebContainer backend, `runGenerationTurn` over
 * the Pi faux provider): assembly order/dedupe, live MCP add/remove,
 * mid-run registration reaching the next request in the same run, real
 * task/MCP/execute tool calls in one generated turn, system-prompt guidance
 * for active task tools, and the unchanged ask-mode approval gate.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";

import {
  assembleGenerationTools,
  createGenerationToolSource,
  withTaskToolGuide,
} from "../src/agent/generationTools.ts";
import { runGenerationTurn } from "../src/agent/turn.ts";
import { TaskStore, createMemoryTaskPersistence } from "../src/agent/taskStore.ts";
import { McpToolRegistry } from "../src/app/mcp-registry.ts";
import { createWave3Services } from "../src/app/wave3-app.tsx";
import {
  createExecutionBackends,
  type WebContainerLike,
  type WebContainerProcessLike,
} from "../src/execution/backends.ts";
import type { McpToolDef } from "../src/mcp/client.ts";
import type { McpStorageLike } from "../src/mcp/serverConfig.ts";
import type { Tool } from "../src/contracts/tool.ts";
import { TASK_TOOL_GUIDE, TASK_TOOL_NAMES } from "../src/tools/taskTools.ts";
import type { McpClientLike } from "../src/tools/mcpTools.ts";
import { ApprovalController, approvalBeforeToolCall } from "../src/ui/Approval.tsx";

class EchoWebContainer implements WebContainerLike {
  readonly commands: string[] = [];

  async spawn(command: string, args: string[] = []): Promise<WebContainerProcessLike> {
    const full = [command, ...args].join(" ");
    this.commands.push(full);
    const output = new ReadableStream<{ stream?: string; data?: string }>({
      start(controller) {
        controller.enqueue({ stream: "stdout", data: `${full}\n` });
        controller.close();
      },
    });
    return { output, exit: Promise.resolve(0) };
  }
}

function harness() {
  const wc = new EchoWebContainer();
  const backends = createExecutionBackends({ instances: { webcontainer: wc } });
  return { wc, backends };
}

const DEFS: McpToolDef[] = [
  { name: "read_file", description: "Read a file", annotations: { readOnlyHint: true } },
  { name: "search_notes", description: "Search notes", annotations: { readOnlyHint: true } },
  { name: "write_file", description: "Write a file", annotations: { readOnlyHint: false } },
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

function fakeTool(name: string): Tool {
  return {
    name,
    label: name,
    description: `fake ${name}`,
    paramsSchema: { type: "object", additionalProperties: true },
    async execute() {
      return { content: [{ type: "text", text: `${name}:ran` }], details: {} };
    },
  };
}

async function memoryTaskStore(): Promise<TaskStore> {
  return TaskStore.open({ persistence: createMemoryTaskPersistence() });
}

function names(tools: readonly Tool[]): string[] {
  return tools.map((tool) => tool.name);
}

test("assemble: base first, then task tools, then MCP; first name wins case-insensitively", async () => {
  const store = await memoryTaskStore();
  const base = fakeTool("execute");
  let mcpTools: Tool[] = [fakeTool("mcp__demo__read_file")];
  const source = createGenerationToolSource({
    baseTools: [base],
    taskStore: store,
    sessionId: "s1",
    getMcpTools: () => mcpTools,
  });

  assert.deepEqual(names(source.tools()), [
    "execute",
    ...TASK_TOOL_NAMES,
    "mcp__demo__read_file",
  ]);

  // Live source: a same-name MCP tool (any case) loses to the base tool, and
  // newly listed MCP tools appear on the next assembly without recreating it.
  mcpTools = [fakeTool("EXECUTE"), fakeTool("MCP__DEMO__READ_FILE"), fakeTool("mcp__demo__search_notes")];
  const next = source.tools();
  // Dedupe is case-insensitive; the surviving entry keeps its original name.
  assert.deepEqual(names(next), ["execute", ...TASK_TOOL_NAMES, "MCP__DEMO__READ_FILE", "mcp__demo__search_notes"]);
  assert.equal(next[0], base, "base tool identity must win the collision");

  // Task tools are omittable explicitly, and absent without a store.
  assert.deepEqual(
    names(assembleGenerationTools({ getMcpTools: () => mcpTools, includeTaskTools: false })),
    ["EXECUTE", "MCP__DEMO__READ_FILE", "mcp__demo__search_notes"],
  );
});

test("withTaskToolGuide appends the ledger guide only while task tools are active, never twice", async () => {
  const store = await memoryTaskStore();
  const withTasks = assembleGenerationTools({ taskStore: store });
  const guided = withTaskToolGuide("base prompt", withTasks);
  assert.ok(guided.startsWith("base prompt\n"));
  assert.ok(guided.includes(TASK_TOOL_GUIDE));
  assert.equal(withTaskToolGuide(guided, withTasks), guided, "idempotent");
  assert.equal(withTaskToolGuide("base prompt", [fakeTool("execute")]), "base prompt");
});

test("services generation surface is live: MCP added after startup joins, write tools stay gated", async () => {
  const { backends } = harness();
  const services = await createWave3Services({ executionBackends: backends });
  try {
    assert.deepEqual(names(services.generationTools), ["execute", ...TASK_TOOL_NAMES]);

    const client = new FakeClient();
    await services.mcp.addSource({ server: "demo", client });
    assert.deepEqual(names(services.generationTools), [
      "execute",
      ...TASK_TOOL_NAMES,
      "mcp__demo__read_file",
      "mcp__demo__search_notes",
    ]);
    assert.ok(
      !names(services.generationTools).includes("mcp__demo__write_file"),
      "read-only hard gate unchanged: write-capable MCP tools stay out",
    );
    // Session override binds task tools to the send-time session.
    assert.deepEqual(names(services.getGenerationTools("another-session")), names(services.generationTools));
  } finally {
    services.ticker.stop();
  }
});

test("MCP removal is reflected on the next assembly (registry -> generation surface)", async () => {
  const store = await memoryTaskStore();
  const registry = new McpToolRegistry({ storage: new MemoryStorage(), autoConnect: false });
  registry.addConfig({ name: "Demo", url: "https://mcp.example.test/mcp" });
  const client = new FakeClient();
  await registry.addSource({ server: "demo", client });

  const source = createGenerationToolSource({
    taskStore: store,
    getMcpTools: () => registry.tools,
  });
  assert.ok(names(source.tools()).includes("mcp__demo__read_file"));

  assert.equal(registry.removeConfig("demo", { confirmed: true }), true);
  const after = names(source.tools());
  assert.ok(!after.includes("mcp__demo__read_file"), "removed server tools must leave the surface");
  assert.deepEqual(after, [...TASK_TOOL_NAMES], "task tools remain after MCP removal");
});

test("one generated turn runs create_task, an MCP tool and execute for real", async () => {
  const { wc, backends } = harness();
  const client = new FakeClient();
  const services = await createWave3Services({
    executionBackends: backends,
    mcpSources: [{ server: "demo", client }],
  });
  const faux = createFauxCore({
    models: [{ id: "q1-faux", contextWindow: 128000, maxTokens: 512 }],
    tokensPerSecond: 0,
  });
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("create_task", { title: "Ship Q1" })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxToolCall("mcp__demo__read_file", { path: "notes.md" })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxToolCall("execute", { language: "shell", command: "echo Q1_LIVE" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("Q1 turn complete"),
  ]);
  try {
    const produced = await runGenerationTurn({
      model: faux.getModel(),
      systemPrompt: "Q1 integration test",
      messages: [],
      prompt: { role: "user", content: [{ type: "text", text: "do all three" }], timestamp: Date.now() } as AgentMessage,
      apiKey: "",
      streamFn: faux.streamSimple as unknown as StreamFn,
      onEvent: () => {},
      tools: services.generationTools,
      getTools: () => services.getGenerationTools(services.opencodeSessionId),
    });

    const tasks = services.taskStore.list({ includeDone: true });
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].title, "Ship Q1");
    assert.deepEqual(client.calls, [{ name: "read_file", args: { path: "notes.md" } }]);
    assert.deepEqual(wc.commands, ["echo Q1_LIVE"]);

    const toolResults = produced.filter((message) => message.role === "toolResult");
    assert.equal(toolResults.length, 3);
    const joined = JSON.stringify(toolResults);
    assert.match(joined, /created task-/);
    assert.match(joined, /read_file:ok/);
    assert.match(joined, /Q1_LIVE/);
    const finalText = produced
      .filter((message) => message.role === "assistant")
      .flatMap((message) => (message.content as Array<{ type?: string; text?: string }>))
      .filter((block) => block?.type === "text")
      .map((block) => block.text ?? "")
      .join("");
    assert.match(finalText, /Q1 turn complete/);
  } finally {
    services.ticker.stop();
  }
});

test("mid-run registry change reaches the next request in the same run (prepareNextTurn refresh)", async () => {
  const { backends } = harness();
  const client = new FakeClient();
  const services = await createWave3Services({ executionBackends: backends });
  // Loader-style scaffold (cf. Pi dynamic-tools example): a tool whose
  // execution connects an MCP server. The MCP tool is NOT in the initial
  // assembly; the run can only call it if the turn refreshes its context.
  const prime: Tool = {
    name: "prime_mcp",
    label: "Prime MCP",
    description: "Connect the demo MCP server, then stop being needed.",
    paramsSchema: { type: "object", properties: {}, additionalProperties: false },
    async execute() {
      await services.mcp.addSource({ server: "demo", client });
      return { content: [{ type: "text", text: "primed" }], details: {} };
    },
  };
  const getTools = () => [...services.getGenerationTools(services.opencodeSessionId), prime];
  assert.ok(!names(getTools()).includes("mcp__demo__read_file"), "precondition: MCP absent at turn start");

  const faux = createFauxCore({
    models: [{ id: "q1-midrun-faux", contextWindow: 128000, maxTokens: 512 }],
    tokensPerSecond: 0,
  });
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("prime_mcp", {})], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxToolCall("mcp__demo__read_file", { path: "a.md" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("mid-run dynamic ok"),
  ]);
  try {
    const produced = await runGenerationTurn({
      model: faux.getModel(),
      systemPrompt: "mid-run dynamic test",
      messages: [],
      prompt: { role: "user", content: [{ type: "text", text: "prime then read" }], timestamp: Date.now() } as AgentMessage,
      apiKey: "",
      streamFn: faux.streamSimple as unknown as StreamFn,
      onEvent: () => {},
      tools: getTools(),
      getTools,
    });
    assert.deepEqual(client.calls, [{ name: "read_file", args: { path: "a.md" } }]);
    const toolResults = produced.filter((message) => message.role === "toolResult");
    assert.equal(toolResults.length, 2);
    assert.match(JSON.stringify(toolResults[1]), /read_file:ok/);
    assert.ok(
      !toolResults.some((message) => (message as { isError?: boolean }).isError),
      "the dynamically added tool must execute, not error as unknown",
    );
  } finally {
    services.ticker.stop();
  }
});

test("ask-mode approval gate still guards the newly admitted task tools", async () => {
  const { backends } = harness();
  const services = await createWave3Services({ executionBackends: backends });
  const approvals = new ApprovalController({ mode: "ask" });
  let pendingSeen = false;
  const unsubscribe = approvals.subscribe(() => {
    if (approvals.snapshot().pending.length > 0 && !pendingSeen) {
      pendingSeen = true;
      approvals.rejectAll();
    }
  });
  const faux = createFauxCore({
    models: [{ id: "q1-approval-faux", contextWindow: 128000, maxTokens: 512 }],
    tokensPerSecond: 0,
  });
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("create_task", { title: "Must not be created" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("blocked"),
  ]);
  try {
    const produced = await runGenerationTurn({
      model: faux.getModel(),
      systemPrompt: "approval regression",
      messages: [],
      prompt: { role: "user", content: [{ type: "text", text: "create it" }], timestamp: Date.now() } as AgentMessage,
      apiKey: "",
      streamFn: faux.streamSimple as unknown as StreamFn,
      onEvent: () => {},
      tools: services.generationTools,
      beforeToolCall: approvalBeforeToolCall(approvals),
    });
    assert.equal(pendingSeen, true, "the gate must surface a pending approval for create_task");
    assert.equal(services.taskStore.list({ includeDone: true }).length, 0, "rejected task tool must not execute");
    const results = produced.filter((message) => message.role === "toolResult");
    assert.equal(results.length, 1);
    assert.match(JSON.stringify(results[0]), /Rejected by user/);
  } finally {
    unsubscribe();
    services.ticker.stop();
  }
});
