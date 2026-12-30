// Cohere native channel (type 34) — src/channels/cohere.js
import assert from 'node:assert/strict';
import {
  COHERE_ADAPTER, COHERE_DEFAULT_BASE_URL, cohereEndpoint, cohereAuthHeaders,
  cohereChatRequest, cohereEmbedRequest, cohereRerankRequest,
  cohereChatReply, cohereEmbedReply, cohereRerankReply, cohereUsage,
  prepareRequest, parseResponse, transformStream, mapError, softError,
} from '../src/channels/cohere.js';
import { ChannelError } from '../src/channels/common.js';
import {
  suite, streamResponse, data, event, parseSse,
  deltaText, finishReasons, toolDeltas, usageFrame, errorFrame,
} from './helpers_channels_c.mjs';

const { t, ta, done } = suite('channel: cohere');

// ---- endpoint / auth --------------------------------------------------------

t('empty base_url falls back to the public API; kinds map to v2 paths', () => {
  assert.equal(COHERE_DEFAULT_BASE_URL, 'https://api.cohere.com');
  assert.equal(cohereEndpoint(''), 'https://api.cohere.com/v2/chat');
  assert.equal(cohereEndpoint('', { kind: 'embeddings' }), 'https://api.cohere.com/v2/embed');
  assert.equal(cohereEndpoint('', { kind: 'rerank' }), 'https://api.cohere.com/v2/rerank');
});

t('a pasted version suffix is not duplicated; unknown kinds are a local 400', () => {
  assert.equal(cohereEndpoint('https://proxy.example/v1/'), 'https://proxy.example/v2/chat');
  assert.equal(cohereEndpoint('https://proxy.example/v2'), 'https://proxy.example/v2/chat');
  assert.throws(() => cohereEndpoint('', { kind: 'images/generations' }),
    (e) => e instanceof ChannelError && e.status === 400);
});

t('the key is a Bearer token and is required', () => {
  assert.deepEqual(cohereAuthHeaders({ apiKey: 'co-key' }), {
    'content-type': 'application/json', authorization: 'Bearer co-key',
  });
  assert.throws(() => cohereAuthHeaders({ apiKey: ' ' }),
    (e) => e instanceof ChannelError && e.code === 'channel_config_invalid');
});

// ---- chat request -----------------------------------------------------------

t('OpenAI parameters map to Cohere names (p clamped into 0.01–0.99)', () => {
  const out = cohereChatRequest({
    model: 'alias',
    messages: [
      { role: 'system', content: 'be brief' },
      { role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'text', text: ' there' }] },
    ],
    top_p: 1, top_k: 40, stop: ['x'], max_completion_tokens: 64, temperature: 0.3,
    response_format: { type: 'json_schema', json_schema: { name: 'o', schema: { type: 'object' } } },
  }, { model: 'command-r-plus', stream: true });

  assert.deepEqual(out, {
    model: 'command-r-plus',
    messages: [
      { role: 'system', content: 'be brief' },
      { role: 'user', content: 'hi there' },
    ],
    stream: true,
    max_tokens: 64,
    temperature: 0.3,
    p: 0.99,
    k: 40,
    stop_sequences: ['x'],
    response_format: { type: 'json_object', json_schema: { type: 'object' } },
  });
});

t('non-stream requests carry no stream flag; p is clamped at the low end too', () => {
  const out = cohereChatRequest({ messages: [{ role: 'user', content: 'hi' }], top_p: 0, stop: 'END' },
    { model: 'command-r', stream: false });
  assert.equal('stream' in out, false);
  assert.equal(out.p, 0.01);
  assert.deepEqual(out.stop_sequences, ['END']);
});

t('assistant tool calls keep their text as tool_plan; tool results keep the id', () => {
  const out = cohereChatRequest({
    messages: [
      { role: 'user', content: 'weather?' },
      {
        role: 'assistant', content: 'checking',
        tool_calls: [{
          id: 'c1', type: 'function',
          function: { name: 'get_weather', arguments: '{"city":"Paris"}' },
        }],
      },
      { role: 'tool', tool_call_id: 'c1', content: 'sunny' },
    ],
    tools: [{ type: 'function', function: { name: 'get_weather', description: 'w', parameters: { type: 'object' } } }],
    tool_choice: 'required',
  }, { model: 'command-r' });

  assert.deepEqual(out.messages[1], {
    role: 'assistant',
    tool_calls: [{
      id: 'c1', type: 'function',
      function: { name: 'get_weather', arguments: '{"city":"Paris"}' },
    }],
    tool_plan: 'checking',
  });
  assert.deepEqual(out.messages[2], { role: 'tool', tool_call_id: 'c1', content: 'sunny' });
  assert.deepEqual(out.tools, [
    { type: 'function', function: { name: 'get_weather', description: 'w', parameters: { type: 'object' } } },
  ]);
  assert.equal(out.tool_choice, 'REQUIRED');
});

t('tool_choice: none → NONE, a named function → REQUIRED, ignored without tools', () => {
  const tools = [{ type: 'function', function: { name: 'f' } }];
  const base = { messages: [{ role: 'user', content: 'x' }] };
  assert.equal(cohereChatRequest({ ...base, tools, tool_choice: 'none' }, { model: 'm' }).tool_choice, 'NONE');
  assert.equal(
    cohereChatRequest({ ...base, tools, tool_choice: { type: 'function', function: { name: 'f' } } }, { model: 'm' }).tool_choice,
    'REQUIRED',
  );
  assert.equal('tool_choice' in cohereChatRequest({ ...base, tools, tool_choice: 'auto' }, { model: 'm' }), false);
  assert.equal('tool_choice' in cohereChatRequest({ ...base, tool_choice: 'required' }, { model: 'm' }), false);
});

t('image parts are kept as content blocks', () => {
  const url = 'data:image/png;base64,QUJD';
  const out = cohereChatRequest({
    messages: [{
      role: 'user',
      content: [{ type: 'text', text: 'see' }, { type: 'image_url', image_url: { url } }],
    }],
  }, { model: 'command-a-vision' });
  assert.deepEqual(out.messages[0].content, [
    { type: 'text', text: 'see' },
    { type: 'image_url', image_url: { url } },
  ]);
});

// ---- replies ----------------------------------------------------------------

t('chat reply → chat.completion; billed_units is the billing usage', () => {
  const reply = cohereChatReply({
    id: 'abc',
    finish_reason: 'COMPLETE',
    message: { role: 'assistant', content: [{ type: 'text', text: 'Hello' }, { type: 'text', text: '!' }] },
    usage: {
      billed_units: { input_tokens: 5, output_tokens: 2 },
      tokens: { input_tokens: 70, output_tokens: 2 },
    },
  }, { model: 'command-r' });
  assert.equal(reply.id, 'chatcmpl-abc');
  assert.equal(reply.model, 'command-r');
  assert.deepEqual(reply.choices[0].message, { role: 'assistant', content: 'Hello!' });
  assert.equal(reply.choices[0].finish_reason, 'stop');
  assert.equal(reply.usage.prompt_tokens, 5);
  assert.equal(reply.usage.completion_tokens, 2);
  assert.equal(reply.usage.total_tokens, 7);
});

t('usage falls back to raw token counts; finish reasons map', () => {
  assert.equal(cohereUsage({ tokens: { input_tokens: 70, output_tokens: 3 } }).prompt_tokens, 70);
  assert.equal(cohereUsage(undefined).total_tokens, 0);
  const fin = (r) => cohereChatReply({ finish_reason: r, message: { content: [] } }).choices[0].finish_reason;
  assert.equal(fin('MAX_TOKENS'), 'length');
  assert.equal(fin('STOP_SEQUENCE'), 'stop');
  assert.equal(fin('SOMETHING_NEW'), 'stop');
});

t('tool-call reply → tool_calls, with tool_plan as the visible text', () => {
  const reply = cohereChatReply({
    finish_reason: 'TOOL_CALL',
    message: {
      role: 'assistant', tool_plan: 'I will look',
      tool_calls: [{ id: 't1', type: 'function', function: { name: 'f', arguments: '{"a":1}' } }],
    },
  });
  assert.equal(reply.choices[0].finish_reason, 'tool_calls');
  assert.equal(reply.choices[0].message.content, 'I will look');
  assert.deepEqual(reply.choices[0].message.tool_calls, [
    { id: 't1', type: 'function', function: { name: 'f', arguments: '{"a":1}' } },
  ]);
});

// ---- embeddings / rerank ----------------------------------------------------

t('embeddings request / reply', () => {
  assert.deepEqual(cohereEmbedRequest({ input: 'a' }, { model: 'embed-v4.0' }), {
    model: 'embed-v4.0', texts: ['a'], input_type: 'search_document', embedding_types: ['float'],
  });
  const withDims = cohereEmbedRequest(
    { input: ['a', 'b'], dimensions: 256, input_type: 'search_query' }, { model: 'embed-v4.0' },
  );
  assert.equal(withDims.output_dimension, 256);
  assert.equal(withDims.input_type, 'search_query');
  const reply = cohereEmbedReply(
    { embeddings: { float: [[1, 2]] }, meta: { billed_units: { input_tokens: 3 } } }, { model: 'embed-v4.0' },
  );
  assert.deepEqual(reply.data, [{ object: 'embedding', index: 0, embedding: [1, 2] }]);
  assert.deepEqual(reply.usage, { prompt_tokens: 3, total_tokens: 3 });
});

t('rerank request flattens document objects; reply has no usage object', () => {
  assert.deepEqual(
    cohereRerankRequest({ query: 'q', documents: ['a', { text: 'b' }], top_n: 1 }, { model: 'rerank-v3.5' }),
    { model: 'rerank-v3.5', query: 'q', documents: ['a', 'b'], top_n: 1 },
  );
  assert.throws(() => cohereRerankRequest({ documents: ['a'] }, { model: 'm' }),
    (e) => e instanceof ChannelError && e.status === 400);
  assert.throws(() => cohereRerankRequest({ query: 'q', documents: [{ title: 'x' }] }, { model: 'm' }),
    (e) => e instanceof ChannelError);
  const reply = cohereRerankReply({
    id: 'r1',
    results: [{ index: 1, relevance_score: 0.9 }, { index: 0, relevance_score: 0.1 }],
    meta: { billed_units: { search_units: 1 } },
  }, { model: 'rerank-v3.5' });
  assert.deepEqual(reply, {
    id: 'r1',
    results: [{ index: 1, relevance_score: 0.9 }, { index: 0, relevance_score: 0.1 }],
    model: 'rerank-v3.5',
  });
});

// ---- prepareRequest ---------------------------------------------------------

await ta('prepareRequest builds a fetch-ready request per kind', async () => {
  const chat = await prepareRequest({
    baseUrl: '', apiKey: 'co-key', model: 'command-r', stream: true,
    body: { messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(chat.url, 'https://api.cohere.com/v2/chat');
  assert.equal(chat.method, 'POST');
  assert.equal(chat.headers.authorization, 'Bearer co-key');
  assert.equal(chat.headers.accept, 'text/event-stream');
  assert.deepEqual(JSON.parse(chat.body), {
    model: 'command-r', messages: [{ role: 'user', content: 'hi' }], stream: true,
  });
  assert.equal(chat.meta.stream, true);

  const rr = await prepareRequest({
    baseUrl: '', apiKey: 'co-key', model: 'rerank-v3.5', kind: 'rerank',
    body: { query: 'q', documents: ['a'] },
  });
  assert.equal(rr.url, 'https://api.cohere.com/v2/rerank');
  const reply = parseResponse({ results: [{ index: 0, relevance_score: 0.5 }] }, { model: 'rerank-v3.5', meta: rr.meta });
  assert.deepEqual(reply.results, [{ index: 0, relevance_score: 0.5 }]);

  await assert.rejects(
    () => prepareRequest({ baseUrl: '', apiKey: '', model: 'command-r', body: { messages: [] } }),
    (e) => e instanceof ChannelError && e.local === true,
  );
});

// ---- stream -----------------------------------------------------------------

await ta('v2 SSE stream → OpenAI chunks', async () => {
  const upstream = streamResponse([
    // A chunk that yields no client frame: the pump must keep reading.
    event('message-start', { id: 'm1', type: 'message-start', delta: { message: { role: 'assistant', content: [] } } }),
    event('content-start', { type: 'content-start', index: 0, delta: { message: { content: { type: 'text', text: '' } } } }),
    event('content-delta', { type: 'content-delta', index: 0, delta: { message: { content: { text: 'Hel' } } } }),
    event('content-delta', { type: 'content-delta', index: 0, delta: { message: { content: { text: 'lo' } } } }),
    event('content-end', { type: 'content-end', index: 0 }),
    event('message-end', {
      type: 'message-end',
      delta: { finish_reason: 'COMPLETE', usage: { billed_units: { input_tokens: 4, output_tokens: 2 } } },
    }),
    data('[DONE]'),
  ]);
  const usages = [];
  const res = transformStream(upstream, { model: 'command-r', includeUsage: true, onUsage: (u) => usages.push(u) });
  const frames = parseSse(await res.text());
  assert.deepEqual(frames[0].choices[0].delta, { role: 'assistant', content: '' });
  assert.equal(deltaText(frames), 'Hello');
  assert.deepEqual(finishReasons(frames), ['stop']);
  assert.equal(usageFrame(frames).usage.prompt_tokens, 4);
  assert.equal(usageFrame(frames).usage.completion_tokens, 2);
  assert.equal(frames[frames.length - 1], '[DONE]');
  assert.equal(frames.filter((f) => f === '[DONE]').length, 1);
  assert.equal(usages.length, 1);
  assert.equal(usages[0].total_tokens, 6);
});

await ta('streamed tool calls become incremental tool_calls deltas', async () => {
  const tc = (extra) => ({ delta: { message: { tool_calls: extra } } });
  const upstream = streamResponse([
    event('tool-plan-delta', { type: 'tool-plan-delta', delta: { message: { tool_plan: 'Looking up' } } }),
    event('tool-call-start', {
      type: 'tool-call-start', index: 0,
      ...tc({ id: 't1', type: 'function', function: { name: 'f', arguments: '' } }),
    }),
    event('tool-call-delta', { type: 'tool-call-delta', index: 0, ...tc({ function: { arguments: '{"a"' } }) }),
    event('tool-call-delta', { type: 'tool-call-delta', index: 0, ...tc({ function: { arguments: ':1}' } }) }),
    event('tool-call-end', { type: 'tool-call-end', index: 0 }),
    event('message-end', { type: 'message-end', delta: { finish_reason: 'TOOL_CALL' } }),
  ]);
  const frames = parseSse(await transformStream(upstream, { model: 'command-r' }).text());
  assert.equal(deltaText(frames), 'Looking up');
  const calls = toolDeltas(frames);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[0], { index: 0, id: 't1', type: 'function', function: { name: 'f', arguments: '' } });
  assert.equal(calls.map((c) => c.function.arguments).join(''), '{"a":1}');
  assert.ok(calls.every((c) => c.index === 0));
  assert.deepEqual(finishReasons(frames), ['tool_calls']);
});

await ta('a failed generation ends the client stream with an error frame', async () => {
  const upstream = streamResponse([
    event('content-delta', { type: 'content-delta', index: 0, delta: { message: { content: { text: 'par' } } } }),
    event('message-end', { type: 'message-end', delta: { finish_reason: 'ERROR', error: 'internal failure' } }),
  ]);
  const frames = parseSse(await transformStream(upstream, { model: 'command-r' }).text());
  assert.equal(deltaText(frames), 'par');
  assert.equal(errorFrame(frames).error.message, 'internal failure');
  assert.equal(frames[frames.length - 1], '[DONE]');
});

// ---- errors -----------------------------------------------------------------

t('{message} error bodies map to OpenAI envelopes', () => {
  const e = mapError(401, { message: 'invalid api token' });
  assert.equal(e.status, 401);
  assert.equal(e.type, 'authentication_error');
  assert.equal(e.errorText, 'cohere: invalid api token');
  assert.deepEqual(e.body, {
    error: { message: 'invalid api token', type: 'authentication_error', code: null },
  });
  assert.equal(mapError(429, { message: 'trial key rate limit' }).type, 'rate_limit_error');
  assert.equal(mapError(400, { message: 'invalid request: p must be between 0.01 and 0.99' }).type, 'invalid_request_error');
});

t('softError: a bare string message is an error, a chat message object is not', () => {
  assert.equal(softError({ id: 'x', message: { role: 'assistant', content: [] } }), null);
  assert.equal(softError({ embeddings: { float: [] } }), null);
  assert.equal(softError({ message: 'oops' }).message, 'oops');
});

t('adapter object implements the unified contract', () => {
  assert.equal(COHERE_ADAPTER.id, 'cohere');
  assert.equal(COHERE_ADAPTER.channelType, 34);
  assert.equal(COHERE_ADAPTER.protocol, 'openai');
  assert.deepEqual([...COHERE_ADAPTER.kinds], ['chat', 'embeddings', 'rerank']);
  for (const fn of ['prepareRequest', 'parseResponse', 'transformStream', 'mapError', 'softError']) {
    assert.equal(typeof COHERE_ADAPTER[fn], 'function', fn);
  }
});

done();
