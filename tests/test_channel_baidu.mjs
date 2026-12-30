// GAP-007 · Baidu ERNIE Bot / Wenxin Workshop (channel type 15), native
// protocol, mocked upstream only — no network, no real credentials.
//
//   node tests/test_channel_baidu.mjs
//
// Covers: client_id|client_secret → cached access_token → native chat URL and
// body, result/usage → OpenAI reply, error_code envelopes, SSE deltas, and
// the embeddings action. Token exchange is served by the same mock fetch.
import assert from 'node:assert/strict';
import {
  REGISTRY, adapterForRegisteredType, adapterForChannelTypeEx,
  prepareRegisteredRequest, completeRegisteredResponse, prepareRelayStream,
} from '../src/channels/gap007_registry.js';
import { suite, mockUpstream, data, assertOpenAiChat } from './helpers_gap005.mjs';

const { t, ta, done } = suite('GAP-007 · Baidu ERNIE (type 15) native protocol');

const BODY = {
  model: 'ERNIE-Bot-4',
  messages: [
    { role: 'system', content: 'be brief' },
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: 'hi' },
    { role: 'user', content: 'again' },
  ],
  temperature: 0.3, top_p: 0.9, frequency_penalty: 0.1, max_tokens: 1, user: 'u-1',
};

const tokenRoute = ({ url }) => url.includes('/oauth/2.0/token')
  ? { json: { access_token: 'mock-token', expires_in: 3600 } }
  : { json: { id: 'bd-1', result: 'Bonjour', created: 1700000000,
    usage: { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12 } } };

function upstream(route = tokenRoute) {
  return mockUpstream(route);
}

t('registration: type 15 resolves to the Baidu adapter with chat+embeddings', () => {
  const a = adapterForRegisteredType(15);
  assert.equal(a.id, 'baidu');
  assert.equal(REGISTRY[15], a);
  assert.deepEqual(adapterForChannelTypeEx(15).kinds, ['chat', 'embeddings']);
  assert.equal(a.streamPassthrough, false);
});

await ta('request mapping: key exchange, action URL, native body', async () => {
  const up = upstream();
  const req = await prepareRegisteredRequest({ type: 15, key: 'client-a|secret-a' }, {
    baseUrl: '', apiKey: 'client-a|secret-a', model: 'ERNIE-Bot-4', body: BODY,
    fetch: up.fetchImpl,
  });
  assert.equal(up.calls[0].url.startsWith('https://aip.baidubce.com/oauth/2.0/token?'), true);
  assert.match(up.calls[0].url, /grant_type=client_credentials/);
  assert.equal(new URL(up.calls[0].url).searchParams.get('client_id'), 'client-a');
  assert.equal(new URL(up.calls[0].url).searchParams.get('client_secret'), 'secret-a');
  assert.equal(req.url,
    'https://aip.baidubce.com/rpc/2.0/ai_custom/v1/wenxinworkshop/chat/completions_pro?access_token=mock-token');
  assert.equal(req.headers.authorization, 'Bearer client-a|secret-a');
  const sent = JSON.parse(req.body);
  assert.equal(sent.system, 'be brief');
  assert.deepEqual(sent.messages, [
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: 'hi' },
    { role: 'user', content: 'again' },
  ]);
  assert.equal(sent.temperature, 0.3);
  assert.equal(sent.top_p, 0.9);
  assert.equal(sent.penalty_score, 0.1, 'frequency_penalty → penalty_score');
  assert.equal(sent.max_output_tokens, 2, 'Baidu rejects max_output_tokens=1');
  assert.equal(sent.user_id, 'u-1');
  assert.equal(sent.stream, undefined);

  const streamReq = await prepareRegisteredRequest({ type: 15, key: 'client-a|secret-a' }, {
    baseUrl: '', apiKey: 'client-a|secret-a', model: 'ERNIE-Bot', body: BODY,
    stream: true, fetch: up.fetchImpl,
  });
  assert.match(streamReq.url, /\/chat\/completions\?access_token=/, 'ERNIE-Bot → completions action');
  assert.equal(JSON.parse(streamReq.body).stream, true);
  assert.equal(streamReq.headers.accept, 'text/event-stream');
  assert.equal(up.calls.filter((c) => c.url.includes('/oauth/2.0/token')).length, 1,
    'token is cached, not re-exchanged on the second request');
});

await ta('request mapping: embeddings action and input array', async () => {
  const up = upstream();
  const req = await prepareRegisteredRequest({ type: 15, key: 'client-b|secret-b' }, {
    baseUrl: '', apiKey: 'client-b|secret-b', model: 'Embedding-V1', kind: 'embeddings',
    body: { input: ['one', 'two'] }, fetch: up.fetchImpl,
  });
  assert.match(req.url, /\/embeddings\/embedding-v1\?access_token=/);
  assert.deepEqual(JSON.parse(req.body), { input: ['one', 'two'] });
  const res = await up.fetchImpl(req.url, { method: 'POST' });
  const vectorRes = await mockUpstream(() => ({ json: {
    data: [{ embedding: [0.1, 0.2] }], usage: { prompt_tokens: 2, total_tokens: 2 },
  } })).fetchImpl(req.url, { method: 'POST' });
  const { reply } = await completeRegisteredResponse(req.adapter, vectorRes, { model: 'Embedding-V1', kind: 'embeddings', meta: req.meta });
  assert.equal(reply.object, 'list');
  assert.deepEqual(reply.data[0].embedding, [0.1, 0.2]);
  assert.equal(reply.usage.prompt_tokens, 2);
  assert.equal(res.status, 200);
});

await ta('response mapping: result → chat.completion with usage', async () => {
  const up = upstream();
  const req = await prepareRegisteredRequest({ type: 15, key: 'client-c|secret-c' }, {
    baseUrl: '', apiKey: 'client-c|secret-c', model: 'ERNIE-Bot-4', body: BODY, fetch: up.fetchImpl,
  });
  const res = await up.fetchImpl(req.url, { method: 'POST', headers: req.headers, body: req.body });
  const { reply } = await completeRegisteredResponse(req.adapter, res, { model: 'ERNIE-Bot-4', meta: req.meta });
  assertOpenAiChat(reply, { content: 'Bonjour', promptTokens: 9, completionTokens: 3 });
  assert.equal(reply.id, 'bd-1');
  assert.equal(reply.created, 1700000000);
});

await ta('errors: token-exchange and in-body error_code keep Baidu semantics', async () => {
  const badToken = upstream(({ url }) => url.includes('/oauth/2.0/token')
    ? { status: 401, json: { error: 'invalid_client', error_description: 'unknown client id' } }
    : { json: {} });
  await assert.rejects(
    prepareRegisteredRequest({ type: 15, key: 'bad|bad' }, {
      baseUrl: '', apiKey: 'bad|bad', model: 'ERNIE-Bot-4', body: BODY, fetch: badToken.fetchImpl,
    }),
    (e) => e.status === 401 && /invalid_client: unknown client id/.test(e.message),
  );

  const up = upstream();
  const req = await prepareRegisteredRequest({ type: 15, key: 'client-d|secret-d' }, {
    baseUrl: '', apiKey: 'client-d|secret-d', model: 'ERNIE-Bot-4', body: BODY, fetch: up.fetchImpl,
  });
  const softRes = await mockUpstream(() => ({ json: { error_code: 18, error_msg: 'request has too many tokens' } }))
    .fetchImpl(req.url, { method: 'POST' });
  const soft = await completeRegisteredResponse(req.adapter, softRes, { meta: req.meta });
  assert.equal(soft.softError, true);
  assert.match(soft.errorText, /18: request has too many tokens/);
  assert.equal(soft.code, '18');

  const hardRes = await mockUpstream(() => ({ status: 429, json: { error_code: 19, error_msg: 'rate limit' } }))
    .fetchImpl(req.url, { method: 'POST' });
  const hard = await completeRegisteredResponse(req.adapter, hardRes, { meta: req.meta });
  assert.equal(hard.status, 429);
  assert.equal(hard.type, 'rate_limit_error');
});

await ta('stream: Wenxin SSE result/is_end → OpenAI chunks + final usage', async () => {
  const up = upstream();
  const req = await prepareRegisteredRequest({ type: 15, key: 'client-e|secret-e' }, {
    baseUrl: '', apiKey: 'client-e|secret-e', model: 'ERNIE-Bot-4', body: BODY,
    stream: true, fetch: up.fetchImpl,
  });
  const streamRes = await mockUpstream(() => ({
    body: [
      data({ result: 'Bon', is_end: false }),
      data({ result: 'jour', is_end: false }),
      data({ result: '', is_end: true, usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }),
    ],
  })).fetchImpl(req.url, { method: 'POST' });
  const text = await prepareRelayStream(req.adapter, streamRes, { model: 'ERNIE-Bot-4', meta: req.meta, includeUsage: true }).text();
  assert.match(text, /"content":"Bon"/);
  assert.match(text, /"content":"jour"/);
  assert.match(text, /"finish_reason":"stop"/);
  assert.match(text, /"prompt_tokens":5/);

  const errRes = await mockUpstream(() => ({ body: [data({ error_code: 4, error_msg: 'stream denied' })] }))
    .fetchImpl(req.url, { method: 'POST' });
  const errText = await prepareRelayStream(req.adapter, errRes, { meta: req.meta }).text();
  assert.match(errText, /stream denied/);
});

done();
