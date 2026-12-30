// GAP-007 batch 2 · Tencent Hunyuan TC3 native protocol (type 23), mocked
// upstream only. Verifies request mapping (capitalised DTO + TC3 signature),
// response mapping, native error semantics and SSE stream rewriting.
//
//   node tests/test_channel_tencent.mjs
import assert from 'node:assert/strict';
import {
  REGISTRY, adapterForRegisteredType, prepareRegisteredRequest,
  completeRegisteredResponse, prepareRelayStream,
} from '../src/channels/gap007_registry.js';
import { prepareRequest as tencentPrepare } from '../src/channels/tencent.js';
import { suite, data, mockUpstream, assertOpenAiChat, collectStream } from './helpers_gap005.mjs';

const { t, ta, done } = suite('GAP-007 · Tencent Hunyuan (type 23) native protocol');

const BODY = {
  model: 'hunyuan-pro',
  messages: [
    { role: 'system', content: 'brief' },
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: 'hi' },
    { role: 'user', content: 'again' },
  ],
  temperature: 0.2, top_p: 0.8,
};
const KEY = '1300000001|secret-id|secret-key';

t('registration: type 23 resolves to the TC3 adapter', () => {
  const a = adapterForRegisteredType(23);
  assert.equal(a.id, 'tencent');
  assert.equal(REGISTRY[23], a);
  assert.deepEqual(a.kinds, ['chat']);
  assert.equal(a.streamPassthrough, false);
});

await ta('request mapping: TC3 headers and capitalised native body', async () => {
  const up = mockUpstream(() => ({ json: {} }));
  const req = await prepareRegisteredRequest({ type: 23, key: KEY }, {
    baseUrl: '', apiKey: KEY, model: 'hunyuan-pro', body: BODY,
    fetch: up.fetchImpl,
  });
  assert.equal(req.url, 'https://hunyuan.tencentcloudapi.com/');
  assert.equal(req.method, 'POST');
  assert.equal(req.headers['x-tc-action'], 'ChatCompletions');
  assert.equal(req.headers['x-tc-version'], '2023-09-01');
  assert.match(req.headers['x-tc-timestamp'], /^\d+$/);
  assert.match(req.headers.authorization,
    /^TC3-HMAC-SHA256 Credential=secret-id\/\d{4}-\d\d-\d\d\/hunyuan\/tc3_request, SignedHeaders=content-type;host;x-tc-action, Signature=[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(req).includes('secret-key'), false, 'secretKey is never sent');
  const sent = JSON.parse(req.body);
  assert.deepEqual(Object.keys(sent).sort(), ['Messages', 'Model', 'Stream', 'Temperature', 'TopP']);
  assert.equal(sent.Model, 'hunyuan-pro');
  assert.deepEqual(sent.Messages, [
    { Role: 'system', Content: 'brief' },
    { Role: 'user', Content: 'hello' },
    { Role: 'assistant', Content: 'hi' },
    { Role: 'user', Content: 'again' },
  ]);
  assert.equal(sent.Stream, false);
  assert.equal(sent.TopP, 0.8);
  assert.equal(sent.Temperature, 0.2);
  assert.equal(req.meta.wire, 'tencent');

  const signedAgain = await tencentPrepare({ apiKey: KEY, model: 'hunyuan-pro', body: BODY, timestamp: 1700000000 });
  const signedSame = await tencentPrepare({ apiKey: KEY, model: 'hunyuan-pro', body: BODY, timestamp: 1700000000 });
  const signedOther = await tencentPrepare({ apiKey: KEY, model: 'other', body: BODY, timestamp: 1700000000 });
  assert.equal(signedAgain.headers.authorization, signedSame.headers.authorization, 'signature is deterministic');
  assert.notEqual(signedAgain.headers.authorization, signedOther.headers.authorization, 'signature covers the body');
  assert.match(signedAgain.headers.authorization, /Credential=secret-id\/2023-11-14\/hunyuan\/tc3_request/);
});

await ta('request mapping: single-part key uses TokenHub OpenAI-compatible wire', async () => {
  const req = await tencentPrepare({
    baseUrl: '', apiKey: 'tokenhub-key', model: 'hunyuan-pro', body: BODY,
  });
  assert.equal(req.url, 'https://tokenhub.tencentmaas.com/v1/chat/completions');
  assert.equal(req.headers.authorization, 'Bearer tokenhub-key');
  assert.equal(JSON.parse(req.body).model, 'hunyuan-pro');
  assert.equal(req.meta.wire, 'openai');
});

await ta('response mapping: Response envelope → OpenAI chat.completion', async () => {
  const a = adapterForRegisteredType(23);
  const reply = await completeRegisteredResponse(a, new Response(JSON.stringify({
    Response: {
      Id: 'tc-1', Created: 1700000001,
      Choices: [{ Message: { Role: 'assistant', Content: 'Bonjour' }, FinishReason: 'stop' }],
      Usage: { PromptTokens: 7, CompletionTokens: 2, TotalTokens: 9 },
    },
  })), { model: 'hunyuan-pro', meta: { model: 'hunyuan-pro' } });
  assertOpenAiChat(reply.reply, { content: 'Bonjour', promptTokens: 7, completionTokens: 2 });
  assert.equal(reply.reply.id, 'tc-1');
  assert.equal(reply.reply.choices[0].finish_reason, 'stop');
});

await ta('error semantics: in-body Response.Error and HTTP failures keep the code', async () => {
  const a = adapterForRegisteredType(23);
  const soft = await completeRegisteredResponse(a, new Response(JSON.stringify({
    Response: { Error: { Code: 10001, Message: 'quota exceeded' } },
  })), { model: 'hunyuan-pro' });
  assert.equal(soft.softError, true);
  assert.match(soft.errorText, /10001: quota exceeded/);

  const http = await completeRegisteredResponse(a, new Response(JSON.stringify({
    Response: { Error: { Code: 4013, Message: 'invalid credential' } },
  }), { status: 401 }), { model: 'hunyuan-pro' });
  assert.equal(http.status, 401);
  assert.match(http.errorText, /4013: invalid credential/);
  assert.equal(http.type, 'authentication_error');
});

await ta('stream parsing: Tencent SSE → OpenAI deltas, finish and usage', async () => {
  const a = adapterForRegisteredType(23);
  const res = new Response([
    data({ Response: { Choices: [{ Delta: { Content: 'Hel' } }] } }),
    data({ Response: { Choices: [{ Delta: { Content: 'lo' } }] } }),
    data({ Response: { Choices: [{ FinishReason: 'stop' }], Usage: { PromptTokens: 5, CompletionTokens: 2 } } }),
    data('[DONE]'),
  ].join(''), { headers: { 'content-type': 'text/event-stream' } });
  const stream = prepareRelayStream(a, res, {
    model: 'hunyuan-pro', meta: { model: 'hunyuan-pro' }, includeUsage: true,
  });
  const frames = await collectStream(stream);
  const chunks = frames.filter((f) => f.object === 'chat.completion.chunk');
  assert.equal(chunks.map((c) => c.choices[0]?.delta?.content).filter(Boolean).join(''), 'Hello');
  assert.equal(chunks.find((c) => c.choices[0]?.finish_reason)?.choices[0].finish_reason, 'stop');
  const usage = frames.find((f) => f.usage)?.usage;
  assert.equal(usage.prompt_tokens, 5);
  assert.equal(usage.completion_tokens, 2);
});

done();
