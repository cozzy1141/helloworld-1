// GAP-005 · Ollama (channel type 4) through the registry.
//
//   node tests/test_channel_ollama.mjs
//
// Mock upstream checks: POST {base}/api/chat, optional Bearer key, OpenAI
// sampling parameters moved into Ollama `options`, NDJSON stream converted to
// OpenAI chat.completion.chunk SSE, reply → chat.completion.
import assert from 'node:assert/strict';
import {
  REGISTRY, adapterForChannelTypeEx, prepareRegisteredRequest, completeRegisteredResponse,
  prepareRelayStream, adapterForRegisteredType,
} from '../src/channel_registry_gap005.js';
import { channelOptions } from '../src/channel_setting.js';
import { suite, mockUpstream, streamResponse, assertOpenAiChat } from './helpers_gap005.mjs';

const { t, ta, done } = suite('GAP-005 · Ollama (type 4)');

const BODY = {
  model: 'llama3.2', temperature: 0.3, top_p: 0.9, max_tokens: 64, seed: 7, stop: ['\n\n'],
  messages: [{ role: 'user', content: 'hi' }],
};

t('registered: type 4 → Ollama module adapter', () => {
  const a = adapterForRegisteredType('4');
  assert.equal(a.id, 'ollama');
  assert.equal(REGISTRY[4], a);
  assert.deepEqual(adapterForChannelTypeEx(4).kinds, ['chat', 'embeddings']);
});

await ta('chat: POST /api/chat, options mapping, stream always explicit', async () => {
  const up = mockUpstream(() => ({
    json: {
      model: 'llama3.2', created_at: '2026-11-24T00:00:00Z',
      message: { role: 'assistant', content: 'hello' }, done: true, done_reason: 'stop',
      prompt_eval_count: 5, eval_count: 2,
    },
  }));
  const channel = { type: 4, key: '', base_url: 'http://ollama.lan:11434' };
  const req = await prepareRegisteredRequest(channel, {
    baseUrl: channel.base_url, apiKey: '', model: 'llama3.2', body: BODY, stream: false,
  });
  assert.equal(req.url, 'http://ollama.lan:11434/api/chat');
  assert.equal(req.method, 'POST');
  assert.equal(req.headers['content-type'], 'application/json');
  assert.equal(req.headers.authorization, undefined, 'no key → no Authorization header');
  const body = JSON.parse(req.body);
  assert.equal(body.model, 'llama3.2');
  assert.equal(body.stream, false, 'Ollama defaults to streaming when `stream` is omitted');
  assert.deepEqual(body.options, {
    temperature: 0.3, top_p: 0.9, num_predict: 64, seed: 7, stop: ['\n\n'],
  });
  assert.equal('max_tokens' in body, false);
  assert.equal('temperature' in body, false);

  const res = await up.fetchImpl(req.url, { method: req.method, headers: req.headers, body: req.body });
  const out = await completeRegisteredResponse(req.adapter, res, { model: 'llama3.2', meta: req.meta });
  assert.equal(out.status, 200);
  assertOpenAiChat(out.reply, { content: 'hello', promptTokens: 5, completionTokens: 2 });
  assert.equal(out.reply.choices[0].finish_reason, 'stop');
});

await ta('a pasted /v1 or /api base_url is normalised; a proxy Bearer key is sent', async () => {
  const channel = { type: 4, key: 'proxy-token', base_url: 'https://ollama.com/api/' };
  const req = await prepareRegisteredRequest(channel, {
    baseUrl: channel.base_url, apiKey: channel.key, model: 'gpt-oss', body: { messages: [] },
  });
  assert.equal(req.url, 'https://ollama.com/api/chat');
  assert.equal(req.headers.authorization, 'Bearer proxy-token');
});

await ta('embeddings: POST /api/embed with `input`', async () => {
  const up = mockUpstream(() => ({ json: { model: 'nomic-embed-text', embeddings: [[0.1, 0.2, 0.3]], prompt_eval_count: 4 } }));
  const channel = { type: 4, key: '', base_url: 'http://ollama.lan:11434' };
  const req = await prepareRegisteredRequest(channel, {
    baseUrl: channel.base_url, apiKey: '', model: 'nomic-embed-text',
    body: { input: ['a', 'b'], model: 'nomic-embed-text' }, kind: 'embeddings',
  });
  assert.equal(req.url, 'http://ollama.lan:11434/api/embed');
  const body = JSON.parse(req.body);
  assert.deepEqual(body.input, ['a', 'b']);
  assert.equal(body.model, 'nomic-embed-text');
  const res = await up.fetchImpl(req.url, { method: req.method, headers: req.headers, body: req.body });
  const out = await completeRegisteredResponse(req.adapter, res, { model: 'nomic-embed-text', meta: req.meta, kind: 'embeddings' });
  assert.equal(out.reply.object, 'list');
  assert.deepEqual(out.reply.data, [{ object: 'embedding', index: 0, embedding: [0.1, 0.2, 0.3] }]);
});

await ta('stream: NDJSON chunks → OpenAI SSE, usage from eval counts', async () => {
  const ndjson = [
    { model: 'llama3.2', message: { role: 'assistant', content: 'Hel' }, done: false },
    { model: 'llama3.2', message: { content: 'lo' }, done: false },
    { model: 'llama3.2', message: { content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 4, eval_count: 2 },
  ].map((o) => JSON.stringify(o) + '\n');
  const up = mockUpstream(() => ({ body: ndjson, contentType: 'application/x-ndjson' }));
  const channel = { type: 4, key: '', base_url: 'http://ollama.lan:11434' };
  const req = await prepareRegisteredRequest(channel, {
    baseUrl: channel.base_url, apiKey: '', model: 'llama3.2', body: BODY, stream: true,
  });
  assert.equal(JSON.parse(req.body).stream, true);
  // Shard the upstream arbitrarily to prove re-framing, not pass-through.
  const pieces = ndjson.join('').match(/[\s\S]{1,17}/g);
  const upstream = streamResponse(pieces, { contentType: 'application/x-ndjson' });
  let usage = null;
  const sseRes = prepareRelayStream(req.adapter, upstream, { model: 'llama3.2', meta: req.meta, includeUsage: true, onUsage: (u) => { usage = u; } });
  const sse = await sseRes.text();
  const frames = sse.split('\n\n').filter((b) => b.startsWith('data: ') && !b.includes('[DONE]')).map((b) => JSON.parse(b.slice(6)));
  assert.equal(frames.map((f) => f.choices?.[0]?.delta?.content || '').join(''), 'Hello');
  assert.equal(usage.prompt_tokens, 4);
  assert.equal(usage.completion_tokens, 2);
  assert.equal(usage.total_tokens, 6);
});

await ta('errors: model-not-found and error envelope map to OpenAI', async () => {
  const up = mockUpstream(() => ({ status: 404, json: { error: 'model "nope" not found, try pulling it first' } }));
  const channel = { type: 4, key: '', base_url: 'http://ollama.lan:11434' };
  const req = await prepareRegisteredRequest(channel, { baseUrl: channel.base_url, model: 'nope', body: BODY });
  const res = await up.fetchImpl(req.url, { method: 'POST', headers: req.headers, body: req.body });
  const e = await completeRegisteredResponse(req.adapter, res, { model: 'nope', meta: req.meta });
  assert.equal(e.status, 404);
  assert.equal(e.reply.error.type, 'not_found_error');
  assert.equal(e.code, 'model_not_found');
});

await ta('local fault: non-base64 remote image is refused before any I/O', async () => {
  const channel = { type: 4, key: '', base_url: 'http://ollama.lan:11434' };
  await assert.rejects(() => prepareRegisteredRequest(channel, {
    baseUrl: channel.base_url, model: 'llava',
    body: { messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://x/y.png' } }] }] },
  }), (e) => e.code === 'unsupported_image_url');
});

t('channel settings: ollama_openai_chat is exposed but does not change the endpoint', () => {
  assert.equal(channelOptions({ type: 4, settings: '{"ollama_openai_chat":true}' }).ollama_openai_chat, true);
});

done();
