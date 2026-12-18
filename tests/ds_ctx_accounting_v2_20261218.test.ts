/**
 * DS-CTX-ACCOUNTING-V2 regression fixture (2026-12-18).
 *
 * Realistic DeepSeek/OpenAI-compatible usage: prompt tokens include cache-hit
 * tokens, while an older Pi/provider aggregate can omit the cache buckets in
 * `totalTokens`. The supplier context total is prompt + completion; the
 * component sum (input + output + cacheRead + cacheWrite) must therefore win
 * when it is larger than `totalTokens`.
 *
 * Acceptance shape:
 *   - cache fixture undercounted by ~39k before the fix, matches supplier after;
 *   - reserve threshold `contextWindow - reserveTokens` actually flips;
 *   - no-cache legacy path is unchanged;
 *   - LintTestLoop budget accounting uses the same cache-inclusive total.
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  calculateContextTokens,
  estimateContextTokens,
  shouldCompact,
  type UsageLike,
} from "../src/compaction/shouldCompact.ts";
import type { CompactionSettings } from "../src/compaction/settings.ts";
import { DEFAULT_COMPACTION_SETTINGS } from "../src/compaction/settings.ts";
import { LintTestLoop } from "../src/agent/loop.ts";
import type { WaveAgent } from "../src/agent/agent.ts";
import { Budget } from "../src/execution/budget.ts";
import type { LintTestRunner } from "../src/tools/lintTest.ts";

const CACHE_READ = 39_000;
const SUPPLIER_TOTAL = 993_616;
const MISSING_CACHE_TOTAL = SUPPLIER_TOTAL - CACHE_READ; // 954_616
const DEEPSEEK_USAGE: UsageLike = {
  // Legacy Pi aggregate omitted cacheRead; component sum restores supplier total.
  totalTokens: MISSING_CACHE_TOTAL,
  input: 950_000,
  output: 4_616,
  cacheRead: CACHE_READ,
  cacheWrite: 0,
};

const deepseekSettings: CompactionSettings = {
  ...DEFAULT_COMPACTION_SETTINGS,
  // DeepSeek V4 Flash: contextWindow 1_000_000, default reserve 16_384.
  reserveTokens: 16_384,
};

function fakeLoopAgent(usage: Record<string, unknown>): WaveAgent {
  let listener: ((event: unknown) => void) | undefined;
  return {
    subscribe(fn: (event: unknown) => void) {
      listener = fn;
      return () => {
        listener = undefined;
      };
    },
    async prompt() {
      listener?.({
        type: "message_end",
        message: { role: "assistant", usage, timestamp: Date.now() },
      });
    },
    abort() {},
  } as unknown as WaveAgent;
}

test("FAIL_TO_PASS: 39k cache fixture matches supplier total and flips reserve threshold", () => {
  const threshold = 1_000_000 - deepseekSettings.reserveTokens; // 983_616
  const supplierCompatible = calculateContextTokens(DEEPSEEK_USAGE);
  assert.equal(supplierCompatible, SUPPLIER_TOTAL);
  assert.equal(SUPPLIER_TOTAL - MISSING_CACHE_TOTAL, CACHE_READ);

  const anchored = estimateContextTokens([
    { role: "user", content: "hello" },
    { role: "assistant", content: "world", usage: DEEPSEEK_USAGE },
  ]);
  assert.equal(anchored.usageTokens, SUPPLIER_TOTAL);
  assert.equal(anchored.tokens, SUPPLIER_TOTAL);

  // Legacy total alone sits below threshold (compaction would be one step late).
  assert.equal(shouldCompact(MISSING_CACHE_TOTAL, 1_000_000, deepseekSettings), false);
  assert.equal(supplierCompatible > threshold, true);
  assert.equal(shouldCompact(supplierCompatible, 1_000_000, deepseekSettings), true);
});

test("FAIL_TO_PASS: LintTestLoop budget records cache-inclusive total (no ~39k undercount)", async () => {
  const budget = new Budget({ maxTokens: 100_000 });
  const loop = new LintTestLoop({
    agent: fakeLoopAgent(DEEPSEEK_USAGE),
    runner: {} as LintTestRunner,
    budget,
    bypassLintTestGate: true,
  });
  const result = await loop.run("account one DeepSeek turn");
  assert.equal(result.status, "bypassed");
  assert.equal(budget.snapshot().usage.tokens, SUPPLIER_TOTAL);
});

test("PASS_TO_PASS: no-cache legacy accounting path unchanged", async () => {
  const noCache: UsageLike = { totalTokens: 420, input: 300, output: 120 };
  assert.equal(calculateContextTokens(noCache), 420);
  assert.equal(calculateContextTokens({ input: 300, output: 120 }), 420);
  assert.equal(
    calculateContextTokens({ totalTokens: 420, input: 300, output: 120, cacheRead: 0, cacheWrite: 0 }),
    420,
  );
  assert.equal(shouldCompact(420, 1_000_000, deepseekSettings), false);

  const budget = new Budget({ maxTokens: 100_000 });
  const loop = new LintTestLoop({
    agent: fakeLoopAgent(noCache),
    runner: {} as LintTestRunner,
    budget,
    bypassLintTestGate: true,
  });
  const result = await loop.run("account no-cache turn");
  assert.equal(result.status, "bypassed");
  assert.equal(budget.snapshot().usage.tokens, 420);
});
