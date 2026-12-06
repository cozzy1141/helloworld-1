/**
 * I1 integration gate: the Wave 3 App shell must expose ToolLoop.asTool() to
 * the Wave 6 generation turn, and model tool calls must execute for real on a
 * src/execution/backends.ts browser backend (no server sandbox).
 *
 * The WebContainer runtime is injected with the same interface the browser
 * supplies; the backend, router, tool loop and generation turn are the real
 * modules, not mocks of them.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { AgentEvent, AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";

import { runGenerationTurn } from "../src/agent/turn.ts";
import { createWave3Services } from "../src/app/wave3-app.tsx";
import {
  createExecutionBackends,
  type WebContainerLike,
  type WebContainerProcessLike,
} from "../src/execution/backends.ts";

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

test("createWave3Services exposes a budgeted ToolLoop backed by browser backends", async () => {
  const { wc, backends } = harness();
  const services = await createWave3Services({ executionBackends: backends });
  try {
    assert.ok(services.toolLoop, "tool loop must be wired when a backend is injected");
    // OA-GAP-Q1: the generation surface is assembled live — ToolLoop `execute`
    // first, then the goal-ledger task tools, then MCP registry tools
    // (none connected here). See tests/oa_gap_q1_generation_tools.test.ts.
    assert.deepEqual(services.generationTools.map((tool) => tool.name), [
      "execute",
      "create_task",
      "update_task",
      "complete_task",
      "list_tasks",
    ]);

    const result = await services.toolLoop!.execute({
      type: "toolCall",
      id: "i1-direct",
      name: "execute",
      arguments: { language: "shell", command: "echo I1_LIVE_CALL" },
    });
    assert.equal(Boolean(result.isError), false, result.content.map((b) => b.text).join("\n"));
    assert.match(result.content[0].text, /I1_LIVE_CALL/);
    assert.deepEqual(wc.commands, ["echo I1_LIVE_CALL"]);
    assert.equal(services.budget.snapshot().usage.toolCalls, 1);
    assert.match(services.terminal.text(), /tool i1-direct → webcontainer\/shell/);
  } finally {
    services.ticker.stop();
  }
});

test("a generated tool call runs on the WebContainer backend and returns its real output", async () => {
  const { wc, backends } = harness();
  const services = await createWave3Services({ executionBackends: backends });
  const faux = createFauxCore({
    models: [{ id: "i1-faux", contextWindow: 128000, maxTokens: 512 }],
    tokensPerSecond: 0,
  });
  faux.setResponses([
    fauxAssistantMessage(
      [fauxToolCall("execute", { language: "shell", command: "echo I1_LIVE_CALL" })],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("I1 generation complete"),
  ]);
  const events: AgentEvent[] = [];
  try {
    const produced = await runGenerationTurn({
      model: faux.getModel(),
      systemPrompt: "I1 integration test",
      messages: [],
      prompt: {
        role: "user",
        content: [{ type: "text", text: "run the tool" }],
        timestamp: Date.now(),
      } as AgentMessage,
      apiKey: "",
      streamFn: faux.streamSimple as unknown as StreamFn,
      onEvent: (event) => events.push(event),
      tools: services.generationTools,
    });

    assert.deepEqual(wc.commands, ["echo I1_LIVE_CALL"], "the injected backend must actually run");
    const toolResults = produced.filter((message) => message.role === "toolResult");
    assert.equal(toolResults.length, 1, "the tool result must be fed back into the turn");
    assert.match(JSON.stringify(toolResults[0]), /I1_LIVE_CALL/);
    const finalText = produced
      .filter((message) => message.role === "assistant")
      .flatMap((message) => (message.content as Array<{ type?: string; text?: string }>))
      .filter((block) => block?.type === "text")
      .map((block) => block.text ?? "")
      .join("");
    assert.match(finalText, /I1 generation complete/);
    assert.ok(events.some((event) => event.type === "tool_execution_start"));
    assert.ok(events.some((event) => event.type === "tool_execution_end"));
    assert.equal(services.budget.snapshot().usage.toolCalls, 1);
  } finally {
    services.ticker.stop();
  }
});
