/**
 * OA-GAP-Q4 (3627 reaudit §Q4) directional test — generation-turn
 * compaction/steering orchestration at the `runGenerationTurn` surface.
 *
 * Covers the reaudit acceptance criteria at the library/live-turn layer:
 *  ① threshold hit → `compaction` entry in SessionManager + rebuilt
 *    transcript projects summary+kept (JSONL round-trip included);
 *  ② steering enqueued mid-run is visible to the model at the next turn
 *    boundary; follow-up opens a new turn after the agent would stop;
 *  ③ context overflow → exactly one compact-and-retry; a second overflow
 *    terminates with the structured provider error in the produced
 *    messages (no third attempt);
 *  ④ (SR Stop/Retry regression lives in oa_obs1_stopretry_20261205.test.tsx,
 *    run by the same runner — the event/result shape is unchanged.)
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { AgentMessage, AgentTool, StreamFn } from "@earendil-works/pi-agent-core";

import {
  compactSessionBeforePrompt,
  createStreamFnSummaryGenerator,
  runGenerationTurn,
  type GenerationCompactionOutcome,
} from "../src/agent/turn.ts";
import { AgentQueues } from "../src/agent/queues.ts";
import { COMPACTION_SUMMARY_PREFIX } from "../src/compaction/entries.ts";
import { SessionManager } from "../src/session/manager.ts";
import type { CompactionSettings } from "../src/compaction/settings.ts";

const SMALL_SETTINGS: CompactionSettings = {
  enabled: true,
  reserveTokens: 100,
  keepRecentTokens: 80,
  mask: { enabled: false, keepRecentToolResults: 0, minBytes: 16, previewChars: 40 },
  summarize: { enabled: true },
};

function userMsg(text: string): AgentMessage {
  return { role: "user", content: [{ type: "text", text }], timestamp: 0 } as AgentMessage;
}

function longHistory(): any[] {
  return [
    { role: "user", content: "FACT_ONLY_IN_SUMMARY=blue-orchid", timestamp: 0 },
    { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "read", arguments: {} }], timestamp: 0 },
    {
      role: "toolResult",
      toolCallId: "c1",
      toolName: "read",
      content: [{ type: "text", text: "log ".repeat(2000) }],
      timestamp: 0,
    },
    { role: "assistant", content: [{ type: "text", text: "done reading" }], timestamp: 0 },
  ];
}

function assistantTexts(messages: AgentMessage[]): string {
  return messages
    .filter((m) => m.role === "assistant")
    .flatMap((m) => (m.content as Array<{ type?: string; text?: string }>) ?? [])
    .filter((b) => b.type === "text")
    .map((b) => b.text ?? "")
    .join("");
}

test("entry compaction: threshold appends a real compaction entry and rebuild survives JSONL round-trip", async () => {
  const manager = SessionManager.inMemory({ systemPrompt: "sys" });
  for (const message of longHistory()) manager.appendMessage(message as never);
  // Wave3 order: the new user prompt is appended before the checkpoint runs.
  manager.appendMessage({ role: "user", content: [{ type: "text", text: "What is the fact?" }], timestamp: 0 } as never);
  const entriesBefore = manager.entries.length;

  let summaryCalls = 0;
  const outcome = await compactSessionBeforePrompt(manager, {
    generate: async (request) => {
      summaryCalls++;
      assert.match(request.promptText, /FACT_ONLY_IN_SUMMARY=blue-orchid/);
      return {
        text: "## Goal\nFACT_ONLY_IN_SUMMARY=blue-orchid",
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0 },
      };
    },
    contextWindow: 500,
    maxOutputTokens: 256,
    settings: SMALL_SETTINGS,
  });

  assert.ok(outcome, "over-threshold transcript must compact");
  assert.equal(summaryCalls, 1);
  assert.ok(outcome.tokensAfter < outcome.tokensBefore);
  assert.equal(manager.entries.length, entriesBefore + 1);
  const entry = manager.entries[manager.entries.length - 1];
  assert.equal(entry.type, "compaction");
  assert.match((entry as { summary: string }).summary, /blue-orchid/);

  const rebuilt = manager.transcript();
  assert.ok(
    rebuilt.some((m) => typeof m.content === "string" && m.content.startsWith(COMPACTION_SUMMARY_PREFIX)),
    "rebuilt transcript must project the summary message",
  );
  const lastText = (rebuilt[rebuilt.length - 1].content as Array<{ text?: string }>).map((b) => b.text ?? "").join("");
  assert.equal(lastText, "What is the fact?", "kept tail must still end with the new user prompt");

  const restored = SessionManager.fromJsonl(manager.toJsonl(), "sys");
  assert.ok(restored.entries.some((e) => e.type === "compaction"), "compaction entry must persist in JSONL");
  assert.ok(
    restored.transcript().some((m) => typeof m.content === "string" && m.content.includes("blue-orchid")),
    "restored transcript must still project the summary (no raw replay)",
  );
});

test("entry compaction: under threshold and disabled are no-ops (no entry, no summary call)", async () => {
  const manager = SessionManager.inMemory({ systemPrompt: "sys" });
  manager.appendMessage({ role: "user", content: [{ type: "text", text: "tiny" }], timestamp: 0 } as never);
  let calls = 0;
  const generate = async () => {
    calls++;
    return { text: "should not run" };
  };
  assert.equal(
    await compactSessionBeforePrompt(manager, { generate, contextWindow: 500, settings: SMALL_SETTINGS }),
    undefined,
  );
  assert.equal(
    await compactSessionBeforePrompt(manager, {
      generate,
      contextWindow: 500,
      settings: SMALL_SETTINGS,
      enabled: false,
    }),
    undefined,
  );
  assert.equal(calls, 0);
  assert.equal(manager.entries.filter((e) => e.type === "compaction").length, 0);
});

test("turn pre-turn compaction: first provider request already carries summary, not the raw log", async () => {
  const faux = createFauxCore({
    models: [{ id: "faux-q4", contextWindow: 128000, maxTokens: 512 }],
    tokensPerSecond: 0,
  });
  const captured: string[] = [];
  faux.setResponses([
    (context: any) => {
      const serialized = JSON.stringify(context.messages);
      captured.push(serialized);
      return fauxAssistantMessage(
        serialized.includes("此前对话的压缩摘要") && serialized.includes("blue-orchid")
          ? "ANSWER_FROM_SUMMARY"
          : "ANSWER_NO_SUMMARY",
      );
    },
  ]);

  const outcomes: GenerationCompactionOutcome[] = [];
  const produced = await runGenerationTurn({
    model: faux.getModel() as never,
    systemPrompt: "q4 test",
    messages: longHistory() as AgentMessage[],
    prompt: userMsg("What is the fact?"),
    apiKey: "",
    streamFn: faux.streamSimple as unknown as StreamFn,
    onEvent: () => {},
    compaction: {
      contextWindow: 500,
      maxOutputTokens: 256,
      settings: SMALL_SETTINGS,
      generate: async (request) => {
        assert.match(request.promptText, /blue-orchid/);
        return {
          text: "## Goal\nFACT_ONLY_IN_SUMMARY=blue-orchid",
          usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0 },
        };
      },
    },
    onCompaction: (outcome) => outcomes.push(outcome),
  });

  assert.equal(captured.length, 1, "pre-turn compaction must happen before the first provider call");
  const firstRequestMessages = JSON.parse(captured[0]) as Array<{ role: string; content: unknown }>;
  assert.ok(
    firstRequestMessages.some(
      (m) => typeof m.content === "string" && m.content.startsWith(COMPACTION_SUMMARY_PREFIX),
    ),
    "first request must carry the summary",
  );
  assert.ok(!captured[0].includes("log ".repeat(100)), "raw tool log must not reach the model verbatim");
  assert.match(assistantTexts(produced), /ANSWER_FROM_SUMMARY/);
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].checkpoint, "before-user-prompt");
  assert.ok(outcomes[0].tokensAfter < outcomes[0].tokensBefore);
});

test("steering: message queued during tool execution is injected at the next turn boundary", async () => {
  const faux = createFauxCore({
    models: [{ id: "faux-q4", contextWindow: 128000, maxTokens: 512 }],
    tokensPerSecond: 0,
  });
  const seenByModel: string[] = [];
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("execute", { command: "echo hi" })], { stopReason: "toolUse" }),
    (context: any) => {
      const serialized = JSON.stringify(context.messages);
      seenByModel.push(serialized);
      return fauxAssistantMessage(serialized.includes("STEER_FACT_42") ? "STEERED_OK" : "STEER_MISSED");
    },
  ]);
  const echoTool: AgentTool<any> = {
    name: "execute",
    label: "execute",
    description: "echo tool",
    parameters: { type: "object" },
    execute: async () => ({ content: [{ type: "text", text: "tool-out" }], details: {} }),
  };
  const queues = new AgentQueues<AgentMessage>();
  let steered = false;
  const produced = await runGenerationTurn({
    model: faux.getModel() as never,
    systemPrompt: "q4 test",
    messages: [],
    prompt: userMsg("run the tool"),
    apiKey: "",
    streamFn: faux.streamSimple as unknown as StreamFn,
    onEvent: (event) => {
      if (event.type === "tool_execution_start" && !steered) {
        steered = true;
        queues.steer(userMsg("STEER_FACT_42"));
      }
    },
    tools: [echoTool],
    queues,
  });

  assert.match(assistantTexts(produced), /STEERED_OK/);
  assert.equal(seenByModel.length, 1);
  assert.ok(seenByModel[0].includes("STEER_FACT_42"), "steering text must be in the follow-up request context");
  assert.equal(queues.snapshot().steering.length, 0, "steering queue must be drained");
});

test("follow-up: queued after the agent would stop, it opens a new turn in the same run", async () => {
  const faux = createFauxCore({
    models: [{ id: "faux-q4", contextWindow: 128000, maxTokens: 512 }],
    tokensPerSecond: 0,
  });
  const seenByModel: string[] = [];
  faux.setResponses([
    fauxAssistantMessage("FIRST_ANSWER"),
    (context: any) => {
      const serialized = JSON.stringify(context.messages);
      seenByModel.push(serialized);
      return fauxAssistantMessage(serialized.includes("FOLLOWUP_FACT_7") ? "SECOND_ANSWER" : "FOLLOWUP_MISSED");
    },
  ]);
  const queues = new AgentQueues<AgentMessage>();
  let followedUp = false;
  const produced = await runGenerationTurn({
    model: faux.getModel() as never,
    systemPrompt: "q4 test",
    messages: [],
    prompt: userMsg("first question"),
    apiKey: "",
    streamFn: faux.streamSimple as unknown as StreamFn,
    onEvent: (event) => {
      if (event.type === "message_end" && event.message.role === "assistant" && !followedUp) {
        followedUp = true;
        queues.followUp(userMsg("FOLLOWUP_FACT_7"));
      }
    },
    queues,
  });

  const texts = assistantTexts(produced);
  assert.match(texts, /FIRST_ANSWER/);
  assert.match(texts, /SECOND_ANSWER/);
  assert.equal(seenByModel.length, 1, "follow-up must trigger exactly one extra provider request");
  assert.equal(queues.snapshot().followUps.length, 0, "follow-up queue must be drained");
});

const OVERFLOW = "Your input exceeds the context window of this model";

test("overflow: exactly one compact-and-retry, retry context is masked", async () => {
  const faux = createFauxCore({
    models: [{ id: "faux-q4", contextWindow: 128000, maxTokens: 512 }],
    tokensPerSecond: 0,
  });
  let calls = 0;
  const captured: string[] = [];
  faux.setResponses([
    () => {
      calls++;
      return fauxAssistantMessage("", { stopReason: "error", errorMessage: OVERFLOW });
    },
    (context: any) => {
      calls++;
      captured.push(JSON.stringify(context.messages));
      return fauxAssistantMessage("RECOVERED_OK");
    },
  ]);
  const outcomes: GenerationCompactionOutcome[] = [];
  const produced = await runGenerationTurn({
    model: faux.getModel() as never,
    systemPrompt: "q4 test",
    messages: longHistory() as AgentMessage[],
    prompt: userMsg("continue please"),
    apiKey: "",
    streamFn: faux.streamSimple as unknown as StreamFn,
    onEvent: () => {},
    compaction: {
      contextWindow: 100000,
      maxOutputTokens: 256,
      settings: {
        enabled: true,
        reserveTokens: 16384,
        keepRecentTokens: 20000,
        mask: { enabled: true, keepRecentToolResults: 0, minBytes: 16, previewChars: 40 },
        summarize: { enabled: true },
      },
      generate: async () => ({ text: "summary must not be needed for mask recovery" }),
    },
    onCompaction: (outcome) => outcomes.push(outcome),
  });

  assert.equal(calls, 2, "one overflow + one retry, never a third attempt");
  assert.match(assistantTexts(produced), /RECOVERED_OK/);
  assert.ok(captured[0].includes("[masked tool result]"), "retry context must carry the masked observation");
  assert.ok(!captured[0].includes("log ".repeat(100)), "retry context must not carry the raw log");
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].checkpoint, "overflow-recovery");
  assert.equal(outcomes[0].mode, "mask");
});

test("overflow twice: terminates after the single retry with structured errors only", async () => {
  const faux = createFauxCore({
    models: [{ id: "faux-q4", contextWindow: 128000, maxTokens: 512 }],
    tokensPerSecond: 0,
  });
  let calls = 0;
  const overflowStep = () => {
    calls++;
    return fauxAssistantMessage("", { stopReason: "error", errorMessage: OVERFLOW });
  };
  faux.setResponses([overflowStep, overflowStep]);
  const outcomes: GenerationCompactionOutcome[] = [];
  const errors: string[] = [];
  const produced = await runGenerationTurn({
    model: faux.getModel() as never,
    systemPrompt: "q4 test",
    messages: longHistory() as AgentMessage[],
    prompt: userMsg("continue please"),
    apiKey: "",
    streamFn: faux.streamSimple as unknown as StreamFn,
    onEvent: (event) => {
      if (event.type === "message_end" && event.message.role === "assistant") {
        const m = event.message as { stopReason?: string; errorMessage?: string };
        if (m.stopReason === "error") errors.push(m.errorMessage ?? "");
      }
    },
    compaction: {
      contextWindow: 100000,
      maxOutputTokens: 256,
      settings: {
        enabled: true,
        reserveTokens: 16384,
        keepRecentTokens: 20000,
        mask: { enabled: true, keepRecentToolResults: 0, minBytes: 16, previewChars: 40 },
        summarize: { enabled: true },
      },
      generate: async () => ({ text: "unused" }),
    },
    onCompaction: (outcome) => outcomes.push(outcome),
  });

  assert.equal(calls, 2, "second overflow must terminate — no third provider call");
  assert.equal(outcomes.length, 1, "only the single compact-retry may compact");
  assert.equal(outcomes[0].checkpoint, "overflow-recovery");
  assert.ok(errors.length >= 1 && errors.every((e) => e.includes("context window")), "structured overflow errors must surface");
  const last = produced[produced.length - 1] as { role: string; stopReason?: string };
  assert.equal(last.role, "assistant");
  assert.equal(last.stopReason, "error");
});

test("summary generator adapter runs over the supplied streamFn", async () => {
  const faux = createFauxCore({
    models: [{ id: "faux-q4", contextWindow: 128000, maxTokens: 512 }],
    tokensPerSecond: 0,
  });
  const seenContexts: any[] = [];
  faux.setResponses([
    (context: any) => {
      seenContexts.push(context);
      return fauxAssistantMessage("SUMMARY_TEXT_9");
    },
  ]);
  const generate = createStreamFnSummaryGenerator(
    faux.streamSimple as unknown as StreamFn,
    faux.getModel() as never,
  );
  const result = await generate({
    systemPrompt: "summarize",
    promptText: "conversation text",
    maxOutputTokens: 128,
    thinking: "off",
    cacheWrite: false,
  });
  assert.match(result.text, /SUMMARY_TEXT_9/);
  assert.notEqual(result.stopReason, "error");
  // The summarization system prompt must reach the wire in BOTH shapes the
  // pi-ai adapters read (field + leading system message) — the completions
  // adapter ignores the field, verified live in the Wave3 jsdom test.
  assert.equal(seenContexts.length, 1);
  assert.equal(seenContexts[0].systemPrompt, "summarize");
  assert.equal(seenContexts[0].messages[0].role, "system");
  assert.equal(seenContexts[0].messages[0].content, "summarize");
});
