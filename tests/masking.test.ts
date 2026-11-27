import test from "node:test";
import assert from "node:assert/strict";
import { createFauxCore, fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import type { StreamFn } from "@earendil-works/pi-agent-core";

import { MASK_MARKER, digestText, maskMessages, utf8Bytes } from "../src/compaction/mask.ts";
import { WaveAgent, type CompactionEvent } from "../src/agent/agent.ts";

function toolResult(id: string, text: string) {
  return { role: "toolResult" as const, toolCallId: id, toolName: "read", content: [{ type: "text" as const, text }], timestamp: 0 };
}

test("masking is deterministic, idempotent, and keeps recent results", () => {
  const messages = [
    { role: "assistant" as const, content: [{ type: "toolCall" as const, id: "c1", name: "read", arguments: {} }], timestamp: 0 },
    toolResult("c1", "A".repeat(500)),
    { role: "assistant" as const, content: [{ type: "toolCall" as const, id: "c2", name: "read", arguments: {} }], timestamp: 0 },
    toolResult("c2", "B".repeat(500)),
    { role: "assistant" as const, content: [{ type: "toolCall" as const, id: "c3", name: "read", arguments: {} }], timestamp: 0 },
    toolResult("c3", "C".repeat(500)),
  ];
  const settings = { enabled: true, keepRecentToolResults: 1, minBytes: 100, previewChars: 40 };
  const first = maskMessages(messages, settings);
  assert.equal(first.stats.maskedCount, 2);
  assert.ok(MASK_MARKER.length > 0);
  assert.match(JSON.stringify(first.messages[1]), new RegExp(MASK_MARKER));
  assert.equal(JSON.stringify(first.messages[5]).includes("C".repeat(100)), true);

  const second = maskMessages(first.messages, settings);
  assert.equal(second.stats.maskedCount, 0);
  assert.deepEqual(second.messages, first.messages);

  const again = maskMessages(messages, settings);
  assert.deepEqual(again.messages, first.messages);
  assert.equal(again.stats.savedBytes, first.stats.savedBytes);
  assert.equal(JSON.stringify(again.messages[1]).includes(digestText("A".repeat(500))), true);
  assert.equal(JSON.stringify(again.messages[1]).includes(String(utf8Bytes("A".repeat(500)))), true);
});

test("mask-only compaction makes zero LLM calls and reports zero cost", async () => {
  const faux = createFauxCore({
    models: [{ id: "faux-1", contextWindow: 128000, maxTokens: 512 }],
    tokensPerSecond: 0,
  });
  faux.setResponses([fauxAssistantMessage("ok")]);
  const streamFn = faux.streamSimple as unknown as StreamFn;
  let summaryCalls = 0;

  const messages: any[] = [{ role: "user", content: "start", timestamp: 0 }];
  for (let i = 0; i < 8; i++) {
    messages.push({
      role: "assistant",
      content: [{ type: "toolCall", id: `c${i}`, name: "read", arguments: {} }],
      timestamp: 0,
    });
    messages.push(toolResult(`c${i}`, `${i}:` + "payload ".repeat(300)));
  }

  const agent = new WaveAgent({
    model: faux.getModel() as any,
    streamFn,
    messages,
    compaction: {
      contextWindow: 1200,
      maxOutputTokens: 256,
      settings: {
        enabled: true,
        reserveTokens: 200,
        keepRecentTokens: 20,
        mask: { enabled: true, keepRecentToolResults: 0, minBytes: 16, previewChars: 40 },
        summarize: { enabled: true },
      },
      generate: async () => {
        summaryCalls++;
        return { text: "unexpected summary", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 9 } };
      },
    },
  });

  const events: any[] = [];
  agent.subscribe((event) => {
    events.push(event);
  });
  await agent.prompt("next");

  assert.equal(summaryCalls, 0, "mask-only compaction must not call the model");
  const compaction = events.find((event) => event.type === "compaction") as CompactionEvent;
  assert.ok(compaction, "expected a compaction event");
  assert.equal(compaction.mode, "mask");
  assert.equal(compaction.usage, undefined);
  assert.ok(compaction.tokensBefore > compaction.tokensAfter);
  const toolResults = agent.messages.filter((message) => message.role === "toolResult");
  assert.ok(toolResults.length > 0);
  for (const message of toolResults) {
    assert.ok(JSON.stringify(message).length < 600, "masked tool results must be short");
    assert.equal(JSON.stringify(message).includes(MASK_MARKER), true);
  }
});