// GAP-007 remediation · Xinference (type 47), mocked upstream only.
// Chat/embeddings stay on the OpenAI wire (upstream maps 47 to openai.Adaptor);
// rerank uses Xinference's native `results[]` shape and prompt-only usage.
//   node tests/test_channel_xinference.mjs
import assert from 'node:assert/strict';
import {
  REGISTRY, adapterForRegisteredType, prepareRegisteredRequest,
  completeRegisteredResponse, prepareRelayStream,
} from '../src/channels/gap007_registry.js';
import { suite, streamResponse, assertOpenAiChat, collectStream, deltaText, finishReasons } from './helpers_gap005.mjs';

const { t, ta, done } = suite('GAP-007 · Xinference (type 47) native protocol');

const CHANNEL = { type: 47, key: 'xinf-key', base_url: 'http://xinf.example.test:9997/' };

t('registration: type 47 resolves to the Xinference adapter', () => {
  const a = adapterForRegisteredType(47);
  assert.equal(a.id, 'xinference');
  assert.equal(REGISTRY[47], a);
  assert.deepEqual(a.kinds, ['chat', 'embeddings', 'rerank']);
});

await ta('request mapping: /v1 paths with optional Bearer key', async () => {
  const chat = await prepareRegisteredRequest(CHANNEL, {
    model: 'glm-4', body: { messages: [{ role: 'user', content: 'hi' }], stream: false },
  });
  assert.equal(chat.url, 'http://xinf.example.test:9997/v1/chat/completions');
  assert.equal(chat.headers.authorization, 'Bearer xinf-key');
  assert.equal(JSON.parse(chat.body).model, 'glm-4');

  const rerank = await prepareRegisteredRequest(CHANNEL, {
    kind: 'rerank', model: 'bge-reranker-v2-m3',
    body: { query: 'q', documents: ['doc-a', 'doc-b'], top_n: 1, return_documents: true },
  });
  assert.equal(rerank.url, 'http://xinf.example.test:9997/v1/rerank');
  assert.equal(rerank.meta.documents.length, 2);

  const open = await prepareRegisteredRequest({ type: 47, base_url: 'http://127.0.0.1:9997' }, {
    model: 'qwen2', body: { messages: [] },
  });
  assert.equal(open.headers.authorization, undefined, 'local Xinference needs no key');
});

await ta('responses: native rerank documents, usage and OpenAI chat', async () => {
  const adapter = adapterForRegisteredType(47);
  const rerank = await completeRegisteredResponse(adapter, new Response(JSON.stringify({
    results: [
      { index: 0, relevance_score: 0.87, document: '' },
      { index: 1, relevance_score: 0.12, document: 'doc-b' },
    ],
    usage: { total_tokens: 21 },
  })), {
    kind: 'rerank', model: 'bge-reranker-v2-m3',
    meta: { documents: ['doc-a', 'doc-b'], returnDocuments: true },
  });
  assert.deepEqual(rerank.reply.results, [
    { index: 0, relevance_score: 0.87, document: 'doc-a' },
    { index: 1, relevance_score: 0.12, document: 'doc-b' },
  ]);
  assert.deepEqual(rerank.reply.usage, { prompt_tokens: 21, completion_tokens: 0, total_tokens: 21 });

  const hidden = await completeRegisteredResponse(adapter, new Response(JSON.stringify({
    results: [{ index: 0, relevance_score: 0.5, document: 'doc-a' }],
  })), { kind: 'rerank', meta: { returnDocuments: false } });
  assert.deepEqual(hidden.reply.results, [{ index: 0, relevance_score: 0.5 }]);

  const chat = await completeRegisteredResponse(adapter, new Response(JSON.stringify({
    id: 'x-1', object: 'chat.completion', model: 'glm-4',
    choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  })), { model: 'glm-4' });
  assertOpenAiChat(chat.reply, { content: 'OK', promptTokens: 1, completionTokens: 1 });
});

await ta('stream: OpenAI-shaped SSE is still rewritten uniformly', async () => {
  const adapter = adapterForRegisteredType(47);
  const upstream = streamResponse([
    'data: {"choices":[{"delta":{"content":"O"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"K"},"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":1}}\n\n',
    'data: [DONE]\n\n',
  ]);
  const frames = await collectStream(prepareRelayStream(adapter, upstream, {
    model: 'glm-4', includeUsage: true,
  }));
  assert.equal(deltaText(frames), 'OK');
  assert.deepEqual(finishReasons(frames), ['stop']);
  assert.ok(frames.some((f) => f.usage?.prompt_tokens === 2));
});

done();
