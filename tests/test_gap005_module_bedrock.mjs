// AWS Bedrock native channel (type 33) — src/channels/bedrock.js
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import {
  BEDROCK_ADAPTER, signSigV4, deriveSigningKey, amzTimestamp,
  parseAwsKey, bedrockModelId, bedrockModelFamily, bedrockEndpoint,
  bedrockClaudeRequest, titanPrompt, titanTextRequest, titanEmbedRequest, titanTextReply,
  crc32, createEventStreamDecoder, encodeEventStreamMessage, bedrockEventSplitter,
  prepareRequest, parseResponse, transformStream, mapError, softError, awsExceptionName,
} from '../src/channels/bedrock.js';
import { ChannelError, bytesToHex } from '../src/channels/common.js';
import { shouldDisableChannel } from '../src/retry_policy.js';
import {
  suite, enc, streamResponse, splitBytes, concatBytes, parseSse, parseSseEvents,
  deltaText, deltaReasoning, finishReasons, toolDeltas, usageFrame, errorFrame,
} from './helpers_channels_c.mjs';

const { t, ta, done } = suite('channel: bedrock');

// AWS's published example credentials and timestamp (SigV4 documentation /
// aws-sig-v4-test-suite).
const AK = 'AKIDEXAMPLE';
const SK = 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY';
const NOW = Date.UTC(2015, 7, 30, 12, 36, 0);
const KEY = `${AK}|${SK}|us-east-1`;

// Independent oracle (node:crypto, not the module's WebCrypto path).
const sha256 = (s) => createHash('sha256').update(s).digest('hex');
function oracleSignature({ secret, date, amzDate, region, service, canonicalRequest }) {
  const h = (key, msg) => createHmac('sha256', key).update(msg).digest();
  const kSigning = h(h(h(h(`AWS4${secret}`, date), region), service), 'aws4_request');
  const stringToSign = [
    'AWS4-HMAC-SHA256', amzDate, `${date}/${region}/${service}/aws4_request`, sha256(canonicalRequest),
  ].join('\n');
  return createHmac('sha256', kSigning).update(stringToSign).digest('hex');
}

// ---- SigV4 ------------------------------------------------------------------

t('signing timestamp formats', () => {
  assert.deepEqual(amzTimestamp(NOW), { amzDate: '20150830T123600Z', date: '20150830' });
});

await ta('signing key derivation matches the AWS documentation vector', async () => {
  const key = await deriveSigningKey(SK, '20150830', 'us-east-1', 'iam');
  assert.equal(bytesToHex(key), 'c4afb1cc5771d871763a393e44b703571b55cc28424d1a5e86da6ed3c154a4b9');
});

await ta('SigV4 matches the AWS documentation example (IAM ListUsers)', async () => {
  const signed = await signSigV4({
    method: 'GET',
    url: 'https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' },
    body: '',
    accessKeyId: AK, secretAccessKey: SK, region: 'us-east-1', service: 'iam', now: NOW,
  });
  assert.equal(signed.canonicalRequest, [
    'GET',
    '/',
    'Action=ListUsers&Version=2010-05-08',
    'content-type:application/x-www-form-urlencoded; charset=utf-8',
    'host:iam.amazonaws.com',
    'x-amz-date:20150830T123600Z',
    '',
    'content-type;host;x-amz-date',
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  ].join('\n'));
  assert.equal(sha256(signed.canonicalRequest), 'f536975d06c0309214f805bb90ccff089219ecd68b2577efef23edd43b7e1a59');
  assert.equal(signed.signature, '5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7');
  assert.equal(
    signed.authorization,
    'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/iam/aws4_request, '
      + 'SignedHeaders=content-type;host;x-amz-date, '
      + 'Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7',
  );
  assert.equal(signed.headers.authorization, signed.authorization);
  assert.equal(signed.headers['x-amz-date'], '20150830T123600Z');
  assert.equal('host' in signed.headers, false);
});

await ta('SigV4 matches the aws-sig-v4-test-suite get-vanilla vector', async () => {
  const signed = await signSigV4({
    method: 'GET', url: 'https://example.amazonaws.com/', headers: {}, body: '',
    accessKeyId: AK, secretAccessKey: SK, region: 'us-east-1', service: 'service', now: NOW,
  });
  assert.equal(signed.signedHeaders, 'host;x-amz-date');
  assert.equal(signed.signature, '5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31');
});

await ta('the path is signed double-encoded; the query is sorted and encoded', async () => {
  const signed = await signSigV4({
    method: 'POST',
    url: 'https://bedrock-runtime.us-east-1.amazonaws.com/model/anthropic.claude-3-5-sonnet-20240620-v1%3A0/invoke?b=2&a=x%20y',
    headers: { 'content-type': 'application/json' },
    body: '{}',
    accessKeyId: AK, secretAccessKey: SK, region: 'us-east-1', service: 'bedrock', now: NOW,
  });
  const lines = signed.canonicalRequest.split('\n');
  assert.equal(lines[1], '/model/anthropic.claude-3-5-sonnet-20240620-v1%253A0/invoke');
  assert.equal(lines[2], 'a=x%20y&b=2');
  assert.equal(signed.signature, oracleSignature({
    secret: SK, date: '20150830', amzDate: '20150830T123600Z',
    region: 'us-east-1', service: 'bedrock', canonicalRequest: signed.canonicalRequest,
  }));
});

await ta('a session token is signed and sent; unsignedHeaders stay out of the signature', async () => {
  const signed = await signSigV4({
    method: 'POST', url: 'https://bedrock-runtime.us-west-2.amazonaws.com/model/x/invoke',
    headers: { 'content-type': 'application/json', accept: 'application/json' }, body: '{}',
    accessKeyId: AK, secretAccessKey: SK, sessionToken: 'TOKEN123',
    region: 'us-west-2', service: 'bedrock', now: NOW, unsignedHeaders: ['Accept'],
  });
  assert.equal(signed.signedHeaders, 'content-type;host;x-amz-date;x-amz-security-token');
  assert.equal(signed.headers['x-amz-security-token'], 'TOKEN123');
  assert.equal(signed.headers.accept, 'application/json');
});

await ta('SigV4 refuses to sign without credentials', async () => {
  await assert.rejects(() => signSigV4({ url: 'https://x.amazonaws.com/', region: 'us-east-1', service: 's' }));
});

// ---- key / model / endpoint -------------------------------------------------

t('channel key: AK|SK|Region → SigV4, Key|Region → Bedrock API key', () => {
  assert.deepEqual(parseAwsKey(` ${AK} | ${SK} | us-east-1 `), {
    mode: 'sigv4', accessKeyId: AK, secretAccessKey: SK, sessionToken: '', region: 'us-east-1',
  });
  assert.deepEqual(parseAwsKey('bedrock-api-key-abc|eu-west-1'), {
    mode: 'api_key', apiKey: 'bedrock-api-key-abc', region: 'eu-west-1',
  });
});

t('options override the region and add a session token', () => {
  const creds = parseAwsKey(KEY, { region: 'ap-southeast-2', session_token: 'TOK' });
  assert.equal(creds.region, 'ap-southeast-2');
  assert.equal(creds.sessionToken, 'TOK');
  assert.equal(parseAwsKey(`AKIAIOSFODNN7EXAMPLE|${SK}`, { region: 'us-west-2' }).mode, 'sigv4');
});

t('a malformed key is a local config fault that never echoes key material', () => {
  for (const bad of ['', 'justonepart', `${AK}|${SK}|not a region`, `${AK}||us-east-1`, 'a|b|c|d']) {
    assert.throws(() => parseAwsKey(bad), (e) => (
      e instanceof ChannelError && e.status === 500 && e.code === 'channel_config_invalid'
      && !e.message.includes(SK)
    ), `key ${JSON.stringify(bad)}`);
  }
});

t('model ids: known Claude names map, native ids and ARNs pass through', () => {
  assert.equal(bedrockModelId('claude-3-5-sonnet-20240620'), 'anthropic.claude-3-5-sonnet-20240620-v1:0');
  assert.equal(bedrockModelId('claude-3-5-sonnet-20241022'), 'anthropic.claude-3-5-sonnet-20241022-v2:0');
  assert.equal(bedrockModelId('claude-sonnet-4-5-20250929'), 'anthropic.claude-sonnet-4-5-20250929-v1:0');
  assert.equal(bedrockModelId('anthropic.claude-3-haiku-20240307-v1:0'), 'anthropic.claude-3-haiku-20240307-v1:0');
  assert.equal(bedrockModelId('us.anthropic.claude-sonnet-4-20250514-v1:0'), 'us.anthropic.claude-sonnet-4-20250514-v1:0');
  assert.equal(bedrockModelId('claude-future-9-20300101'), 'anthropic.claude-future-9-20300101-v1:0');
  assert.equal(bedrockModelId('titan-text-express-v1'), 'amazon.titan-text-express-v1');
  const arn = 'arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-sonnet-4-20250514-v1:0';
  assert.equal(bedrockModelId(arn, { options: { cross_region: true }, region: 'us-east-1' }), arn);
  assert.throws(() => bedrockModelId(''), (e) => e instanceof ChannelError && e.status === 400);
});

t('cross_region adds the geo prefix once', () => {
  const id = (model, region, cross) => bedrockModelId(model, { region, options: { cross_region: cross } });
  assert.equal(id('claude-sonnet-4-20250514', 'us-east-1', true), 'us.anthropic.claude-sonnet-4-20250514-v1:0');
  assert.equal(id('claude-sonnet-4-20250514', 'eu-central-1', 'auto'), 'eu.anthropic.claude-sonnet-4-20250514-v1:0');
  assert.equal(id('claude-sonnet-4-20250514', 'ap-northeast-1', true), 'apac.anthropic.claude-sonnet-4-20250514-v1:0');
  assert.equal(id('claude-sonnet-4-20250514', 'us-gov-west-1', true), 'us-gov.anthropic.claude-sonnet-4-20250514-v1:0');
  assert.equal(id('claude-sonnet-4-20250514', 'sa-east-1', 'global'), 'global.anthropic.claude-sonnet-4-20250514-v1:0');
  assert.equal(id('eu.anthropic.claude-3-haiku-20240307-v1:0', 'us-east-1', true), 'eu.anthropic.claude-3-haiku-20240307-v1:0');
  assert.throws(() => id('claude-sonnet-4-20250514', 'sa-east-1', true), (e) => e instanceof ChannelError);
});

t('model family detection', () => {
  assert.equal(bedrockModelFamily('us.anthropic.claude-sonnet-4-20250514-v1:0'), 'claude');
  assert.equal(bedrockModelFamily('amazon.titan-text-express-v1'), 'titan-text');
  assert.equal(bedrockModelFamily('amazon.titan-embed-text-v2:0'), 'titan-embed');
  assert.equal(bedrockModelFamily('arn:aws:bedrock:us-east-1:1:application-inference-profile/abc', { model_family: 'claude' }), 'claude');
  assert.throws(() => bedrockModelFamily('meta.llama3-70b-instruct-v1:0'),
    (e) => e instanceof ChannelError && e.status === 400 && e.code === 'model_not_supported');
  assert.throws(() => bedrockModelFamily('x', { model_family: 'nova' }), (e) => e instanceof ChannelError);
});

t('endpoint: regional host, encoded model segment, stream action, base_url override', () => {
  assert.equal(
    bedrockEndpoint('', { region: 'us-east-1', modelId: 'anthropic.claude-3-haiku-20240307-v1:0' }),
    'https://bedrock-runtime.us-east-1.amazonaws.com/model/anthropic.claude-3-haiku-20240307-v1%3A0/invoke',
  );
  assert.equal(
    bedrockEndpoint('', { region: 'eu-west-1', modelId: 'amazon.titan-text-express-v1', stream: true }),
    'https://bedrock-runtime.eu-west-1.amazonaws.com/model/amazon.titan-text-express-v1/invoke-with-response-stream',
  );
  assert.equal(
    bedrockEndpoint('https://vpce.example.internal/', { region: 'us-east-1', modelId: 'arn:aws:bedrock:us-east-1:1:inference-profile/x' }),
    'https://vpce.example.internal/model/arn%3Aaws%3Abedrock%3Aus-east-1%3A1%3Ainference-profile%2Fx/invoke',
  );
});

// ---- request bodies ---------------------------------------------------------

t('Claude body: Bedrock anthropic_version, no model / stream fields', () => {
  const out = bedrockClaudeRequest({
    model: 'claude-3-5-sonnet-20240620', stream: true,
    messages: [{ role: 'system', content: 'be terse' }, { role: 'user', content: 'hi' }],
    max_tokens: 100, temperature: 0.5,
  });
  assert.deepEqual(out, {
    anthropic_version: 'bedrock-2023-05-31',
    max_tokens: 100,
    system: 'be terse',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    temperature: 0.5,
  });
});

t('Claude body: an Anthropic client passes through natively (cache_control survives)', () => {
  const body = {
    model: 'claude-x', stream: true, max_tokens: 10,
    system: [{ type: 'text', text: 's', cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: 'hi' }],
    thinking: { type: 'enabled', budget_tokens: 1024 },
  };
  const out = bedrockClaudeRequest(body, { clientWire: 'anthropic', anthropicBeta: 'beta-a, beta-b' });
  assert.deepEqual(out, {
    max_tokens: 10,
    system: [{ type: 'text', text: 's', cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: 'hi' }],
    thinking: { type: 'enabled', budget_tokens: 1024 },
    anthropic_version: 'bedrock-2023-05-31',
    anthropic_beta: ['beta-a', 'beta-b'],
  });
  assert.equal(body.model, 'claude-x');
  assert.equal(body.stream, true);
});

t('Titan text: prompt rendering and generation config', () => {
  assert.equal(titanPrompt([{ role: 'user', content: 'Hello' }]), 'Hello');
  assert.equal(titanPrompt([
    { role: 'system', content: 'S' },
    { role: 'user', content: 'A' },
    { role: 'assistant', content: 'B' },
    { role: 'user', content: [{ type: 'text', text: 'C' }] },
  ]), 'S\n\nUser: A\nBot: B\nUser: C\nBot:');
  assert.deepEqual(
    titanTextRequest({ messages: [{ role: 'user', content: 'Hello' }], max_tokens: 20, temperature: 0.1, top_p: 0.8, stop: 'User:' }),
    {
      inputText: 'Hello',
      textGenerationConfig: { maxTokenCount: 20, temperature: 0.1, topP: 0.8, stopSequences: ['User:'] },
    },
  );
  assert.deepEqual(titanTextRequest({ messages: [{ role: 'user', content: 'Hello' }] }), { inputText: 'Hello' });
});

t('Titan text refuses what it cannot express', () => {
  assert.throws(() => titanTextRequest({
    messages: [{ role: 'user', content: 'x' }],
    tools: [{ type: 'function', function: { name: 'f' } }],
  }), (e) => e instanceof ChannelError && e.code === 'unsupported_tools');
  assert.throws(() => titanPrompt([{
    role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } }],
  }]), (e) => e instanceof ChannelError && e.code === 'unsupported_image_input');
  assert.throws(() => titanPrompt([]), (e) => e instanceof ChannelError && e.status === 400);
});

t('Titan embeddings: one input per request, dimensions only on v2', () => {
  assert.deepEqual(titanEmbedRequest({ input: 'a', dimensions: 256 }, { modelId: 'amazon.titan-embed-text-v2:0' }),
    { inputText: 'a', dimensions: 256 });
  assert.deepEqual(titanEmbedRequest({ input: ['a'], dimensions: 256 }, { modelId: 'amazon.titan-embed-text-v1' }),
    { inputText: 'a' });
  assert.throws(() => titanEmbedRequest({ input: ['a', 'b'] }, { modelId: 'amazon.titan-embed-text-v2:0' }),
    (e) => e instanceof ChannelError && e.code === 'unsupported_batch_input');
});

// ---- prepareRequest ---------------------------------------------------------

await ta('prepareRequest signs a Claude invoke request (independent oracle)', async () => {
  const req = await prepareRequest({
    baseUrl: '', apiKey: KEY, model: 'claude-3-5-sonnet-20240620', stream: false, now: NOW,
    body: {
      model: 'claude-3-5-sonnet-20240620',
      messages: [{ role: 'system', content: 'be terse' }, { role: 'user', content: 'hi' }],
      max_tokens: 100,
    },
  });
  assert.equal(req.method, 'POST');
  assert.equal(
    req.url,
    'https://bedrock-runtime.us-east-1.amazonaws.com/model/anthropic.claude-3-5-sonnet-20240620-v1%3A0/invoke',
  );
  assert.deepEqual(JSON.parse(req.body), {
    anthropic_version: 'bedrock-2023-05-31',
    max_tokens: 100,
    system: 'be terse',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  });
  assert.equal(req.headers['content-type'], 'application/json');
  assert.equal(req.headers.accept, 'application/json');
  assert.equal(req.headers['x-amz-date'], '20150830T123600Z');
  assert.equal('host' in req.headers, false);

  // Rebuild the canonical request from the request as it will be sent.
  const canonicalRequest = [
    'POST',
    '/model/anthropic.claude-3-5-sonnet-20240620-v1%253A0/invoke',
    '',
    'content-type:application/json',
    'host:bedrock-runtime.us-east-1.amazonaws.com',
    'x-amz-date:20150830T123600Z',
    '',
    'content-type;host;x-amz-date',
    sha256(req.body),
  ].join('\n');
  const expected = oracleSignature({
    secret: SK, date: '20150830', amzDate: '20150830T123600Z',
    region: 'us-east-1', service: 'bedrock', canonicalRequest,
  });
  assert.equal(
    req.headers.authorization,
    'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/bedrock/aws4_request, '
      + `SignedHeaders=content-type;host;x-amz-date, Signature=${expected}`,
  );
  assert.deepEqual(req.meta, {
    provider: 'bedrock', kind: 'chat', wire: 'claude', family: 'claude',
    modelId: 'anthropic.claude-3-5-sonnet-20240620-v1:0', region: 'us-east-1',
    auth: 'sigv4', clientWire: 'openai', stream: false,
  });
});

await ta('a streaming request targets invoke-with-response-stream', async () => {
  const req = await prepareRequest({
    baseUrl: '', apiKey: KEY, model: 'claude-3-haiku-20240307', stream: true, now: NOW,
    body: { messages: [{ role: 'user', content: 'hi' }] },
    options: { cross_region: true },
  });
  assert.equal(
    req.url,
    'https://bedrock-runtime.us-east-1.amazonaws.com/model/us.anthropic.claude-3-haiku-20240307-v1%3A0/invoke-with-response-stream',
  );
  assert.equal(req.headers['x-amzn-bedrock-accept'], 'application/json');
  assert.ok(req.headers.authorization.includes('SignedHeaders=content-type;host;x-amz-date;x-amzn-bedrock-accept,'));
  assert.equal('stream' in JSON.parse(req.body), false);
  assert.equal(req.meta.stream, true);
});

await ta('a Bedrock API key is sent as a Bearer token, unsigned', async () => {
  const req = await prepareRequest({
    baseUrl: '', apiKey: 'bedrock-api-key-abc|us-west-2', model: 'amazon.titan-text-express-v1',
    body: { messages: [{ role: 'user', content: 'Hello' }] },
  });
  assert.equal(req.url, 'https://bedrock-runtime.us-west-2.amazonaws.com/model/amazon.titan-text-express-v1/invoke');
  assert.equal(req.headers.authorization, 'Bearer bedrock-api-key-abc');
  assert.equal('x-amz-date' in req.headers, false);
  assert.deepEqual(JSON.parse(req.body), { inputText: 'Hello' });
  assert.equal(req.meta.family, 'titan-text');
  assert.equal(req.meta.auth, 'api_key');
});

await ta('kind / family / wire mismatches are local 400s', async () => {
  const base = { baseUrl: '', apiKey: KEY, now: NOW };
  const is400 = (e) => e instanceof ChannelError && e.status === 400 && e.local === true;
  await assert.rejects(() => prepareRequest({
    ...base, model: 'claude-3-haiku-20240307', kind: 'embeddings', body: { input: 'a' },
  }), is400);
  await assert.rejects(() => prepareRequest({
    ...base, model: 'amazon.titan-embed-text-v2:0', kind: 'chat', body: { messages: [] },
  }), is400);
  await assert.rejects(() => prepareRequest({
    ...base, model: 'amazon.titan-text-express-v1', clientWire: 'anthropic', body: { messages: [] },
  }), is400);
  await assert.rejects(() => prepareRequest({
    ...base, model: 'claude-3-haiku-20240307', kind: 'rerank', body: {},
  }), is400);
  const emb = await prepareRequest({
    ...base, model: 'amazon.titan-embed-text-v2:0', kind: 'embeddings', body: { input: 'a' },
  });
  assert.deepEqual(JSON.parse(emb.body), { inputText: 'a' });
  assert.equal(emb.meta.family, 'titan-embed');
});

// ---- replies ----------------------------------------------------------------

t('Claude reply → chat.completion (cache tokens folded into prompt_tokens)', () => {
  const meta = { family: 'claude', clientWire: 'openai' };
  const payload = {
    id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-3-5-sonnet-20240620',
    content: [{ type: 'text', text: 'Hello' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 5 },
  };
  const reply = parseResponse(payload, { model: 'client-model', meta });
  assert.equal(reply.object, 'chat.completion');
  assert.equal(reply.model, 'client-model');
  assert.equal(reply.choices[0].message.content, 'Hello');
  assert.equal(reply.choices[0].finish_reason, 'stop');
  assert.equal(reply.usage.prompt_tokens, 15);
  assert.equal(reply.usage.completion_tokens, 4);
  assert.equal(reply.usage.prompt_tokens_details.cached_tokens, 5);
  // An Anthropic client gets the provider reply untouched.
  assert.equal(parseResponse(payload, { meta: { family: 'claude', clientWire: 'anthropic' } }), payload);
});

t('Titan replies → chat.completion / embedding list', () => {
  const reply = titanTextReply({
    inputTextTokenCount: 5,
    results: [{ tokenCount: 2, outputText: 'Hi!', completionReason: 'LENGTH' }],
  }, { model: 'titan' });
  assert.equal(reply.choices[0].message.content, 'Hi!');
  assert.equal(reply.choices[0].finish_reason, 'length');
  assert.equal(reply.usage.prompt_tokens, 5);
  assert.equal(reply.usage.completion_tokens, 2);

  const emb = parseResponse({ embedding: [0.1, 0.2], inputTextTokenCount: 3 },
    { model: 'titan-embed', meta: { family: 'titan-embed' } });
  assert.deepEqual(emb.data, [{ object: 'embedding', index: 0, embedding: [0.1, 0.2] }]);
  assert.deepEqual(emb.usage, { prompt_tokens: 3, total_tokens: 3 });
  assert.throws(() => parseResponse({}, {}), /meta from prepareRequest is required/);
});

// ---- event stream codec -----------------------------------------------------

t('crc32 matches the standard check value', () => {
  assert.equal(crc32(enc.encode('123456789')), 0xCBF43926);
});

t('event stream messages round-trip, byte by byte', () => {
  const m1 = encodeEventStreamMessage({ ':event-type': 'chunk', ':message-type': 'event' }, '{"a":1}');
  const m2 = encodeEventStreamMessage({ ':message-type': 'exception', ':exception-type': 'throttlingException' }, '{"message":"slow"}');
  const decoder = createEventStreamDecoder();
  const out = [];
  for (const piece of splitBytes(concatBytes([m1, m2]), 1)) out.push(...decoder.push(piece));
  assert.equal(out.length, 2);
  assert.deepEqual(out[0].headers, { ':event-type': 'chunk', ':message-type': 'event' });
  assert.equal(new TextDecoder().decode(out[0].payload), '{"a":1}');
  assert.equal(out[1].headers[':exception-type'], 'throttlingException');
  assert.equal(decoder.pending, 0);
});

t('a corrupt frame is rejected', () => {
  const msg = encodeEventStreamMessage({ ':event-type': 'chunk' }, '{"a":1}');
  const bad = msg.slice();
  bad[bad.length - 6] ^= 0xff;
  assert.throws(() => createEventStreamDecoder().push(bad), /checksum mismatch/);
  const badPrelude = msg.slice();
  badPrelude[1] ^= 0x01;
  assert.throws(() => createEventStreamDecoder().push(badPrelude), /prelude checksum mismatch/);
});

// ---- streams ----------------------------------------------------------------

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
const chunkMessage = (obj) => encodeEventStreamMessage(
  { ':event-type': 'chunk', ':content-type': 'application/json', ':message-type': 'event' },
  JSON.stringify({ bytes: b64(JSON.stringify(obj)) }),
);
const eventStream = (messages, size = 7) => streamResponse(
  splitBytes(concatBytes(messages), size),
  { contentType: 'application/vnd.amazon.eventstream' },
);

const CLAUDE_EVENTS = [
  { type: 'message_start', message: { id: 'msg_1', role: 'assistant', usage: { input_tokens: 12, output_tokens: 1 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hel' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'lo' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } },
  { type: 'message_stop', 'amazon-bedrock-invocationMetrics': { inputTokenCount: 12, outputTokenCount: 3 } },
];
const CLAUDE_META = { family: 'claude', clientWire: 'openai' };

await ta('Claude event stream → OpenAI chunks (frames split every 7 bytes)', async () => {
  const usages = [];
  const res = transformStream(eventStream(CLAUDE_EVENTS.map(chunkMessage)), {
    meta: CLAUDE_META, model: 'claude', includeUsage: true, onUsage: (u) => usages.push(u),
  });
  assert.equal(res.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  const frames = parseSse(await res.text());
  assert.deepEqual(frames[0].choices[0].delta, { role: 'assistant', content: '' });
  assert.equal(deltaText(frames), 'Hello');
  assert.deepEqual(finishReasons(frames), ['stop']);
  assert.equal(usageFrame(frames).usage.prompt_tokens, 12);
  assert.equal(usageFrame(frames).usage.completion_tokens, 3);
  assert.equal(frames[frames.length - 1], '[DONE]');
  assert.equal(usages.length, 1);
  assert.equal(usages[0].total_tokens, 15);
});

await ta('Claude tool_use and thinking blocks stream as tool_calls / reasoning deltas', async () => {
  const events = [
    { type: 'message_start', message: { usage: { input_tokens: 20, output_tokens: 1, cache_read_input_tokens: 4 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'plan' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: {} } },
    { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"city":' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '"Paris"}' } },
    { type: 'content_block_stop', index: 1 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 9 } },
    { type: 'message_stop' },
  ];
  const usages = [];
  const frames = parseSse(await transformStream(eventStream(events.map(chunkMessage), 64), {
    meta: CLAUDE_META, model: 'claude', onUsage: (u) => usages.push(u),
  }).text());
  assert.equal(deltaReasoning(frames), 'plan');
  const calls = toolDeltas(frames);
  assert.deepEqual(calls[0], { index: 0, id: 'toolu_1', type: 'function', function: { name: 'get_weather', arguments: '' } });
  assert.equal(calls.map((c) => c.function.arguments).join(''), '{"city":"Paris"}');
  assert.deepEqual(finishReasons(frames), ['tool_calls']);
  // Anthropic input_tokens excludes cache reads; OpenAI prompt_tokens includes them.
  assert.equal(usages[0].prompt_tokens, 24);
  assert.equal(usages[0].prompt_tokens_details.cached_tokens, 4);
  assert.equal(usages[0].completion_tokens, 9);
});

await ta('an Anthropic client gets the Claude events back as Anthropic SSE', async () => {
  const usages = [];
  const res = transformStream(eventStream(CLAUDE_EVENTS.map(chunkMessage)), {
    meta: { family: 'claude', clientWire: 'anthropic' }, onUsage: (u) => usages.push(u),
  });
  const events = parseSseEvents(await res.text());
  assert.deepEqual(events.map((e) => e.event), CLAUDE_EVENTS.map((e) => e.type));
  assert.deepEqual(events.map((e) => e.data), CLAUDE_EVENTS);
  assert.deepEqual(usages, [{
    input_tokens: 12, output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
  }]);
});

await ta('a stream exception becomes an error frame, and usage still settles once', async () => {
  const messages = [
    ...CLAUDE_EVENTS.slice(0, 3).map(chunkMessage),
    encodeEventStreamMessage(
      { ':message-type': 'exception', ':exception-type': 'throttlingException' },
      '{"message":"Too many requests"}',
    ),
  ];
  const usages = [];
  const frames = parseSse(await transformStream(eventStream(messages, 33), {
    meta: CLAUDE_META, model: 'claude', onUsage: (u) => usages.push(u),
  }).text());
  assert.equal(deltaText(frames), 'Hel');
  assert.equal(errorFrame(frames).error.message, 'Too many requests');
  assert.equal(frames[frames.length - 1], '[DONE]');
  assert.equal(usages.length, 1);
  assert.equal(usages[0].prompt_tokens, 12);
});

await ta('a stream cut inside a frame is reported, not silently truncated', async () => {
  const bytes = concatBytes(CLAUDE_EVENTS.slice(0, 3).map(chunkMessage));
  const upstream = streamResponse([bytes.slice(0, bytes.length - 5)]);
  const frames = parseSse(await transformStream(upstream, { meta: CLAUDE_META, model: 'claude' }).text());
  assert.match(errorFrame(frames).error.message, /ended inside a frame/);
});

t('the splitter reports a corrupt frame once and then stays quiet', () => {
  const splitter = bedrockEventSplitter();
  const bad = chunkMessage({ type: 'message_stop' }).slice();
  bad[bad.length - 1] ^= 0xff;
  const first = splitter.push(bad).map((p) => JSON.parse(p));
  assert.equal(first.length, 1);
  assert.equal(first[0].type, 'error');
  assert.equal(first[0].error.type, 'stream_decode_error');
  assert.deepEqual(splitter.push(chunkMessage({ type: 'message_stop' })), []);
  assert.deepEqual(splitter.flush(), []);
});

await ta('Titan text stream → OpenAI chunks', async () => {
  const messages = [
    { outputText: 'Hi', index: 0, totalOutputTextTokenCount: null, completionReason: null, inputTextTokenCount: 5 },
    {
      outputText: '!', index: 0, totalOutputTextTokenCount: 2, completionReason: 'FINISH', inputTextTokenCount: null,
      'amazon-bedrock-invocationMetrics': { inputTokenCount: 5, outputTokenCount: 2 },
    },
  ].map(chunkMessage);
  const usages = [];
  const frames = parseSse(await transformStream(eventStream(messages, 50), {
    meta: { family: 'titan-text', clientWire: 'openai' }, model: 'titan', includeUsage: true,
    onUsage: (u) => usages.push(u),
  }).text());
  assert.equal(deltaText(frames), 'Hi!');
  assert.deepEqual(finishReasons(frames), ['stop']);
  assert.equal(usageFrame(frames).usage.prompt_tokens, 5);
  assert.equal(usages[0].completion_tokens, 2);
});

t('embedding models have no stream; meta is mandatory', () => {
  const upstream = streamResponse([]);
  assert.throws(() => transformStream(upstream, { meta: { family: 'titan-embed' } }), /no streaming reply/);
  assert.throws(() => transformStream(upstream, {}), /meta from prepareRequest is required/);
});

// ---- errors -----------------------------------------------------------------

t('AWS exceptions map to OpenAI error types; the status is kept', () => {
  const invalidKey = mapError(403, { message: 'The security token included in the request is invalid.' }, {
    headers: { 'x-amzn-ErrorType': 'UnrecognizedClientException:http://internal.amazon.com/coral/com.amazon.coral.service/' },
  });
  assert.equal(invalidKey.status, 403);
  assert.equal(invalidKey.type, 'authentication_error');
  assert.equal(invalidKey.code, 'UnrecognizedClientException');
  assert.equal(invalidKey.errorText, 'aws: The security token included in the request is invalid.');
  // retry_policy's keyword list already disables the channel for this text.
  assert.equal(shouldDisableChannel({ status: invalidKey.status, errorText: invalidKey.errorText }), true);

  const throttled = mapError(429, { message: 'Too many requests' },
    { headers: new Headers({ 'x-amzn-errortype': 'ThrottlingException' }) });
  assert.equal(throttled.type, 'rate_limit_error');
  assert.equal(throttled.code, 'ThrottlingException');

  const validation = mapError(400, { __type: 'com.amazon.coral.service#ValidationException', message: 'Malformed input request' });
  assert.equal(validation.type, 'invalid_request_error');
  assert.equal(validation.code, 'ValidationException');
  assert.deepEqual(validation.body, {
    error: { message: 'Malformed input request', type: 'invalid_request_error', code: 'ValidationException' },
  });

  const plain = mapError(503, 'Service Unavailable');
  assert.equal(plain.type, 'api_error');
  assert.equal(plain.code, null);
  assert.equal(awsExceptionName({}, {}), '');
});

t('softError only fires for an Anthropic error object', () => {
  assert.equal(softError({ type: 'message', content: [] }), null);
  assert.equal(softError({ results: [] }), null);
  assert.equal(softError({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }).message, 'Overloaded');
});

t('adapter object implements the unified contract', () => {
  assert.equal(BEDROCK_ADAPTER.id, 'bedrock');
  assert.equal(BEDROCK_ADAPTER.channelType, 33);
  assert.equal(BEDROCK_ADAPTER.protocol, 'openai');
  assert.deepEqual([...BEDROCK_ADAPTER.kinds], ['chat', 'embeddings']);
  for (const fn of ['prepareRequest', 'parseResponse', 'transformStream', 'mapError', 'softError']) {
    assert.equal(typeof BEDROCK_ADAPTER[fn], 'function', fn);
  }
});

done();
