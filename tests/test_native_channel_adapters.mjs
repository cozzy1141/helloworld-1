// GAP-005 native adapters — src/channels/native_adapters.js and (once the
// pending one-line integration lands) channel_adapter.js resolution.
//
//   node tests/test_native_channel_adapters.mjs
//
// The "channel_adapter integration" section probes channel_adapter.js through
// a dynamic import: until adapterForChannelType() returns native adapters it
// reports SKIP and the exit code is 0; after the integration it becomes a
// real assertion (and fails on regressions).
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import {
  NATIVE_CHANNEL_TYPES, NATIVE_ADAPTERS, PROBE_HEADER, PROBE_PATH,
  nativeAdapterFor, nativeAdapterById, nativeModuleFor, supportsNativeKind,
  headersOf, metaOf, isAdaptedError, estimatePromptTokens,
  prepareNativeRequest, handleProbeRequest, probeNativeCapability,
} from '../src/channels/native_adapters.js';
import { ChannelError, ChannelUpstreamError } from '../src/channels/common.js';
import { __resetVertexTokenCacheForTests } from '../src/channels/vertex.js';
import { shouldDisableChannel } from '../src/retry_policy.js';
import { suite, streamResponse, data, enc, parseSse, deltaText, finishReasons, usageFrame } from './helpers_channels_c.mjs';

const { t, ta, done } = suite('native adapters (GAP-005)');

const AK = 'AKIDEXAMPLE';
const SK = 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY';
const NOW = Date.UTC(2015, 7, 30, 12, 36, 0);
const sha256 = (s) => createHash('sha256').update(s).digest('hex');
function oracleSignature(secret, date, amzDate, region, service, canonicalRequest) {
  const h = (k, m) => createHmac('sha256', k).update(m).digest();
  const kSigning = h(h(h(h(`AWS4${secret}`, date), region), service), 'aws4_request');
  const sts = ['AWS4-HMAC-SHA256', amzDate, `${date}/${region}/${service}/aws4_request`, sha256(canonicalRequest)].join('\n');
  return createHmac('sha256', kSigning).update(sts).digest('hex');
}

// ---- registry ---------------------------------------------------------------

t('native types resolve to frozen adapters with the built-in interface', () => {
  assert.deepEqual([...NATIVE_CHANNEL_TYPES], [3, 4, 15, 23, 33, 34, 37, 39, 41, 46, 49]);
  assert.equal(nativeAdapterFor(3).id, 'azure');
  assert.equal(nativeAdapterFor('4').id, 'ollama');
  assert.equal(nativeAdapterFor(33).id, 'bedrock');
  assert.equal(nativeAdapterFor(34).id, 'cohere');
  assert.equal(nativeAdapterFor(41).id, 'vertex');
  for (const type of [1, 14, 24, 0, null, undefined, '', 'x', 3.5]) {
    assert.equal(nativeAdapterFor(type), null, `type ${type}`);
  }
  assert.equal(nativeAdapterById('bedrock').channelType, 33);
  assert.equal(nativeAdapterById('nope'), null);
  assert.equal(nativeModuleFor(41).VERTEX_KINDS.includes('chat'), true);
  assert.equal(nativeModuleFor(1), null);
  for (const type of NATIVE_CHANNEL_TYPES) {
    const a = nativeAdapterFor(type);
    assert.ok(Object.isFrozen(a));
    assert.equal(a.protocol, 'openai');
    assert.equal(typeof a.endpoint, 'function');
    assert.equal(typeof a.authHeaders, 'function');
    assert.equal(typeof a.buildChatRequest, 'function');
    assert.equal(typeof a.parseChatResponse, 'function');
    assert.equal(typeof a.prepareRequest, 'function');
    assert.equal(typeof a.receive, 'function');
    assert.equal(typeof a.transformStream, 'function');
    assert.equal(typeof a.mapError, 'function');
    assert.equal(typeof a.softError, 'function');
    assert.equal(a.probeURL, `${PROBE_PATH}${type}`);
  }
});

t('request kinds are advertised', () => {
  assert.equal(supportsNativeKind(3, 'audio/speech'), true);
  assert.equal(supportsNativeKind(4, 'embeddings'), true);
  assert.equal(supportsNativeKind(4, 'rerank'), false);
  assert.equal(supportsNativeKind(34, 'rerank'), true);
  assert.equal(supportsNativeKind(33), true);
  assert.equal(supportsNativeKind(31), false);
});

t('headers/meta/error normalisers', () => {
  assert.deepEqual(headersOf({ a: '1' }), { a: '1' });
  assert.deepEqual(headersOf({ headers: { b: '2' }, meta: {} }), { b: '2' });
  assert.deepEqual(headersOf(null), {});
  assert.deepEqual(metaOf({ headers: {}, meta: { m: 1 } }), { m: 1 });
  assert.deepEqual(metaOf({}), {});
  assert.equal(isAdaptedError({ status: 429, body: {}, errorText: 'x' }), true);
  assert.equal(isAdaptedError({ error: { message: 'x' } }), false);
  assert.equal(estimatePromptTokens({ messages: [{ role: 'user', content: 'abcdefgh' }] }), 2);
  assert.equal(estimatePromptTokens(null), 1);
});

// ---- Azure ------------------------------------------------------------------

t('azure: endpoint deployment/api-version, api-key, body model', () => {
  const a = nativeAdapterFor(3);
  const channel = { type: 3, other: '2024-06-01' };
  assert.equal(
    a.endpoint('https://r.openai.azure.com', { model: 'dep', channel }),
    'https://r.openai.azure.com/openai/deployments/dep/chat/completions?api-version=2024-06-01',
  );
  assert.equal(
    a.endpoint('https://r.openai.azure.com', { model: 'dep', channel, options: { api_version: '2024-10-21' } }),
    'https://r.openai.azure.com/openai/deployments/dep/chat/completions?api-version=2024-10-21',
  );
  assert.deepEqual(a.authHeaders({ apiKey: 'k', channel }), { 'api-key': 'k', 'content-type': 'application/json' });
  const body = a.buildChatRequest({ model: 'client', messages: [], stream: false }, { model: 'dep', stream: true });
  assert.equal(body.model, 'dep');
  assert.equal(body.stream, true);
  assert.equal(a.streamPassthrough, true);
});

// ---- Ollama -----------------------------------------------------------------

t('ollama: /api/chat, options mapping, reply conversion', () => {
  const a = nativeAdapterFor(4);
  assert.equal(a.endpoint('http://h:11434', {}), 'http://h:11434/api/chat');
  assert.deepEqual(a.authHeaders({ apiKey: '' }), { 'content-type': 'application/json' });
  const body = a.buildChatRequest({ messages: [{ role: 'user', content: 'hi' }], temperature: 0.5, max_tokens: 9 },
    { model: 'llama3.2', stream: false });
  assert.deepEqual(body, {
    model: 'llama3.2', messages: [{ role: 'user', content: 'hi' }], stream: false,
    options: { temperature: 0.5, num_predict: 9 },
  });
  const reply = a.parseChatResponse({
    message: { role: 'assistant', content: 'yo' }, done: true, done_reason: 'stop',
    prompt_eval_count: 2, eval_count: 1,
  }, { model: 'llama3.2', meta: { kind: 'chat' } });
  assert.equal(reply.object, 'chat.completion');
  assert.equal(reply.choices[0].message.content, 'yo');
  assert.equal(reply.usage.total_tokens, 3);
});

// ---- Cohere -----------------------------------------------------------------

t('cohere: v2/chat, Bearer, parameter mapping, reply conversion', () => {
  const a = nativeAdapterFor(34);
  assert.equal(a.endpoint('', {}), 'https://api.cohere.com/v2/chat');
  assert.equal(a.endpoint('', { kind: 'rerank' }), 'https://api.cohere.com/v2/rerank');
  assert.deepEqual(a.authHeaders({ apiKey: 'co' }), { 'content-type': 'application/json', authorization: 'Bearer co' });
  const body = a.buildChatRequest({ messages: [{ role: 'user', content: 'hi' }], top_p: 1, top_k: 5 }, { model: 'command-r' });
  assert.equal(body.p, 0.99);
  assert.equal(body.k, 5);
  const reply = a.parseChatResponse({
    finish_reason: 'COMPLETE', message: { content: [{ type: 'text', text: 'hi' }] },
    usage: { billed_units: { input_tokens: 4, output_tokens: 1 } },
  }, { model: 'command-r', meta: { kind: 'chat' } });
  assert.equal(reply.choices[0].message.content, 'hi');
  assert.equal(reply.usage.prompt_tokens, 4);
  const err = a.mapError(401, { message: 'invalid api token' });
  assert.equal(err.status, 401);
  assert.equal(err.type, 'authentication_error');
});

// ---- Bedrock ----------------------------------------------------------------

const CLAUDE_CHANNEL = { type: 33, key: `${AK}|${SK}|us-east-1`, base_url: '' };

await ta('bedrock: synchronous endpoint (no signer in the URL)', async () => {
  const a = nativeAdapterFor(33);
  assert.equal(
    a.endpoint('', { model: 'claude-3-haiku-20240307', channel: CLAUDE_CHANNEL }),
    'https://bedrock-runtime.us-east-1.amazonaws.com/model/anthropic.claude-3-haiku-20240307-v1%3A0/invoke',
  );
  assert.equal(
    a.endpoint('', { model: 'titan-text-express-v1', channel: CLAUDE_CHANNEL, stream: true }),
    'https://bedrock-runtime.us-east-1.amazonaws.com/model/amazon.titan-text-express-v1/invoke-with-response-stream',
  );
});

await ta('bedrock: authHeaders signs exactly the body about to be sent (independent oracle)', async () => {
  const a = nativeAdapterFor(33);
  const opts = { baseUrl: '', channel: CLAUDE_CHANNEL, model: 'claude-3-5-sonnet-20240620', now: NOW };
  const body = a.buildChatRequest({ messages: [{ role: 'user', content: 'hi' }], max_tokens: 10 }, { model: 'claude-3-5-sonnet-20240620' });
  const signed = await a.authHeaders({ ...opts, body });
  const canonical = [
    'POST', '/model/anthropic.claude-3-5-sonnet-20240620-v1%253A0/invoke', '',
    'content-type:application/json', 'host:bedrock-runtime.us-east-1.amazonaws.com', 'x-amz-date:20150830T123600Z',
    '', 'content-type;host;x-amz-date', sha256(JSON.stringify(body)),
  ].join('\n');
  const sig = oracleSignature(SK, '20150830', '20150830T123600Z', 'us-east-1', 'bedrock', canonical);
  assert.equal(
    signed.headers.authorization,
    `AWS4-HMAC-SHA256 Credential=${AK}/20150830/us-east-1/bedrock/aws4_request, `
      + `SignedHeaders=content-type;host;x-amz-date, Signature=${sig}`,
  );
  assert.equal(signed.meta.family, 'claude');
  assert.equal(body.anthropic_version, 'bedrock-2023-05-31');
  assert.equal('model' in body, false);
});

await ta('bedrock: Titan and Anthropic-native bodies', async () => {
  const a = nativeAdapterFor(33);
  assert.deepEqual(
    a.buildChatRequest({ messages: [{ role: 'user', content: 'Hello' }] }, { model: 'amazon.titan-text-express-v1', channel: CLAUDE_CHANNEL }),
    { inputText: 'Hello' },
  );
  const native = a.buildChatRequest(
    { model: 'x', stream: true, max_tokens: 5, system: [{ type: 'text', text: 's', cache_control: { type: 'ephemeral' } }], messages: [{ role: 'user', content: 'hi' }] },
    { model: 'claude-3-haiku-20240307', channel: CLAUDE_CHANNEL, clientWire: 'anthropic' },
  );
  assert.equal(native.stream, undefined);
  assert.deepEqual(native.system[0].cache_control, { type: 'ephemeral' });
  assert.equal(native.anthropic_version, 'bedrock-2023-05-31');
});

t('bedrock: local config faults do not echo key material', () => {
  const a = nativeAdapterFor(33);
  assert.throws(() => a.endpoint('', { model: 'claude-3-haiku-20240307', apiKey: 'bad' }),
    (e) => e instanceof ChannelError && e.code === 'channel_config_invalid' && !e.message.includes(SK));
  assert.throws(() => a.buildChatRequest({ messages: [] }, { model: 'meta.llama3-70b', channel: CLAUDE_CHANNEL }),
    (e) => e instanceof ChannelError && e.code === 'model_not_supported');
});

// ---- Vertex -----------------------------------------------------------------

const pair = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true, ['sign', 'verify'],
);
const PEM = `-----BEGIN PRIVATE KEY-----\n${Buffer.from(await crypto.subtle.exportKey('pkcs8', pair.privateKey)).toString('base64').match(/.{1,64}/g).join('\n')}\n-----END PRIVATE KEY-----\n`;
const SA_KEY = JSON.stringify({
  type: 'service_account', project_id: 'proj-1', private_key_id: 'kid', private_key: PEM,
  client_email: 'sa@proj-1.iam.gserviceaccount.com', token_uri: 'https://oauth2.googleapis.com/token',
});
const GEMINI_CHANNEL = { type: 41, key: SA_KEY, other: '{"region":"us-central1"}' };

t('vertex: synchronous endpoint without the project (project is async)', () => {
  const a = nativeAdapterFor(41);
  assert.equal(
    a.endpoint('', { apiKey: '', model: 'gemini-2.5-flash', channel: { type: 41, other: '{"region":"us-central1"}' } }),
    'https://us-central1-aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-flash:generateContent',
  );
  assert.equal(
    a.endpoint('', { apiKey: SA_KEY, model: 'gemini-2.5-flash', channel: GEMINI_CHANNEL, meta: { projectId: 'proj-1' } }),
    'https://us-central1-aiplatform.googleapis.com/v1/projects/proj-1/locations/us-central1/publishers/google/models/gemini-2.5-flash:generateContent',
  );
});

await ta('vertex: prepare exposes the exchanged token; authHeaders(receive) gives the same header', async () => {
  __resetVertexTokenCacheForTests();
  const tokenFetch = async () => new Response(JSON.stringify({ access_token: 'ya29.X', expires_in: 3600 }), { status: 200 });
  const prepared = await prepareNativeRequest(GEMINI_CHANNEL, {
    baseUrl: '', apiKey: SA_KEY, model: 'gemini-2.5-flash', body: { messages: [] }, fetch: tokenFetch,
  });
  assert.equal(prepared.async, true);
  assert.equal(prepared.tokenExchanged, true);
  assert.equal(prepared.headers.authorization, 'Bearer ya29.X');
  assert.equal(prepared.meta.publisher, 'google');
  const r = prepared.adapter.receive(prepared.receive);
  assert.deepEqual(r.meta, prepared.meta);

  // The memo carries the token and the project for authHeaders().
  const h = await prepared.adapter.authHeaders({
    channel: GEMINI_CHANNEL, model: 'gemini-2.5-flash', fetch: () => { throw new Error('must not fetch'); },
  });
  assert.equal(h.headers.authorization, 'Bearer ya29.X');
  assert.equal(h.meta.projectId, 'proj-1');
});

await ta('vertex: a cache hit performs no I/O but stays on the async path', async () => {
  __resetVertexTokenCacheForTests();
  const calls = [];
  const tokenFetch = async () => { calls.push(1); return new Response(JSON.stringify({ access_token: 'ya29.Y', expires_in: 3600 }), { status: 200 }); };
  const base = { baseUrl: '', apiKey: SA_KEY, model: 'gemini-2.5-flash', body: { messages: [] }, fetch: tokenFetch };
  const first = await prepareNativeRequest(GEMINI_CHANNEL, base);
  const second = await prepareNativeRequest(GEMINI_CHANNEL, base);
  assert.equal(calls.length, 1);
  assert.equal(first.tokenExchanged, true);
  assert.equal(second.tokenExchanged, false);
  assert.equal(second.async, true);
  assert.equal(second.headers.authorization, 'Bearer ya29.Y');
});

await ta('vertex: a rejected key is a channel fault; a bad config is local', async () => {
  __resetVertexTokenCacheForTests();
  const reject = async () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
  await assert.rejects(() => prepareNativeRequest(GEMINI_CHANNEL, {
    baseUrl: '', apiKey: SA_KEY, model: 'gemini-2.5-flash', body: {}, fetch: reject,
  }), (e) => e instanceof ChannelUpstreamError && e.status === 401);
  await assert.rejects(() => prepareNativeRequest({ type: 41, key: '' }, {
    baseUrl: '', apiKey: '', model: 'gemini-2.5-flash', body: {},
  }), (e) => e instanceof ChannelError && e.local === true);
  await assert.rejects(() => prepareNativeRequest({ type: 1 }, { baseUrl: '', apiKey: 'k', model: 'm' }),
    (e) => e instanceof ChannelError && e.code === 'channel_type_unsupported');
});

await ta('prepareNativeRequest: azure / ollama / cohere are synchronous and give ready headers+meta', async () => {
  const az = await prepareNativeRequest({ type: 3, other: '2024-06-01' }, {
    baseUrl: 'https://r.openai.azure.com', apiKey: 'k', model: 'dep', body: { messages: [] }, stream: false,
  });
  assert.equal(az.async, false);
  assert.equal(az.headers['api-key'], 'k');
  assert.equal(az.meta.provider, 'azure');
  assert.deepEqual(az.receive.meta, az.meta);

  const ol = await prepareNativeRequest({ type: 4 }, { baseUrl: 'http://h', apiKey: '', model: 'm', body: { messages: [] } });
  assert.equal(ol.headers['content-type'], 'application/json');
  assert.equal(ol.meta.provider, 'ollama');

  const co = await prepareNativeRequest({ type: 34 }, { baseUrl: '', apiKey: 'c', model: 'command-r', body: { messages: [] } });
  assert.equal(co.headers.authorization, 'Bearer c');
  assert.equal(co.meta.provider, 'cohere');

  const bd = await prepareNativeRequest({ type: 33, key: `${AK}|${SK}|us-east-1` }, { baseUrl: '', apiKey: `${AK}|${SK}|us-east-1`, model: 'claude-3-haiku-20240307', body: {} });
  assert.equal(bd.async, false);
  assert.equal(bd.meta.family, 'claude');
});

await ta('bedrock: a streaming reply converts end-to-end through the adapter', async () => {
  const a = nativeAdapterFor(33);
  const meta = { provider: 'bedrock', kind: 'chat', family: 'claude', clientWire: 'openai' };
  const events = [
    { type: 'message_start', message: { usage: { input_tokens: 5, output_tokens: 1 } } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ];
  // Encode as AWS event stream via the bedrock module itself.
  const { encodeEventStreamMessage } = await import('../src/channels/bedrock.js');
  const bytes = events.map((e) => encodeEventStreamMessage({ ':event-type': 'chunk', ':message-type': 'event' },
    JSON.stringify({ bytes: Buffer.from(JSON.stringify(e)).toString('base64') })));
  const upstream = streamResponse(bytes, { contentType: 'application/vnd.amazon.eventstream' });
  const usages = [];
  const frames = parseSse(await a.transformStream(upstream, {
    meta, model: 'm', includeUsage: true, onUsage: (u) => usages.push(u),
  }).text());
  assert.equal(deltaText(frames), 'ok');
  assert.deepEqual(finishReasons(frames), ['stop']);
  assert.equal(usageFrame(frames).usage.prompt_tokens, 5);
  assert.equal(usages.length, 1);
});

ta('bedrock: a rejected access key maps to a 403 that disables the channel', () => {
  const a = nativeAdapterFor(33);
  const err = a.mapError({ message: 'The security token included in the request is invalid.' }, 403,
    { headers: new Headers({ 'x-amzn-errortype': 'UnrecognizedClientException' }) });
  assert.equal(err.status, 403);
  assert.equal(err.code, 'UnrecognizedClientException');
  assert.equal(shouldDisableChannel({ status: err.status, errorText: err.errorText, local: false, channelError: false }), true);
});

// ---- probe ------------------------------------------------------------------

t('the capability probe endpoint answers only real probes', () => {
  assert.equal(handleProbeRequest(new Request('http://x/__native_probe/3')), null);
  assert.equal(handleProbeRequest(new Request('http://x/__native_probe/3', { headers: { [PROBE_HEADER]: '1' } })).response.status, 204);
  assert.equal(handleProbeRequest(new Request('http://x/__native_probe/1', { headers: { [PROBE_HEADER]: '1' } })), null);
  assert.equal(handleProbeRequest(new Request('http://x/v1/models', { headers: { [PROBE_HEADER]: '1' } })), null);
});

await ta('probeNativeCapability only trusts a 204', async () => {
  const status = (s) => async () => new Response(null, { status: s });
  assert.equal(await probeNativeCapability(3, { fetchImpl: status(204) }), true);
  assert.equal(await probeNativeCapability(3, { fetchImpl: status(404) }), false);
  assert.equal(await probeNativeCapability(3, { fetchImpl: async () => { throw new Error('net'); } }), false);
  assert.equal(await probeNativeCapability(3, { base: 'https://gw.example', fetchImpl: status(204) }), true);
});

// ---- channel_adapter.js integration (after the pending one-line change) -----

let integrated = false;
try {
  const ca = await import('../src/channel_adapter.js');
  integrated = !!ca.adapterForChannelType && ca.adapterForChannelType(3) !== null;
} catch {
  integrated = false;
}

if (!integrated) {
  console.log('  SKIP - channel_adapter integration: adapterForChannelType() does not resolve native types yet '
    + '(pending the one-line integration; this section asserts automatically once it lands)');
} else {
  await ta('channel_adapter: native types resolve to these adapters', async () => {
    const ca = await import('../src/channel_adapter.js');
    for (const type of NATIVE_CHANNEL_TYPES) {
      assert.equal(ca.adapterForChannelType(type), nativeAdapterFor(type), `type ${type}`);
    }
    assert.equal(ca.adapterForChannelType(2), null);
    assert.equal(ca.isIdentityRelay('openai', ca.adapterForChannelType(3)), true);
  });
  await ta('channel_adapter: the probe module is reachable from channel_adapter (no circular init)', async () => {
    const ca = await import('../src/channel_adapter.js');
    assert.equal(typeof ca.nativeAdapterFor, 'function');
    assert.equal(ca.nativeAdapterFor(34).id, 'cohere');
  });
}

done();
