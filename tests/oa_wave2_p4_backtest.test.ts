/**
 * OA-Wave2-P4 backtest: per-task budget + lint/test tools + fix loop.
 *
 * Run (Node 22, no tsx needed):
 *   bash tests/run_oa_wave2_p4_backtest.sh
 *
 * Uses the real `WaveAgent` (pi-agent-core 1.6.1) with the faux provider and a
 * fake `ExecutionBackend`, so the loop, budget, tools, truncation and masking
 * hand-off are all exercised on the real modules — not mocked away.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";

import { WaveAgent } from "../src/agent/agent.ts";
import { LintTestLoop } from "../src/agent/loop.ts";
import {
  Budget,
  BudgetExhaustedError,
  DEFAULT_BUDGET_LIMITS,
  UNLIMITED_BUDGET_LIMITS,
} from "../src/execution/budget.ts";
import {
  DEFAULT_OUTPUT_CAP_BYTES,
  ELISION_MARKER,
  LintTestRunner,
  buildScopedCommand,
  capOutput,
  createLintTestTools,
} from "../src/tools/lintTest.ts";
import { utf8Bytes } from "../src/compaction/mask.ts";
import type {
  ExecutionBackend,
  ExecutionBackendKind,
  RunOptions,
  RunResult,
} from "../src/contracts/execution-backend.ts";
import type { Tool } from "../src/contracts/tool.ts";

// ---------------------------------------------------------------------------
// Fake execution backend: a tiny in-memory project whose linter/tests fail
// while "BAD_TOKEN" is present. It deliberately ignores maxOutputBytes so the
// 10MB case proves *our* layer truncates (not the backend's).
// ---------------------------------------------------------------------------

const BROKEN_SOURCE = "export const value = 1 + BAD_TOKEN;\n";
const GOOD_SOURCE = "export const value = 2;\n";

class FakeBackend implements ExecutionBackend {
  readonly id = "fake-1";
  readonly kind: ExecutionBackendKind = "codemode";
  ready = true;
  readonly files = new Map<string, string>();
  readonly commands: string[] = [];
  hugeOutputBytes = 0;

  constructor(files: Record<string, string> = { "src/app.ts": BROKEN_SOURCE }) {
    for (const [path, content] of Object.entries(files)) this.files.set(path, content);
  }

  get broken(): boolean {
    for (const content of this.files.values()) if (content.includes("BAD_TOKEN")) return true;
    return false;
  }

  async run(command: string, _opts?: RunOptions): Promise<RunResult> {
    this.commands.push(command);
    let exitCode = 0;
    let stdout = "";
    let stderr = "";

    if (this.hugeOutputBytes > 0) {
      stdout = "LOG ".repeat(Math.ceil(this.hugeOutputBytes / 4)).slice(0, this.hugeOutputBytes);
      exitCode = 1;
    } else if (/\btest\b/.test(command)) {
      if (this.broken) {
        exitCode = 1;
        stdout = "✖ 1 failing test: value must not use BAD_TOKEN";
      } else {
        stdout = "✓ 1 passing test";
      }
    } else if (/lint/.test(command)) {
      if (this.broken) {
        exitCode = 1;
        stderr = "src/app.ts:1:1 error no-bad-token: avoid BAD_TOKEN";
      }
    }

    return {
      exitCode,
      stdout,
      stderr,
      truncated: { stdout: false, stderr: false, stdoutDroppedBytes: 0, stderrDroppedBytes: 0 },
      timedOut: false,
      cancelled: false,
      durationMs: 1,
    };
  }

  testRunCount(): number {
    return this.commands.filter((command) => /\btest\b/.test(command)).length;
  }
}

function applyFixTool(backend: FakeBackend): Tool {
  return {
    name: "apply_fix",
    label: "应用修复",
    description: "Rewrite src/app.ts with either a fixed or still-broken body.",
    paramsSchema: {
      type: "object",
      properties: { good: { type: "boolean" } },
      required: ["good"],
      additionalProperties: false,
    },
    async execute(_id, params) {
      const good = params.good === true;
      backend.files.set("src/app.ts", good ? GOOD_SOURCE : BROKEN_SOURCE);
      return { content: [{ type: "text", text: good ? "fixed" : "unchanged" }], details: { good } };
    },
  };
}

function makeAgent(faux: ReturnType<typeof createFauxCore>, tools: Tool[]): WaveAgent {
  return new WaveAgent({
    model: faux.getModel() as never,
    streamFn: faux.streamSimple as never,
    tools,
  });
}

function newFaux(): ReturnType<typeof createFauxCore> {
  const faux = createFauxCore({
    models: [{ id: "faux-1", contextWindow: 128000, maxTokens: 512 }],
    tokensPerSecond: 0,
  });
  return faux;
}

function makeRunner(backend: FakeBackend, budget?: Budget): LintTestRunner {
  return new LintTestRunner({
    backend,
    lintCmd: "npm run lint",
    testCmd: "npm run test",
    budget,
  });
}

function messageText(message: { content?: unknown }): string {
  const content = message.content as unknown;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => (block && typeof block === "object" && "text" in block ? String((block as { text: unknown }).text) : ""))
      .join("");
  }
  return "";
}

// ===========================================================================
// A. Budget semantics
// ===========================================================================

test("B1 defaults snapshot reports remaining and is not exhausted", () => {
  const budget = new Budget();
  budget.start(1000);
  const snapshot = budget.snapshot(1500);
  assert.equal(snapshot.exhausted, false);
  assert.equal(snapshot.usage.wallClockMs, 500);
  assert.equal(snapshot.remaining.testRuns, DEFAULT_BUDGET_LIMITS.maxTestRunsPerTask);
  assert.equal(snapshot.limits.maxToolCalls, DEFAULT_BUDGET_LIMITS.maxToolCalls);
});

test("B2 test runs are reserved before execution and denied at the limit", () => {
  const budget = new Budget({ maxTestRunsPerTask: 1 });
  const first = budget.tryConsumeTestRun();
  assert.equal(first.ok, true);
  assert.equal(first.used, 1);
  const second = budget.tryConsumeTestRun();
  assert.equal(second.ok, false);
  assert.equal(second.used, 1, "denied reservation must not advance usage");
  assert.equal(budget.canRunTest(), false);
  assert.deepEqual(budget.check(), { ok: false, exhaustedOn: "testRuns" });
});

test("B3 token overrun is recorded (not denied) and trips overrun", () => {
  const budget = new Budget({ maxTokens: 10 });
  const result = budget.recordTokens(11);
  assert.equal(result.ok, false);
  assert.equal(budget.overrun(), "tokens");
  assert.equal(budget.check().exhaustedOn, "tokens");
  assert.equal(budget.snapshot().exhausted, true);
});

test("B4 wall-clock uses the injected clock and exhausts/overruns", () => {
  let now = 0;
  const budget = new Budget({ maxWallClockMs: 1000 }, { now: () => now });
  budget.start();
  now = 999;
  assert.equal(budget.check().ok, true);
  now = 1001;
  assert.equal(budget.check().exhaustedOn, "wallClockMs");
  now = 1500;
  assert.equal(budget.overrun(), "wallClockMs");
});

test("B5 extend() resumes an exhausted budget; unlimited disables a dimension", () => {
  const budget = new Budget({ maxTestRunsPerTask: 1 });
  budget.tryConsumeTestRun();
  assert.equal(budget.check().ok, false);
  budget.extend({ maxTestRunsPerTask: 3 });
  assert.equal(budget.check().ok, true);
  assert.equal(budget.remainingFor("testRuns"), 2);

  const unlimited = new Budget(UNLIMITED_BUDGET_LIMITS);
  for (let i = 0; i < 5; i++) assert.equal(unlimited.tryConsumeTestRun().ok, true);
  assert.equal(unlimited.remainingFor("testRuns"), Number.POSITIVE_INFINITY);

  const zero = new Budget({ maxTestRunsPerTask: 0 });
  assert.equal(zero.tryConsumeTestRun().ok, false);
});

// ===========================================================================
// B. Output truncation + elision (10MB)
// ===========================================================================

test("C1 capOutput keeps head+tail, elides the middle, stays under the cap", () => {
  const big = "a".repeat(1024 * 1024);
  const capped = capOutput(big, 4096);
  assert.equal(capped.elided, true);
  assert.equal(capped.originalBytes, 1024 * 1024);
  assert.ok(capped.returnedBytes <= 4096, `returned ${capped.returnedBytes} > cap`);
  assert.ok(capped.elidedBytes > 1024 * 1024 - 4096);
  assert.ok(capped.text.includes(ELISION_MARKER));
  assert.match(capped.digest ?? "", /^[0-9a-f]{8}$/);
});

test("C2 runner truncates a 10MB test log to the cap with an elision marker", async () => {
  const backend = new FakeBackend();
  backend.hugeOutputBytes = 10 * 1024 * 1024;
  const runner = makeRunner(backend, new Budget({ maxTestRunsPerTask: 5 }));

  const summary = await runner.runTests();
  assert.equal(summary.elided, true);
  assert.equal(summary.bytes.stdout, 10 * 1024 * 1024);
  assert.ok(summary.bytes.elidedStdout > 9 * 1024 * 1024);
  assert.ok(summary.stdout.includes(ELISION_MARKER));
  assert.ok(utf8Bytes(summary.stdout) <= DEFAULT_OUTPUT_CAP_BYTES, "capped stdout must fit the cap");
  assert.equal(summary.exitCode, 1);
  assert.equal(summary.ok, false);
});

test("C3 run_tests through the real agent loop leaves a small elided observation in the transcript", async () => {
  const backend = new FakeBackend();
  backend.hugeOutputBytes = 10 * 1024 * 1024;
  const budget = new Budget({ maxTestRunsPerTask: 5 });
  const runner = makeRunner(backend, budget);
  const faux = newFaux();
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("run_tests", { pattern: "app" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("done"),
  ]);
  const agent = makeAgent(faux, createLintTestTools(runner));
  const loop = new LintTestLoop({ agent, runner, budget, bypassLintTestGate: true });

  const result = await loop.run("run the tests");
  assert.equal(result.status, "bypassed");
  assert.equal(budget.snapshot().usage.testRuns, 1);

  const observation = agent.messages.find((message) => message.role === "toolResult");
  assert.ok(observation, "a tool result entered the transcript");
  const text = messageText(observation as { content?: unknown });
  assert.ok(text.includes(ELISION_MARKER), "transcript observation carries the elision marker");
  assert.ok(utf8Bytes(text) < 64 * 1024, "10MB log must not reach the transcript verbatim");
});

// ===========================================================================
// C. Tools
// ===========================================================================

test("D1 tools declare scoped schema and build file/pattern scoped commands", async () => {
  const backend = new FakeBackend({ "src/app.ts": GOOD_SOURCE });
  const runner = makeRunner(backend);
  const tools = createLintTestTools(runner);
  assert.deepEqual(
    tools.map((tool) => tool.name).sort(),
    ["run_lint", "run_tests"],
  );
  assert.equal(buildScopedCommand("npm run lint", { files: ["src/a.ts", "src/b.ts"] }), "npm run lint src/a.ts src/b.ts");
  assert.equal(buildScopedCommand("npm run test", { pattern: "value works" }), "npm run test 'value works'");

  const lint = await tools[0].execute("c1", { files: ["src/app.ts"] });
  assert.equal(lint.isError, undefined);
  assert.equal(lint.details?.ok, true);
  assert.match(lint.content[0].text, /lint PASS/);
  assert.equal(backend.commands.at(-1), "npm run lint src/app.ts");
});

test("D2 run_tests returns EBUDGET (isError) when the test-run budget is spent", async () => {
  const backend = new FakeBackend({ "src/app.ts": GOOD_SOURCE });
  const runner = makeRunner(backend, new Budget({ maxTestRunsPerTask: 0 }));
  const [, runTests] = createLintTestTools(runner);
  const result = await runTests.execute("c1", {});
  assert.equal(result.isError, true);
  assert.equal(result.details?.code, "EBUDGET");
  assert.match(result.content[0].text, /EBUDGET/);
  assert.equal(backend.testRunCount(), 0, "no test executed once budget is spent");
});

// ===========================================================================
// D. Fix loop acceptance
// ===========================================================================

test("E1 known lint error: loop fixes it, tests go green, stays within budget", async () => {
  const backend = new FakeBackend();
  const budget = new Budget({ maxToolCalls: 20, maxTestRunsPerTask: 5, maxTokens: 1_000_000 });
  const runner = makeRunner(backend, budget);
  const faux = newFaux();
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("apply_fix", { good: true })], { stopReason: "toolUse" }),
    fauxAssistantMessage("fixed the lint error"),
  ]);
  const agent = makeAgent(faux, [applyFixTool(backend)]);
  const loop = new LintTestLoop({ agent, runner, budget, maxRounds: 4 });

  const result = await loop.run("Fix the lint error in src/app.ts and make the test pass.");
  assert.equal(result.status, "green");
  assert.equal(result.rounds, 1);
  assert.equal(backend.broken, false);
  assert.equal(result.budget.exhausted, false);
  assert.equal(budget.snapshot().usage.testRuns, 1);
  assert.ok(result.gate?.ok);
  assert.ok(backend.testRunCount() >= 1);
});

test("E2 test-run budget of 1: runs one test then stops at 'budget exhausted, resume?'", async () => {
  const backend = new FakeBackend(); // stays broken: the agent makes no fix
  const budget = new Budget({ maxTestRunsPerTask: 1 });
  const runner = makeRunner(backend, budget);
  const faux = newFaux();
  faux.setResponses([fauxAssistantMessage("I could not fix it yet")]);
  const agent = makeAgent(faux, []);
  const loop = new LintTestLoop({ agent, runner, budget, maxRounds: 10 });

  const result = await loop.run("Fix the failing test.");
  assert.equal(result.status, "budget-exhausted");
  assert.equal(result.message, "budget exhausted, resume?");
  assert.equal(result.budget.exhaustedOn, "testRuns");
  assert.equal(result.rounds, 1, "no second round after the budget is spent");
  assert.equal(backend.testRunCount(), 1, "exactly one test run executed");
});

test("E3 generous budget but no progress: hard maxRounds ceiling stops the loop", async () => {
  const backend = new FakeBackend(); // never fixed
  const budget = new Budget({ maxTestRunsPerTask: 50, maxToolCalls: 500, maxTokens: 10_000_000 });
  const runner = makeRunner(backend, budget);
  const faux = newFaux();
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("apply_fix", { good: false })], { stopReason: "toolUse" }),
    fauxAssistantMessage("still broken"),
    fauxAssistantMessage([fauxToolCall("apply_fix", { good: false })], { stopReason: "toolUse" }),
    fauxAssistantMessage("still broken"),
    fauxAssistantMessage([fauxToolCall("apply_fix", { good: false })], { stopReason: "toolUse" }),
    fauxAssistantMessage("still broken"),
  ]);
  const agent = makeAgent(faux, [applyFixTool(backend)]);
  const loop = new LintTestLoop({ agent, runner, budget, maxRounds: 3 });

  const result = await loop.run("Fix it.");
  assert.equal(result.status, "max-rounds");
  assert.equal(result.rounds, 3);
  assert.equal(backend.testRunCount(), 3);
  assert.equal(result.budget.exhausted, false);
});

test("E4 bypass flag skips the gate entirely (rollback path)", async () => {
  const backend = new FakeBackend(); // broken, but we never check
  const budget = new Budget();
  const runner = makeRunner(backend, budget);
  const faux = newFaux();
  faux.setResponses([fauxAssistantMessage("no-op")]);
  const agent = makeAgent(faux, []);
  const loop = new LintTestLoop({ agent, runner, budget, bypassLintTestGate: true });

  const result = await loop.run("anything");
  assert.equal(result.status, "bypassed");
  assert.equal(result.rounds, 1);
  assert.equal(backend.commands.length, 0, "no lint/test executed when bypassed");
  assert.equal(budget.snapshot().usage.testRuns, 0);
});

test("E5 BudgetExhaustedError is the typed error the runner raises past the limit", async () => {
  const backend = new FakeBackend();
  const runner = makeRunner(backend, new Budget({ maxTestRunsPerTask: 1 }));
  await runner.runTests();
  await assert.rejects(() => runner.runTests(), (error: unknown) => {
    assert.ok(error instanceof BudgetExhaustedError);
    assert.equal((error as BudgetExhaustedError).code, "EBUDGET");
    return true;
  });
});