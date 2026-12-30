// Shared plumbing of the iteration-C native channels —
// src/channels/common.js and src/channels/registry.js
import assert from 'node:assert/strict';
import {
  ChannelError, ChannelUpstreamError, configError, requestError,
  optionsFromChannel, extractErrorMessage, hasErrorEnvelope, errorStatus, errorTypeForStatus,
  mappedError, encodeRfc3986, base64ToBytes, bytesToBase64, bytesToBase64Url, bytesToHex, sha256Hex,
  parseDataUrl, embeddingInputs, chatCompletion, chatUsage,
  lineSplitter, pumpFramed, createOpenAiStreamWriter, fallbackChatUsage, anthropicUsageToChat,
} from '../src/channels/common.js';
import {
  NATIVE_CHANNEL_TYPES, nativeAdapterForChannelType, nativeAdapterById, isNativeChannelType,
  nativeChannelSupports, prepareNativeRequest,
  AZURE_ADAPTER, OLLAMA_ADAPTER, BEDROCK_ADAPTER, COHERE_ADAPTER, VERTEX_ADAPTER,
} from '../src/channels/registry.js';
import { OPENAI_INCOMPATIBLE_CHANNEL_TYPES } from '../src/channel_types.js';
import { suite, enc, streamResponse, failingResponse, parseSse } from './helpers_channels_c.mjs';

const { t, ta, done } = suite('channels: common + registry');

// ---- errors -----------------------------------------------------------------

t('ChannelError is a local fault; ChannelUpstreamError is a channel fault', () => {
  const cfg = configError('bad key');
  assert.ok(cfg instanceof ChannelError);
  assert.equal(cfg.local, true);
  assert.equal(cfg.status, 500);
  assert.equal(cfg.code, 'channel_config_invalid');
  const req = requestError('nope', 'x');
  assert.equal(req.status, 400);
  assert.deepEqual(req.toBody(), { error: { message: 'nope', type: 'invalid_request_error', code: 'x' } });
  const up = new ChannelUpstreamError(mappedError({ status: 401, message: 'denied' }));
  assert.equal(up.local, false);
  assert.equal(up.status, 401);
  assert.equal(up.mapped.type, 'authentication_error');
});

t('error messages are extracted from every provider envelope', () => {
  assert.equal(extractErrorMessage({ error: { message: 'openai' } }), 'openai');
  assert.equal(extractErrorMessage({ type: 'error', error: { type: 'x', message: 'anthropic' } }), 'anthropic');
  assert.equal(extractErrorMessage({ message: 'aws' }), 'aws');
  assert.equal(extractErrorMessage({ Message: 'aws legacy' }), 'aws legacy');
  assert.equal(extractErrorMessage({ error: 'ollama' }), 'ollama');
  assert.equal(extractErrorMessage({ error: 'invalid_grant', error_description: 'bad jwt' }), 'invalid_grant: bad jwt');
  assert.equal(extractErrorMessage([{ error: { message: 'google stream' } }]), 'google stream');
  assert.equal(extractErrorMessage('  plain text  '), 'plain text');
  assert.equal(extractErrorMessage(null), '');
  assert.equal(extractErrorMessage({ weird: 1 }), '{"weird":1}');
});

t('error envelopes, statuses and types', () => {
  assert.equal(hasErrorEnvelope({ error: { message: 'x' } }), true);
  assert.equal(hasErrorEnvelope({ error: 'x' }), true);
  assert.equal(hasErrorEnvelope({ type: 'error' }), true);
  assert.equal(hasErrorEnvelope([{ error: {} }]), true);
  assert.equal(hasErrorEnvelope({ error: '' }), false);
  assert.equal(hasErrorEnvelope({ choices: [] }), false);
  assert.equal(hasErrorEnvelope(null), false);

  assert.equal(errorStatus(404), 404);
  assert.equal(errorStatus(200), 502);
  assert.equal(errorStatus(0), 502);
  assert.equal(errorStatus('abc'), 502);

  assert.equal(errorTypeForStatus(401), 'authentication_error');
  assert.equal(errorTypeForStatus(403), 'permission_error');
  assert.equal(errorTypeForStatus(404), 'not_found_error');
  assert.equal(errorTypeForStatus(408), 'timeout_error');
  assert.equal(errorTypeForStatus(429), 'rate_limit_error');
  assert.equal(errorTypeForStatus(503), 'api_error');
  assert.equal(errorTypeForStatus(422), 'invalid_request_error');

  assert.deepEqual(mappedError({ status: 429, message: 'slow down', provider: 'p' }), {
    status: 429, type: 'rate_limit_error', code: null, message: 'slow down',
    errorText: 'p: slow down',
    body: { error: { message: 'slow down', type: 'rate_limit_error', code: null } },
  });
  assert.equal(mappedError({ status: 200 }).message, 'upstream HTTP 502');
});

// ---- helpers ----------------------------------------------------------------

t('channel options come from the settings columns when they exist', () => {
  assert.deepEqual(optionsFromChannel({ id: 1 }), {});
  assert.deepEqual(optionsFromChannel(null), {});
  assert.deepEqual(optionsFromChannel({ other: '2024-06-01' }), { value: '2024-06-01' });
  assert.deepEqual(optionsFromChannel({ other: '{"region":"us-east5"}' }), { region: 'us-east5' });
  assert.deepEqual(optionsFromChannel({ other: '{broken' }), { value: '{broken' });
  assert.deepEqual(
    optionsFromChannel({ other: 'us-central1', setting: { api_version: 'v1' }, settings: '{"cross_region":true}' }),
    { value: 'us-central1', api_version: 'v1', cross_region: true },
  );
});

await ta('encoding helpers', async () => {
  assert.equal(encodeRfc3986("a b:c/d!'()*~"), 'a%20b%3Ac%2Fd%21%27%28%29%2A~');
  const bytes = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255]);
  assert.deepEqual([...base64ToBytes(bytesToBase64(bytes))], [...bytes]);
  assert.equal(bytesToBase64Url(new Uint8Array([251, 255, 254])), '-__-');
  assert.equal(bytesToHex(new Uint8Array([0, 15, 255])), '000fff');
  assert.equal(await sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(await sha256Hex(enc.encode('')), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.deepEqual(parseDataUrl('data:image/png;base64,QUJD'), { mediaType: 'image/png', data: 'QUJD' });
  assert.equal(parseDataUrl('https://example.com/a.png'), null);
});

t('OpenAI-shaped builders', () => {
  assert.deepEqual(embeddingInputs({ input: 'a' }), ['a']);
  assert.deepEqual(embeddingInputs({ input: ['a', 'b'] }), ['a', 'b']);
  assert.throws(() => embeddingInputs({}), (e) => e instanceof ChannelError);
  assert.throws(() => embeddingInputs({ input: [] }), (e) => e instanceof ChannelError);
  assert.deepEqual(chatUsage(3, 4, { cached: 1, reasoning: 2 }), {
    prompt_tokens: 3, completion_tokens: 4, total_tokens: 7,
    prompt_tokens_details: { cached_tokens: 1 },
    completion_tokens_details: { reasoning_tokens: 2 },
  });
  assert.equal(chatUsage(-1, 'x').total_tokens, 0);
  const reply = chatCompletion({ id: 'c1', model: 'm', content: 'hi', created: 5 });
  assert.deepEqual(reply, {
    id: 'c1', object: 'chat.completion', created: 5, model: 'm',
    choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
    usage: chatUsage(0, 0),
  });
  assert.equal(fallbackChatUsage(null).prompt_tokens, 1);
  assert.equal(fallbackChatUsage({ input_tokens: 9, output_tokens: 2 }).total_tokens, 11);
  assert.deepEqual(
    anthropicUsageToChat({ input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 5, cache_creation_input_tokens: 2 }),
    {
      prompt_tokens: 17, completion_tokens: 4, total_tokens: 21,
      prompt_tokens_details: { cached_tokens: 5, cache_creation_input_tokens: 2 },
      completion_tokens_details: { reasoning_tokens: 0 },
    },
  );
});

// ---- splitter / pump --------------------------------------------------------

t('SSE splitter: data lines only, CRLF, split anywhere, unterminated last line', () => {
  const s = lineSplitter('sse');
  const out = [];
  const text = ': keep-alive\r\n\r\nevent: x\r\ndata: {"a":1}\r\n\r\ndata:{"b":2}\n\ndata: tail';
  const bytes = enc.encode(text);
  for (let i = 0; i < bytes.length; i += 3) out.push(...s.push(bytes.slice(i, i + 3)));
  assert.deepEqual(out, ['{"a":1}', '{"b":2}']);
  assert.deepEqual(s.flush(), ['tail']);
  assert.deepEqual(s.flush(), []);
});

t('NDJSON splitter: every non-empty line; multi-byte characters survive a split', () => {
  const s = lineSplitter('ndjson');
  const bytes = enc.encode('{"t":"héllo→"}\n\n  \n{"t":"b"}\n');
  const out = [];
  for (let i = 0; i < bytes.length; i += 1) out.push(...s.push(bytes.slice(i, i + 1)));
  assert.deepEqual(out, ['{"t":"héllo→"}', '{"t":"b"}']);
  assert.deepEqual(s.flush(), []);
});

await ta('the pump keeps reading through chunks that produce no client frame', async () => {
  // A pull() that returned without enqueuing would never be called again and
  // this read would hang.
  const upstream = streamResponse([': keep-alive\n\n', 'event: ping\n', 'data: {"skip":true}\n\n', 'data: {"n":1}\n\n']);
  let finalized = 0;
  const res = pumpFramed(upstream, {
    onData: (p) => (JSON.parse(p).skip ? [] : [`data: ${p}\n\n`]),
    finish: () => ['data: [DONE]\n\n'],
    finalize: () => { finalized++; },
  });
  assert.deepEqual(parseSse(await res.text()), [{ n: 1 }, '[DONE]']);
  assert.equal(finalized, 1);
});

await ta('reader and finalize failures never break the stream or skip settlement', async () => {
  const upstream = streamResponse(['data: 1\n\n', 'data: 2\n\n']);
  let finalized = 0;
  const res = pumpFramed(upstream, {
    onData: (p) => { if (p === '1') throw new Error('reader bug'); return [`data: ${p}\n\n`]; },
    finish: () => { throw new Error('finish bug'); },
    finalize: () => { finalized++; throw new Error('billing down'); },
  });
  assert.equal(await res.text(), 'data: 2\n\n');
  assert.equal(finalized, 1);
});

await ta('finalize runs once on upstream failure and on client cancel', async () => {
  let a = 0;
  const failed = pumpFramed(failingResponse(['data: 1\n\n']), {
    onData: (p) => [`data: ${p}\n\n`], finalize: () => { a++; },
  });
  await assert.rejects(() => failed.text());
  assert.equal(a, 1);

  let b = 0;
  const cancelled = pumpFramed(streamResponse(['data: 1\n\n', 'data: 2\n\n', 'data: 3\n\n']), {
    onData: (p) => [`data: ${p}\n\n`], finalize: () => { b++; },
  });
  const reader = cancelled.body.getReader();
  await reader.read();
  await reader.cancel();
  assert.equal(b, 1);
  assert.throws(() => pumpFramed(new Response(null)), /requires an upstream response body/);
});

t('the OpenAI stream writer emits nothing after its terminal frame', () => {
  const w = createOpenAiStreamWriter({ id: 'c1', created: 9, model: 'm', includeUsage: true });
  const first = w.delta({ content: 'a' }).map((f) => JSON.parse(f.slice(6)));
  assert.deepEqual(first.map((f) => f.choices[0].delta), [{ role: 'assistant', content: '' }, { content: 'a' }]);
  assert.deepEqual(w.delta({ content: '' }), []);
  const tail = w.finish('length', chatUsage(1, 2));
  assert.equal(tail.length, 3);
  assert.equal(JSON.parse(tail[0].slice(6)).choices[0].finish_reason, 'length');
  assert.deepEqual(JSON.parse(tail[1].slice(6)).choices, []);
  assert.equal(tail[2], 'data: [DONE]\n\n');
  assert.equal(w.finished, true);
  assert.deepEqual(w.delta({ content: 'late' }), []);
  assert.deepEqual(w.finish('stop'), []);
  assert.deepEqual(w.error('late'), []);

  const e = createOpenAiStreamWriter({ model: 'm' });
  const frames = e.error('boom');
  assert.equal(JSON.parse(frames[0].slice(6)).error.message, 'boom');
  assert.equal(frames[1], 'data: [DONE]\n\n');
  assert.deepEqual(e.finish('stop'), []);
});

// ---- registry ---------------------------------------------------------------

t('the registry maps the five native channel types', () => {
  assert.deepEqual([...NATIVE_CHANNEL_TYPES], [3, 4, 33, 34, 41]);
  assert.equal(nativeAdapterForChannelType(3), AZURE_ADAPTER);
  assert.equal(nativeAdapterForChannelType('4'), OLLAMA_ADAPTER);
  assert.equal(nativeAdapterForChannelType(33), BEDROCK_ADAPTER);
  assert.equal(nativeAdapterForChannelType(34), COHERE_ADAPTER);
  assert.equal(nativeAdapterForChannelType(41), VERTEX_ADAPTER);
  for (const type of [1, 14, 24, null, undefined, '', 'abc', 3.5]) {
    assert.equal(nativeAdapterForChannelType(type), null, `type ${type}`);
    assert.equal(isNativeChannelType(type), false, `type ${type}`);
  }
  assert.equal(nativeAdapterById('bedrock'), BEDROCK_ADAPTER);
  assert.equal(nativeAdapterById('nope'), null);
});

t('native types are exactly the ones the OpenAI relay excludes today', () => {
  // Integration must stop excluding these types (or route them through this
  // registry); until then nothing selects them, so wiring is additive.
  for (const type of NATIVE_CHANNEL_TYPES) {
    assert.ok(OPENAI_INCOMPATIBLE_CHANNEL_TYPES.includes(type), `type ${type}`);
  }
});

t('request kinds are advertised per channel', () => {
  assert.equal(nativeChannelSupports(3, 'chat'), true);
  assert.equal(nativeChannelSupports(3, 'audio/speech'), true);
  assert.equal(nativeChannelSupports(4, 'embeddings'), true);
  assert.equal(nativeChannelSupports(4, 'rerank'), false);
  assert.equal(nativeChannelSupports(34, 'rerank'), true);
  assert.equal(nativeChannelSupports(41, 'embeddings'), false);
  assert.equal(nativeChannelSupports(33), true);
  assert.equal(nativeChannelSupports(1, 'chat'), false);
});

t('every adapter implements the same contract', () => {
  for (const adapter of [AZURE_ADAPTER, OLLAMA_ADAPTER, BEDROCK_ADAPTER, COHERE_ADAPTER, VERTEX_ADAPTER]) {
    assert.equal(typeof adapter.id, 'string');
    assert.equal(Number.isInteger(adapter.channelType), true);
    assert.equal(adapter.protocol, 'openai');
    assert.ok(Array.isArray(adapter.kinds) && adapter.kinds.includes('chat'), adapter.id);
    assert.equal(typeof adapter.streamPassthrough, 'boolean');
    for (const fn of ['endpoint', 'prepareRequest', 'parseResponse', 'transformStream', 'mapError', 'softError']) {
      assert.equal(typeof adapter[fn], 'function', `${adapter.id}.${fn}`);
    }
    assert.ok(Object.isFrozen(adapter), adapter.id);
  }
});

await ta('prepareNativeRequest resolves the adapter and merges channel options', async () => {
  const body = { messages: [{ role: 'user', content: 'hi' }] };
  const base = { baseUrl: 'https://res.openai.azure.com', apiKey: 'k', model: 'dep', body };

  const fromChannel = await prepareNativeRequest({ type: 3, other: '2024-06-01' }, base);
  assert.equal(fromChannel.adapter, AZURE_ADAPTER);
  assert.ok(fromChannel.request.url.endsWith('/openai/deployments/dep/chat/completions?api-version=2024-06-01'));

  const overridden = await prepareNativeRequest(
    { type: 3, other: '{"api_version":"2024-06-01"}' }, { ...base, options: { api_version: '2024-10-21' } },
  );
  assert.ok(overridden.request.url.endsWith('api-version=2024-10-21'));

  const ollama = await prepareNativeRequest({ type: 4 }, { baseUrl: 'http://h:11434', model: 'llama3.2', body });
  assert.equal(ollama.adapter, OLLAMA_ADAPTER);
  assert.equal(ollama.request.url, 'http://h:11434/api/chat');

  await assert.rejects(() => prepareNativeRequest({ type: 1 }, base),
    (e) => e instanceof ChannelError && e.code === 'channel_type_unsupported' && e.local === true);
  await assert.rejects(() => prepareNativeRequest(null, base),
    (e) => e instanceof ChannelError && e.code === 'channel_type_unsupported');
});

done();
