// Ollama native channel (type 4) — src/channels/ollama.js
import assert from 'node:assert/strict';
import {
  OLLAMA_ADAPTER, ollamaEndpoint, ollamaAuthHeaders,
  ollamaChatRequest, ollamaEmbedRequest, ollamaChatReply, ollamaEmbedReply,
  prepareRequest, parseResponse, transformStream, mapError, softError,
} from '../src/channels/ollama.js';
import { ChannelError } from '../src/channels/common.js';
import {
  suite, streamResponse, failingResponse, parseSse,
  deltaText, deltaReasoning, finishReasons, toolDeltas, usageFrame, errorFrame,
} from './helpers_channels_c.mjs';

const { t, ta, done } = suite('channel: ollama');
const BASE = 'http://ollama.internal:11434';
const line = (o) => JSON.stringify(o) + '\n';

// ---- endpoint / auth --------------------------------------------------------

t('chat and embeddings use the native /api paths', () => {
  assert.equal(ollamaEndpoint(`${BASE}/`), `${BASE}/api/chat`);
  assert.equal(ollamaEndpoint(BASE, { kind: 'embeddings' }), `${BASE}/api/embed`);
});

t('a pasted /v1 or /api suffix is not duplicated', () => {
  assert.equal(ollamaEndpoint(`${BASE}/v1`), `${BASE}/api/chat`);
  assert.equal(ollamaEndpoint(`${BASE}/api/`), `${BASE}/api/chat`);
});

t('missing base_url and unknown kinds are local faults', () => {
  assert.throws(() => ollamaEndpoint(''),
    (e) => e instanceof ChannelError && e.code === 'channel_config_invalid');
  assert.throws(() => ollamaEndpoint(BASE, { kind: 'rerank' }),
    (e) => e instanceof ChannelError && e.status === 400);
});

t('the key is optional; when present it is a Bearer token', () => {
  assert.deepEqual(ollamaAuthHeaders({ apiKey: '' }), { 'content-type': 'application/json' });
  assert.deepEqual(ollamaAuthHeaders({ apiKey: 'tok' }), {
    'content-type': 'application/json', authorization: 'Bearer tok',
  });
});

// ---- chat request -----------------------------------------------------------

t('sampling parameters move under options; stream is always explicit', () => {
  const out = ollamaChatRequest({
    model: 'x',
    messages: [
      { role: 'system', content: 's' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'look' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } },
        ],
      },
    ],
    temperature: 0.2, top_p: 0.9, max_tokens: 50, stop: 'END', seed: 7,
    response_format: { type: 'json_object' },
  }, { model: 'llama3.2', stream: false });

  assert.equal(out.model, 'llama3.2');
  assert.equal(out.stream, false);
  assert.deepEqual(out.messages, [
    { role: 'system', content: 's' },
    { role: 'user', content: 'look', images: ['QUJD'] },
  ]);
  assert.deepEqual(out.options, {
    temperature: 0.2, top_p: 0.9, seed: 7, num_predict: 50, stop: ['END'],
  });
  assert.equal(out.format, 'json');
});

t('max_completion_tokens wins over max_tokens; no options key when unset', () => {
  const a = ollamaChatRequest({ messages: [], max_tokens: 5, max_completion_tokens: 9 }, { model: 'm' });
  assert.deepEqual(a.options, { num_predict: 9 });
  const b = ollamaChatRequest({ messages: [{ role: 'user', content: 'hi' }] }, { model: 'm', stream: true });
  assert.equal('options' in b, false);
  assert.equal(b.stream, true);
});

t('json_schema response_format becomes a schema-valued format', () => {
  const schema = { type: 'object', properties: { a: { type: 'number' } } };
  const out = ollamaChatRequest({
    messages: [], response_format: { type: 'json_schema', json_schema: { name: 'o', schema } },
  }, { model: 'm' });
  assert.deepEqual(out.format, schema);
});

t('tool calls: arguments become objects and results carry tool_name', () => {
  const out = ollamaChatRequest({
    messages: [
      { role: 'user', content: 'weather?' },
      {
        role: 'assistant', content: null,
        tool_calls: [{
          id: 'call_1', type: 'function',
          function: { name: 'get_weather', arguments: '{"city":"Paris"}' },
        }],
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'sunny' },
    ],
    tools: [
      { type: 'function', function: { name: 'get_weather', parameters: { type: 'object' } } },
      { type: 'web_search' },
    ],
  }, { model: 'm' });

  assert.deepEqual(out.messages[1], {
    role: 'assistant', content: '',
    tool_calls: [{ function: { name: 'get_weather', arguments: { city: 'Paris' } } }],
  });
  assert.deepEqual(out.messages[2], { role: 'tool', content: 'sunny', tool_name: 'get_weather' });
  assert.deepEqual(out.tools, [
    { type: 'function', function: { name: 'get_weather', parameters: { type: 'object' } } },
  ]);
});

t('malformed tool arguments degrade to an empty object', () => {
  const out = ollamaChatRequest({
    messages: [{
      role: 'assistant', content: '',
      tool_calls: [{ id: 'c', type: 'function', function: { name: 'f', arguments: '{oops' } }],
    }],
  }, { model: 'm' });
  assert.deepEqual(out.messages[0].tool_calls, [{ function: { name: 'f', arguments: {} } }]);
});

t('roles are normalised (developer → system, unknown → user)', () => {
  const out = ollamaChatRequest({
    messages: [{ role: 'developer', content: 'd' }, { role: 'critic', content: 'c' }],
  }, { model: 'm' });
  assert.deepEqual(out.messages.map((m) => m.role), ['system', 'user']);
});

t('remote image URLs are refused instead of silently dropped', () => {
  assert.throws(() => ollamaChatRequest({
    messages: [{
      role: 'user',
      content: [{ type: 'image_url', image_url: { url: 'https://example.com/a.png' } }],
    }],
  }, { model: 'm' }), (e) => e instanceof ChannelError && e.status === 400 && e.code === 'unsupported_image_url');
});

t('think / keep_alive pass through; model is required', () => {
  const out = ollamaChatRequest({ messages: [], think: true, keep_alive: '5m' }, { model: 'm' });
  assert.equal(out.think, true);
  assert.equal(out.keep_alive, '5m');
  assert.throws(() => ollamaChatRequest({ messages: [] }, {}), (e) => e instanceof ChannelError);
});

// ---- replies ----------------------------------------------------------------

t('chat reply → chat.completion with usage from eval counts', () => {
  const reply = ollamaChatReply({
    model: 'llama3.2',
    message: { role: 'assistant', content: 'hello', thinking: 'hmm' },
    done: true, done_reason: 'stop', prompt_eval_count: 11, eval_count: 5,
  }, { model: 'client-model' });
  assert.equal(reply.object, 'chat.completion');
  assert.equal(reply.model, 'client-model');
  assert.deepEqual(reply.choices[0].message, {
    role: 'assistant', content: 'hello', reasoning_content: 'hmm',
  });
  assert.equal(reply.choices[0].finish_reason, 'stop');
  assert.equal(reply.usage.prompt_tokens, 11);
  assert.equal(reply.usage.completion_tokens, 5);
  assert.equal(reply.usage.total_tokens, 16);
});

t('done_reason length → length; tool calls → tool_calls with string arguments', () => {
  assert.equal(
    ollamaChatReply({ message: { content: 'x' }, done_reason: 'length' }).choices[0].finish_reason,
    'length',
  );
  const reply = ollamaChatReply({
    message: { role: 'assistant', content: '', tool_calls: [{ function: { name: 'f', arguments: { a: 1 } } }] },
    done: true, done_reason: 'stop',
  });
  const call = reply.choices[0].message.tool_calls[0];
  assert.equal(reply.choices[0].finish_reason, 'tool_calls');
  assert.equal(call.type, 'function');
  assert.ok(call.id.startsWith('call_'));
  assert.deepEqual(call.function, { name: 'f', arguments: '{"a":1}' });
});

// ---- embeddings -------------------------------------------------------------

t('embeddings request / reply', () => {
  assert.deepEqual(
    ollamaEmbedRequest({ input: ['a', 'b'], dimensions: 256 }, { model: 'nomic' }),
    { model: 'nomic', input: ['a', 'b'], dimensions: 256 },
  );
  assert.deepEqual(ollamaEmbedRequest({ input: 'a' }, { model: 'nomic' }), { model: 'nomic', input: 'a' });
  const reply = ollamaEmbedReply({ embeddings: [[0.1], [0.2]], prompt_eval_count: 4 }, { model: 'nomic' });
  assert.equal(reply.object, 'list');
  assert.deepEqual(reply.data[1], { object: 'embedding', index: 1, embedding: [0.2] });
  assert.deepEqual(reply.usage, { prompt_tokens: 4, total_tokens: 4 });
});

t('token-id embedding input is rejected locally', () => {
  assert.throws(() => ollamaEmbedRequest({ input: [[1, 2, 3]] }, { model: 'nomic' }),
    (e) => e instanceof ChannelError && e.status === 400);
});

// ---- prepareRequest / parseResponse ----------------------------------------

await ta('prepareRequest builds a fetch-ready request per kind', async () => {
  const chat = await prepareRequest({
    baseUrl: BASE, apiKey: '', model: 'llama3.2', stream: false,
    body: { model: 'alias', messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(chat.url, `${BASE}/api/chat`);
  assert.equal(chat.method, 'POST');
  assert.equal(chat.headers.authorization, undefined);
  assert.deepEqual(JSON.parse(chat.body), {
    model: 'llama3.2', messages: [{ role: 'user', content: 'hi' }], stream: false,
  });
  assert.equal(chat.meta.kind, 'chat');

  const emb = await prepareRequest({
    baseUrl: BASE, apiKey: 'tok', model: 'nomic', kind: 'embeddings', body: { input: 'a' },
  });
  assert.equal(emb.url, `${BASE}/api/embed`);
  assert.equal(emb.headers.authorization, 'Bearer tok');
  const reply = parseResponse({ embeddings: [[1, 2]] }, { model: 'nomic', meta: emb.meta });
  assert.deepEqual(reply.data[0].embedding, [1, 2]);
});

// ---- stream -----------------------------------------------------------------

await ta('NDJSON stream → OpenAI chunks, across arbitrary chunk boundaries', async () => {
  const l1 = line({ model: 'm', message: { role: 'assistant', content: 'Hel' }, done: false });
  const l2 = line({ message: { role: 'assistant', content: 'lo' }, done: false });
  const l3 = line({
    message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop',
    prompt_eval_count: 9, eval_count: 2,
  });
  // The first chunk holds no complete line: the pump must keep reading
  // instead of returning from pull() with nothing enqueued.
  const upstream = streamResponse(
    [l1.slice(0, 10), l1.slice(10) + l2.slice(0, 5), l2.slice(5), l3],
    { contentType: 'application/x-ndjson' },
  );
  const usages = [];
  const res = transformStream(upstream, {
    model: 'client-model', id: 'chatcmpl-1', created: 123, includeUsage: true,
    onUsage: (u) => usages.push(u),
  });
  assert.equal(res.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  const frames = parseSse(await res.text());

  assert.deepEqual(frames[0], {
    id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 123, model: 'client-model',
    choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
  });
  assert.equal(deltaText(frames), 'Hello');
  assert.deepEqual(finishReasons(frames), ['stop']);
  assert.equal(usageFrame(frames).usage.prompt_tokens, 9);
  assert.equal(usageFrame(frames).usage.completion_tokens, 2);
  assert.equal(frames[frames.length - 1], '[DONE]');
  assert.equal(usages.length, 1);
  assert.equal(usages[0].total_tokens, 11);
});

await ta('usage frame is omitted unless the client asked for it', async () => {
  const upstream = streamResponse([
    line({ message: { content: 'a' }, done: false }),
    line({ message: { content: '' }, done: true, done_reason: 'length', prompt_eval_count: 1, eval_count: 1 }),
  ]);
  const frames = parseSse(await transformStream(upstream, { model: 'm' }).text());
  assert.equal(usageFrame(frames), null);
  assert.deepEqual(finishReasons(frames), ['length']);
});

await ta('thinking and whole tool calls stream as reasoning / tool_calls deltas', async () => {
  const upstream = streamResponse([
    line({ message: { role: 'assistant', content: '', thinking: 'plan' }, done: false }),
    line({
      message: { role: 'assistant', content: '', tool_calls: [{ function: { name: 'f', arguments: { a: 1 } } }] },
      done: false,
    }),
    line({ message: { content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 3, eval_count: 4 }),
  ]);
  const frames = parseSse(await transformStream(upstream, { model: 'm' }).text());
  assert.equal(deltaReasoning(frames), 'plan');
  const calls = toolDeltas(frames);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].index, 0);
  assert.equal(calls[0].type, 'function');
  assert.deepEqual(calls[0].function, { name: 'f', arguments: '{"a":1}' });
  assert.deepEqual(finishReasons(frames), ['tool_calls']);
});

await ta('an in-stream error ends the client stream with an error frame', async () => {
  const upstream = streamResponse([
    line({ message: { content: 'par' }, done: false }),
    line({ error: 'model runner has unexpectedly stopped' }),
  ]);
  const usages = [];
  const frames = parseSse(await transformStream(upstream, {
    model: 'm', fallbackUsage: { prompt_tokens: 6 }, onUsage: (u) => usages.push(u),
  }).text());
  assert.equal(deltaText(frames), 'par');
  assert.equal(errorFrame(frames).error.message, 'model runner has unexpectedly stopped');
  assert.equal(frames[frames.length - 1], '[DONE]');
  assert.equal(usages.length, 1);
  assert.equal(usages[0].prompt_tokens, 6);
});

await ta('an upstream read failure still settles usage exactly once', async () => {
  const upstream = failingResponse([line({ message: { content: 'a' }, done: false })]);
  const usages = [];
  const res = transformStream(upstream, { model: 'm', onUsage: (u) => usages.push(u) });
  await assert.rejects(() => res.text());
  assert.equal(usages.length, 1);
});

await ta('a client cancel settles usage exactly once', async () => {
  const upstream = streamResponse([
    line({ message: { content: 'a' }, done: false }),
    line({ message: { content: 'b' }, done: false }),
    line({ message: { content: 'c' }, done: false }),
  ]);
  const usages = [];
  const res = transformStream(upstream, { model: 'm', onUsage: (u) => usages.push(u) });
  const reader = res.body.getReader();
  await reader.read();
  await reader.cancel();
  assert.equal(usages.length, 1);
});

// ---- errors -----------------------------------------------------------------

t('string error bodies map to OpenAI envelopes', () => {
  const e = mapError(404, { error: "model 'nope' not found" });
  assert.equal(e.status, 404);
  assert.equal(e.type, 'not_found_error');
  assert.equal(e.code, 'model_not_found');
  assert.equal(e.errorText, "ollama: model 'nope' not found");
  assert.deepEqual(e.body, {
    error: { message: "model 'nope' not found", type: 'not_found_error', code: 'model_not_found' },
  });
  assert.equal(mapError(500, { error: 'boom' }).type, 'api_error');
  assert.equal(mapError(401, 'unauthorized').type, 'authentication_error');
});

t('softError spots {error} inside an HTTP 200 body', () => {
  assert.equal(softError({ message: { content: 'ok' }, done: true }), null);
  assert.equal(softError({ error: 'oops' }).status, 502);
});

t('adapter object implements the unified contract', () => {
  assert.equal(OLLAMA_ADAPTER.id, 'ollama');
  assert.equal(OLLAMA_ADAPTER.channelType, 4);
  assert.equal(OLLAMA_ADAPTER.protocol, 'openai');
  assert.deepEqual([...OLLAMA_ADAPTER.kinds], ['chat', 'embeddings']);
  for (const fn of ['prepareRequest', 'parseResponse', 'transformStream', 'mapError', 'softError']) {
    assert.equal(typeof OLLAMA_ADAPTER[fn], 'function', fn);
  }
});

done();
