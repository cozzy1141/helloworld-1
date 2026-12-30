// Unit tests for src/completions.js (iteration 33).
// Pure logic only; `node tests/test_completions.mjs`.
import assert from 'node:assert/strict';
import {
  normalizeCompletionRequest, buildLocalCompletionResponse, completionUsageFromUpstream,
  completionResponseError, buildCompletionStreamChunks, estimateTextTokens,
  MAX_PROMPT_ITEMS, MAX_N, MAX_MAX_TOKENS,
} from '../src/completions.js';
import { computeQuota } from '../src/model_pricing.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}

const base = { model: 'gpt-3.5-turbo-instruct', prompt: 'hello world' };

console.log('== request normalisation ==');
t('accepts a plain string prompt', () => {
  const r = normalizeCompletionRequest(base);
  assert.equal(r.ok, true);
  assert.equal(r.model, base.model);
  assert.deepEqual(r.prompts, [{ kind: 'text', text: 'hello world' }]);
  assert.equal(r.n, 1);
  assert.equal(r.maxTokens, 16); // SDK default
  assert.equal(r.stream, false);
  assert.ok(r.promptTokens > 0);
});

t('accepts a token-array prompt', () => {
  const r = normalizeCompletionRequest({ ...base, prompt: [1, 2, 3, 4] });
  assert.equal(r.ok, true);
  assert.deepEqual(r.prompts, [{ kind: 'tokens', tokens: [1, 2, 3, 4] }]);
  assert.equal(r.promptTokens, 4);
});

t('accepts a batch of string prompts', () => {
  const r = normalizeCompletionRequest({ ...base, prompt: ['a', 'bb', 'ccc'] });
  assert.equal(r.ok, true);
  assert.equal(r.prompts.length, 3);
});

t('accepts a batch of token arrays', () => {
  const r = normalizeCompletionRequest({ ...base, prompt: [[1, 2], [3, 4, 5]] });
  assert.equal(r.ok, true);
  assert.equal(r.prompts.length, 2);
  assert.equal(r.promptTokens, 5);
});

t('rejects mixed prompt array types', () => {
  const r = normalizeCompletionRequest({ ...base, prompt: ['a', [1, 2]] });
  assert.equal(r.ok, false);
});

t('rejects missing model', () => {
  assert.equal(normalizeCompletionRequest({ prompt: 'x' }).ok, false);
});
t('rejects missing prompt', () => {
  assert.equal(normalizeCompletionRequest({ model: 'm' }).ok, false);
});
t('rejects empty prompt string', () => {
  assert.equal(normalizeCompletionRequest({ ...base, prompt: '   ' }).ok, false);
});
t('rejects empty prompt array', () => {
  assert.equal(normalizeCompletionRequest({ ...base, prompt: [] }).ok, false);
});
t('rejects too many prompts', () => {
  const arr = Array.from({ length: MAX_PROMPT_ITEMS + 1 }, () => 'x');
  assert.equal(normalizeCompletionRequest({ ...base, prompt: arr }).ok, false);
});
t('rejects n out of range', () => {
  assert.equal(normalizeCompletionRequest({ ...base, n: 0 }).ok, false);
  assert.equal(normalizeCompletionRequest({ ...base, n: MAX_N + 1 }).ok, false);
  assert.equal(normalizeCompletionRequest({ ...base, n: 1.5 }).ok, false);
});
t('rejects max_tokens out of range', () => {
  assert.equal(normalizeCompletionRequest({ ...base, max_tokens: -1 }).ok, false);
  assert.equal(normalizeCompletionRequest({ ...base, max_tokens: MAX_MAX_TOKENS + 1 }).ok, false);
});
t('accepts max_tokens = 0', () => {
  assert.equal(normalizeCompletionRequest({ ...base, max_tokens: 0 }).ok, true);
});
t('rejects temperature out of range', () => {
  assert.equal(normalizeCompletionRequest({ ...base, temperature: 3 }).ok, false);
  assert.equal(normalizeCompletionRequest({ ...base, temperature: -1 }).ok, false);
});
t('rejects top_p out of range', () => {
  assert.equal(normalizeCompletionRequest({ ...base, top_p: 1.5 }).ok, false);
});
t('normalises stop string to array', () => {
  const r = normalizeCompletionRequest({ ...base, stop: 'END' });
  assert.equal(r.ok, true);
  assert.deepEqual(r.stop, ['END']);
});
t('rejects non-string stop array', () => {
  assert.equal(normalizeCompletionRequest({ ...base, stop: [1, 2] }).ok, false);
});
t('reads stream_options.include_usage', () => {
  const r = normalizeCompletionRequest({ ...base, stream: true, stream_options: { include_usage: true } });
  assert.equal(r.stream, true);
  assert.equal(r.includeUsage, true);
});
t('rejects non-object body', () => {
  assert.equal(normalizeCompletionRequest(null).ok, false);
  assert.equal(normalizeCompletionRequest([]).ok, false);
});
t('estimates tokens at 4 code units per token', () => {
  assert.equal(estimateTextTokens('abcd'), 1);
  assert.equal(estimateTextTokens('abcde'), 2);
  assert.equal(estimateTextTokens(''), 1);
});

console.log('== deterministic offline echo ==');
t('produces a text_completion envelope', () => {
  const norm = normalizeCompletionRequest(base);
  const r = buildLocalCompletionResponse({
    model: norm.model, prompts: norm.prompts, n: norm.n, maxTokens: norm.maxTokens, promptTokens: norm.promptTokens,
  });
  assert.equal(r.ok, true);
  assert.equal(r.body.object, 'text_completion');
  assert.match(r.body.id, /^cmpl-[0-9a-f]+$/);
  assert.equal(typeof r.body.created, 'number');
  assert.equal(r.body.model, norm.model);
  assert.ok(Array.isArray(r.body.choices));
  assert.equal(r.body.choices.length, 1);
});

t('choice count = prompts x n', () => {
  const norm = normalizeCompletionRequest({ ...base, prompt: ['a', 'b'], n: 3 });
  const r = buildLocalCompletionResponse({
    model: norm.model, prompts: norm.prompts, n: norm.n, maxTokens: norm.maxTokens, promptTokens: norm.promptTokens,
  });
  assert.equal(r.body.choices.length, 6);
  const indices = r.body.choices.map((c) => c.index);
  assert.deepEqual(indices, [0, 1, 2, 3, 4, 5]);
});

t('choices carry text / logprobs / finish_reason', () => {
  const norm = normalizeCompletionRequest(base);
  const r = buildLocalCompletionResponse({
    model: norm.model, prompts: norm.prompts, n: 1, maxTokens: 32, promptTokens: norm.promptTokens,
  });
  const c = r.body.choices[0];
  assert.equal(typeof c.text, 'string');
  assert.ok(c.text.length > 0);
  assert.equal(c.logprobs, null);
  assert.equal(c.finish_reason, 'length');
});

t('max_tokens=0 yields finish_reason stop', () => {
  const norm = normalizeCompletionRequest({ ...base, max_tokens: 0 });
  const r = buildLocalCompletionResponse({
    model: norm.model, prompts: norm.prompts, n: 1, maxTokens: 0, promptTokens: norm.promptTokens,
  });
  assert.equal(r.body.choices[0].finish_reason, 'stop');
});

t('suffix is appended to generated text', () => {
  const norm = normalizeCompletionRequest(base);
  const plain = buildLocalCompletionResponse({
    model: norm.model, prompts: norm.prompts, n: 1, maxTokens: 16, promptTokens: norm.promptTokens,
  }).body.choices[0].text;
  const withSuffix = buildLocalCompletionResponse({
    model: norm.model, prompts: norm.prompts, n: 1, maxTokens: 16, suffix: ' END', promptTokens: norm.promptTokens,
  }).body.choices[0].text;
  assert.ok(withSuffix.endsWith(' END'));
  assert.ok(!plain.endsWith(' END'));
});

t('echo prepends the prompt', () => {
  const norm = normalizeCompletionRequest(base);
  const r = buildLocalCompletionResponse({
    model: norm.model, prompts: norm.prompts, n: 1, maxTokens: 16, echo: true, promptTokens: norm.promptTokens,
  });
  assert.ok(r.body.choices[0].text.startsWith('hello world'));
});

t('usage counts completion tokens and totals agree', () => {
  const norm = normalizeCompletionRequest(base);
  const r = buildLocalCompletionResponse({
    model: norm.model, prompts: norm.prompts, n: 1, maxTokens: 32, promptTokens: norm.promptTokens,
  });
  const u = r.body.usage;
  assert.equal(u.prompt_tokens, norm.promptTokens);
  assert.ok(u.completion_tokens > 0);
  assert.equal(u.total_tokens, u.prompt_tokens + u.completion_tokens);
});

t('same inputs produce identical echo (deterministic)', () => {
  const norm = normalizeCompletionRequest(base);
  const args = { model: norm.model, prompts: norm.prompts, n: 2, maxTokens: 24, promptTokens: norm.promptTokens, created: 1000 };
  const a = buildLocalCompletionResponse(args).body;
  const b = buildLocalCompletionResponse(args).body;
  assert.deepEqual(a, b);
});

console.log('== upstream usage / soft errors ==');
t('prefers provider usage fields', () => {
  const u = completionUsageFromUpstream({ usage: { prompt_tokens: 7, completion_tokens: 3 } }, 99, 99);
  assert.deepEqual(u, { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 });
});
t('falls back when provider omits usage', () => {
  const u = completionUsageFromUpstream({ choices: [] }, 12, 8);
  assert.deepEqual(u, { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 });
});
t('falls back on non-positive prompt tokens (never free)', () => {
  const u = completionUsageFromUpstream({ usage: { prompt_tokens: 0, completion_tokens: 0 } }, 5, 2);
  assert.equal(u.prompt_tokens, 5);
  assert.equal(u.completion_tokens, 0);
});
t('detects 200 soft error envelopes', () => {
  assert.equal(completionResponseError({ error: { message: 'quota' } }, 200), true);
  assert.equal(completionResponseError({ choices: [] }, 200), false);
  assert.equal(completionResponseError(null, 500), true);
});

console.log('== streaming frames ==');
t('emits text (not delta) frames plus finish frame', () => {
  const norm = normalizeCompletionRequest(base);
  const local = buildLocalCompletionResponse({
    model: norm.model, prompts: norm.prompts, n: 1, maxTokens: 16, promptTokens: norm.promptTokens,
  }).body;
  const frames = buildCompletionStreamChunks({
    id: local.id, created: local.created, model: norm.model, choices: local.choices,
  });
  assert.equal(frames.length, 2);
  assert.equal(frames[0].object, 'text_completion');
  assert.ok(frames[0].choices[0].text.length > 0);
  assert.equal(frames[1].choices[0].finish_reason, 'length');
});
t('appends a usage-only frame when requested', () => {
  const norm = normalizeCompletionRequest(base);
  const local = buildLocalCompletionResponse({
    model: norm.model, prompts: norm.prompts, n: 1, maxTokens: 16, promptTokens: norm.promptTokens,
  }).body;
  const frames = buildCompletionStreamChunks({
    id: local.id, created: local.created, model: norm.model, choices: local.choices,
    includeUsage: true, usage: local.usage,
  });
  assert.equal(frames.length, 3);
  assert.deepEqual(frames[2].choices, []);
  assert.equal(frames[2].usage, local.usage);
});

console.log('== billing oracle ==');
t('prompt+completion tokens billed with model ratio and group', () => {
  const model = 'gpt-3.5-turbo-instruct';
  const cfg = {
    ModelRatio: { [model]: 0.75 }, CompletionRatio: {}, CacheRatio: {}, CreateCacheRatio: {}, ModelPrice: {},
  };
  const usage = { prompt_tokens: 100, completion_tokens: 40 };
  // completion_ratio defaults to 1 => both charged at 0.75.
  const r = computeQuota({ model, usage, groupRatio: 2, cfg });
  assert.equal(r.quota, (100 + 40) * 0.75 * 2);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
