// GAP-007 batch 2 · Baidu Qianfan v2 (type 46), mocked upstream only.
// Covers native URL/appid headers, `-search` model rewriting, OpenAI-shaped
// replies, Qianfan error codes and SSE usage/deltas.
//
//   node tests/test_channel_baidu_v2.mjs
import assert from 'node:assert/strict';
import {
  REGISTRY, adapterForRegisteredType, prepareRegisteredRequest,
  completeRegisteredResponse, prepareRelayStream,
} from '../src/channels/gap007_registry.js';
import { suite, data, assertOpenAiChat, collectStream } from './helpers_gap005.mjs';

const { t, ta, done } = suite('GAP-007 · Baidu Qianfan v2 (type 46) native protocol');

const BODY = {
  model: 'ERNIE-4.0-8K-search',
  messages: [{ role: 'user', content: 'news?' }],
  temperature: 0.4,
};

t('registration: type 46 resolves to the Qianfan v2 adapter', () => {
  const a = adapterForRegisteredType(46);
  assert.equal(a.id, 'baidu_v2');
  assert.equal(REGISTRY[46], a);
  assert.deepEqual(a.kinds, ['chat', 'embeddings', 'rerank']);
  assert.equal(a.streamPassthrough, false);
});

await ta('request mapping: /v2/chat/completions, token|appid headers, -search rewrite', async () => {
  const req = await prepareRegisteredRequest({ type: 46, key: 'token-a|app-123' }, {
    baseUrl: '', apiKey: 'token-a|app-123', model: 'ERNIE-4.0-8K-search', body: BODY,
  });
  assert.equal(req.url, 'https://qianfan.baidubce.com/v2/chat/completions');
  assert.equal(req.headers.authorization, 'Bearer token-a');
  assert.equal(req.headers.appid, 'app-123');
  assert.equal(req.headers.accept, undefined);
  const sent = JSON.parse(req.body);
  assert.equal(sent.model, 'ERNIE-4.0-8K');
  assert.deepEqual(sent.web_search, {
    enable: true, enable_citation: true, enable_trace: true, enable_status: false,
  });
  assert.equal(sent.temperature, 0.4);

  const streamReq = await prepareRegisteredRequest({ type: 46, key: 'token-a' }, {
    baseUrl: 'https://qianfan.example.test/', apiKey: 'token-a',
    model: 'ERNIE-Speed', body: { messages: BODY.messages }, stream: true,
  });
  assert.equal(streamReq.url, 'https://qianfan.example.test/v2/chat/completions');
  assert.equal(streamReq.headers.accept, 'text/event-stream');
  assert.equal(streamReq.headers.appid, undefined, 'no appid header without one in the key');
  assert.equal(JSON.parse(streamReq.body).web_search, undefined, 'plain models are unchanged');

  const explicit = await prepareRegisteredRequest({ type: 46, key: 'token-a|app-123' }, {
    apiKey: 'token-a|app-123', model: 'ERNIE-4.0-8K-search',
    body: { ...BODY, web_search: { enable: false } },
  });
  assert.deepEqual(JSON.parse(explicit.body).web_search, { enable: false }, 'caller override wins');

  const emb = await prepareRegisteredRequest({ type: 46, key: 'token-a|app-123' }, {
    apiKey: 'token-a|app-123', model: 'embedding-v1', kind: 'embeddings',
    body: { input: ['a', 'b'] },
  });
  assert.equal(emb.url, 'https://qianfan.baidubce.com/v2/embeddings');
});

await ta('response mapping: OpenAI-shaped reply and embeddings', async () => {
  const a = adapterForRegisteredType(46);
  const reply = await completeRegisteredResponse(a, new Response(JSON.stringify({
    id: 'qf-1', created: 1700000002, model: 'ERNIE-4.0-8K',
    choices: [{ index: 0, message: { role: 'assistant', content: 'Bonjour' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 11, completion_tokens: 4, total_tokens: 15 },
  })), { model: 'ERNIE-4.0-8K', meta: { model: 'ERNIE-4.0-8K' } });
  assertOpenAiChat(reply.reply, { content: 'Bonjour', promptTokens: 11, completionTokens: 4 });

  const emb = await completeRegisteredResponse(a, new Response(JSON.stringify({
    object: 'list', model: 'embedding-v1', data: [{ embedding: [0.1, 0.2] }],
    usage: { prompt_tokens: 3 },
  })), { model: 'embedding-v1', kind: 'embeddings', meta: { model: 'embedding-v1' } });
  assert.equal(emb.reply.object, 'list');
  assert.deepEqual(emb.reply.data[0].embedding, [0.1, 0.2]);
});

await ta('error semantics: error.code / error_code survive HTTP and HTTP 200 failures', async () => {
  const a = adapterForRegisteredType(46);
  const http = await completeRegisteredResponse(a, new Response(JSON.stringify({
    error: { code: 18, message: 'rate limited' },
  }), { status: 429 }), { model: 'ERNIE-Bot' });
  assert.equal(http.status, 429);
  assert.match(http.errorText, /18: rate limited/);

  const soft = await completeRegisteredResponse(a, new Response(JSON.stringify({
    error_code: 21201, error_msg: 'invalid request',
  })), { model: 'ERNIE-Bot' });
  assert.equal(soft.softError, true);
  assert.match(soft.errorText, /21201: invalid request/);

  const ok = await completeRegisteredResponse(a, new Response(JSON.stringify({
    choices: [{ message: { content: 'ok' } }], error_code: 0,
  })), { model: 'ERNIE-Bot' });
  assert.equal(ok.softError, undefined);
  assert.equal(ok.reply.choices[0].message.content, 'ok');
});

await ta('stream parsing: Qianfan SSE deltas, finish_reason and final usage', async () => {
  const a = adapterForRegisteredType(46);
  const res = new Response([
    data({ choices: [{ delta: { content: 'Hi' } }] }),
    data({ choices: [{ delta: { content: '!' }, finish_reason: 'stop' }] }),
    data({ choices: [], usage: { prompt_tokens: 6, completion_tokens: 1 } }),
    data('[DONE]'),
  ].join(''), { headers: { 'content-type': 'text/event-stream' } });
  const frames = await collectStream(prepareRelayStream(a, res, { model: 'ERNIE-Bot', includeUsage: true }));
  const chunks = frames.filter((f) => f.object === 'chat.completion.chunk');
  assert.equal(chunks.map((c) => c.choices[0]?.delta?.content).filter(Boolean).join(''), 'Hi!');
  assert.equal(chunks.find((c) => c.choices[0]?.finish_reason)?.choices[0].finish_reason, 'stop');
  assert.equal(frames.find((f) => f.usage)?.usage.prompt_tokens, 6);
});

done();
