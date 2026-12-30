// GAP-007 remediation · MokaAI (type 44), mocked upstream only.
// MokaAI's native paths are `/chat/` and (for m3e) `/embeddings` with a
// string[] input; errors use Baidu-style error_code/error_msg.
//   node tests/test_channel_mokaai.mjs
import assert from 'node:assert/strict';
import {
  REGISTRY, adapterForRegisteredType, prepareRegisteredRequest,
  completeRegisteredResponse, prepareRelayStream,
} from '../src/channels/gap007_registry.js';
import { suite, streamResponse, assertOpenAiChat, collectStream, deltaText, finishReasons } from './helpers_gap005.mjs';

const { t, ta, done } = suite('GAP-007 · MokaAI (type 44) native protocol');

const CHANNEL = { type: 44, key: 'moka-key', base_url: 'https://moka.example.test/' };
const BODY = { messages: [{ role: 'user', content: 'hi' }], model: 'MokaBot' };

t('registration: type 44 resolves to the MokaAI adapter', () => {
  const a = adapterForRegisteredType(44);
  assert.equal(a.id, 'mokaai');
  assert.equal(REGISTRY[44], a);
  assert.deepEqual(a.kinds, ['chat', 'embeddings']);
});

await ta('chat/embeddings use native paths and native body shapes', async () => {
  const chat = await prepareRegisteredRequest(CHANNEL, { model: 'MokaBot', body: BODY });
  assert.equal(chat.url, 'https://moka.example.test/chat/');
  assert.equal(chat.headers.authorization, 'Bearer moka-key');
  assert.equal(JSON.parse(chat.body).model, 'MokaBot');

  const emb = await prepareRegisteredRequest(CHANNEL, {
    kind: 'embeddings', model: 'm3e-base', body: { input: ['a', 'b'] },
  });
  assert.equal(emb.url, 'https://moka.example.test/embeddings');
  assert.deepEqual(JSON.parse(emb.body), { input: ['a', 'b'], model: 'm3e-base' });

  // Upstream picks the path from the model prefix alone.
  const byModel = await prepareRegisteredRequest(CHANNEL, {
    model: 'm3e-large', body: { input: 'one' },
  });
  assert.equal(byModel.url, 'https://moka.example.test/embeddings');
  assert.deepEqual(JSON.parse(byModel.body).input, ['one']);
});

await ta('responses: OpenAI chat, embeddings and error_code envelopes', async () => {
  const adapter = adapterForRegisteredType(44);
  const chat = await completeRegisteredResponse(adapter, new Response(JSON.stringify({
    id: 'moka-1', object: 'chat.completion', model: 'MokaBot',
    choices: [{ index: 0, message: { role: 'assistant', content: '你好' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 2, completion_tokens: 3 },
  })), { model: 'MokaBot' });
  assertOpenAiChat(chat.reply, { content: '你好', promptTokens: 2, completionTokens: 3 });

  const emb = await completeRegisteredResponse(adapter, new Response(JSON.stringify({
    data: [{ embedding: [0.1, 0.2] }, { embedding: [0.3, 0.4] }],
  })), { kind: 'embeddings', model: 'm3e-base' });
  assert.equal(emb.reply.object, 'list');
  assert.equal(emb.reply.data.length, 2);

  const bad = await completeRegisteredResponse(adapter, new Response(JSON.stringify({
    error_code: 1001, error_msg: 'invalid model',
  })), { model: 'MokaBot' });
  assert.equal(bad.status, 502);
  assert.equal(bad.softError, true);
  assert.match(bad.errorText, /1001: invalid model/);
});

await ta('stream: MokaAI SSE frames become OpenAI chunks', async () => {
  const adapter = adapterForRegisteredType(44);
  const upstream = streamResponse([
    'data: {"choices":[{"delta":{"content":"你"},"finish_reason":""}]}\n\n',
    'data: {"choices":[{"delta":{"content":"好"},"finish_reason":"stop"}]}\n\n',
    'data: [DONE]\n\n',
  ]);
  const frames = await collectStream(prepareRelayStream(adapter, upstream, { model: 'MokaBot' }));
  assert.equal(deltaText(frames), '你好');
  assert.deepEqual(finishReasons(frames), ['stop']);
});

done();
