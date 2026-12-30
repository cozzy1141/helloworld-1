// Unit tests for src/moderations.js (iteration 35).
// Pure logic only; `node tests/test_moderations.mjs`.
import assert from 'node:assert/strict';
import {
  normalizeModerationRequest, buildLocalModerationResponse, moderationUsageFromUpstream,
  moderationResponseError, estimateTextTokens, categoriesForModel, isModerationModel,
  DEFAULT_MODERATION_MODEL, MAX_MODERATION_INPUTS, MAX_LOCAL_ECHO_INPUTS,
} from '../src/moderations.js';
import { computeQuota } from '../src/model_pricing.js';
import { PRICING } from '../src/catalog.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}

console.log('== model catalogue & defaults ==');
t('default model matches upstream text-moderation-stable', () => {
  assert.equal(DEFAULT_MODERATION_MODEL, 'text-moderation-stable');
  const r = normalizeModerationRequest({ input: 'hi' });
  assert.equal(r.model, 'text-moderation-stable');
});
t('all moderation models are recognised and priced', () => {
  for (const name of ['text-moderation-stable', 'text-moderation-latest', 'omni-moderation-latest', 'omni-moderation-2024-09-26']) {
    assert.equal(isModerationModel(name), true);
    assert.ok(PRICING.find((p) => p.model_name === name), 'missing pricing for ' + name);
  }
});
t('omni models expose extra categories', () => {
  assert.equal(categoriesForModel('text-moderation-latest').length, 11);
  assert.equal(categoriesForModel('omni-moderation-latest').length, 14);
  assert.ok(categoriesForModel('omni-moderation-latest').includes('illicit_behavior'));
});

console.log('== request normalisation ==');
t('accepts a single string input', () => {
  const r = normalizeModerationRequest({ input: 'hello world' });
  assert.equal(r.ok, true);
  assert.deepEqual(r.inputTexts, ['hello world']);
  assert.equal(r.promptTokens, 3);
  assert.equal(r.isOmni, false);
});
t('accepts a string array and preserves order', () => {
  const r = normalizeModerationRequest({ input: ['a', 'bb', 'ccc'], model: 'text-moderation-latest' });
  assert.equal(r.ok, true);
  assert.deepEqual(r.inputTexts, ['a', 'bb', 'ccc']);
  assert.equal(r.model, 'text-moderation-latest');
  assert.equal(r.promptTokens, 1 + 1 + 1);
});
t('resolves explicit omni model and flags isOmni', () => {
  const r = normalizeModerationRequest({ input: 'x', model: 'omni-moderation-latest' });
  assert.equal(r.ok, true);
  assert.equal(r.isOmni, true);
});
t('trims an explicit model string', () => {
  const r = normalizeModerationRequest({ input: 'x', model: '  text-moderation-latest  ' });
  assert.equal(r.model, 'text-moderation-latest');
});
t('rejects missing input', () => {
  assert.equal(normalizeModerationRequest({}).ok, false);
  assert.equal(normalizeModerationRequest({ input: null }).ok, false);
});
t('rejects empty string / empty array / empty element', () => {
  assert.equal(normalizeModerationRequest({ input: '' }).ok, false);
  assert.equal(normalizeModerationRequest({ input: [] }).ok, false);
  assert.equal(normalizeModerationRequest({ input: ['ok', ''] }).ok, false);
});
t('rejects non-string array elements', () => {
  assert.equal(normalizeModerationRequest({ input: ['ok', 123] }).ok, false);
  assert.equal(normalizeModerationRequest({ input: { x: 1 } }).ok, false);
});
t('rejects non-object body', () => {
  assert.equal(normalizeModerationRequest(null).ok, false);
  assert.equal(normalizeModerationRequest([]).ok, false);
});
t('enforces the 128-input ceiling', () => {
  const tooMany = Array.from({ length: MAX_MODERATION_INPUTS + 1 }, () => 'x');
  const r = normalizeModerationRequest({ input: tooMany });
  assert.equal(r.ok, false);
  assert.match(r.message, /128/);
});
t('token estimator is consistent with chat/embeddings', () => {
  assert.equal(estimateTextTokens(''), 1);
  assert.equal(estimateTextTokens('abcd'), 1);
  assert.equal(estimateTextTokens('abcde'), 2);
});

console.log('== deterministic offline echo ==');
t('produces one result per input in request order', () => {
  const local = buildLocalModerationResponse({
    model: 'text-moderation-stable', inputTexts: ['a', 'bb', 'ccc'], isOmni: false,
  });
  assert.equal(local.ok, true);
  assert.equal(local.body.results.length, 3);
  assert.equal(local.body.object, undefined); // moderation response has no object field
  assert.equal(local.body.model, 'text-moderation-stable');
  assert.ok(local.body.id.startsWith('modr-'));
});
t('result shape: flagged/categories/category_scores', () => {
  const local = buildLocalModerationResponse({ model: 'text-moderation-stable', inputTexts: ['x'] });
  const result = local.body.results[0];
  assert.equal(result.flagged, false);
  assert.equal(Object.keys(result.categories).length, 11);
  assert.equal(Object.keys(result.category_scores).length, 11);
  for (const [k, v] of Object.entries(result.category_scores)) {
    assert.equal(result.categories[k], false);
    assert.ok(v >= 0 && v < 0.1, `score out of range: ${k}=${v}`);
  }
});
t('omni echo includes category_applied_action', () => {
  const local = buildLocalModerationResponse({ model: 'omni-moderation-latest', inputTexts: ['x'], isOmni: true });
  const result = local.body.results[0];
  assert.equal(Object.keys(result.category_applied_action).length, 14);
  assert.ok(Object.values(result.category_applied_action).every((v) => v === null));
});
t('offline echo is deterministic', () => {
  const a = buildLocalModerationResponse({ model: 'text-moderation-latest', inputTexts: ['same text'] });
  const b = buildLocalModerationResponse({ model: 'text-moderation-latest', inputTexts: ['same text'] });
  assert.deepEqual(a.body, b.body);
});
t('usage totals prompt tokens only', () => {
  const local = buildLocalModerationResponse({ model: 'text-moderation-stable', inputTexts: ['hello world'] });
  assert.deepEqual(local.body.usage, { prompt_tokens: 3, total_tokens: 3 });
});
t('rejects empty / too-large local batches', () => {
  assert.equal(buildLocalModerationResponse({ model: 'x', inputTexts: [] }).ok, false);
  const tooMany = Array.from({ length: MAX_LOCAL_ECHO_INPUTS + 1 }, () => 'x');
  assert.equal(buildLocalModerationResponse({ model: 'x', inputTexts: tooMany }).ok, false);
});

console.log('== upstream usage helper ==');
t('uses upstream prompt tokens when present', () => {
  const u = moderationUsageFromUpstream({ usage: { prompt_tokens: 7, total_tokens: 9 } }, 3);
  assert.deepEqual(u, { prompt_tokens: 7, completion_tokens: 0, total_tokens: 9 });
});
t('falls back to estimate on missing/dirty usage', () => {
  assert.deepEqual(moderationUsageFromUpstream({}, 5), { prompt_tokens: 5, completion_tokens: 0, total_tokens: 5 });
  assert.deepEqual(moderationUsageFromUpstream({ usage: { prompt_tokens: 'bad' } }, 5), { prompt_tokens: 5, completion_tokens: 0, total_tokens: 5 });
});
t('total tokens falls back to prompt when omitted', () => {
  const u = moderationUsageFromUpstream({ usage: { prompt_tokens: 8 } }, 2);
  assert.equal(u.total_tokens, 8);
});

console.log('== upstream soft-error detection ==');
t('detects error envelope (HTTP 200 soft error)', () => {
  assert.match(moderationResponseError({ error: { message: 'rate limited' } }), /rate limited/);
  assert.match(moderationResponseError({ error: 'down' }), /down/);
});
t('detects missing/empty results', () => {
  assert.ok(moderationResponseError({}));
  assert.ok(moderationResponseError({ results: [] }));
  assert.ok(moderationResponseError('not json'));
});
t('accepts a valid results array', () => {
  assert.equal(moderationResponseError({ id: 'x', results: [{ flagged: false }] }), '');
});

console.log('== billing oracle ==');
t('prompt-only tokens billed with model ratio 0.1 and group multiplier', () => {
  const model = 'text-moderation-stable';
  const cfg = {
    ModelRatio: { [model]: 0.1 }, CompletionRatio: {}, CacheRatio: {}, CreateCacheRatio: {}, ModelPrice: {},
  };
  const usage = { prompt_tokens: 100, completion_tokens: 0 };
  const r = computeQuota({ model, usage, groupRatio: 2, cfg });
  assert.equal(r.quota, 100 * 0.1 * 2);
  assert.equal(r.usage.prompt, 100);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
