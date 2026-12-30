// Unit tests for src/embeddings.js (iteration 24).
// Pure logic only; `node tests/test_embeddings.mjs`.
import assert from 'node:assert/strict';
import {
  normalizeEmbeddingRequest, buildLocalEmbeddingResponse, embeddingVector,
  usageFromUpstream, estimateItemTokens, estimateTextTokens, localDimensionsFor,
  EMBEDDING_DIMENSIONS, MAX_EMBEDDING_INPUTS, MAX_LOCAL_ECHO_INPUTS,
  MAX_TOKENS_PER_INPUT,
} from '../src/embeddings.js';
import { computeQuota } from '../src/model_pricing.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}

console.log('== input normalisation ==');
t('single string becomes one text item', () => {
  const r = normalizeEmbeddingRequest({ input: 'hello' });
  assert.equal(r.ok, true);
  assert.deepEqual(r.items, [{ kind: 'text', text: 'hello' }]);
  assert.equal(r.promptTokens, estimateTextTokens('hello'));
  assert.equal(r.encodingFormat, 'float');
});

t('string batch preserves order and sums token estimates', () => {
  const r = normalizeEmbeddingRequest({ model: 'm', input: ['a', 'bbbb', 'cc'] });
  assert.equal(r.ok, true);
  assert.equal(r.items.length, 3);
  assert.deepEqual(r.items.map((i) => i.text), ['a', 'bbbb', 'cc']);
  assert.equal(r.promptTokens, ['a', 'bbbb', 'cc']
    .reduce((s, x) => s + estimateTextTokens(x), 0));
});

t('single token array is one input', () => {
  const r = normalizeEmbeddingRequest({ input: [1, 2, 3] });
  assert.equal(r.ok, true);
  assert.deepEqual(r.items, [{ kind: 'tokens', tokens: [1, 2, 3] }]);
  assert.equal(r.promptTokens, 3);
});

t('token-array batch is multiple inputs', () => {
  const r = normalizeEmbeddingRequest({ input: [[1, 2], [3], []] });
  assert.equal(r.ok, true);
  assert.equal(r.items.length, 3);
  assert.equal(r.promptTokens, 2 + 1 + 1); // empty token array still costs 1
});

t('rejects missing / empty / mixed / wrong-typed input', () => {
  assert.equal(normalizeEmbeddingRequest({}).ok, false);
  assert.equal(normalizeEmbeddingRequest({ input: null }).ok, false);
  assert.equal(normalizeEmbeddingRequest({ input: '' }).ok, false);
  assert.equal(normalizeEmbeddingRequest({ input: [] }).ok, false);
  assert.equal(normalizeEmbeddingRequest({ input: ['a', ''] }).ok, false);
  assert.equal(normalizeEmbeddingRequest({ input: ['a', 1] }).ok, false);
  assert.equal(normalizeEmbeddingRequest({ input: [[1], 'a'] }).ok, false);
  assert.equal(normalizeEmbeddingRequest({ input: 42 }).ok, false);
  assert.equal(normalizeEmbeddingRequest({ input: true }).ok, false);
  assert.equal(normalizeEmbeddingRequest(null).ok, false);
});

t('rejects invalid token ids', () => {
  assert.equal(normalizeEmbeddingRequest({ input: [-1, 2] }).ok, false);
  assert.equal(normalizeEmbeddingRequest({ input: [1.5] }).ok, false);
  assert.equal(normalizeEmbeddingRequest({ input: [2 ** 32] }).ok, false);
});

t('batch ceiling is enforced', () => {
  const tooMany = new Array(MAX_EMBEDDING_INPUTS + 1).fill('x');
  assert.equal(normalizeEmbeddingRequest({ input: tooMany }).ok, false);
  const atLimit = new Array(MAX_EMBEDDING_INPUTS).fill('x');
  assert.equal(normalizeEmbeddingRequest({ input: atLimit }).ok, true);
});

t('per-input token ceiling is enforced', () => {
  assert.equal(normalizeEmbeddingRequest({
    input: new Array(MAX_TOKENS_PER_INPUT + 1).fill(1),
  }).ok, false);
  assert.equal(normalizeEmbeddingRequest({
    input: new Array(MAX_TOKENS_PER_INPUT).fill(1),
  }).ok, true);
  assert.equal(normalizeEmbeddingRequest({ input: 'x'.repeat(MAX_TOKENS_PER_INPUT * 4 + 1) }).ok, false);
});

console.log('== dimensions / encoding_format ==');
t('dimensions must be a positive integer within range', () => {
  for (const bad of [0, -1, 1.5, '8x', 3073, true, {}]) {
    assert.equal(normalizeEmbeddingRequest({ input: 'x', dimensions: bad }).ok, false, String(bad));
  }
  assert.equal(normalizeEmbeddingRequest({ input: 'x', dimensions: 8 }).dimensions, 8);
  assert.equal(normalizeEmbeddingRequest({ input: 'x', dimensions: '16' }).dimensions, 16);
});

t('encoding_format is float or base64', () => {
  assert.equal(normalizeEmbeddingRequest({ input: 'x', encoding_format: 'base64' }).encodingFormat, 'base64');
  assert.equal(normalizeEmbeddingRequest({ input: 'x', encoding_format: 'float' }).encodingFormat, 'float');
  assert.equal(normalizeEmbeddingRequest({ input: 'x', encoding_format: 'gzip' }).ok, false);
  assert.equal(normalizeEmbeddingRequest({ input: 'x', encoding_format: 1 }).ok, false);
});

t('default dimensions follow the model catalogue', () => {
  for (const [model, dims] of Object.entries(EMBEDDING_DIMENSIONS)) {
    assert.equal(localDimensionsFor(model, undefined).dimensions, dims, model);
  }
  assert.equal(localDimensionsFor('unknown-model', undefined).dimensions, 1536);
});

t('only text-embedding-3 models honour dimensions', () => {
  assert.equal(localDimensionsFor('text-embedding-3-small', 8).ok, true);
  assert.equal(localDimensionsFor('text-embedding-3-large', 256).ok, true);
  assert.equal(localDimensionsFor('text-embedding-ada-002', 8).ok, false);
  assert.equal(localDimensionsFor('text-embedding-004', 8).ok, false);
});

console.log('== offline vectors ==');
t('vectors are deterministic per input + dimensions', () => {
  assert.deepEqual(embeddingVector('hello', 8), embeddingVector('hello', 8));
  assert.notDeepEqual(embeddingVector('hello', 8), embeddingVector('hello!', 8));
  assert.notDeepEqual(embeddingVector('hello', 8), embeddingVector('hello', 16));
});

t('vector length, range and L2 normalisation', () => {
  const v = embeddingVector('normalise me', 128);
  assert.equal(v.length, 128);
  let norm = 0;
  for (const x of v) {
    assert.ok(x >= -1 && x <= 1, 'out of range: ' + x);
    assert.ok(Number.isFinite(x));
    assert.ok(Object.is(x, 0) || !Object.is(x, -0), '-0 present');
    norm += x * x;
  }
  assert.ok(Math.abs(Math.sqrt(norm) - 1) < 1e-3, 'norm=' + Math.sqrt(norm));
});

t('local echo response shape: list/object/index/model/usage', () => {
  const r = buildLocalEmbeddingResponse({
    model: 'text-embedding-3-small', items: [{ kind: 'text', text: 'a' }, { kind: 'text', text: 'b' }],
    dimensions: 8, encodingFormat: 'float',
  });
  assert.equal(r.ok, true);
  assert.equal(r.body.object, 'list');
  assert.equal(r.body.model, 'text-embedding-3-small');
  assert.deepEqual(r.body.data.map((d) => d.index), [0, 1]);
  assert.ok(r.body.data.every((d) => d.object === 'embedding' && d.embedding.length === 8));
  assert.equal(r.body.usage.total_tokens, r.body.usage.prompt_tokens);
  assert.equal(r.body.usage.prompt_tokens, 2);
});

t('base64 encoding is 4 bytes per dimension', () => {
  const r = buildLocalEmbeddingResponse({
    model: 'text-embedding-3-small', items: [{ kind: 'tokens', tokens: [1, 2, 3] }],
    dimensions: 8, encodingFormat: 'base64',
  });
  assert.equal(r.ok, true);
  const b64 = r.body.data[0].embedding;
  assert.equal(typeof b64, 'string');
  assert.equal(Buffer.from(b64, 'base64').length, 8 * 4);
  // First float32 must be a finite little-endian float.
  const buf = Buffer.from(b64, 'base64');
  const first = buf.readFloatLE(0);
  assert.ok(Number.isFinite(first) && first >= -1 && first <= 1);
});

t('local echo refuses an oversized batch and unsupported dimensions', () => {
  const many = new Array(MAX_LOCAL_ECHO_INPUTS + 1).fill({ kind: 'text', text: 'x' });
  assert.equal(buildLocalEmbeddingResponse({
    model: 'text-embedding-3-small', items: many, dimensions: 8,
  }).ok, false);
  assert.equal(buildLocalEmbeddingResponse({
    model: 'text-embedding-ada-002', items: [{ kind: 'text', text: 'x' }], dimensions: 8,
  }).ok, false);
});

t('estimators: tokens array length, text chars/4 rounded up, min 1', () => {
  assert.equal(estimateItemTokens({ kind: 'tokens', tokens: [] }), 1);
  assert.equal(estimateItemTokens({ kind: 'tokens', tokens: [1, 2, 3, 4] }), 4);
  assert.equal(estimateTextTokens(''), 1);
  assert.equal(estimateTextTokens('abcde'), 2);
});

console.log('== upstream usage / billing ==');
t('trusts a positive upstream prompt_tokens', () => {
  const u = usageFromUpstream({ usage: { prompt_tokens: 7, total_tokens: 7 } }, 999);
  assert.deepEqual(u, { prompt_tokens: 7, completion_tokens: 0, total_tokens: 7 });
});

t('falls back when usage is missing, zero or malformed', () => {
  for (const parsed of [null, {}, { usage: {} }, { usage: { prompt_tokens: 0 } },
    { usage: { prompt_tokens: 'abc' } }, { usage: { prompt_tokens: -5 } }]) {
    const u = usageFromUpstream(parsed, 42);
    assert.deepEqual(u, { prompt_tokens: 42, completion_tokens: 0, total_tokens: 42 }, JSON.stringify(parsed));
  }
});

t('never reports completion tokens for embeddings', () => {
  const u = usageFromUpstream({ usage: { prompt_tokens: 5, completion_tokens: 999 } }, 1);
  assert.equal(u.completion_tokens, 0);
});

t('embedding models are priced by prompt tokens only (upstream ratio math)', () => {
  // text-embedding-3-small default ratio 0.01 -> 1000 tokens = 10 quota.
  const base = computeQuota({ model: 'text-embedding-3-small', usage: { prompt_tokens: 1000 } });
  assert.equal(base.quota, 10);
  const discounted = computeQuota({
    model: 'text-embedding-3-small', usage: { prompt_tokens: 1000 }, groupRatio: 0.5,
  });
  assert.equal(discounted.quota, 5);
  // A tiny request still bills at least 1 quota (upstream floor).
  assert.equal(computeQuota({ model: 'text-embedding-3-small', usage: { prompt_tokens: 3 } }).quota, 1);
  // No prompt tokens -> nothing to bill.
  assert.equal(computeQuota({ model: 'text-embedding-3-small', usage: { prompt_tokens: 0 } }).quota, 0);
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
