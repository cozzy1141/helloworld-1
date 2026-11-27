import test from "node:test";
import assert from "node:assert/strict";
import { createFauxCore, fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import type { StreamFn } from "@earendil-works/pi-agent-core";

import { WaveAgent, type CompactionEvent, type ContextWarningEvent } from "../src/agent/agent.ts";
import { COMPACTION_SUMMARY_PREFIX } from "../src/compaction/entries.ts";
import { estimateContextTokens } from "../src/compaction/shouldCompact.ts";

function toolResult(id: string, text: string) {
  return { role: "toolResult" as const, toolCallId: id, toolName: "read", content: [{ type: "text" as const, text }], timestamp: 0 };
}

test("scripted long-session replay compacts, rebuilds, and answers from the summary", async () => {
  const faux = createFauxCore({
    models: [{ id: "faux-1", contextWindow: 128000, maxTokens: 512 }],
    tokensPerSecond: 0,
  });
  faux.setResponses([
    (context: any) => {
      const serialized = JSON.stringify(context.messages);
      const hasRawFact = context.messages.some(
        (message: any) =>
          message.role === "user" &&
          typeof message.content === "string" &&
          message.content === "FACT_ONLY_IN_SUMMARY=blue-orchid",
      );
      const hasSummary = serialized.includes("blue-orchid");
      return fauxAssistantMessage(hasRawFact ? "raw-fact" : hasSummary ? "blue-orchid" : "unknown");
    },
  ]);

  const history: any[] = [
    { role: "user", content: "FACT_ONLY_IN_SUMMARY=blue-orchid", timestamp: 0 },
    { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "read", arguments: {} }], timestamp: 0 },
    toolResult("c1", "log ".repeat(2000)),
    { role: "assistant", content: [{ type: "text", text: "done reading" }], timestamp: 0 },
  ];
  assert.ok(estimateContextTokens(history).tokens > 400);

  let summaryCalls = 0;
  const agent = new WaveAgent({
    model: faux.getModel() as any,
    streamFn: faux.streamSimple as unknown as StreamFn,
    messages: history,
    compaction: {
      contextWindow: 500,
      maxOutputTokens: 256,
      settings: {
        enabled: true,
        reserveTokens: 100,
        keepRecentTokens: 80,
        mask: { enabled: false, keepRecentToolResults: 0, minBytes: 16, previewChars: 40 },
        summarize: { enabled: true },
      },
      generate: async (request) => {
        summaryCalls++;
        return {
          text: request.promptText.includes("blue-orchid")
            ? "## Goal\nAnswer later questions. FACT_ONLY_IN_SUMMARY=blue-orchid"
            : "## Goal\nUnknown",
          usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, cost: 0.001 },
        };
      },
    },
  });

  const events: any[] = [];
  agent.subscribe((event) => {
    events.push(event);
  });

  await agent.prompt("What is the fact from earlier?");

  assert.equal(summaryCalls, 1);
  const compaction = events.find((event) => event.type === "compaction") as CompactionEvent;
  assert.ok(compaction);
  assert.equal(compaction.mode, "summary");
  assert.ok(compaction.tokensBefore > 400);
  assert.ok(compaction.tokensAfter < compaction.tokensBefore);
  assert.equal(compaction.usage?.cost, 0.001);
  assert.ok(compaction.checkpoint === "before-user-prompt" || compaction.checkpoint === "before-assistant");

  const rebuilt = agent.messages;
  assert.equal(rebuilt[0].role, "user");
  assert.ok(String(rebuilt[0].content).startsWith(COMPACTION_SUMMARY_PREFIX));
  assert.match(String(rebuilt[0].content), /blue-orchid/);
  assert.equal(
    rebuilt.some(
      (message, index) =>
        index > 0 &&
        message.role === "user" &&
        typeof message.content === "string" &&
        message.content.includes("FACT_ONLY_IN_SUMMARY=blue-orchid"),
    ),
    false,
    "the raw fact message must be replaced by the summary",
  );

  const last = rebuilt[rebuilt.length - 1] as any;
  assert.equal(last.role, "assistant");
  assert.match(JSON.stringify(last.content), /blue-orchid/);
});

test("compaction.enabled=false keeps the raw transcript and warns", async () => {
  const faux = createFauxCore({
    models: [{ id: "faux-1", contextWindow: 128000, maxTokens: 512 }],
    tokensPerSecond: 0,
  });
  faux.setResponses([fauxAssistantMessage("ok")]);

  const history: any[] = [
    { role: "user", content: "KEEP_RAW_TOKEN", timestamp: 0 },
    { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "read", arguments: {} }], timestamp: 0 },
    toolResult("c1", "raw ".repeat(2000)),
  ];

  const agent = new WaveAgent({
    model: faux.getModel() as any,
    streamFn: faux.streamSimple as unknown as StreamFn,
    messages: history,
    compaction: {
      contextWindow: 500,
      settings: {
        enabled: false,
        reserveTokens: 100,
        keepRecentTokens: 20,
        mask: { enabled: true, keepRecentToolResults: 0, minBytes: 1, previewChars: 20 },
        summarize: { enabled: true },
      },
      generate: async () => ({ text: "should not run" }),
    },
  });

  const events: any[] = [];
  agent.subscribe((event) => {
    events.push(event);
  });
  await agent.prompt("next");

  assert.equal(events.some((event) => event.type === "compaction"), false);
  const warning = events.find((event) => event.type === "context-warning") as ContextWarningEvent;
  assert.ok(warning);
  assert.match(warning.message, /上下文可能溢出/);
  assert.equal(JSON.stringify(agent.messages).includes("KEEP_RAW_TOKEN"), true);
  assert.equal(JSON.stringify(agent.messages).includes("raw raw raw"), true);
});