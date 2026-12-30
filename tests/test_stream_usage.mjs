// test_stream_usage.mjs — rec.usage wiring for streams that omit a usage frame.
//
// D2 lane regression guard: OpenAI only sends a `usage` object inside a stream
// when the client asked for `stream_options.include_usage`. Before this fix the
// native passthrough finalised with `null`, so `bill()` saw zero tokens: the
// consume log row was written with quota = 0 / prompt_tokens = 0 /
// completion_tokens = 0 (rec.usage 未接线). Upstream new-api bills an estimate
// from the streamed text instead (relay/channel/openai/relay-openai.go
// `!containStreamUsage` → service.ResponseText2Usage; Claude's
// HandleStreamFinalResponse fills the missing half the same way).
//
// Pure Node 22 (ReadableStream / Response / TextEncoder are global):
//   node tests/test_stream_usage.mjs
import assert from 'node:assert/strict';
import {
  mergeUsageNonZero, estimateStreamTokens, openAiStreamUsageFallback,
  anthropicStreamUsageFallback, passthroughUpstreamStream, passthroughSSE,
  STREAM_TOOL_CALL_TOKEN_ESTIMATE, ANTHROPIC_TOOL_USE_TOKEN_ESTIMATE,
} from '../src/sse.js';
import { passthroughAnthropicStream } from '../src/anthropic.js';

const enc = new TextEncoder();
const dec = new TextDecoder();

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  PASS ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + ' :: ' + (e && e.message)); }
}
async function ta(name, fn) {
  try { await fn(); pass++; console.log('  PASS ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + ' :: ' + (e && e.message)); }
}

const sseFrame = (obj) => enc.encode(`data: ${typeof obj === 'string' ? obj : JSON.stringify(obj)}\n\n`);

// Fake upstream Response whose body is scripted by the caller.
function upstream(script, status = 200) {
  return {
    status,
    headers: { get: () => null },
    body: new ReadableStream({ start(c) { script(c); } }),
  };
}
async function drain(response) {
  const reader = response.body.getReader();
  let out = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out += dec.decode(value, { stream: true });
  }
  return out;
}

// ---------------------------------------------------------------------------
console.log('== mergeUsageNonZero (upstream dto.MergeUsageNonZero) ==');
t('keeps the largest non-zero value per field', () => {
  const merged = mergeUsageNonZero(
    { prompt_tokens: 11, completion_tokens: 0 },
    { prompt_tokens: 0, completion_tokens: 7 },
  );
  assert.equal(merged.prompt_tokens, 11);
  assert.equal(merged.completion_tokens, 7);
});
t('a later partial snapshot does not truncate an earlier total', () => {
  const merged = mergeUsageNonZero({ total_tokens: 30, completion_tokens: 12 }, { completion_tokens: 3 });
  assert.equal(merged.total_tokens, 30);
  assert.equal(merged.completion_tokens, 12);
});
t('merges nested detail objects recursively', () => {
  const merged = mergeUsageNonZero(
    { prompt_tokens_details: { cached_tokens: 5 } },
    { prompt_tokens_details: { cached_tokens: 0, audio_tokens: 2 } },
  );
  assert.equal(merged.prompt_tokens_details.cached_tokens, 5);
  assert.equal(merged.prompt_tokens_details.audio_tokens, 2);
});
t('ignores null/undefined and keeps the accumulator when next is not an object', () => {
  assert.equal(mergeUsageNonZero({ prompt_tokens: 4 }, null).prompt_tokens, 4);
  assert.equal(mergeUsageNonZero(null, { prompt_tokens: 4 }).prompt_tokens, 4);
});

console.log('\n== estimateStreamTokens ==');
t('empty text is zero tokens', () => assert.equal(estimateStreamTokens(''), 0));
t('one character is at least one token', () => assert.equal(estimateStreamTokens('a'), 1));
t('uses ceil(chars / 4)', () => assert.equal(estimateStreamTokens('abcdefgh'), 2));

console.log('\n== openAiStreamUsageFallback ==');
t('prompt estimate is never zero', () => {
  assert.equal(openAiStreamUsageFallback({ promptTokens: 0, text: '' }).prompt_tokens, 1);
});
t('completion comes from the streamed text', () => {
  const u = openAiStreamUsageFallback({ promptTokens: 9, text: 'x'.repeat(40) });
  assert.equal(u.prompt_tokens, 9);
  assert.equal(u.completion_tokens, 10);
  assert.equal(u.total_tokens, 19);
});
t('each tool call costs the upstream flat estimate', () => {
  const u = openAiStreamUsageFallback({ promptTokens: 5, text: '', toolCalls: 2 });
  assert.equal(u.completion_tokens, 2 * STREAM_TOOL_CALL_TOKEN_ESTIMATE);
});

console.log('\n== anthropicStreamUsageFallback ==');
t('fills missing output from the streamed text, keeps real input', () => {
  const u = anthropicStreamUsageFallback(
    { promptTokens: 12, text: 'y'.repeat(40) },
    { input_tokens: 12, output_tokens: 0, prompt_tokens: 12, completion_tokens: 0 },
  );
  assert.equal(u.input_tokens, 12);
  assert.equal(u.output_tokens, 10);
  assert.equal(u.total_tokens, 22);
});
t('fills missing input when the provider sent no message_start usage', () => {
  const u = anthropicStreamUsageFallback({ promptTokens: 7, text: '' }, {});
  assert.equal(u.input_tokens, 7);
  assert.equal(u.output_tokens, 0);
});
t('a fully cached prompt is not treated as missing input', () => {
  const u = anthropicStreamUsageFallback(
    { promptTokens: 99, text: '' },
    { input_tokens: 0, cache_read_input_tokens: 40, output_tokens: 3 },
  );
  assert.equal(u.input_tokens, 0);
  assert.equal(u.output_tokens, 3);
});
t('each tool_use block costs the upstream flat estimate', () => {
  const u = anthropicStreamUsageFallback(
    { promptTokens: 3, text: '', toolUses: 2 },
    {},
  );
  assert.equal(u.output_tokens, 2 * ANTHROPIC_TOOL_USE_TOKEN_ESTIMATE);
});
t('complete usage is left untouched (no double count)', () => {
  const current = { input_tokens: 10, output_tokens: 20, prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 };
  const u = anthropicStreamUsageFallback({ promptTokens: 999, text: 'z'.repeat(400) }, current);
  assert.equal(u.input_tokens, 10);
  assert.equal(u.output_tokens, 20);
  assert.equal(u.total_tokens, 30);
});

// ---------------------------------------------------------------------------
console.log('\n== passthroughUpstreamStream finalize ==');
await ta('stream without usage behaves exactly as before when no fallbackPrompt is given', async () => {
  let seen;
  const up = upstream((c) => {
    c.enqueue(sseFrame({ choices: [{ delta: { content: 'hello' } }] }));
    c.enqueue(sseFrame('[DONE]'));
    c.close();
  });
  const res = passthroughUpstreamStream(up, {}, (u) => { seen = u; });
  await drain(res);
  assert.equal(seen, null);
});
await ta('usage-less stream is billed from the streamed text (rec.usage wired)', async () => {
  let seen;
  const up = upstream((c) => {
    c.enqueue(sseFrame({ choices: [{ delta: { role: 'assistant', content: '' } }] }));
    c.enqueue(sseFrame({ choices: [{ delta: { content: 'abcd' } }] }));
    c.enqueue(sseFrame({ choices: [{ delta: { content: 'efgh' } }], finish_reason: 'stop' }));
    c.enqueue(sseFrame('[DONE]'));
    c.close();
  });
  const res = passthroughUpstreamStream(up, {}, (u) => { seen = u; }, { fallbackPrompt: 6 });
  const out = await drain(res);
  assert.equal(seen.prompt_tokens, 6);
  assert.equal(seen.completion_tokens, 2); // "abcdefgh" -> ceil(8/4)
  assert.equal(seen.total_tokens, 8);
  // Billing must not alter the bytes the client receives.
  assert.ok(out.includes('"content":"abcd"'));
  assert.ok(out.includes('data: [DONE]\n\n'));
});
await ta('tool call fragments are counted once and add the flat estimate', async () => {
  let seen;
  const up = upstream((c) => {
    c.enqueue(sseFrame({ choices: [{ delta: { tool_calls: [{ id: 'call_1', function: { name: 'f', arguments: '{"a"' } }] } }] }));
    c.enqueue(sseFrame({ choices: [{ delta: { tool_calls: [{ id: 'call_1', function: { arguments: ':1}' } }] } }] }));
    c.enqueue(sseFrame('[DONE]'));
    c.close();
  });
  const res = passthroughUpstreamStream(up, {}, (u) => { seen = u; }, { fallbackPrompt: 4 });
  await drain(res);
  assert.equal(seen.prompt_tokens, 4);
  assert.equal(seen.completion_tokens, STREAM_TOOL_CALL_TOKEN_ESTIMATE);
});
await ta('a real usage frame is used verbatim (largest non-zero wins)', async () => {
  let seen;
  const up = upstream((c) => {
    c.enqueue(sseFrame({ choices: [{ delta: { content: 'hi' } }] }));
    c.enqueue(sseFrame({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 0, total_tokens: 3 } }));
    c.enqueue(sseFrame({ choices: [], usage: { prompt_tokens: 0, completion_tokens: 5, total_tokens: 5 } }));
    c.enqueue(sseFrame('[DONE]'));
    c.close();
  });
  const res = passthroughUpstreamStream(up, {}, (u) => { seen = u; }, { fallbackPrompt: 999 });
  await drain(res);
  assert.equal(seen.prompt_tokens, 3);
  assert.equal(seen.completion_tokens, 5);
});

// ---------------------------------------------------------------------------
console.log('\n== passthroughAnthropicStream finalize ==');
await ta('anthropic usage-less stream is billed from the streamed text', async () => {
  let seen;
  const up = upstream((c) => {
    c.enqueue(sseFrame({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }));
    c.enqueue(sseFrame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'abcdefgh' } }));
    c.enqueue(sseFrame({ type: 'content_block_stop', index: 0 }));
    c.enqueue(sseFrame({ type: 'message_stop' }));
    c.close();
  });
  const res = passthroughAnthropicStream(up, {}, (u) => { seen = u; }, { fallbackPrompt: 11 });
  const out = await drain(res);
  assert.equal(seen.input_tokens, 11);
  assert.equal(seen.output_tokens, 2);
  assert.equal(seen.total_tokens, 13);
  assert.ok(out.includes('text_delta'));
});
await ta('anthropic stream with real usage keeps it (no double count)', async () => {
  let seen;
  const up = upstream((c) => {
    c.enqueue(sseFrame({ type: 'message_start', message: { usage: { input_tokens: 21, cache_read_input_tokens: 8 } } }));
    c.enqueue(sseFrame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello there' } }));
    c.enqueue(sseFrame({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 13 } }));
    c.close();
  });
  const res = passthroughAnthropicStream(up, {}, (u) => { seen = u; }, { fallbackPrompt: 999 });
  await drain(res);
  assert.equal(seen.input_tokens, 21);
  assert.equal(seen.output_tokens, 13);
  assert.equal(seen.cache_read_input_tokens, 8);
});
await ta('anthropic tool_use blocks add the flat estimate when usage is missing', async () => {
  let seen;
  const up = upstream((c) => {
    c.enqueue(sseFrame({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', name: 'f' } }));
    c.enqueue(sseFrame({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{}' } }));
    c.enqueue(sseFrame({ type: 'message_stop' }));
    c.close();
  });
  const res = passthroughAnthropicStream(up, {}, (u) => { seen = u; }, { fallbackPrompt: 2 });
  await drain(res);
  assert.equal(seen.output_tokens, ANTHROPIC_TOOL_USE_TOKEN_ESTIMATE + 1); // '{}' + one block
});

// ---------------------------------------------------------------------------
console.log('\n== passthroughSSE still finalizes once on client cancel ==');
await ta('cancel after partial frames finalizes with the estimate', async () => {
  let calls = 0;
  let seen;
  const up = upstream((c) => {
    c.enqueue(sseFrame({ choices: [{ delta: { content: 'partial' } }] }));
  });
  const res = passthroughUpstreamStream(up, {}, (u) => { calls++; seen = u; }, { fallbackPrompt: 2 });
  const reader = res.body.getReader();
  await reader.read();
  await reader.cancel('client gone');
  assert.equal(calls, 1);
  assert.equal(seen.prompt_tokens, 2);
  assert.ok(seen.completion_tokens > 0);
});

console.log(`\n== test_stream_usage: ${pass} passed, ${fail} failed ==`);
if (fail) process.exit(1);
