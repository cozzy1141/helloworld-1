// GAP-007 remediation · Ali/DashScope (type 17), mocked upstream only.
// Covers the compatible-mode chat URL/SSE header, top_p clamping, native
// multimodal embedding + rerank bodies, 200-with-code soft failures and SSE.
//   node tests/test_channel_ali.mjs
import assert from 'node:assert/strict';
import {
  REGISTRY, adapterForRegisteredType, prepareRegisteredRequest,
  completeRegisteredResponse, prepareRelayStream,
} from '../src/channels/gap007_registry.js';
import {
  suite, streamResponse, assertOpenAiChat, collectStream, deltaText, finishReasons,
} from './helpers_gap005.mjs';

const { t, ta, done } = suite('GAP-007 · Ali DashScope (type 17) native protocol');

const CHANNEL = { type: 17, key: 'sk-ali', base_url: 'https://dashscope.example.test/' };
const BODY = { messages: [{ role: 'user', content: '你好' }], top_p: 1, temperature: 0.7 };

t('registration: type 17 resolves to the DashScope adapter', () => {
  const a = adapterForRegisteredType(17);
  assert.equal(a.id, 'ali');
  assert.equal(REGISTRY[17], a);
  assert.deepEqual(a.kinds, ['chat', 'embeddings', 'rerank']);
  assert.equal(a.streamPassthrough, false);
});

await ta('compatible-mode chat: URL, Bearer key, SSE flag, top_p bounds', async () => {
  const req = await prepareRegisteredRequest(CHANNEL, { model: 'qwen-plus', body: BODY });
  assert.equal(req.url, 'https://dashscope.example.test/compatible-mode/v1/chat/completions');
  assert.equal(req.headers.authorization, 'Bearer sk-ali');
  assert.equal(req.headers['content-type'], 'application/json');
  assert.equal(req.headers['X-DashScope-SSE'], undefined);
  assert.equal(JSON.parse(req.body).top_p, 0.99);

  const streamReq = await prepareRegisteredRequest(CHANNEL, {
    model: 'qwen-plus', body: { ...BODY, top_p: 0 }, stream: true,
    options: { plugin: 'code_interpreter' },
  });
  assert.equal(streamReq.headers['X-DashScope-SSE'], 'enable');
  assert.equal(streamReq.headers['X-DashScope-Plugin'], 'code_interpreter');
  assert.equal(JSON.parse(streamReq.body).top_p, 0.01);
});

await ta('native endpoints: multimodal embeddings and text rerank', async () => {
  const emb = await prepareRegisteredRequest(CHANNEL, {
    kind: 'embeddings', model: 'multimodal-embedding-v1',
    body: { input: ['hello', { type: 'image_url', image_url: { url: 'https://img.test/a.png' } }], dimensions: 512 },
  });
  assert.equal(reqPath(emb.url), '/api/v1/services/embeddings/multimodal-embedding/multimodal-embedding');
  assert.deepEqual(JSON.parse(emb.body).input.contents, [
    { text: 'hello' }, { image: 'https://img.test/a.png' },
  ]);
  assert.equal(JSON.parse(emb.body).parameters.dimension, 512);

  const plain = await prepareRegisteredRequest(CHANNEL, {
    kind: 'embeddings', model: 'text-embedding-v3', body: { input: ['a'] },
  });
  assert.equal(reqPath(plain.url), '/compatible-mode/v1/embeddings');

  const rerank = await prepareRegisteredRequest(CHANNEL, {
    kind: 'rerank', model: 'gte-rerank-v2',
    body: { query: 'what is new api', documents: ['a', 'b'], top_n: 1 },
  });
  assert.equal(reqPath(rerank.url), '/api/v1/services/rerank/text-rerank/text-rerank');
  assert.deepEqual(JSON.parse(rerank.body), {
    model: 'gte-rerank-v2',
    input: { query: 'what is new api', documents: ['a', 'b'] },
    parameters: { top_n: 1, return_documents: true },
  });
});

await ta('responses: OpenAI chat passthrough, rerank mapping, 200-with-code failure', async () => {
  const adapter = adapterForRegisteredType(17);
  const chat = await completeRegisteredResponse(adapter, new Response(JSON.stringify({
    id: 'chat-1', object: 'chat.completion', model: 'qwen-plus',
    choices: [{ index: 0, message: { role: 'assistant', content: '你好' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 4, completion_tokens: 2 },
  })), { model: 'qwen-plus' });
  assertOpenAiChat(chat.reply, { content: '你好', promptTokens: 4, completionTokens: 2 });

  const rerank = await completeRegisteredResponse(adapter, new Response(JSON.stringify({
    output: { results: [
      { index: 1, relevance_score: 0.9, document: 'b' },
      { index: 0, relevance_score: 0.2, document: 'a' },
    ] },
    usage: { total_tokens: 12 },
  })), { kind: 'rerank', model: 'gte-rerank-v2' });
  assert.deepEqual(rerank.reply.results.map((r) => r.index), [1, 0]);
  assert.equal(rerank.reply.usage.prompt_tokens, 12);

  const soft = await completeRegisteredResponse(adapter, new Response(JSON.stringify({
    code: 'InvalidApiKey', message: 'bad key', request_id: 'req-1',
  })), { model: 'qwen-plus' });
  assert.equal(soft.status, 502);
  assert.equal(soft.softError, true);
  assert.match(soft.errorText, /InvalidApiKey: bad key/);
});

await ta('stream: DashScope SSE frames are rewritten as OpenAI chunks', async () => {
  const adapter = adapterForRegisteredType(17);
  const upstream = streamResponse([
    'data: {"choices":[{"delta":{"content":"你好"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"，世界"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":4}}\n\n',
    'data: [DONE]\n\n',
  ]);
  const sse = prepareRelayStream(adapter, upstream, { model: 'qwen-plus', includeUsage: true });
  const frames = await collectStream(sse);
  assert.equal(deltaText(frames), '你好，世界');
  assert.deepEqual(finishReasons(frames), ['stop']);
  assert.ok(frames.some((f) => f.usage?.prompt_tokens === 3));
});

function reqPath(url) {
  return new URL(url).pathname;
}

done();
