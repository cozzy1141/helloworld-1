import test from "node:test";
import assert from "node:assert/strict";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { AgentTool, StreamFn } from "@earendil-works/pi-agent-core";

import { WaveAgent } from "../src/agent/agent.ts";
import { AgentQueues } from "../src/agent/queues.ts";

function makeAgent(
  responses: any[],
  tools: AgentTool<any>[] = [],
  options: { tokensPerSecond?: number } = {},
): WaveAgent {
  const faux = createFauxCore({
    models: [{ id: "faux-1", contextWindow: 128000, maxTokens: 512 }],
    tokensPerSecond: options.tokensPerSecond ?? 0,
  });
  faux.setResponses(responses);
  return new WaveAgent({
    model: faux.getModel() as any,
    streamFn: faux.streamSimple as unknown as StreamFn,
    tools,
  });
}

function gateTool(started: () => void, release: Promise<void>): AgentTool<any> {
  return {
    name: "gate",
    label: "Gate",
    description: "wait for release",
    parameters: { type: "object", properties: {} },
    execute: async () => {
      started();
      await release;
      return { content: [{ type: "text", text: "released" }], details: {} };
    },
  };
}

test("steering queued during tool execution is injected before the next assistant turn", async () => {
  let started!: () => void;
  const toolStarted = new Promise<void>((resolve) => (started = resolve));
  let release!: () => void;
  const releasePromise = new Promise<void>((resolve) => (release = resolve));

  const agent = makeAgent(
    [fauxAssistantMessage([fauxToolCall("gate", {})], { stopReason: "toolUse" }), fauxAssistantMessage("done")],
    [gateTool(started, releasePromise)],
  );
  const events: any[] = [];
  agent.subscribe((event) => {
    events.push(event);
  });

  const running = agent.prompt("start");
  await toolStarted;
  agent.steer("STEER_NOW");
  release();
  await running;

  const steeringEvent = events.find((event) => event.type === "steering");
  assert.ok(steeringEvent, "steering event must be emitted");
  assert.equal(steeringEvent.queue, "steering");

  const roles = agent.messages.map((message) => message.role);
  assert.deepEqual(roles, ["user", "assistant", "toolResult", "user", "assistant"]);
  const steerIndex = agent.messages.findIndex(
    (message) => message.role === "user" && JSON.stringify(message.content).includes("STEER_NOW"),
  );
  const toolResultIndex = roles.indexOf("toolResult");
  const finalAssistantIndex = roles.lastIndexOf("assistant");
  assert.ok(steerIndex > toolResultIndex, "steering must come after the tool result");
  assert.ok(steerIndex < finalAssistantIndex, "steering must come before the next assistant reply");

  // The tool-call assistant message must be untouched: steering is a user turn,
  // never spliced into tool calls.
  const callMessage = agent.messages[1] as any;
  assert.equal(callMessage.content.filter((block: any) => block.type === "toolCall").length, 1);
  assert.equal(callMessage.content.some((block: any) => block.type === "text" && block.text.includes("STEER_NOW")), false);
});

test("abort returns idle in under two seconds", async () => {
  const agent = makeAgent(
    [fauxAssistantMessage("x".repeat(2000))],
    [],
    { tokensPerSecond: 100 },
  );
  const firstUpdate = new Promise<void>((resolve) => {
    const unsubscribe = agent.subscribe((event) => {
      if (event.type === "message_update") {
        unsubscribe();
        resolve();
      }
    });
  });

  const running = agent.prompt("start");
  await firstUpdate;
  const begun = Date.now();
  agent.abort();
  await Promise.race([
    agent.waitForIdle(),
    new Promise((_, reject) => setTimeout(() => reject(new Error("abort exceeded 2s")), 2000)),
  ]);
  await running;
  const elapsed = Date.now() - begun;

  assert.ok(elapsed < 2000, `abort took ${elapsed}ms`);
  assert.equal(agent.isStreaming, false);
  assert.equal(agent.queues.isRunning, false);
});

test("two queued follow-ups run in order after the agent would stop", async () => {
  const agent = makeAgent([
    fauxAssistantMessage("r0"),
    fauxAssistantMessage("r1"),
    fauxAssistantMessage("r2"),
  ]);
  const events: any[] = [];
  agent.subscribe((event) => {
    events.push(event);
  });

  agent.followUp("follow-one");
  agent.followUp("follow-two");
  await agent.prompt("start");

  const userTexts = agent.messages
    .filter((message) => message.role === "user")
    .map((message) => JSON.stringify(message.content));
  assert.equal(userTexts.length, 3);
  assert.match(userTexts[0], /start/);
  assert.match(userTexts[1], /follow-one/);
  assert.match(userTexts[2], /follow-two/);

  const followEvents = events.filter((event) => event.type === "follow-up");
  assert.equal(followEvents.length, 2);
  assert.match(JSON.stringify(followEvents[0].message), /follow-one/);
  assert.match(JSON.stringify(followEvents[1].message), /follow-two/);
  assert.equal(agent.queues.list().length, 0);
});

test("queue modes default to one-at-a-time and support all", () => {
  const queues = new AgentQueues<string>({ idFactory: (() => {
    let n = 0;
    return () => `id-${n++}`;
  })() });
  queues.steer("a");
  queues.steer("b");
  assert.deepEqual(queues.drainSteering(), ["a"]);
  assert.deepEqual(queues.drainSteering(), ["b"]);

  queues.steeringMode = "all";
  queues.steer("c");
  queues.steer("d");
  assert.deepEqual(queues.drainSteering(), ["c", "d"]);
  assert.equal(queues.list().length, 0);
});