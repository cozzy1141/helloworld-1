import assert from 'node:assert/strict';
import {
  installProtocolConverters, toChatRequest, fromChatRequest,
  toChatReply, fromChatReply, convertReply, convertError, convertStream,
  usageToChat, usageFromChat, WIRE_RESPONSES, upstreamErrorEnvelope,
} from '../src/protocol_convert.js';
import {
  supportedConversions, adapterForRelay, WIRE_OPENAI, WIRE_ANTHROPIC, WIRE_GEMINI,
  OPENAI_ADAPTER, ANTHROPIC_ADAPTER, GEMINI_ADAPTER,
} from '../src/channel_adapter.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}
async function ta(name, fn) {
  try { await fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}

function sseResponse(lines) {
  // Join into ONE string body. A Uint8Array[] body is joined with "," (and is
  // otherwise a buggy SSE stream); a chunk-per-chunk stream is not one either.
  return new Response(lines.join(''), {
    status: 200, headers: { 'content-type': 'text/event-stream' },
  });
}
const data = (o) => `data: ${JSON.stringify(o)}\n\n`;
const event = (type, o) => `event: ${type}\ndata: ${JSON.stringify(o)}\n\n`;

// ---- registration ----------------------------------------------------------

installProtocolConverters();

t('all cross-protocol directions are registered once', () => {
  assert.deepEqual(supportedConversions().sort(), [
    'anthropic->gemini', 'anthropic->openai',
    'gemini->anthropic', 'gemini->openai',
    'openai->anthropic', 'openai->gemini',
  ]);
  installProtocolConverters(); // idempotent
  assert.equal(supportedConversions().length, 6);
});

t('channel_adapter resolves converters for every pair', () => {
  assert.equal(adapterForRelay(WIRE_OPENAI, 14), ANTHROPIC_ADAPTER);
  assert.equal(adapterForRelay(WIRE_OPENAI, 24), GEMINI_ADAPTER);
  assert.equal(adapterForRelay(WIRE_ANTHROPIC, 1), OPENAI_ADAPTER);
  assert.equal(adapterForRelay(WIRE_GEMINI, 1), OPENAI_ADAPTER);
  assert.equal(adapterForRelay(WIRE_ANTHROPIC, 24), GEMINI_ADAPTER);
  assert.equal(adapterForRelay(WIRE_GEMINI, 14), ANTHROPIC_ADAPTER);
});

// ---- OpenAI → Anthropic request -------------------------------------------

t('OpenAI request → Anthropic: system, tools, tool results, max_tokens', () => {
  const body = {
    model: 'gpt-4o',
    messages: [
      { role: 'system', content: 'be terse' },
      { role: 'user', content: 'weather?' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: 'call_1', type: 'function',
          function: { name: 'get_weather', arguments: '{"city":"Paris"}' },
        }],
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'sunny' },
    ],
    max_completion_tokens: 256,
    temperature: 0.2,
    stop: ['END'],
    tools: [{ type: 'function', function: { name: 'get_weather', parameters: { type: 'object' } } }],
    tool_choice: { type: 'function', function: { name: 'get_weather' } },
  };
  const out = fromChatRequest(WIRE_ANTHROPIC, toChatRequest(WIRE_OPENAI, body, { model: 'claude' }), {
    model: 'claude',
  });
  assert.equal(out.model, 'claude');
  assert.equal(out.system, 'be terse');
  assert.equal(out.max_tokens, 256);
  assert.deepEqual(out.stop_sequences, ['END']);
  assert.equal(out.messages[0].role, 'user');
  assert.equal(out.messages[0].content[0].text, 'weather?');
  assert.equal(out.messages[1].role, 'assistant');
  const toolUse = out.messages[1].content.find((b) => b.type === 'tool_use');
  assert.equal(toolUse.name, 'get_weather');
  assert.deepEqual(toolUse.input, { city: 'Paris' });
  const toolResult = out.messages[2].content.find((b) => b.type === 'tool_result');
  assert.equal(toolResult.tool_use_id, 'call_1');
  assert.equal(out.tools[0].name, 'get_weather');
  assert.deepEqual(out.tool_choice, { type: 'tool', name: 'get_weather' });
  assert.equal(body.messages.length, 4, 'input body must not be mutated');
});

t('OpenAI request → Anthropic always supplies the required max_tokens', () => {
  const out = fromChatRequest(WIRE_ANTHROPIC, { messages: [{ role: 'user', content: 'hi' }] }, { model: 'c' });
  assert.equal(out.max_tokens, 4096);
});

// ---- Anthropic → OpenAI request -------------------------------------------

t('Anthropic request → OpenAI: system, multi-block content, tool use/result', () => {
  const body = {
    model: 'claude',
    max_tokens: 100,
    system: 'system prompt',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'hello' }] },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'calling' },
          { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { q: 'x' } },
        ],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'answer' }] },
    ],
    stop_sequences: ['STOP'],
    tools: [{ name: 'lookup', description: 'd', input_schema: { type: 'object' } }],
    tool_choice: { type: 'any' },
  };
  const out = fromChatRequest(WIRE_OPENAI, toChatRequest(WIRE_ANTHROPIC, body, { model: 'gpt' }), {
    model: 'gpt',
  });
  assert.equal(out.messages[0].role, 'system');
  assert.equal(out.messages[0].content, 'system prompt');
  assert.equal(out.messages[1].content, 'hello');
  assert.equal(out.messages[2].tool_calls[0].function.name, 'lookup');
  assert.equal(out.messages[3].role, 'tool');
  assert.equal(out.messages[3].tool_call_id, 'toolu_1');
  assert.deepEqual(out.stop, ['STOP']);
  assert.equal(out.tools[0].function.name, 'lookup');
  assert.equal(out.tool_choice, 'required');
  assert.equal(out.max_tokens, 100);
});

// ---- OpenAI → Gemini request ----------------------------------------------

t('OpenAI request → Gemini: contents, systemInstruction, generationConfig', () => {
  const body = {
    messages: [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'draw' },
      { role: 'assistant', content: 'ok' },
    ],
    max_tokens: 64, temperature: 0.5, top_p: 0.9, stop: 'X', n: 2,
  };
  const out = fromChatRequest(WIRE_GEMINI, toChatRequest(WIRE_OPENAI, body, { model: 'g' }), { model: 'g' });
  assert.deepEqual(out.systemInstruction, { parts: [{ text: 'sys' }] });
  assert.deepEqual(out.contents[0], { role: 'user', parts: [{ text: 'draw' }] });
  assert.deepEqual(out.contents[1], { role: 'model', parts: [{ text: 'ok' }] });
  assert.equal(out.generationConfig.maxOutputTokens, 64);
  assert.equal(out.generationConfig.temperature, 0.5);
  assert.equal(out.generationConfig.topP, 0.9);
  assert.deepEqual(out.generationConfig.stopSequences, ['X']);
  assert.equal(out.generationConfig.candidateCount, 2);
  assert.equal(out.model, undefined, 'Gemini carries the model in the URL');
});

t('Gemini request → chat: systemInstruction, functionCall, generationConfig', () => {
  const body = {
    systemInstruction: { parts: [{ text: 'sys' }] },
    contents: [
      { role: 'user', parts: [{ text: 'go' }] },
      { role: 'model', parts: [{ functionCall: { name: 'f', args: { a: 1 } } }] },
      { role: 'user', parts: [{ functionResponse: { name: 'f', response: { ok: true } } }] },
    ],
    generationConfig: { maxOutputTokens: 12, temperature: 0.1 },
  };
  const out = fromChatRequest(WIRE_OPENAI, toChatRequest(WIRE_GEMINI, body, { model: 'm' }), { model: 'm' });
  assert.equal(out.messages[0].role, 'system');
  assert.equal(out.messages[1].content, 'go');
  assert.equal(out.messages[2].tool_calls[0].function.name, 'f');
  assert.equal(out.messages[3].role, 'tool');
  assert.equal(out.messages[3].tool_call_id, 'call_f');
  assert.equal(out.max_tokens, 12);
  assert.equal(out.temperature, 0.1);
});

// ---- Responses → chat -----------------------------------------------------

t('Responses request → chat: instructions, input items, function output', () => {
  const body = {
    model: 'r',
    instructions: 'be brief',
    input: [
      { role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
      { type: 'function_call', call_id: 'call_9', name: 'f', arguments: '{"x":1}' },
      { type: 'function_call_output', call_id: 'call_9', output: 'done' },
    ],
    max_output_tokens: 32,
  };
  const out = toChatRequest(WIRE_RESPONSES, body, { model: 'r' });
  assert.equal(out.messages[0].role, 'system');
  assert.equal(out.messages[1].content, 'hello');
  assert.equal(out.messages[2].tool_calls[0].id, 'call_9');
  assert.equal(out.messages[3].role, 'tool');
  assert.equal(out.max_tokens, 32);
});

// ---- replies ---------------------------------------------------------------

t('Anthropic reply → OpenAI → Anthropic preserves text, tools and cache usage', () => {
  const anth = {
    id: 'msg_1', type: 'message', role: 'assistant', model: 'claude',
    content: [
      { type: 'text', text: 'answer' },
      { type: 'tool_use', id: 'toolu_1', name: 'f', input: { a: 1 } },
    ],
    stop_reason: 'tool_use', stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 4 },
  };
  const oa = convertReply(WIRE_ANTHROPIC, WIRE_OPENAI, anth, { model: 'claude' });
  assert.equal(oa.choices[0].message.content, 'answer');
  assert.equal(oa.choices[0].message.tool_calls[0].function.name, 'f');
  assert.equal(oa.choices[0].finish_reason, 'tool_calls');
  assert.equal(oa.usage.prompt_tokens, 14, 'prompt includes cache reads');
  assert.equal(oa.usage.prompt_tokens_details.cached_tokens, 4);
  assert.equal(oa.usage.completion_tokens, 5);

  const back = convertReply(WIRE_OPENAI, WIRE_ANTHROPIC, oa, { model: 'claude' });
  assert.equal(back.content[0].text, 'answer');
  assert.equal(back.content[1].type, 'tool_use');
  assert.equal(back.stop_reason, 'tool_use');
  assert.equal(back.usage.input_tokens, 10, 'cache read split back out of prompt');
  assert.equal(back.usage.cache_read_input_tokens, 4);
});

t('Gemini reply → OpenAI maps usage and finish reason', () => {
  const gem = {
    candidates: [{ content: { role: 'model', parts: [{ text: 'hi' }] }, finishReason: 'MAX_TOKENS' }],
    usageMetadata: {
      promptTokenCount: 20, candidatesTokenCount: 6, thoughtsTokenCount: 2,
      cachedContentTokenCount: 5, totalTokenCount: 28,
    },
  };
  const oa = convertReply(WIRE_GEMINI, WIRE_OPENAI, gem, { model: 'g' });
  assert.equal(oa.choices[0].message.content, 'hi');
  assert.equal(oa.choices[0].finish_reason, 'length');
  assert.equal(oa.usage.prompt_tokens, 20);
  assert.equal(oa.usage.completion_tokens, 8);
  assert.equal(oa.usage.prompt_tokens_details.cached_tokens, 5);
  assert.equal(oa.usage.completion_tokens_details.reasoning_tokens, 2);
});

t('OpenAI reply → Gemini maps text, tool call and usageMetadata', () => {
  const oa = {
    id: 'chatcmpl-1', model: 'g',
    choices: [{
      index: 0,
      message: {
        role: 'assistant', content: 'hi',
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'f', arguments: '{"a":2}' } }],
      },
      finish_reason: 'tool_calls',
    }],
    usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
  };
  const gem = convertReply(WIRE_OPENAI, WIRE_GEMINI, oa, { model: 'g' });
  assert.equal(gem.candidates[0].content.parts[0].text, 'hi');
  assert.deepEqual(gem.candidates[0].content.parts[1].functionCall, { name: 'f', args: { a: 2 } });
  assert.equal(gem.usageMetadata.promptTokenCount, 3);
  assert.equal(gem.usageMetadata.candidatesTokenCount, 4);
});

t('chat reply → Responses object', () => {
  const oa = {
    id: 'x', model: 'gpt',
    choices: [{ index: 0, message: { role: 'assistant', content: 'text' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
  };
  const r = fromChatReply(WIRE_RESPONSES, toChatReply(WIRE_OPENAI, oa), { model: 'gpt' });
  assert.equal(r.object, 'response');
  assert.equal(r.output[0].content[0].text, 'text');
  assert.equal(r.output_text, 'text');
  assert.equal(r.usage.input_tokens, 2);
  assert.equal(r.usage.output_tokens, 3);
});

t('usage conversion round-trips cache buckets for all protocols', () => {
  const canonical = {
    prompt_tokens: 30, completion_tokens: 9, total_tokens: 39,
    prompt_tokens_details: { cached_tokens: 7, cache_creation_input_tokens: 3 },
    completion_tokens_details: { reasoning_tokens: 2 },
  };
  for (const wire of [WIRE_OPENAI, WIRE_ANTHROPIC, WIRE_GEMINI, WIRE_RESPONSES]) {
    const client = usageFromChat(wire, canonical);
    const back = usageToChat(wire, client);
    assert.equal(back.prompt_tokens, 30, wire);
    assert.equal(back.completion_tokens, 9, wire);
    assert.equal(back.prompt_tokens_details.cached_tokens, 7, wire);
    // The Anthropic wire format has no reasoning bucket, so it cannot round-trip.
    if (wire !== WIRE_ANTHROPIC) {
      assert.equal(back.completion_tokens_details.reasoning_tokens, 2, wire);
    }
  }
});

t('upstream errors are rendered in the client envelope', () => {
  assert.deepEqual(convertError(WIRE_OPENAI, { error: { message: 'nope' } }, 429), {
    error: { message: 'nope', type: 'rate_limit_error', code: null },
  });
  assert.equal(convertError(WIRE_ANTHROPIC, { error: { message: 'bad' } }, 401).error.type, 'authentication_error');
  const g = convertError(WIRE_GEMINI, { error: { message: 'quota' } }, 429);
  assert.equal(g.error.status, 'RESOURCE_EXHAUSTED');
  assert.equal(g.error.code, 429);
});

// ---- streaming -------------------------------------------------------------

async function streamText(response) {
  const res = await response;
  return res.text();
}
function parseOpenAiFrames(text) {
  return text.split('\n\n').filter(Boolean)
    .map((f) => f.replace(/^data: /, ''))
    .filter((d) => d && d !== '[DONE]')
    .map((d) => JSON.parse(d));
}

await ta('Anthropic SSE → OpenAI SSE (text, finish, usage)', async () => {
  let billed = null;
  const upstream = sseResponse([
    event('message_start', {
      type: 'message_start',
      message: { id: 'msg_1', usage: { input_tokens: 10, cache_read_input_tokens: 2 } },
    }),
    event('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    event('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hel' } }),
    event('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'lo' } }),
    event('message_delta', {
      type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 },
    }),
    event('message_stop', { type: 'message_stop' }),
  ]);
  const text = await streamText(convertStream(upstream, {
    from: WIRE_ANTHROPIC, to: WIRE_OPENAI, model: 'gpt',
    onUsage: (u) => { billed = u; },
  }));
  assert.ok(text.includes('data: [DONE]'));
  const frames = parseOpenAiFrames(text);
  assert.equal(frames.map((f) => f.choices[0].delta.content || '').join(''), 'hello');
  assert.equal(frames[frames.length - 1].choices[0].finish_reason, 'stop');
  assert.equal(billed.prompt_tokens, 12, 'input + cache read');
  assert.equal(billed.completion_tokens, 4);
});

await ta('OpenAI SSE → Anthropic SSE (event ordering, usage)', async () => {
  let billed = null;
  const upstream = sseResponse([
    data({ id: 'c1', choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] }),
    data({ id: 'c1', choices: [{ index: 0, delta: { content: 'hi' } }] }),
    data({ id: 'c1', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
    data({ id: 'c1', choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }),
    data('[DONE]'),
  ]);
  const text = await streamText(convertStream(upstream, {
    from: WIRE_OPENAI, to: WIRE_ANTHROPIC, model: 'claude',
    onUsage: (u) => { billed = u; },
  }));
  const events = text.split('\n\n').filter((b) => b.startsWith('event:'))
    .map((b) => b.split('\n')[0].replace('event: ', ''));
  assert.equal(events[0], 'message_start');
  assert.ok(events.includes('content_block_delta'));
  assert.equal(events[events.length - 2], 'message_delta');
  assert.equal(events[events.length - 1], 'message_stop');
  assert.ok(text.includes('"text_delta"'));
  assert.equal(billed.input_tokens, 3);
  assert.equal(billed.output_tokens, 2);
});

await ta('Gemini SSE → OpenAI SSE', async () => {
  let billed = null;
  const upstream = sseResponse([
    data({ candidates: [{ content: { role: 'model', parts: [{ text: 'gem' }] }, index: 0 }] }),
    data({
      candidates: [{ content: { role: 'model', parts: [{ text: 'ini' }] }, finishReason: 'STOP', index: 0 }],
      usageMetadata: { promptTokenCount: 6, candidatesTokenCount: 3, totalTokenCount: 9 },
    }),
  ]);
  const text = await streamText(convertStream(upstream, {
    from: WIRE_GEMINI, to: WIRE_OPENAI, model: 'g',
    onUsage: (u) => { billed = u; },
  }));
  const frames = parseOpenAiFrames(text);
  assert.equal(frames.map((f) => f.choices[0].delta.content || '').join(''), 'gemini');
  assert.equal(frames[frames.length - 1].choices[0].finish_reason, 'stop');
  assert.equal(billed.prompt_tokens, 6);
  assert.equal(billed.completion_tokens, 3);
});

await ta('OpenAI SSE → Gemini SSE', async () => {
  let billed = null;
  const upstream = sseResponse([
    data({ choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] }),
    data({ choices: [{ index: 0, delta: { content: 'ok' } }] }),
    data({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
    data('[DONE]'),
  ]);
  const text = await streamText(convertStream(upstream, {
    from: WIRE_OPENAI, to: WIRE_GEMINI, model: 'g',
    onUsage: (u) => { billed = u; },
  }));
  const frames = text.split('\n\n').filter(Boolean)
    .map((f) => f.replace(/^data: /, ''))
    .filter(Boolean)
    .map((d) => JSON.parse(d));
  assert.equal(frames[0].candidates[0].content.parts[0].text, 'ok');
  assert.equal(frames[frames.length - 1].candidates[0].finishReason, 'STOP');
  assert.ok(frames[frames.length - 1].usageMetadata);
  assert.equal(billed.promptTokenCount, 1, 'fallback prompt estimate');
});

await ta('OpenAI tool-call deltas are merged into one Gemini functionCall', async () => {
  const upstream = sseResponse([
    data({
      choices: [{
        index: 0,
        delta: {
          tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'f', arguments: '{"a"' } }],
        },
      }],
    }),
    data({
      choices: [{
        index: 0,
        delta: { tool_calls: [{ index: 0, function: { arguments: ':1}' } }] },
      }],
    }),
    data({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }),
    data('[DONE]'),
  ]);
  const text = await streamText(convertStream(upstream, {
    from: WIRE_OPENAI, to: WIRE_GEMINI, model: 'g',
  }));
  const frames = text.split('\n\n').filter(Boolean)
    .map((f) => f.replace(/^data: /, ''))
    .filter(Boolean)
    .map((d) => JSON.parse(d));
  const last = frames[frames.length - 1];
  assert.deepEqual(last.candidates[0].content.parts[0].functionCall, { name: 'f', args: { a: 1 } });
});

await ta('chat SSE → Responses SSE', async () => {
  let billed = null;
  const upstream = sseResponse([
    data({ choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] }),
    data({ choices: [{ index: 0, delta: { content: 'yo' } }] }),
    data({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
    data('[DONE]'),
  ]);
  const text = await streamText(convertStream(upstream, {
    from: WIRE_OPENAI, to: WIRE_RESPONSES, model: 'gpt',
    onUsage: (u) => { billed = u; },
  }));
  assert.ok(text.includes('event: response.created'));
  assert.ok(text.includes('event: response.output_text.delta'));
  assert.ok(text.includes('event: response.completed'));
  assert.ok(!text.includes('[DONE]'), 'Responses streams end on response.completed');
  assert.ok(billed.input_tokens >= 1);
});

await ta('a final data line without a trailing newline is still converted', async () => {
  const upstream = new Response(
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'tail' } }] })}`,
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );
  const text = await streamText(convertStream(upstream, {
    from: WIRE_OPENAI, to: WIRE_GEMINI, model: 'g',
  }));
  const frames = text.split('\n\n').filter(Boolean)
    .map((f) => f.replace(/^data: /, '')).filter(Boolean).map((d) => JSON.parse(d));
  assert.equal(frames[0].candidates[0].content.parts[0].text, 'tail');
  assert.ok(frames[frames.length - 1].candidates[0].finishReason);
});

await ta('attaching a converter to a failing upstream read still settles billing', async () => {
  let settled = 0;
  const broken = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(
        data({ choices: [{ index: 0, delta: { content: 'partial' } }] }),
      ));
      controller.error(new Error('upstream died'));
    },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  const res = convertStream(broken, {
    from: WIRE_OPENAI, to: WIRE_ANTHROPIC, model: 'c',
    onUsage: () => { settled += 1; },
  });
  await assert.rejects(() => res.text());
  assert.equal(settled, 1, 'finalize runs exactly once');
});

await ta('client cancellation still settles billing exactly once', async () => {
  let settled = 0;
  const upstream = sseResponse([
    data({ choices: [{ index: 0, delta: { content: 'x' } }] }),
    data({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
  ]);
  const res = convertStream(upstream, {
    from: WIRE_OPENAI, to: WIRE_GEMINI, model: 'g',
    onUsage: () => { settled += 1; },
  });
  const reader = res.body.getReader();
  await reader.read();
  await reader.cancel('client gone');
  assert.equal(settled, 1);
});

// ---- fix: Responses previous_response_id passthrough ------------------------

const responsesReq = (extra = {}) => ({
  model: 'claude-x', previous_response_id: 'resp_abc', input: 'next', ...extra,
});

t('Responses → chat keeps previous_response_id', () => {
  assert.equal(toChatRequest(WIRE_RESPONSES, responsesReq()).previous_response_id, 'resp_abc');
  assert.equal('previous_response_id' in toChatRequest(WIRE_RESPONSES, { input: 'x' }), false);
});

t('Responses previous_response_id survives the chat bridge (Anthropic/Gemini wire)', () => {
  for (const wire of [WIRE_ANTHROPIC, WIRE_GEMINI]) {
    const out = fromChatRequest(wire, toChatRequest(WIRE_RESPONSES, responsesReq(), { model: 'm' }), { model: 'm' });
    assert.equal(out.previous_response_id, 'resp_abc', wire);
  }
});

t('OpenAI chat requests do not gain a previous_response_id', () => {
  const out = fromChatRequest(WIRE_ANTHROPIC, toChatRequest(WIRE_OPENAI, { messages: [{ role: 'user', content: 'hi' }] }), { model: 'm' });
  assert.equal('previous_response_id' in out, false);
});

// ---- fix: soft error envelopes ---------------------------------------------

t('upstreamErrorEnvelope recognises OpenAI/Anthropic/Gemini/compat envelopes', () => {
  assert.equal(upstreamErrorEnvelope({ error: { message: 'boom' } }).message, 'boom');
  assert.equal(upstreamErrorEnvelope({ type: 'error', error: { type: 'overloaded_error', message: 'busy' } }).message, 'busy');
  assert.equal(upstreamErrorEnvelope({ error: { code: 429, message: 'slow down', status: 'RESOURCE_EXHAUSTED' } }).status, 429);
  assert.equal(upstreamErrorEnvelope({ code: 402, msg: 'no funds' }).status, 402);
  assert.equal(upstreamErrorEnvelope({ choices: [], error: null }), null);
  assert.equal(upstreamErrorEnvelope({ candidates: [] }), null);
  assert.equal(upstreamErrorEnvelope('[DONE]'), null);
});

t('a converted soft error is rendered in the client protocol envelope', () => {
  const openai = convertError(WIRE_RESPONSES, { error: { message: 'previous_response_id not found' } }, 404);
  assert.ok(openai.error);
  const anth = convertError(WIRE_ANTHROPIC, { error: { message: 'nope' } }, 200);
  assert.equal(anth.type, 'error');
  const gem = convertError(WIRE_GEMINI, { error: { message: 'nope' } }, 200);
  assert.equal(gem.error.status, 'UNKNOWN');
});

await ta('an upstream error frame stops a converted stream and is not settled as success', async () => {
  const upstream = sseResponse([
    data({ candidates: [{ content: { role: 'model', parts: [{ text: 'par' }] } }] }),
    data({ error: { code: 503, message: 'model overloaded', status: 'UNAVAILABLE' } }),
    data({ candidates: [{ content: { role: 'model', parts: [{ text: 'late' }] } }] }),
  ]);
  let settlement = null;
  const text = await streamText(convertStream(upstream, {
    from: WIRE_GEMINI, to: WIRE_OPENAI, model: 'g',
    onUsage: (u, ok) => { settlement = { u, ok }; },
  }));
  assert.equal(settlement.ok, false, 'finalize reports failure');
  const frames = parseOpenAiFrames(text);
  assert.ok(frames.some((f) => f.error?.message === 'model overloaded'), 'error chunk');
  assert.ok(!text.includes('late'), 'frames after the error are dropped');
  assert.ok(text.trim().endsWith('[DONE]'));
});

await ta('a failed chat SSE becomes response.failed, never response.completed', async () => {
  const upstream = sseResponse([
    data({ choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] }),
    data({ choices: [{ index: 0, delta: { content: 'half' } }] }),
    data({ error: { message: 'upstream unavailable', type: 'server_error' } }),
  ]);
  let ok = true;
  const text = await streamText(convertStream(upstream, {
    from: WIRE_OPENAI, to: WIRE_RESPONSES, model: 'gpt',
    onUsage: (u, success) => { ok = success; },
  }));
  assert.equal(ok, false);
  assert.ok(text.includes('event: response.failed'));
  assert.ok(!text.includes('event: response.completed'));
  const failed = JSON.parse(text.split('event: response.failed\ndata: ')[1].split('\n\n')[0]);
  assert.equal(failed.response.status, 'failed');
  assert.equal(failed.response.error.message, 'upstream unavailable');
});

// ---- fix: Gemini streaming function-call argument accumulation -------------

const geminiFrames = (text) => text.split('\n\n').filter(Boolean)
  .map((f) => f.replace(/^data: /, '')).filter(Boolean).map((d) => JSON.parse(d));
const openAiToolCalls = (text) => parseOpenAiFrames(text)
  .flatMap((f) => f.choices?.[0]?.delta?.tool_calls || []);
// Collapse streaming deltas per tool index the way clients do: the last full
// arguments snapshot wins (a completed-call continuation resends them whole).
const collapseToolCalls = (calls) => {
  const byIdx = new Map();
  for (const c of calls) {
    const prev = byIdx.get(c.index) || { index: c.index, function: { name: '' } };
    byIdx.set(c.index, {
      index: c.index,
      function: {
        name: c.function?.name || prev.function.name,
        arguments: c.function?.arguments !== undefined ? c.function.arguments : prev.function.arguments,
      },
    });
  }
  return [...byIdx.values()];
};

await ta('Gemini name-continuation frames merge into one tool call with combined args', async () => {
  const upstream = sseResponse([
    data({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'get_weather', args: { city: 'Paris' } } }] } }] }),
    data({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'get_weather', args: { unit: 'c' } } }] }, finishReason: 'STOP' }] }),
  ]);
  const text = await streamText(convertStream(upstream, { from: WIRE_GEMINI, to: WIRE_OPENAI, model: 'g' }));
  const calls = collapseToolCalls(openAiToolCalls(text));
  assert.equal(calls.length, 1, 'one tool call, continued at its original index');
  assert.equal(calls[0].function.name, 'get_weather');
  assert.deepEqual(JSON.parse(calls[0].function.arguments), { city: 'Paris', unit: 'c' });
});

await ta('Gemini partialArgs fragments (willContinue) are reconstructed', async () => {
  const upstream = sseResponse([
    data({ candidates: [{ content: { role: 'model', parts: [{ functionCall: {
      name: 'edit', args: { path: 'a.txt' }, partialArgs: [{ jsonPath: '$.content', stringValue: 'hello ' }], willContinue: true,
    } }] } }] }),
    data({ candidates: [{ content: { role: 'model', parts: [{ functionCall: {
      name: 'edit', partialArgs: [{ jsonPath: '$.content', stringValue: 'world' }, { jsonPath: '$.opts.n', numberValue: 2 }], willContinue: true,
    } }] } }] }),
    data({ candidates: [{ content: { role: 'model', parts: [{ functionCall: {
      name: 'edit', partialArgs: [{ jsonPath: '$.opts.flags[0]', boolValue: true }],
    } }] }, finishReason: 'STOP' }] }),
  ]);
  const text = await streamText(convertStream(upstream, { from: WIRE_GEMINI, to: WIRE_OPENAI, model: 'g' }));
  const calls = collapseToolCalls(openAiToolCalls(text));
  assert.equal(calls.length, 1, 'one call: the fragment is completed at its original index');
  assert.ok(!text.includes('"willContinue"'), 'no state leaks into the client frames');
  assert.deepEqual(JSON.parse(calls[0].function.arguments), {
    path: 'a.txt', content: 'hello world', opts: { n: 2, flags: [true] },
  });
});

await ta('unfinished Gemini argument fragments are flushed at stream end', async () => {
  const upstream = sseResponse([
    data({ candidates: [{ content: { role: 'model', parts: [{ functionCall: {
      name: 'edit', partialArgs: [{ jsonPath: '$.content', stringValue: 'partial' }], willContinue: true,
    } }] } }] }),
  ]);
  let ok = true;
  const text = await streamText(convertStream(upstream, {
    from: WIRE_GEMINI, to: WIRE_OPENAI, model: 'g', onUsage: (u, s) => { ok = s; },
  }));
  const calls = openAiToolCalls(text);
  assert.equal(calls.length, 1);
  assert.deepEqual(JSON.parse(calls[0].function.arguments), { content: 'partial' });
  assert.equal(ok, true, 'a truncated provider fragment is not an upstream failure');
});

await ta('an invalid Gemini partialArgs path fails the converted stream', async () => {
  const upstream = sseResponse([
    data({ candidates: [{ content: { role: 'model', parts: [{ functionCall: {
      name: 'edit', partialArgs: [{ jsonPath: 'content', stringValue: 'x' }], willContinue: true,
    } }] } }] }),
  ]);
  let ok = true;
  const text = await streamText(convertStream(upstream, {
    from: WIRE_GEMINI, to: WIRE_OPENAI, model: 'g', onUsage: (u, s) => { ok = s; },
  }));
  assert.equal(ok, false);
  assert.ok(parseOpenAiFrames(text).some((f) => /partialArgs/.test(f.error?.message || '')));
});

await ta('accumulated Gemini calls reach Anthropic clients as one tool_use block', async () => {
  const upstream = sseResponse([
    data({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'f', args: { a: 1 } } }] } }] }),
    data({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'g', args: { b: 2 } } }] }, finishReason: 'STOP' }] }),
  ]);
  const text = await streamText(convertStream(upstream, { from: WIRE_GEMINI, to: WIRE_ANTHROPIC, model: 'c' }));
  // Anthropic streams tool input as input_json_delta; reconstruct it per block.
  const blocks = [];
  for (const b of text.split('\n\n').filter((x) => x.startsWith('event: content_block_'))) {
    const ev = JSON.parse(b.split('\ndata: ')[1]);
    if (ev.type === 'content_block_start') blocks.push({ name: ev.content_block.name, json: '' });
    else if (ev.type === 'content_block_delta') blocks[blocks.length - 1].json += ev.delta.partial_json || '';
  }
  assert.deepEqual(blocks.map((b) => [b.name, JSON.parse(b.json || '{}')]), [['f', { a: 1 }], ['g', { b: 2 }]]);
});

console.log(`\n== RESULT: ${pass} passed, ${fail} failed ==`);
process.exit(fail ? 1 : 0);