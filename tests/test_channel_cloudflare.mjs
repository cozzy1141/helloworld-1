// GAP-007 · Cloudflare Workers AI (channel type 39) native protocol, mocked
// upstream only.
//
//   node tests/test_channel_cloudflare.mjs
//
// Covers: account-scoped /client/v4/accounts/{id}/ai/run/{model} URL, native
// messages body, result.response → OpenAI reply, {success:false, errors:[…]}
// envelopes, and Workers AI SSE → OpenAI chunks.
import assert from 'node:assert/strict';
import {
  REGISTRY, adapterForRegisteredType, adapterForChannelTypeEx,
  prepareRegisteredRequest, completeRegisteredResponse, prepareRelayStream,
} from '../src/channels/gap007_registry.js';
import { suite, mockUpstream, data, assertOpenAiChat } from './helpers_gap005.mjs';

const { t, ta, done } = suite('GAP-007 · Cloudflare Workers AI (type 39) native protocol');

const MODEL = '@cf/meta/llama-3.1-8b-instruct';
const BODY = {
  model: MODEL,
  messages: [
    { role: 'system', content: 'be brief' },
    { role: 'user', content: 'hello' },
  ],
  max_tokens: 64, temperature: 0.4,
};

t('registration: type 39 resolves to a chat-only Cloudflare adapter', () => {
  const a = adapterForRegisteredType(39);
  assert.equal(a.id, 'cloudflare');
  assert.equal(REGISTRY[39], a);
  assert.deepEqual(adapterForChannelTypeEx(39).kinds, ['chat']);
  assert.equal(a.streamPassthrough, false);
});

await ta('request mapping: account-scoped native run URL and messages body', async () => {
  const up = mockUpstream(() => ({ json: { success: true, result: { response: 'Hi' } } }));
  const channel = { type: 39, key: 'cf-token', other: '{"account_id":"acct-123"}' };
  const req = await prepareRegisteredRequest(channel, {
    baseUrl: '', apiKey: 'cf-token', model: MODEL, body: BODY,
  });
  assert.equal(req.url,
    `https://api.cloudflare.com/client/v4/accounts/acct-123/ai/run/${MODEL}`);
  assert.equal(req.method, 'POST');
  assert.equal(req.headers.authorization, 'Bearer cf-token');
  const sent = JSON.parse(req.body);
  assert.deepEqual(sent.messages, [
    { role: 'system', content: 'be brief' },
    { role: 'user', content: 'hello' },
  ]);
  assert.equal(sent.max_tokens, 64);
  assert.equal(sent.temperature, 0.4);
  assert.equal(sent.model, undefined, 'Workers AI model lives in the URL path');
  assert.equal(sent.stream, undefined);

  const streamReq = await prepareRegisteredRequest(channel, {
    baseUrl: 'https://cf.proxy.example/', apiKey: 'cf-token', model: MODEL, body: BODY, stream: true,
  });
  assert.equal(streamReq.url,
    `https://cf.proxy.example/client/v4/accounts/acct-123/ai/run/${MODEL}`, 'custom base respected');
  assert.equal(streamReq.headers.accept, 'text/event-stream');
  assert.equal(JSON.parse(streamReq.body).stream, true);
  assert.equal(up.calls.length, 0, 'mapping makes no upstream call');
});

await ta('request mapping: missing account id is a local config error', async () => {
  await assert.rejects(
    prepareRegisteredRequest({ type: 39, key: 'cf-token' }, {
      baseUrl: '', apiKey: 'cf-token', model: MODEL, body: BODY,
    }),
    (e) => e.local === true && /account_id/.test(e.message),
  );
});

await ta('response mapping: result.response → chat.completion', async () => {
  const up = mockUpstream(() => ({ json: {
    success: true,
    result: { response: 'Hello from Workers AI', usage: { prompt_tokens: 6, completion_tokens: 3 } },
  } }));
  const req = await prepareRegisteredRequest({ type: 39, key: 'k', setting: { account_id: 'acct-9' } }, {
    baseUrl: '', apiKey: 'k', model: MODEL, body: BODY,
  });
  const res = await up.fetchImpl(req.url, { method: 'POST', headers: req.headers, body: req.body });
  const { reply } = await completeRegisteredResponse(req.adapter, res, { model: MODEL, meta: req.meta });
  assertOpenAiChat(reply, { content: 'Hello from Workers AI', promptTokens: 6, completionTokens: 3 });
  assert.equal(reply.model, MODEL);
});

await ta('errors: Cloudflare {success:false, errors:[…]} keeps native code', async () => {
  const up = mockUpstream(() => ({ status: 403, json: {
    success: false, errors: [{ code: 10000, message: 'Invalid API token' }],
  } }));
  const req = await prepareRegisteredRequest({ type: 39, key: 'bad', other: '{"account_id":"acct-1"}' }, {
    baseUrl: '', apiKey: 'bad', model: MODEL, body: BODY,
  });
  const res = await up.fetchImpl(req.url, { method: 'POST' });
  const out = await completeRegisteredResponse(req.adapter, res, { meta: req.meta });
  assert.equal(out.status, 403);
  assert.match(out.errorText, /cloudflare: 10000: Invalid API token/);
  assert.equal(out.code, '10000');

  const softRes = await mockUpstream(() => ({ json: {
    success: false, errors: [{ code: 7003, message: 'model not found' }],
  } })).fetchImpl(req.url, { method: 'POST' });
  const soft = await completeRegisteredResponse(req.adapter, softRes, { meta: req.meta });
  assert.equal(soft.softError, true);
  assert.match(soft.errorText, /7003: model not found/);
});

await ta('stream: Workers AI SSE response deltas → OpenAI chunks', async () => {
  const up = mockUpstream(() => ({ body: [
    data({ response: 'Hel' }),
    data({ response: 'lo' }),
    data({ response: '', usage: { prompt_tokens: 4, completion_tokens: 2 } }),
    data('[DONE]'),
  ] }));
  const req = await prepareRegisteredRequest({ type: 39, key: 'k', other: '{"account_id":"acct-2"}' }, {
    baseUrl: '', apiKey: 'k', model: MODEL, body: BODY, stream: true,
  });
  const res = await up.fetchImpl(req.url, { method: 'POST', headers: req.headers, body: req.body });
  const text = await prepareRelayStream(req.adapter, res, { model: MODEL, meta: req.meta, includeUsage: true }).text();
  assert.match(text, /"content":"Hel"/);
  assert.match(text, /"content":"lo"/);
  assert.match(text, /"prompt_tokens":4/);
  assert.match(text, /data: \[DONE\]/);

  const errRes = await mockUpstream(() => ({ body: [data({ success: false, errors: [{ code: 10000, message: 'token revoked' }] })] }))
    .fetchImpl(req.url, { method: 'POST' });
  const errText = await prepareRelayStream(req.adapter, errRes, { meta: req.meta }).text();
  assert.match(errText, /token revoked/);
});

done();
