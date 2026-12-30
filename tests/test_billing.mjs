// Unit tests for src/billing.js (iteration 20 quota pre-consume) and the
// cancellation-safe SSE finalizer in src/sse.js.
// Pure logic + in-memory streams only; `node tests/test_billing.mjs`.
import assert from 'node:assert/strict';
import {
  estimatePromptTokens, reserveCompletionTokens, planReservation,
  settlementDelta, MAX_RESERVE_COMPLETION_TOKENS,
} from '../src/billing.js';
import { computeQuota } from '../src/model_pricing.js';
import { passthroughUpstreamStream } from '../src/sse.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}
async function ta(name, fn) {
  try { await fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}

console.log('== estimatePromptTokens ==');
t('empty body still reserves at least 1 token', () => {
  assert.equal(estimatePromptTokens({}), 1);
  assert.equal(estimatePromptTokens(null), 1);
});
t('serialized length / 4, rounds up', () => {
  for (const body of [{ m: 'abcd' }, { m: 'abcde' }, { a: 1, b: 'x'.repeat(100) }]) {
    assert.equal(estimatePromptTokens(body), Math.ceil(JSON.stringify(body).length / 4));
  }
});
t('serializes the whole body, not just messages (tools count)', () => {
  const plain = { model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] };
  const tool = { ...plain, tools: [{ type: 'function', function: { name: 'f', description: 'x'.repeat(400) } }] };
  assert.ok(estimatePromptTokens(tool) > estimatePromptTokens(plain) + 50);
});
t('unserializable body fails closed (1) instead of under-reserving', () => {
  const circular = {};
  circular.self = circular;
  assert.equal(estimatePromptTokens(circular), 1);
});

console.log('== reserveCompletionTokens ==');
t('absent caps reserve nothing', () => {
  assert.equal(reserveCompletionTokens({}), 0);
  assert.equal(reserveCompletionTokens({ max_tokens: null }), 0);
});
t('accepts max_tokens / max_completion_tokens / max_output_tokens', () => {
  assert.equal(reserveCompletionTokens({ max_tokens: 100 }), 100);
  assert.equal(reserveCompletionTokens({ max_completion_tokens: 200 }), 200);
  assert.equal(reserveCompletionTokens({ max_output_tokens: 300 }), 300);
});
t('max_tokens wins when several are present', () => {
  assert.equal(reserveCompletionTokens({ max_tokens: 10, max_completion_tokens: 20 }), 10);
});
t('caps at MAX_RESERVE_COMPLETION_TOKENS and rejects nonsense', () => {
  assert.equal(reserveCompletionTokens({ max_tokens: 10_000_000 }), MAX_RESERVE_COMPLETION_TOKENS);
  assert.equal(reserveCompletionTokens({ max_tokens: -5 }), 0);
  assert.equal(reserveCompletionTokens({ max_tokens: 'abc' }), 0);
  assert.equal(reserveCompletionTokens({ max_tokens: 10.9 }), 10);
});

console.log('== planReservation ==');
t('reservation equals computeQuota over prompt + explicit completion', () => {
  const body = { model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'hello world' }], max_tokens: 64 };
  const plan = planReservation({ model: 'gpt-4o-mini', body, groupRatio: 1 });
  const expected = computeQuota({
    model: 'gpt-4o-mini',
    usage: { prompt_tokens: plan.prompt_tokens, completion_tokens: 64 },
    semantic: 'openai',
    groupRatio: 1,
  });
  assert.equal(plan.quota, expected.quota);
  assert.equal(plan.completion_tokens, 64);
  assert.ok(plan.prompt_tokens >= 1);
  assert.ok(plan.quota > 0);
});
t('group ratio scales the reservation', () => {
  const body = { model: 'gpt-4o', messages: [{ role: 'user', content: 'x'.repeat(400) }] };
  const full = planReservation({ model: 'gpt-4o', body, groupRatio: 1 });
  const half = planReservation({ model: 'gpt-4o', body, groupRatio: 0.5 });
  assert.equal(half.quota, Math.max(1, Math.round(full.quota * 0.5)));
});

console.log('== settlementDelta ==');
t('actual under reservation refunds (negative delta)', () => {
  assert.equal(settlementDelta(100, 60), -40);
});
t('actual over reservation charges the extra (positive delta)', () => {
  assert.equal(settlementDelta(100, 130), 30);
});
t('exact match is zero and invalid input clamps to 0', () => {
  assert.equal(settlementDelta(100, 100), 0);
  assert.equal(settlementDelta(undefined, 5), 5);
  assert.equal(settlementDelta(10, -1), -10);
});

// ---------------- SSE finalizer ----------------
const sse = (frames) => new Response(frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join(''), {
  headers: { 'content-type': 'text/event-stream' },
});

console.log('== passthroughUpstreamStream finalizer ==');
await ta('finalize runs once on normal stream close with last usage', async () => {
  const calls = [];
  const res = passthroughUpstreamStream(sse([
    { choices: [{ delta: { content: 'hi' } }] },
    { choices: [], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } },
    '[DONE]',
  ]), {}, (usage) => calls.push(usage));
  await res.text();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 });
});
await ta('finalize runs when the client cancels mid-stream', async () => {
  let cancelled = false;
  let finalized = 0;
  const body = new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode('data: {"choices":[]}\n\n')); },
    cancel() { cancelled = true; },
  });
  const upstream = new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  const res = passthroughUpstreamStream(upstream, {}, () => { finalized++; });
  const reader = res.body.getReader();
  await reader.read();
  await reader.cancel();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(finalized, 1);
  assert.equal(cancelled, true);
});
await ta('null usage on an empty stream still finalizes (bills prompt only)', async () => {
  const calls = [];
  const res = passthroughUpstreamStream(sse(['[DONE]']), {}, (usage) => calls.push(usage));
  await res.text();
  assert.equal(calls.length, 1);
  assert.equal(calls[0], null);
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
