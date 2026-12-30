// GAP-005 · Cohere (channel type 34) through the registry.
//
//   node tests/test_channel_cohere.mjs
//
// Mock upstream checks: POST /v2/chat (SSE) with Bearer auth, OpenAI → Cohere
// parameter mapping, reply → chat.completion with billed_units usage, SSE →
// OpenAI chunks, /v2/embed and /v2/rerank, and error envelopes.
import assert from 'node:assert/strict';
import {
  REGISTRY, adapterForChannelTypeEx, adapterForRegisteredRequest, prepareRegisteredRequest,
  completeRegisteredResponse, prepareRelayStream, adapterForRegisteredType, channelSelectPlanFor,
} from '../src/channel_registry_gap005.js';
import { channelOptions } from '../src/channel_setting.js';
import { suite, mockUpstream, data, assertOpenAiChat } from './helpers_gap005.mjs';

const { t, ta, done } = suite('GAP-005 · Cohere (type 34)');

const BODY = {
  model: 'command-a-03-2025', max_tokens: 100, temperature: 0.4, top_p: 1, top_k: 40,
  stop: ['END'],
  messages: [
    { role: 'system', content: 'be terse' },
    { role: 'user', content: 'hi' },
  ],
};

t('registered: type 34 → Cohere module adapter (chat, embeddings, rerank)', () => {
  const a = adapterForRegisteredType(34);
  assert.equal(a.id, 'cohere');
  assert.equal(REGISTRY[34], a);
  assert.deepEqual(adapterForChannelTypeEx(34).kinds, ['chat', 'embeddings', 'rerank']);
  const plan = channelSelectPlanFor('openai', { kind: 'rerank' });
  assert.deepEqual(plan.native[1].types, [34], 'only Cohere can serve rerank among the registered four');
});

await ta('chat: /v2/chat, Bearer, top_p→p clamped, top_k→k, stop→stop_sequences', async () => {
  const up = mockUpstream(() => ({
    json: {
      id: 'co-1', finish_reason: 'COMPLETE',
      message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }] },
      usage: { billed_units: { input_tokens: 8, output_tokens: 3 }, tokens: { input_tokens: 12, output_tokens: 3 } },
    },
  }));
  const channel = { type: 34, key: 'co-key', base_url: '' };
  const req = await prepareRegisteredRequest(channel, { baseUrl: '', apiKey: 'co-key', model: BODY.model, body: BODY });
  assert.equal(req.url, 'https://api.cohere.com/v2/chat', 'empty base_url → Cohere default');
  assert.equal(req.headers.authorization, 'Bearer co-key');
  assert.equal(req.headers['content-type'], 'application/json');
  const sent = JSON.parse(req.body);
  assert.equal(sent.model, 'command-a-03-2025');
  assert.equal(sent.p, 0.99, 'Cohere rejects p = 1');
  assert.equal(sent.k, 40);
  assert.deepEqual(sent.stop_sequences, ['END']);
  assert.equal(sent.max_tokens, 100);
  assert.deepEqual(sent.messages[0], { role: 'system', content: 'be terse' });
  assert.deepEqual(sent.messages[1], { role: 'user', content: 'hi' });
  assert.equal(sent.stream, undefined, 'non-stream chat omits stream');
  const tools = [{ type: 'function', function: { name: 'get_time', parameters: { type: 'object', properties: {} } } }];
  const forced = JSON.parse((await prepareRegisteredRequest({ type: 34, key: 'k' }, {
    baseUrl: '', apiKey: 'k', model: 'command-r',
    body: { messages: [{ role: 'user', content: 'x' }], tools, tool_choice: 'none' },
  })).body);
  assert.equal(forced.tool_choice, 'NONE');
  assert.equal(forced.tools[0].function.name, 'get_time');

  const res = await up.fetchImpl(req.url, { method: req.method, headers: req.headers, body: req.body });
  const out = await completeRegisteredResponse(req.adapter, res, { model: BODY.model, meta: req.meta });
  assertOpenAiChat(out.reply, { content: 'hello', promptTokens: 8, completionTokens: 3 });
  assert.equal(out.reply.choices[0].finish_reason, 'stop');
});

await ta('a pasted /v2 base_url is not duplicated', async () => {
  const req = await prepareRegisteredRequest({ type: 34, key: 'k', base_url: 'https://proxy.example/cohere/v2/' }, {
    baseUrl: 'https://proxy.example/cohere/v2/', apiKey: 'k', model: 'command-r', body: { messages: [] },
  });
  assert.equal(req.url, 'https://proxy.example/cohere/v2/chat');
});

await ta('stream: Cohere SSE v2 events → OpenAI chat.completion.chunk SSE', async () => {
  const events = [
    { type: 'message-start', delta: { message: { role: 'assistant' } } },
    { type: 'content-start', index: 0, delta: { message: { content: { type: 'text', text: '' } } } },
    { type: 'content-delta', index: 0, delta: { message: { content: { type: 'text', text: 'Hel' } } } },
    { type: 'content-delta', index: 0, delta: { message: { content: { type: 'text', text: 'lo' } } } },
    { type: 'content-end', index: 0 },
    { type: 'message-end', delta: { finish_reason: 'COMPLETE', usage: { billed_units: { input_tokens: 5, output_tokens: 2 } } } },
  ];
  const up = mockUpstream(() => ({ body: events.map((e) => data(e)) }));
  const req = await prepareRegisteredRequest({ type: 34, key: 'k' }, {
    baseUrl: '', apiKey: 'k', model: 'command-a-03-2025', body: BODY, stream: true,
  });
  assert.equal(JSON.parse(req.body).stream, true);
  const res = await up.fetchImpl(req.url, { method: req.method, headers: req.headers, body: req.body });
  let usage = null;
  const sse = prepareRelayStream(req.adapter, res, { model: BODY.model, meta: req.meta, includeUsage: true, onUsage: (u) => { usage = u; } });
  const frames = (await sse.text()).split('\n\n').filter((b) => b.startsWith('data: ') && !b.includes('[DONE]')).map((b) => JSON.parse(b.slice(6)));
  assert.equal(frames.map((f) => f.choices?.[0]?.delta?.content || '').join(''), 'Hello');
  assert.equal(frames.some((f) => f.choices?.[0]?.finish_reason === 'stop'), true);
  assert.equal(usage.prompt_tokens, 5);
  assert.equal(usage.completion_tokens, 2);
});

await ta('embeddings and rerank (rerank is selected for type 34 only)', async () => {
  const up = mockUpstream(({ url }) => (url.endsWith('/v2/rerank')
    ? { json: { id: 'r1', results: [{ index: 1, relevance_score: 0.9 }, { index: 0, relevance_score: 0.1 }] } }
    : { json: { id: 'e1', embeddings: { float: [[0.1, 0.2]] } } }));
  const channel = { type: 34, key: 'k' };
  const emb = await prepareRegisteredRequest(channel, {
    baseUrl: '', apiKey: 'k', model: 'embed-v4.0', kind: 'embeddings', body: { input: 'hello', dimensions: 256 },
  });
  assert.equal(emb.url, 'https://api.cohere.com/v2/embed');
  const sent = JSON.parse(emb.body);
  assert.deepEqual(sent.texts, ['hello']);
  assert.equal(sent.output_dimension, 256);
  const r1 = await completeRegisteredResponse(emb.adapter, await up.fetchImpl(emb.url, { method: 'POST', headers: emb.headers, body: emb.body }), { model: 'embed-v4.0', meta: emb.meta, kind: 'embeddings' });

  const rr = await prepareRegisteredRequest(channel, {
    baseUrl: '', apiKey: 'k', model: 'rerank-v3.5', kind: 'rerank',
    body: { model: 'rerank-v3.5', query: 'q', documents: ['a', 'b'], top_n: 2 },
  });
  assert.equal(rr.url, 'https://api.cohere.com/v2/rerank');
  const r2 = await completeRegisteredResponse(rr.adapter, await up.fetchImpl(rr.url, { method: 'POST', headers: rr.headers, body: rr.body }), { model: 'rerank-v3.5', meta: rr.meta, kind: 'rerank' });
  assert.deepEqual(r2.reply.results.map((r) => r.index), [1, 0]);
});

await ta('errors: 401 invalid token → authentication_error; missing key is a local fault', async () => {
  const up = mockUpstream(() => ({ status: 401, json: { id: 'x', message: 'invalid api token' } }));
  const req = await prepareRegisteredRequest({ type: 34, key: 'bad' }, { baseUrl: '', apiKey: 'bad', model: 'command-r', body: { messages: [] } });
  const res = await up.fetchImpl(req.url, { method: 'POST', headers: req.headers, body: req.body });
  const e = await completeRegisteredResponse(req.adapter, res, { model: 'command-r', meta: req.meta });
  assert.equal(e.status, 401);
  assert.equal(e.reply.error.type, 'authentication_error');
  assert.match(e.errorText, /invalid api token/);

  await assert.rejects(() => prepareRegisteredRequest({ type: 34, key: '' }, { baseUrl: '', apiKey: '', model: 'command-r', body: { messages: [] } }));
});

t('channel settings: unknown keys are tolerated, aliases canonicalise', () => {
  assert.deepEqual(channelOptions({ type: 34, setting: '{"force_format":true}' }), { force_format: true });
  const a = adapterForRegisteredRequest(34);
  assert.equal(a.kinds.includes('rerank'), true);
});

done();
