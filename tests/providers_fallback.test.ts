import test from "node:test";
import assert from "node:assert/strict";

import { createFauxCore, fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";

import {
  classifyAssistantFailure,
  createFallbackStreamFn,
  type FallbackAttempt,
} from "../src/providers/fallback.ts";
import { UsageLedger, attemptUsageId } from "../src/providers/metering.ts";
import { WaveAgent } from "../src/agent/agent.ts";

function fauxModel(core: any, id: string) {
  return core.models.find((m: any) => m.id === id) ?? core.getModel();
}

function candidate(provider: string, id: string, core: any) {
  return {
    provider,
    id,
    model: fauxModel(core, id),
    streamSimple: core.streamSimple as any,
  };
}

test("Pi 1.6.1 taxonomy: 525/gateway/ratelimit retryable, overflow not retried, quota fatal", () => {
  const c = (errorMessage: string) => classifyAssistantFailure({ stopReason: "error", errorMessage });
  assert.equal(c("HTTP 520 from gateway"), "retryable");
  assert.equal(c("upstream returned 524"), "retryable");
  assert.equal(c("error 525 SSL handshake failed"), "retryable");
  assert.equal(c("The provider is temporarily unavailable. Retry shortly."), "retryable");
  assert.equal(c("The service is temporarily unavailable"), "retryable");
  assert.equal(c("429 rate limit exceeded"), "retryable");
  assert.equal(c("Your input exceeds the context window of this model"), "overflow");
  assert.equal(c("prompt is too long: 213462 tokens > 200000 maximum"), "overflow");
  assert.equal(c("insufficient_quota"), "fatal");
  assert.equal(c("invalid api key"), "fatal");
  assert.equal(classifyAssistantFailure({ stopReason: "aborted" }), "aborted");
  assert.equal(classifyAssistantFailure({ stopReason: "stop" }), "none");
});

test("primary provider fails with 500, fallback completes the turn with 2 metered attempts", async () => {
  const primary = createFauxCore({
    models: [{ id: "primary-1", name: "Primary", contextWindow: 128000, maxTokens: 4096 }],
  });
  primary.setResponses([
    fauxAssistantMessage("", { stopReason: "error", errorMessage: "upstream 500 internal server error" }),
  ]);
  const backup = createFauxCore({
    models: [{ id: "backup-1", name: "Backup", contextWindow: 128000, maxTokens: 4096 }],
  });
  backup.setResponses([fauxAssistantMessage("recovered by backup")]);

  const ledger = new UsageLedger();
  const turnId = "turn-42";
  const attempts: FallbackAttempt[] = [];
  const priceCost = (usage: { input: number; output: number }) => (usage.input + usage.output) * 1e-6;

  const streamFn = createFallbackStreamFn({
    candidates: [candidate("primary", "primary-1", primary), candidate("backup", "backup-1", backup)],
    onAttempt: (attempt) => {
      attempts.push(attempt);
      if (attempt.message) {
        ledger.recordPi({
          usageId: attemptUsageId(turnId, attempt.attempt),
          kind: "turn",
          turnId,
          provider: attempt.provider,
          model: attempt.id,
          attempt: attempt.attempt,
          piUsage: attempt.message.usage,
          priceCost,
          at: attempt.attempt,
        });
      }
    },
  });

  const agent = new WaveAgent({
    model: fauxModel(primary, "primary-1"),
    streamFn: streamFn as any,
    systemPrompt: "you are a test agent",
    sessionId: "sess-1",
  });
  await agent.prompt("hello");

  const last = agent.messages[agent.messages.length - 1] as any;
  assert.equal(last.role, "assistant");
  assert.equal(last.stopReason, "stop");
  assert.ok(JSON.stringify(last.content).includes("recovered by backup"));

  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].provider, "primary");
  assert.equal(attempts[0].failure, "retryable");
  assert.equal(attempts[0].ok, false);
  assert.equal(attempts[1].provider, "backup");
  assert.equal(attempts[1].failure, "none");
  assert.equal(attempts[1].ok, true);

  const turn = ledger.turn(turnId);
  assert.ok(turn);
  assert.equal(turn.attempts.length, 2);
  assert.ok(turn.cost > 0, "fallback attempt must be priced via the catalog hook");
  assert.ok(turn.total.output > 0);
});

test("context overflow does NOT fall back (that is compaction's job)", async () => {
  const primary = createFauxCore({
    models: [{ id: "primary-1", name: "Primary", contextWindow: 128000, maxTokens: 4096 }],
  });
  primary.setResponses([
    fauxAssistantMessage("", {
      stopReason: "error",
      errorMessage: "Your input exceeds the context window of this model",
    }),
  ]);
  const backup = createFauxCore({
    models: [{ id: "backup-1", name: "Backup", contextWindow: 128000, maxTokens: 4096 }],
  });
  backup.setResponses([fauxAssistantMessage("should not be reached")]);

  const seen: FallbackAttempt[] = [];
  const streamFn = createFallbackStreamFn({
    candidates: [candidate("primary", "primary-1", primary), candidate("backup", "backup-1", backup)],
    onAttempt: (attempt) => seen.push(attempt),
  });

  const stream: any = await (streamFn as any)(fauxModel(primary, "primary-1"), { messages: [] }, {});
  const result = await stream.result();

  assert.equal(result.stopReason, "error");
  assert.ok(result.errorMessage.includes("exceeds the context window"));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].failure, "overflow");
  assert.equal(backup.state.callCount, 0, "backup must not be called on overflow");
});

test("fatal errors stop the chain immediately", async () => {
  const primary = createFauxCore({
    models: [{ id: "primary-1", name: "Primary", contextWindow: 128000, maxTokens: 4096 }],
  });
  primary.setResponses([
    fauxAssistantMessage("", { stopReason: "error", errorMessage: "insufficient_quota" }),
  ]);
  const backup = createFauxCore({
    models: [{ id: "backup-1", name: "Backup", contextWindow: 128000, maxTokens: 4096 }],
  });
  backup.setResponses([fauxAssistantMessage("nope")]);

  const seen: FallbackAttempt[] = [];
  const streamFn = createFallbackStreamFn({
    candidates: [candidate("primary", "primary-1", primary), candidate("backup", "backup-1", backup)],
    onAttempt: (attempt) => seen.push(attempt),
  });
  const stream: any = await (streamFn as any)(fauxModel(primary, "primary-1"), { messages: [] }, {});
  const result = await stream.result();
  assert.equal(result.stopReason, "error");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].failure, "fatal");
  assert.equal(backup.state.callCount, 0);
});
test("Pi 1.8.0 taxonomy: 1.7/1.8 新增临时失败与压缩判定（P1-1 修复面）", () => {
  const c = (errorMessage: string) => classifyAssistantFailure({ stopReason: "error", errorMessage });

  // 1.8-F6：Google MALFORMED_RESPONSE / Bedrock 节流 / 网关上游 SSE 断流
  // / 裸 Node socket 码 —— 1.6.1 判 fatal（直接抛给用户），1.8.0 判 retryable。
  assert.equal(c("provider stopped with: malformed_response"), "retryable");
  assert.equal(c("Throttling error: Too many tokens, please wait before trying again."), "retryable");
  assert.equal(c("upstream_error: upstream SSE stream failed"), "retryable");
  assert.equal(c("Connection closed."), "retryable");
  assert.equal(c("read ECONNRESET"), "retryable");
  assert.equal(c("write EPIPE"), "retryable");
  assert.equal(c("connect ETIMEDOUT 1.2.3.4:443"), "retryable");

  // 1.8-F6：OpenCode Go 请求体超限属于压缩（overflow），不是重试。
  assert.equal(
    c("400: upstream request failed: [invalid_request_error] decoded body exceeds 50331648 bytes in request"),
    "overflow",
  );

  // 升级不得放宽既有不变式：配额耗尽仍 fatal，上下文超限仍 overflow。
  assert.equal(c("insufficient_quota"), "fatal");
  assert.equal(c("prompt is too long: 213462 tokens > 200000 maximum"), "overflow");
});

test("OpenCode Go 请求体超限：不再消耗下一候选重试，交回压缩路径", async () => {
  const primary = createFauxCore({
    models: [{ id: "primary-1", name: "Primary", contextWindow: 128000, maxTokens: 4096 }],
  });
  primary.setResponses([
    fauxAssistantMessage("", {
      stopReason: "error",
      errorMessage:
        "400: upstream request failed: [invalid_request_error] decoded body exceeds 50331648 bytes in request",
    }),
  ]);
  const backup = createFauxCore({
    models: [{ id: "backup-1", name: "Backup", contextWindow: 128000, maxTokens: 4096 }],
  });
  backup.setResponses([fauxAssistantMessage("should not be reached")]);

  const seen: FallbackAttempt[] = [];
  const streamFn = createFallbackStreamFn({
    candidates: [candidate("primary", "primary-1", primary), candidate("backup", "backup-1", backup)],
    onAttempt: (attempt) => seen.push(attempt),
  });
  const stream: any = await (streamFn as any)(fauxModel(primary, "primary-1"), { messages: [] }, {});
  const result = await stream.result();

  assert.equal(result.stopReason, "error");
  assert.equal(seen.length, 1, "overflow must not walk the candidate chain");
  assert.equal(seen[0].failure, "overflow");
  assert.equal(backup.state.callCount, 0);
});
