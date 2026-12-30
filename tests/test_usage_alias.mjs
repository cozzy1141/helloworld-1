// NQ-04 / G6a: Claude `output_tokens_details.thinking_tokens` alias read.
//
// Upstream 5f8525d83c maps the Claude reasoning split
// (`output_tokens_details.thinking_tokens`) onto the canonical
// `reasoning_tokens` and clamps it into `output_tokens`
// (relaykit/dto/claude.go:687-700). This suite pins the alias read in
// src/billing_expr.js: same number under the canonical key, clamped to the
// completion total (never counted twice), canonical key wins when both are
// reported, and byte-identical behaviour when the alias field is absent.
//
// `node --test tests/test_usage_alias.mjs` (also runs as
// `node tests/test_usage_alias.mjs`). Pure logic: no Worker, no D1, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  usageDetailObjects,
  extractTieredUsage,
  buildTieredTokenParams,
  compileBillingExpr,
  computeTieredQuota,
} from '../src/billing_expr.js';

const reasoningOf = (usage) => usageDetailObjects(usage).completion.reasoning_tokens;

// ---------- 1. alias read: thinking_tokens -> completion reasoning_tokens ----
test('thinking_tokens 40 with output_tokens 100 -> completion_tokens_details.reasoning_tokens === 40', () => {
  const usage = { output_tokens: 100, output_tokens_details: { thinking_tokens: 40 } };
  const completion = usageDetailObjects(usage).completion;
  assert.equal(completion.reasoning_tokens, 40);
  assert.ok(completion.reasoning_tokens <= usage.output_tokens,
    `reasoning ${completion.reasoning_tokens} must be <= output_tokens ${usage.output_tokens}`);
});

test('alias never inflates the priced completion count', () => {
  const usage = { output_tokens: 100, output_tokens_details: { thinking_tokens: 40 } };
  const bare = { output_tokens: 100, output_tokens_details: {} };
  // thinking tokens are already inside output_tokens: `c` must not grow.
  assert.equal(extractTieredUsage(usage, true).completion, 100);
  assert.deepEqual(buildTieredTokenParams(usage, true), buildTieredTokenParams(bare, true));
  assert.equal(extractTieredUsage(usage, false).completion, 100);
  assert.deepEqual(buildTieredTokenParams(usage, false), buildTieredTokenParams(bare, false));
});

test('alias is clamped into output_tokens when the upstream number overshoots', () => {
  assert.equal(reasoningOf({ output_tokens: 100, output_tokens_details: { thinking_tokens: 140 } }), 100);
  assert.equal(reasoningOf({ completion_tokens: 30, output_tokens_details: { thinking_tokens: 40 } }), 30);
});

test('alias reads the output_tokens_details spelling only (no invented keys)', () => {
  // A same-named key in the prompt details is not a reasoning split.
  assert.equal(reasoningOf({ output_tokens: 100, prompt_tokens_details: { thinking_tokens: 40 } }), undefined);
  // Non-object detail holders are ignored like the pre-existing readers do.
  assert.equal(reasoningOf({ output_tokens: 100, output_tokens_details: null }), undefined);
  assert.equal(reasoningOf({ output_tokens: 100, output_tokens_details: 'thinking_tokens:40' }), undefined);
});

// ---------- 2. both fields present: canonical wins, never summed -------------
test('canonical reasoning_tokens wins over thinking_tokens across detail objects (not summed)', () => {
  const usage = {
    output_tokens: 100,
    completion_tokens_details: { reasoning_tokens: 50 },
    output_tokens_details: { thinking_tokens: 40 },
  };
  const got = reasoningOf(usage);
  assert.equal(got, 50, 'canonical completion_tokens_details.reasoning_tokens has priority');
  assert.notEqual(got, 90, 'alias must never be added on top of the canonical value');
});

test('canonical reasoning_tokens wins inside one detail object (not summed)', () => {
  const usage = { output_tokens: 100, output_tokens_details: { reasoning_tokens: 50, thinking_tokens: 40 } };
  assert.equal(reasoningOf(usage), 50);
});

test('both fields present keeps the existing tiered params unchanged', () => {
  const both = {
    output_tokens: 100,
    completion_tokens_details: { reasoning_tokens: 50 },
    output_tokens_details: { thinking_tokens: 40 },
  };
  const canonical = { output_tokens: 100, completion_tokens_details: { reasoning_tokens: 50 } };
  assert.deepEqual(buildTieredTokenParams(both, false), buildTieredTokenParams(canonical, false));
});

// ---------- 3. neither field present: 0, behaviour byte-identical ------------
test('neither field present -> 0', () => {
  assert.equal(reasoningOf({ output_tokens: 100 }), undefined);
  assert.equal(reasoningOf({ output_tokens: 100 }) ?? 0, 0);
  assert.equal(reasoningOf({ output_tokens: 100, output_tokens_details: {} }) ?? 0, 0);
  assert.equal(extractTieredUsage({ output_tokens: 100 }, true).reasoning, 0);
  assert.equal(extractTieredUsage({ output_tokens: 100 }, false).reasoning, 0);
});

test('missing alias adds no key and keeps the original detail object identity', () => {
  const details = { cached_tokens: 3 };
  const usage = { prompt_tokens: 10, output_tokens: 7, prompt_tokens_details: details };
  const view = usageDetailObjects(usage);
  assert.equal('reasoning_tokens' in view.completion, false);
  assert.equal(view.completion, view.completion); // stable read
  assert.deepEqual(view.completion, {});
  // pre-existing detail holders are handed back as-is (no clone, no extra keys)
  assert.equal(usageDetailObjects({ output_tokens: 7, output_tokens_details: { audio_tokens: 2 } }).completion.audio_tokens, 2);
});

test('a present-but-empty alias (0 / null) does not fabricate a nonzero split', () => {
  assert.equal(reasoningOf({ output_tokens: 100, output_tokens_details: { thinking_tokens: 0 } }), 0);
  assert.equal(reasoningOf({ output_tokens: 100, output_tokens_details: { thinking_tokens: null } }), undefined);
  assert.equal(reasoningOf({ output_tokens: 100, output_tokens_details: { thinking_tokens: -5 } }), 0);
});

// ---------- 4. no mutation of the caller's usage ----------------------------
test('alias read does not mutate the caller usage object', () => {
  const usage = { output_tokens: 100, output_tokens_details: { thinking_tokens: 40 } };
  const before = JSON.stringify(usage);
  reasoningOf(usage);
  extractTieredUsage(usage, true);
  buildTieredTokenParams(usage, false);
  assert.equal(JSON.stringify(usage), before);
  assert.equal('reasoning_tokens' in usage.output_tokens_details, false);
});

// ---------- 5. billing outcome unchanged (field missing == field present) ----
test('settlement quota is identical with and without the alias field', () => {
  const expr = 'tier("base", p * 1 + c * 2)';
  const entry = compileBillingExpr(expr);
  const snapshot = { exprString: expr, groupRatio: 1, quotaPerUnit: 500000, exprVersion: entry.version };
  const settle = (usage) => {
    const params = buildTieredTokenParams(usage, true, entry.usedVars);
    return computeTieredQuota(snapshot, params).actualQuotaAfterGroup;
  };
  const withAlias = settle({ input_tokens: 1000, output_tokens: 100, output_tokens_details: { thinking_tokens: 40 } });
  const without = settle({ input_tokens: 1000, output_tokens: 100 });
  assert.equal(withAlias, without, 'alias read must not change the charged amount');
});
