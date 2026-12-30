// GAP-007 · Dify (channel type 37) native protocol, mocked upstream only.
//
//   node tests/test_channel_dify.mjs
//
// Exercises the real registry path:
//   prepareRegisteredRequest → POST /v1/chat-messages with Dify's native body
//   completeRegisteredResponse → Dify answer → OpenAI chat.completion
//   prepareRelayStream → `event: message/...` SSE → OpenAI chunks
// and the provider's own error envelope is preserved.
import assert from 'node:assert/strict';
import {
  REGISTRY, adapterForRegisteredType, adapterForChannelTypeEx,
  prepareRegisteredRequest, completeRegisteredResponse, prepareRelayStream,
} from '../src/channels/gap007_registry.js';
import { suite, mockUpstream, data, assertOpenAiChat } from './helpers_gap005.mjs';

const { t, ta, done } = suite('GAP-007 · Dify (type 37) native protocol');

const BODY = {
  model: 'dify-app',
  messages: [
    { role: 'system', content: 'be brief' },
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: 'hi?' },
    { role: 'user', content: 'again' },
  ],
  temperature: 0.2,
};

t('registration: type 37 resolves to the Dify adapter with native chat wire', () => {
  const a = adapterForRegisteredType(37);
  assert.equal(a.id, 'dify');
  assert.equal(REGISTRY[37], a);
  assert.deepEqual(adapterForChannelTypeEx(37).kinds, ['chat']);
  assert.equal(adapterForRegisteredType(37).streamPassthrough, false);
});

await ta('request mapping: OpenAI roles → query, response_mode, Bearer auth', async () => {
  const up = mockUpstream(() => ({ json: { answer: 'ok', conversation_id: 'conv-1' } }));
  const req = await prepareRegisteredRequest({ type: 37, key: 'df-key' }, {
    baseUrl: '', apiKey: 'df-key', model: 'dify-app', body: BODY,
  });
  assert.equal(req.url, 'https://api.dify.ai/v1/chat-messages', 'empty base_url → Dify cloud default');
  assert.equal(req.method, 'POST');
  assert.equal(req.headers.authorization, 'Bearer df-key');
  assert.equal(req.headers['content-type'], 'application/json');
  const sent = JSON.parse(req.body);
  assert.equal(sent.query,
    'SYSTEM: \nbe brief\nUSER: \nhello\nASSISTANT: \nhi?\nUSER: \nagain\n');
  assert.equal(sent.response_mode, 'blocking');
  assert.equal(sent.auto_generate_name, false);
  assert.deepEqual(sent.inputs, {});
  assert.deepEqual(sent.files, []);
  assert.equal(sent.model, undefined, 'Dify has no model field in its native body');

  const streamReq = await prepareRegisteredRequest({ type: 37, key: 'df-key' }, {
    baseUrl: 'https://dify.internal/', apiKey: 'df-key', model: 'dify-app',
    body: BODY, stream: true,
  });
  assert.equal(streamReq.url, 'https://dify.internal/v1/chat-messages', 'trailing slash not duplicated');
  assert.equal(streamReq.headers.accept, 'text/event-stream');
  assert.equal(JSON.parse(streamReq.body).response_mode, 'streaming');
  assert.equal(up.calls.length, 0, 'mapping makes no upstream call');
});

await ta('request mapping: bot_type switches to workflow/completion endpoints', async () => {
  const workflow = await prepareRegisteredRequest({ type: 37, key: 'k', other: '{"bot_type":"workflow"}' }, {
    baseUrl: '', apiKey: 'k', model: 'w', body: { messages: [{ role: 'user', content: 'x' }] },
  });
  assert.equal(workflow.url, 'https://api.dify.ai/v1/workflows/run');
  const completion = await prepareRegisteredRequest({ type: 37, key: 'k', setting: { bot_type: 'completion' } }, {
    baseUrl: '', apiKey: 'k', model: 'c', body: { messages: [] },
  });
  assert.equal(completion.url, 'https://api.dify.ai/v1/completion-messages');
});

await ta('response mapping: answer + conversation_id + metadata.usage → OpenAI', async () => {
  const up = mockUpstream(() => ({
    json: {
      conversation_id: 'conv-42',
      answer: 'Hello!',
      create_at: 1700000000,
      metadata: { usage: { prompt_tokens: 11, completion_tokens: 4, total_tokens: 15 } },
    },
  }));
  const req = await prepareRegisteredRequest({ type: 37, key: 'df-key' }, {
    baseUrl: '', apiKey: 'df-key', model: 'dify-app', body: BODY,
  });
  const res = await up.fetchImpl(req.url, { method: req.method, headers: req.headers, body: req.body });
  const { reply } = await completeRegisteredResponse(req.adapter, res, { model: 'dify-app', meta: req.meta });
  assertOpenAiChat(reply, { content: 'Hello!', promptTokens: 11, completionTokens: 4 });
  assert.equal(reply.id, 'conv-42');
  assert.equal(reply.created, 1700000000);
});

await ta('errors: Dify {code,message} keeps the provider wording and code', async () => {
  const up = mockUpstream(() => ({ status: 401, json: { code: 'invalid_token', message: 'Access token is invalid' } }));
  const req = await prepareRegisteredRequest({ type: 37, key: 'bad' }, {
    baseUrl: '', apiKey: 'bad', model: 'dify-app', body: BODY,
  });
  const res = await up.fetchImpl(req.url, { method: 'POST', headers: req.headers, body: req.body });
  const out = await completeRegisteredResponse(req.adapter, res, { meta: req.meta });
  assert.equal(out.status, 401);
  assert.match(out.errorText, /dify: invalid_token: Access token is invalid/);
  assert.equal(out.code, 'invalid_token');

  // HTTP 200 with a Dify error envelope is a soft error, not a completion.
  const softRes = await mockUpstream(() => ({ json: { status: 'error', code: 'app_unavailable', message: 'busy' } }))
    .fetchImpl('https://api.dify.ai/v1/chat-messages', { method: 'POST' });
  const soft = await completeRegisteredResponse(req.adapter, softRes, { meta: req.meta });
  assert.equal(soft.softError, true);
  assert.match(soft.errorText, /app_unavailable: busy/);
});

await ta('stream: message/agent_message deltas, message_end usage, error events', async () => {
  const up = mockUpstream(() => ({
    body: [
      data({ event: 'message', answer: 'He', conversation_id: 'c1' }),
      data({ event: 'agent_message', answer: 'llo' }),
      data({ event: 'node_started', node_id: 'n1' }),
      data({ event: 'message_end', conversation_id: 'c1', metadata: { usage: { prompt_tokens: 7, completion_tokens: 2 } } }),
    ],
  }));
  const req = await prepareRegisteredRequest({ type: 37, key: 'df-key' }, {
    baseUrl: '', apiKey: 'df-key', model: 'dify-app', body: BODY, stream: true,
  });
  const res = await up.fetchImpl(req.url, { method: 'POST', headers: req.headers, body: req.body });
  const out = prepareRelayStream(req.adapter, res, { model: 'dify-app', meta: req.meta, includeUsage: true });
  const frames = await out.text();
  assert.equal((frames.match(/^data: /gm) || []).length, 6, 'role + 2 deltas + finish + usage + [DONE]');
  assert.match(frames, /"content":"He"/);
  assert.match(frames, /"content":"llo"/);
  assert.match(frames, /"finish_reason":"stop"/);
  assert.match(frames, /"prompt_tokens":7/);
  assert.doesNotMatch(frames, /node_started/);

  const errUp = mockUpstream(() => ({ body: [data({ event: 'error', message: 'workflow failed' })] }));
  const errRes = await errUp.fetchImpl('https://api.dify.ai/v1/chat-messages', { method: 'POST' });
  const errFrames = await prepareRelayStream(req.adapter, errRes, { meta: req.meta }).text();
  assert.match(errFrames, /workflow failed/);
});

done();
