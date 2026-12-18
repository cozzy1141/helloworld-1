import test from "node:test";
import assert from "node:assert/strict";

import {
  calculateContextTokens,
  estimateContextTokens,
  shouldCompact,
} from "../src/compaction/shouldCompact.ts";
import type { CompactionSettings } from "../src/compaction/settings.ts";

const settings: CompactionSettings = {
  enabled: true,
  reserveTokens: 75,
  keepRecentTokens: 20,
  mask: { enabled: false, keepRecentToolResults: 0, minBytes: 0, previewChars: 0 },
  summarize: { enabled: false },
};

test("calculateContextTokens takes max(totalTokens, input+output+cacheRead+cacheWrite)", () => {
  // Provider/Pi totalTokens can omit cache buckets; the component sum must win.
  assert.equal(
    calculateContextTokens({ totalTokens: 100, input: 60, output: 20, cacheRead: 15, cacheWrite: 10 }),
    105,
  );
  // Keep a larger provider aggregate instead of shrinking it.
  assert.equal(
    calculateContextTokens({ totalTokens: 400, input: 60, output: 20, cacheRead: 15, cacheWrite: 10 }),
    400,
  );
});

test("calculateContextTokens falls back to component sum without usable totalTokens", () => {
  assert.equal(calculateContextTokens(undefined), 0);
  assert.equal(calculateContextTokens({ input: 10, output: 5, cacheRead: 7, cacheWrite: 3 }), 25);
  assert.equal(calculateContextTokens({ totalTokens: 0, input: 10, output: 5, cacheRead: 7, cacheWrite: 3 }), 25);
  assert.equal(calculateContextTokens({ totalTokens: Number.NaN, input: 4 }), 4);
});

test("estimateContextTokens anchors on the cache-inclusive usage maximum", () => {
  const result = estimateContextTokens([
    { role: "user", content: "hello" },
    {
      role: "assistant",
      content: "world",
      usage: { totalTokens: 100, input: 80, output: 20, cacheRead: 20, cacheWrite: 10 },
    },
  ]);
  assert.equal(result.usageTokens, 130);
  assert.equal(result.tokens, 130);
  assert.equal(result.lastUsageIndex, 1);
});

test("shouldCompact triggers strictly above contextWindow - reserveTokens", () => {
  assert.equal(shouldCompact(125, 200, settings), false);
  assert.equal(shouldCompact(126, 200, settings), true);
  assert.equal(
    shouldCompact(
      calculateContextTokens({ totalTokens: 100, input: 80, output: 20, cacheRead: 20, cacheWrite: 10 }),
      200,
      settings,
    ),
    true,
  );
});
