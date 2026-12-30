// GAP-005 · AWS Bedrock (channel type 33) through the registry.
//
//   node tests/test_channel_bedrock.mjs
//
// Mock upstream checks: region → bedrock-runtime host, model id in the path
// (encoded `:`), SigV4 Authorization recomputed independently with node:crypto,
// Claude body in Bedrock's dialect, Titan bodies, event-stream stream decoding,
// and AWS error mapping. An IMDS-looking URL fails the test: the region must
// come from the channel, never from the Worker's own metadata service.
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import {
  REGISTRY, adapterForChannelTypeEx, adapterForRegisteredRequest, prepareRegisteredRequest,
  completeRegisteredResponse, prepareRelayStream, adapterForRegisteredType, channelSelectPlanFor,
} from '../src/channel_registry_gap005.js';
import { encodeEventStreamMessage } from '../src/channels/bedrock.js';
import { shouldDisableChannel } from '../src/retry_policy.js';
import { channelOptions, validateChannelSettings } from '../src/channel_setting.js';
import {
  suite, mockUpstream, streamResponse, bytes, assertOpenAiChat,
} from './helpers_gap005.mjs';

const { t, ta, done } = suite('GAP-005 · Bedrock (type 33)');

const AK = 'AKIDEXAMPLE';
const SK = 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY';
const sha256 = (s) => createHash('sha256').update(s).digest('hex');
function hmac(key, msg) { return createHmac('sha256', key).update(msg).digest(); }
function signingKey(secret, date, region, service) {
  return hmac(hmac(hmac(hmac(`AWS4${secret}`, date), region), service), 'aws4_request');
}

// Re-derive the signature from the request the Worker would send. The path is
// signed as the AWS SDK / Go SigV4 send it for non-S3 services: the `:` inside
// the model id is sent %3A and signed %253A.
function verifySigV4(call, { region, modelId }) {
  const u = new URL(call.url);
  const auth = call.headers.authorization || '';
  assert.match(auth, /^AWS4-HMAC-SHA256 /);
  const amzDate = call.headers['x-amz-date'];
  assert.match(amzDate, /^\d{8}T\d{6}Z$/);
  const date = amzDate.slice(0, 8);
  const cred = /Credential=([^,]+),/.exec(auth)[1];
  assert.equal(cred, `${AK}/${date}/${region}/bedrock/aws4_request`);
  const sentPath = `${u.pathname}${u.search}`;
  const signedPath = sentPath.replace(/%3A/gi, '%253A');
  const signed = /SignedHeaders=([^,]+),/.exec(auth)[1].split(';');
  const headerLines = signed.map((h) => `${h}:${String(call.headers[h] ?? (h === 'host' ? u.host : '')).trim()}`);
  const canonical = ['POST', signedPath, '', ...headerLines, '', signed.join(';'), sha256(call.body)].join('\n');
  const sts = ['AWS4-HMAC-SHA256', amzDate, `${date}/${region}/bedrock/aws4_request`, sha256(canonical)].join('\n');
  const sig = createHmac('sha256', signingKey(SK, date, region, 'bedrock')).update(sts).digest('hex');
  assert.equal(auth, `AWS4-HMAC-SHA256 Credential=${cred}, SignedHeaders=${signed.join(';')}, Signature=${sig}`);
  assert.ok(signed.includes('host') && signed.includes('x-amz-date') && signed.includes('content-type'));
}

const CHAT = { model: 'claude-3-haiku-20240307', max_tokens: 32, messages: [{ role: 'user', content: 'hi' }] };

t('registered: type 33 → Bedrock module adapter; region from channel.other', () => {
  assert.equal(adapterForRegisteredType(33).id, 'bedrock');
  assert.equal(REGISTRY[33].channelType, 33);
  assert.equal(channelOptions({ type: 33, other: 'eu-west-1' }).region, 'eu-west-1');
  assert.equal(adapterForChannelTypeEx('33').protocol, 'openai');
});

await ta('chat: host/region from the key, model→Bedrock ID, Claude body, independent SigV4 check', async () => {
  const up = mockUpstream(() => ({
    json: {
      id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-3-haiku-20240307',
      content: [{ type: 'text', text: 'hello' }], stop_reason: 'end_turn',
      usage: { input_tokens: 6, output_tokens: 2 },
    },
  }));
  const channel = { type: 33, key: `${AK}|${SK}|us-east-1` };
  const req = await prepareRegisteredRequest(channel, {
    baseUrl: '', apiKey: channel.key, model: CHAT.model, body: CHAT, stream: false,
  });
  const modelId = 'anthropic.claude-3-haiku-20240307-v1:0';
  assert.equal(req.url, `https://bedrock-runtime.us-east-1.amazonaws.com/model/${modelId.replace(':', '%3A')}/invoke`);
  assert.equal(req.url.includes('%3A'), true, 'model id `:` is encoded in the wire path');
  assert.equal(req.headers['content-type'], 'application/json');
  assert.equal(req.headers['x-amzn-bedrock-accept'], undefined);

  const body = JSON.parse(req.body);
  assert.equal(body.anthropic_version, 'bedrock-2023-05-31');
  assert.equal(body.max_tokens, 32);
  assert.equal('model' in body, false);
  assert.equal('stream' in body, false);

  const res = await up.fetchImpl(req.url, { method: req.method, headers: req.headers, body: req.body });
  const call = up.last();
  assert.equal(call.headers.host, undefined, 'fetch supplies Host; it is only signed');
  verifySigV4(call, { region: 'us-east-1', modelId });
  assert.doesNotMatch(call.url, /169\.254\.169\.254/, 'never consult IMDS');

  const out = await completeRegisteredResponse(req.adapter, res, { model: CHAT.model, meta: req.meta });
  assert.equal(out.status, 200);
  assertOpenAiChat(out.reply, { content: 'hello', promptTokens: 6, completionTokens: 2 });
  assert.equal(out.reply.choices[0].finish_reason, 'stop');
});

await ta('region: channel.other (bare string) overrides the key; validates as an AWS region', async () => {
  const up = mockUpstream(() => ({ json: { type: 'message', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 } } }));
  const channel = { type: 33, key: `${AK}|${SK}|us-east-1`, other: 'ap-northeast-1' };
  const req = await prepareRegisteredRequest(channel, { baseUrl: '', apiKey: channel.key, model: CHAT.model, body: CHAT });
  assert.equal(req.url, 'https://bedrock-runtime.ap-northeast-1.amazonaws.com/model/anthropic.claude-3-haiku-20240307-v1%3A0/invoke');
  await up.fetchImpl(req.url, { method: 'POST', headers: req.headers, body: req.body });
  verifySigV4(up.last(), { region: 'ap-northeast-1' });
  assert.equal(validateChannelSettings({ type: 33, other: 'ap-northeast-1' }).valid, true);
  assert.equal(validateChannelSettings({ type: 33, other: 'not a region' }).valid, false);
});

await ta('Settings-UI aliases: aws_key_type / region canonicalise to what the module reads', async () => {
  const up = mockUpstream(() => ({ json: { type: 'message', content: [], usage: { input_tokens: 1, output_tokens: 0 } } }));
  const channel = {
    type: 33, key: 'bapi-key|eu-central-1', settings: JSON.stringify({ aws_key_type: 'api_key', region: 'eu-central-1' }),
  };
  const req = await prepareRegisteredRequest(channel, { baseUrl: '', apiKey: channel.key, model: CHAT.model, body: CHAT });
  assert.equal(req.url.startsWith('https://bedrock-runtime.eu-central-1.amazonaws.com/model/'), true);
  assert.match(req.headers.authorization, /^Bearer bapi-key/);
  assert.equal(req.headers['x-amz-date'], undefined);
  await up.fetchImpl(req.url, { method: 'POST', headers: req.headers, body: req.body });
});

await ta('stream: invoke-with-response-stream (event stream) → OpenAI SSE', async () => {
  const events = [
    { type: 'message_start', message: { usage: { input_tokens: 9, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hel' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'lo' } },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } },
    { type: 'message_stop' },
  ];
  const wire = events.map((e) => encodeEventStreamMessage(
    { ':event-type': 'chunk', ':message-type': 'event', ':content-type': 'application/json' },
    JSON.stringify({ bytes: Buffer.from(JSON.stringify(e)).toString('base64') }),
  ));
  const concatenated = wire.reduce((n, b) => n + b.length, 0);
  const all = new Uint8Array(concatenated);
  let o = 0;
  for (const b of wire) { all.set(b, o); o += b.length; }
  // Arbitrary network shards, mid-frame included.
  const shards = [];
  for (let i = 0; i < all.length; i += 29) shards.push(all.slice(i, i + 29));
  const upstream = streamResponse(shards, { contentType: 'application/vnd.amazon.eventstream' });

  const channel = { type: 33, key: `${AK}|${SK}|us-west-2` };
  const req = await prepareRegisteredRequest(channel, { baseUrl: '', apiKey: channel.key, model: CHAT.model, body: CHAT, stream: true });
  assert.match(req.url, /\/invoke-with-response-stream$/);
  assert.equal(req.headers['x-amzn-bedrock-accept'], 'application/json');
  let usage = null;
  const sse = prepareRelayStream(req.adapter, upstream, { model: CHAT.model, meta: req.meta, includeUsage: true, onUsage: (u) => { usage = u; } });
  const frames = (await sse.text()).split('\n\n').filter((b) => b.startsWith('data: ') && !b.includes('[DONE]')).map((b) => JSON.parse(b.slice(6)));
  assert.equal(frames.map((f) => f.choices?.[0]?.delta?.content || '').join(''), 'Hello');
  assert.equal(usage.prompt_tokens, 9);
  assert.equal(usage.completion_tokens, 3);
});

await ta('errors: 403 UnrecognizedClientException maps and is disable-worthy', async () => {
  const up = mockUpstream(() => ({
    status: 403,
    headers: { 'x-amzn-errortype': 'UnrecognizedClientException:http://internal.amazon.com/coral/com.amazon.coral.service/' },
    json: { message: 'The security token included in the request is invalid.' },
  }));
  const channel = { type: 33, key: `${AK}|${SK}|us-east-1` };
  const req = await prepareRegisteredRequest(channel, { baseUrl: '', apiKey: channel.key, model: CHAT.model, body: CHAT });
  const res = await up.fetchImpl(req.url, { method: 'POST', headers: req.headers, body: req.body });
  const e = await completeRegisteredResponse(req.adapter, res, { model: CHAT.model, meta: req.meta });
  assert.equal(e.status, 403);
  assert.equal(e.code, 'UnrecognizedClientException');
  assert.equal(shouldDisableChannel({ status: e.status, errorText: e.errorText, local: false, channelError: false }), true);
});

await ta('Titan and embeddings', async () => {
  const up = mockUpstream(({ url }) => (url.includes('titan-embed')
    ? { json: { embedding: [0.5, 0.25], inputTextTokenCount: 3 } }
    : { json: { inputTextTokenCount: 4, results: [{ tokenCount: 2, outputText: 'hi', completionReason: 'FINISH' }] } }));
  const channel = { type: 33, key: `${AK}|${SK}|us-east-1` };
  const text = await prepareRegisteredRequest(channel, { baseUrl: '', apiKey: channel.key, model: 'titan-text-express-v1', body: { messages: [{ role: 'user', content: 'Hello' }] } });
  assert.equal(JSON.parse(text.body).inputText, 'Hello');
  const r1 = await completeRegisteredResponse(text.adapter, await up.fetchImpl(text.url, { method: 'POST', headers: text.headers, body: text.body }), { model: 'titan-text-express-v1', meta: text.meta });
  assert.equal(r1.reply.choices[0].message.content, 'hi');

  const emb = await prepareRegisteredRequest(channel, {
    baseUrl: '', apiKey: channel.key, model: 'amazon.titan-embed-text-v2:0', body: { input: 'hello' }, kind: 'embeddings',
  });
  const r2 = await completeRegisteredResponse(emb.adapter, await up.fetchImpl(emb.url, { method: 'POST', headers: emb.headers, body: emb.body }), { model: 'titan-embed-text-v2:0', meta: emb.meta, kind: 'embeddings' });
  assert.deepEqual(r2.reply.data[0].embedding, [0.5, 0.25]);
});

await ta('registration does not change the selection plan for non-chat relays', async () => {
  const plan = channelSelectPlanFor('openai', { kind: 'embeddings' });
  assert.equal(plan.native.length, 2);
  assert.deepEqual(plan.native[1].types, [3, 4, 33, 34]);
  const completions = channelSelectPlanFor('openai', { kind: 'completions' });
  assert.equal(completions.native[1].types.includes(33), false);
});

await ta('adapterForRegisteredRequest: synchronous (non-Stream) mode stays reusable', async () => {
  // A second signer path call on the same row adapter must not mutate the row.
  const channel = { type: 33, key: `${AK}|${SK}|us-east-1` };
  const a = adapterForRegisteredRequest(channel);
  assert.equal(a.id, 'bedrock');
  const h = await a.authHeaders({ apiKey: channel.key, model: CHAT.model, body: { messages: [] } });
  // Bedrock signing adds meta, so the facade returns { headers, meta } (headersOf()).
  const signed = h.headers || h;
  assert.match(signed.authorization, /^AWS4-HMAC-SHA256 /);
  assert.equal(h.meta.family, 'claude');
  assert.equal(channel.key, `${AK}|${SK}|us-east-1`);
});

done();
