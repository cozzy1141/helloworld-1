/**
 * OA-GAP-Q4 × Q1 merge gate: the single composite `prepareNextTurn` slot.
 *
 * The naive auto-merge let main's post-assignment overwrite Q4's compaction
 * hook (or vice versa). These nine cases drive both options through the
 * same turn: live tool refresh (Q1) and in-loop compaction (Q4) must both
 * reach the next provider request, in that order, with steering/follow-up
 * polling left in its own slot.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { AgentMessage, AgentTool, StreamFn } from "@earendil-works/pi-agent-core";

import { runGenerationTurn, type GenerationCompactionOutcome } from "../src/agent/turn.ts";
import { AgentQueues } from "../src/agent/queues.ts";
import { COMPACTION_SUMMARY_PREFIX } from "../src/compaction/entries.ts";
import type { CompactionSettings } from "../src/compaction/settings.ts";

const RAW_LOG = "RAW_COMPOSITE_LOG ".repeat(500);
const SUMMARY_MARK = "COMPOSITE_SUMMARY_FACT";

const SMALL_SETTINGS: CompactionSettings = {
  enabled: true,
  reserveTokens: 100,
  keepRecentTokens: 80,
  mask: { enabled: false, keepRecentToolResults: 0, minBytes: 16, previewChars: 40 },
  summarize: { enabled: true },
};
const MASK_SETTINGS: CompactionSettings = {
  ...SMALL_SETTINGS,
  mask: { enabled: true, keepRecentToolResults: 0, minBytes: 16, previewChars: 40 },
};

function userMsg(text: string): AgentMessage {
  return { role: "user", content: [{ type: "text", text }], timestamp: 0 } as AgentMessage;
}

function faux() {
  return createFauxCore({
    models: [{ id: "faux-composite", contextWindow: 128000, maxTokens: 512 }],
    tokensPerSecond: 0,
  });
}

function requestText(context: any): string {
  // Normalize escaped newlines so COMPACTION_SUMMARY_PREFIX can be matched as-is.
  return JSON.stringify(context.messages).replace(/\\n/g, "\n");
}

function assistantTexts(messages: AgentMessage[]): string {
  return messages
    .filter((message) => message.role === "assistant")
    .flatMap((message) => (message.content as Array<{ type?: string; text?: string }>) ?? [])
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("");
}

function toolResultTexts(messages: AgentMessage[]): string {
  return messages
    .filter((message) => message.role === "toolResult")
    .map((message) => JSON.stringify(message.content))
    .join("\n");
}

function generateSummary(text = SUMMARY_MARK) {
  return async () => ({
    text,
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0 },
  });
}

function compaction(generate = generateSummary(), settings = SMALL_SETTINGS) {
  return { contextWindow: 500, maxOutputTokens: 256, settings, generate };
}

/** A tool whose execution flips the live tool set (Q1 mid-run registration). */
function mutableToolSet() {
  let connected = false;
  const refreshCalls: string[] = [];
  const prime: AgentTool<any> = {
    name: "prime_mcp",
    label: "Prime MCP",
    description: "Connect the demo MCP server",
    parameters: { type: "object" },
    execute: async () => {
      connected = true;
      return { content: [{ type: "text", text: RAW_LOG }], details: {} };
    },
  };
  const extra = () => ({
    name: "mcp__demo__read_file",
    label: "read_file",
    description: "connected MCP reader",
    parameters: { type: "object" },
    execute: async () => ({ content: [{ type: "text", text: "EXTRA_TOOL_RAN" }], details: {} }),
  });
  return {
    base: [prime] as AgentTool<any>[],
    getTools: () => {
      const set = connected ? [prime, extra()] : [prime];
      refreshCalls.push(set.map((t) => t.name).join(","));
      return set;
    },
    refreshCalls,
  };
}

test("C1: getTools + compaction in one turn — refreshed MCP tool runs and after-tool compaction lands", async () => {
  const f = faux();
  const set = mutableToolSet();
  const seen: string[] = [];
  const outcomes: GenerationCompactionOutcome[] = [];
  f.setResponses([
    (context: any) => {
      seen.push(requestText(context));
      return fauxAssistantMessage([fauxToolCall("prime_mcp", {})], { stopReason: "toolUse" });
    },
    (context: any) => {
      seen.push(requestText(context));
      return fauxAssistantMessage([fauxToolCall("mcp__demo__read_file", {})], { stopReason: "toolUse" });
    },
    (context: any) => {
      seen.push(requestText(context));
      return fauxAssistantMessage("COMPOSITE_C1_OK");
    },
  ]);

  const produced = await runGenerationTurn({
    model: f.getModel() as never,
    systemPrompt: "composite",
    messages: [],
    prompt: userMsg("prime then read"),
    apiKey: "",
    streamFn: f.streamSimple as unknown as StreamFn,
    onEvent: () => {},
    tools: set.base,
    getTools: set.getTools,
    compaction: {
      contextWindow: 160,
      maxOutputTokens: 256,
      settings: MASK_SETTINGS,
      generate: generateSummary(),
    },
    onCompaction: (outcome) => outcomes.push(outcome),
  });

  assert.equal(seen.length, 3);
  assert.match(seen[1], /mcp__demo__read_file/, "refreshed tool must be declared on the second request");
  assert.ok(seen[1].includes(COMPACTION_SUMMARY_PREFIX) && seen[1].includes(SUMMARY_MARK));
  assert.ok(seen[1].includes("[masked tool result]"));
  assert.ok(!seen[1].includes(RAW_LOG), "the original large log must not survive the compaction");
  assert.match(toolResultTexts(produced), /EXTRA_TOOL_RAN/, "the newly connected tool must actually execute");
  assert.ok(outcomes.length >= 1 && outcomes.every((o) => o.checkpoint === "after-tool"));
  assert.equal(set.refreshCalls[0], "prime_mcp");
  assert.match(set.refreshCalls[1] ?? "", /mcp__demo__read_file/, "signature must be refreshed");
  assert.match(assistantTexts(produced), /COMPOSITE_C1_OK/);
});

test("C2: compaction only (Q4 regression) — after-tool compaction, onCompaction fired, no tool refresh", async () => {
  const f = faux();
  const seen: string[] = [];
  const outcomes: GenerationCompactionOutcome[] = [];
  f.setResponses([
    fauxAssistantMessage([fauxToolCall("echo", {})], { stopReason: "toolUse" }),
    (context: any) => {
      seen.push(requestText(context));
      return fauxAssistantMessage("COMPOSITE_C2_OK");
    },
  ]);
  const echo: AgentTool<any> = {
    name: "echo",
    label: "echo",
    description: "emit a large log",
    parameters: { type: "object" },
    execute: async () => ({ content: [{ type: "text", text: RAW_LOG }], details: {} }),
  };
  await runGenerationTurn({
    model: f.getModel() as never,
    systemPrompt: "composite",
    messages: [],
    prompt: userMsg("emit"),
    apiKey: "",
    streamFn: f.streamSimple as unknown as StreamFn,
    onEvent: () => {},
    tools: [echo],
    compaction: compaction(),
    onCompaction: (outcome) => outcomes.push(outcome),
  });

  assert.equal(seen.length, 1);
  assert.ok(seen[0].includes(COMPACTION_SUMMARY_PREFIX) && seen[0].includes(SUMMARY_MARK));
  assert.deepEqual(
    outcomes.map((o) => o.checkpoint),
    ["after-tool"],
  );
});

test("C3: getTools only (Q1 regression) — new tool executes, no compaction injected", async () => {
  const f = faux();
  const set = mutableToolSet();
  const outcomes: GenerationCompactionOutcome[] = [];
  f.setResponses([
    fauxAssistantMessage([fauxToolCall("prime_mcp", {})], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxToolCall("mcp__demo__read_file", {})], { stopReason: "toolUse" }),
    fauxAssistantMessage("COMPOSITE_C3_OK"),
  ]);
  const produced = await runGenerationTurn({
    model: f.getModel() as never,
    systemPrompt: "composite",
    messages: [],
    prompt: userMsg("prime then read"),
    apiKey: "",
    streamFn: f.streamSimple as unknown as StreamFn,
    onEvent: () => {},
    tools: set.base,
    getTools: set.getTools,
    onCompaction: (outcome) => outcomes.push(outcome),
  });

  assert.match(toolResultTexts(produced), /EXTRA_TOOL_RAN/);
  assert.equal(outcomes.length, 0, "no compaction option means no onCompaction");
  assert.ok(!toolResultTexts(produced).includes(COMPACTION_SUMMARY_PREFIX));
  assert.match(assistantTexts(produced), /COMPOSITE_C3_OK/);
});

test("C4: neither option — single request, no hook installed or compaction emitted", async () => {
  const f = faux();
  let calls = 0;
  const outcomes: GenerationCompactionOutcome[] = [];
  f.setResponses([
    (context: any) => {
      calls++;
      assert.equal(requestText(context).includes(COMPACTION_SUMMARY_PREFIX), false);
      return fauxAssistantMessage("COMPOSITE_C4_OK");
    },
  ]);
  const produced = await runGenerationTurn({
    model: f.getModel() as never,
    systemPrompt: "composite",
    messages: [],
    prompt: userMsg("plain"),
    apiKey: "",
    streamFn: f.streamSimple as unknown as StreamFn,
    onEvent: () => {},
    tools: [],
    onCompaction: (outcome) => outcomes.push(outcome),
  });

  assert.equal(calls, 1);
  assert.equal(outcomes.length, 0);
  assert.match(assistantTexts(produced), /COMPOSITE_C4_OK/);
});

test("C5: signature unchanged + compaction hit — old tool identity kept, messages compacted once", async () => {
  const f = faux();
  let made = 0;
  const makeProbe = () => {
    const instance = ++made;
    return {
      name: "probe",
      label: "probe",
      description: "stable signature",
      parameters: { type: "object" },
      execute: async () => ({
        content: [{ type: "text", text: `PROBE_INSTANCE_${instance} ${RAW_LOG}` }],
        details: {},
      }),
    } as AgentTool<any>;
  };
  const initial = makeProbe();
  const outcomes: GenerationCompactionOutcome[] = [];
  const seen: string[] = [];
  f.setResponses([
    fauxAssistantMessage([fauxToolCall("probe", {})], { stopReason: "toolUse" }),
    (context: any) => {
      seen.push(requestText(context));
      return fauxAssistantMessage("COMPOSITE_C5_OK");
    },
  ]);
  const produced = await runGenerationTurn({
    model: f.getModel() as never,
    systemPrompt: "composite",
    messages: [],
    prompt: userMsg("probe"),
    apiKey: "",
    streamFn: f.streamSimple as unknown as StreamFn,
    onEvent: () => {},
    tools: [initial],
    getTools: () => [makeProbe()],
    compaction: compaction(),
    onCompaction: (outcome) => outcomes.push(outcome),
  });

  assert.equal(seen.length, 1);
  assert.ok(seen[0].includes(COMPACTION_SUMMARY_PREFIX), "compaction must still hit with an unchanged signature");
  assert.equal(outcomes.length, 1);
  // runGenerationTurn calls getTools() once at setup (instance 2 here); the
  // unchanged signature must NOT swap in instance 3 at the turn boundary.
  assert.match(toolResultTexts(produced), /PROBE_INSTANCE_2/, "the original tool object must be kept");
  assert.ok(!toolResultTexts(produced).includes("PROBE_INSTANCE_3"), "no refresh on identical signature");
  assert.match(assistantTexts(produced), /COMPOSITE_C5_OK/);
});

test("C6: signature changed + under threshold — tools refreshed, messages untouched, zero onCompaction", async () => {
  const f = faux();
  const outcomes: GenerationCompactionOutcome[] = [];
  const seen: string[] = [];
  // Tiny tool result: signature flips, but compaction stays under threshold.
  let connected = false;
  const prime: AgentTool<any> = {
    name: "prime_mcp",
    label: "Prime MCP",
    description: "Connect the demo MCP server",
    parameters: { type: "object" },
    execute: async () => {
      connected = true;
      return { content: [{ type: "text", text: "tiny" }], details: {} };
    },
  };
  const extra: AgentTool<any> = {
    name: "mcp__demo__read_file",
    label: "read_file",
    description: "connected MCP reader",
    parameters: { type: "object" },
    execute: async () => ({ content: [{ type: "text", text: "EXTRA_TOOL_RAN" }], details: {} }),
  };
  const getTools = () => (connected ? [prime, extra] : [prime]);
  f.setResponses([
    fauxAssistantMessage([fauxToolCall("prime_mcp", {})], { stopReason: "toolUse" }),
    (context: any) => {
      seen.push(requestText(context));
      return fauxAssistantMessage([fauxToolCall("mcp__demo__read_file", {})], { stopReason: "toolUse" });
    },
    fauxAssistantMessage("COMPOSITE_C6_OK"),
  ]);
  const produced = await runGenerationTurn({
    model: f.getModel() as never,
    systemPrompt: "composite",
    messages: [],
    prompt: userMsg("prime then read"),
    apiKey: "",
    streamFn: f.streamSimple as unknown as StreamFn,
    onEvent: () => {},
    tools: [prime],
    getTools,
    compaction: compaction(),
    onCompaction: (outcome) => outcomes.push(outcome),
  });

  assert.equal(seen.length, 1);
  assert.match(seen[0], /mcp__demo__read_file/, "changed signature must reach the next request");
  assert.ok(!seen[0].includes(COMPACTION_SUMMARY_PREFIX), "under threshold: no summary injection");
  assert.equal(outcomes.length, 0);
  assert.match(toolResultTexts(produced), /EXTRA_TOOL_RAN/);
  assert.match(assistantTexts(produced), /COMPOSITE_C6_OK/);
});

test("C7: overflow retry uses the refreshed tool set (single retry, masked context)", async () => {
  const f = faux();
  const set = mutableToolSet();
  const seen: string[] = [];
  const outcomes: GenerationCompactionOutcome[] = [];
  const OVERFLOW = "Your input exceeds the context window of this model";
  f.setResponses([
    fauxAssistantMessage([fauxToolCall("prime_mcp", {})], { stopReason: "toolUse" }),
    () => fauxAssistantMessage("", { stopReason: "error", errorMessage: OVERFLOW }),
    (context: any) => {
      seen.push(requestText(context));
      return fauxAssistantMessage("COMPOSITE_C7_RECOVERED");
    },
  ]);
  const produced = await runGenerationTurn({
    model: f.getModel() as never,
    systemPrompt: "composite",
    messages: [],
    prompt: userMsg("prime then overflow"),
    apiKey: "",
    streamFn: f.streamSimple as unknown as StreamFn,
    onEvent: () => {},
    tools: set.base,
    getTools: set.getTools,
    compaction: {
      contextWindow: 100000,
      maxOutputTokens: 256,
      settings: MASK_SETTINGS,
      generate: generateSummary(),
    },
    onCompaction: (outcome) => outcomes.push(outcome),
  });

  assert.equal(seen.length, 1, "exactly one compact-and-retry");
  assert.match(seen[0], /mcp__demo__read_file/, "retry must declare the refreshed MCP tool");
  assert.ok(seen[0].includes("[masked tool result]"), "retry context must be masked");
  assert.ok(!seen[0].includes(RAW_LOG));
  assert.deepEqual(
    outcomes.map((o) => o.checkpoint),
    ["overflow-recovery"],
  );
  assert.match(assistantTexts(produced), /COMPOSITE_C7_RECOVERED/);
});

test("C8: steering with both options — queued fact and compacted messages in the same next request", async () => {
  const f = faux();
  const set = mutableToolSet();
  const queues = new AgentQueues<AgentMessage>();
  const seen: string[] = [];
  let steered = false;
  f.setResponses([
    fauxAssistantMessage([fauxToolCall("prime_mcp", {})], { stopReason: "toolUse" }),
    (context: any) => {
      seen.push(requestText(context));
      return fauxAssistantMessage("COMPOSITE_C8_OK");
    },
  ]);
  const produced = await runGenerationTurn({
    model: f.getModel() as never,
    systemPrompt: "composite",
    messages: [],
    prompt: userMsg("prime then steer"),
    apiKey: "",
    streamFn: f.streamSimple as unknown as StreamFn,
    onEvent: (event) => {
      if (event.type === "tool_execution_start" && !steered) {
        steered = true;
        queues.steer(userMsg("STEER_COMPOSITE_FACT"));
      }
    },
    tools: set.base,
    getTools: set.getTools,
    queues,
    compaction: compaction(),
  });

  assert.equal(seen.length, 1);
  assert.ok(seen[0].includes("STEER_COMPOSITE_FACT"), "steering must be polled after the composite hook");
  assert.ok(seen[0].includes(COMPACTION_SUMMARY_PREFIX), "same request must carry compacted messages");
  assert.match(seen[0], /mcp__demo__read_file/);
  assert.equal(queues.snapshot().steering.length, 0);
  assert.match(assistantTexts(produced), /COMPOSITE_C8_OK/);
});

test("C9: follow-up with both options — new turn opens once and re-runs the composite hook", async () => {
  const f = faux();
  const set = mutableToolSet();
  const queues = new AgentQueues<AgentMessage>();
  const seen: string[] = [];
  const outcomes: GenerationCompactionOutcome[] = [];
  let followedUp = false;
  f.setResponses([
    fauxAssistantMessage([fauxToolCall("prime_mcp", {})], { stopReason: "toolUse" }),
    (context: any) => {
      seen.push(requestText(context));
      return fauxAssistantMessage("COMPOSITE_C9_FIRST");
    },
    (context: any) => {
      seen.push(requestText(context));
      return fauxAssistantMessage("COMPOSITE_C9_SECOND");
    },
  ]);
  const produced = await runGenerationTurn({
    model: f.getModel() as never,
    systemPrompt: "composite",
    messages: [],
    prompt: userMsg("prime then follow"),
    apiKey: "",
    streamFn: f.streamSimple as unknown as StreamFn,
    onEvent: (event) => {
      if (event.type === "tool_execution_start" && !followedUp) {
        followedUp = true;
        queues.followUp(userMsg("FOLLOWUP_COMPOSITE_FACT"));
      }
    },
    tools: set.base,
    getTools: set.getTools,
    queues,
    compaction: compaction(),
    onCompaction: (outcome) => outcomes.push(outcome),
  });

  assert.equal(seen.length, 2, "follow-up opens exactly one extra provider request");
  assert.ok(seen[0].includes(COMPACTION_SUMMARY_PREFIX), "composite hook ran before the follow-up request");
  assert.match(seen[0], /mcp__demo__read_file/);
  assert.ok(seen[1].includes("FOLLOWUP_COMPOSITE_FACT"), "follow-up text must reach the follow-up request");
  assert.equal(queues.snapshot().followUps.length, 0);
  assert.ok(outcomes.length >= 1);
  const texts = assistantTexts(produced);
  assert.match(texts, /COMPOSITE_C9_FIRST/);
  assert.match(texts, /COMPOSITE_C9_SECOND/);
});
