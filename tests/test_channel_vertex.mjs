// Google Vertex AI native channel (type 41) — src/channels/vertex.js
import assert from 'node:assert/strict';
import {
  VERTEX_ADAPTER, GOOGLE_TOKEN_URI, VERTEX_SCOPE,
  parseVertexKey, buildServiceAccountJwt, vertexAccessToken, __resetVertexTokenCacheForTests,
  vertexClaudeModel, vertexModelTarget, vertexRegion, vertexEndpoint,
  vertexClaudeRequest, vertexGeminiRequest,
  prepareRequest, parseResponse, transformStream, mapError, softError,
} from '../src/channels/vertex.js';
import { ChannelError, ChannelUpstreamError } from '../src/channels/common.js';
import {
  suite, streamResponse, data, event, parseSse, parseSseEvents,
  deltaText, deltaReasoning, finishReasons, toolDeltas, usageFrame, errorFrame,
} from './helpers_channels_c.mjs';

const { t, ta, done } = suite('channel: vertex');
const NOW = 1_700_000_000_000;

// A throwaway RSA key pair stands in for a service-account key.
const pair = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true, ['sign', 'verify'],
);
const pkcs8 = Buffer.from(await crypto.subtle.exportKey('pkcs8', pair.privateKey)).toString('base64');
const PEM = `-----BEGIN PRIVATE KEY-----\n${pkcs8.match(/.{1,64}/g).join('\n')}\n-----END PRIVATE KEY-----\n`;
const SA = {
  type: 'service_account',
  project_id: 'my-proj',
  private_key_id: 'kid-1',
  private_key: PEM,
  client_email: 'relay@my-proj.iam.gserviceaccount.com',
  token_uri: 'https://oauth2.googleapis.com/token',
};
const SA_KEY = JSON.stringify(SA);

const b64urlToJson = (s) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));

// fetch double for the token endpoint.
function tokenFetch(responder) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url: String(url), init });
    const r = responder ? responder(calls.length) : { status: 200, body: { access_token: `ya29.T${calls.length}`, expires_in: 3600, token_type: 'Bearer' } };
    if (r instanceof Error) throw r;
    return new Response(typeof r.body === 'string' ? r.body : JSON.stringify(r.body), {
      status: r.status, headers: { 'content-type': 'application/json' },
    });
  };
  fn.calls = calls;
  return fn;
}

// ---- channel key ------------------------------------------------------------

t('a service-account JSON key is parsed; anything else is an API key', () => {
  assert.deepEqual(parseVertexKey(SA_KEY), {
    mode: 'service_account',
    clientEmail: SA.client_email,
    privateKey: PEM,
    privateKeyId: 'kid-1',
    projectId: 'my-proj',
    tokenUri: GOOGLE_TOKEN_URI,
  });
  assert.deepEqual(parseVertexKey(' AIza-express-key '), { mode: 'api_key', apiKey: 'AIza-express-key' });
  assert.equal(parseVertexKey(SA_KEY, { project_id: 'other-proj' }).projectId, 'other-proj');
});

t('a non-Google token_uri is ignored (no signed assertion to arbitrary hosts)', () => {
  const uri = (token_uri) => parseVertexKey(JSON.stringify({ ...SA, token_uri })).tokenUri;
  assert.equal(uri('https://evil.example/token'), GOOGLE_TOKEN_URI);
  assert.equal(uri('http://oauth2.googleapis.com/token'), GOOGLE_TOKEN_URI);
  assert.equal(uri('https://oauth2.googleapis.com.evil.example/token'), GOOGLE_TOKEN_URI);
  assert.equal(uri(undefined), GOOGLE_TOKEN_URI);
  assert.equal(uri('https://sts.googleapis.com/v1/token'), 'https://sts.googleapis.com/v1/token');
});

t('an unusable key is a local config fault that never echoes key material', () => {
  const bad = [
    '',
    '{not json',
    JSON.stringify({ ...SA, client_email: '' }),
    JSON.stringify({ ...SA, private_key: undefined }),
    JSON.stringify({ ...SA, project_id: undefined }),
  ];
  for (const key of bad) {
    assert.throws(() => parseVertexKey(key), (e) => (
      e instanceof ChannelError && e.status === 500 && e.local === true && !e.message.includes(pkcs8.slice(0, 24))
    ), `key ${key.slice(0, 20)}`);
  }
});

// ---- model / region / endpoint ----------------------------------------------

t('Claude names use the Vertex @version form', () => {
  assert.equal(vertexClaudeModel('claude-3-5-sonnet-20240620'), 'claude-3-5-sonnet@20240620');
  assert.equal(vertexClaudeModel('claude-sonnet-4-20250514'), 'claude-sonnet-4@20250514');
  assert.equal(vertexClaudeModel('claude-3-5-sonnet-20241022'), 'claude-3-5-sonnet-v2@20241022');
  assert.equal(vertexClaudeModel('claude-opus-4-1@20250805'), 'claude-opus-4-1@20250805');
  assert.equal(vertexClaudeModel('claude-sonnet-4'), 'claude-sonnet-4');
});

t('models resolve to a publisher', () => {
  assert.deepEqual(vertexModelTarget('gemini-2.5-flash'), { publisher: 'google', model: 'gemini-2.5-flash' });
  assert.deepEqual(vertexModelTarget('models/gemini-2.5-pro'), { publisher: 'google', model: 'gemini-2.5-pro' });
  assert.deepEqual(vertexModelTarget('claude-sonnet-4-20250514'), { publisher: 'anthropic', model: 'claude-sonnet-4@20250514' });
  assert.deepEqual(vertexModelTarget('publishers/anthropic/models/claude-3-haiku-20240307'),
    { publisher: 'anthropic', model: 'claude-3-haiku@20240307' });
  assert.deepEqual(vertexModelTarget('publishers/meta/models/llama-4'), { publisher: 'meta', model: 'llama-4' });
  assert.throws(() => vertexModelTarget(''), (e) => e instanceof ChannelError && e.status === 400);
});

t('region: default, string, per-model map, bare upstream `other` value', () => {
  assert.equal(vertexRegion('gemini-2.5-flash', {}), 'global');
  assert.equal(vertexRegion('gemini-2.5-flash', { region: 'us-central1' }), 'us-central1');
  assert.equal(vertexRegion('gemini-2.5-flash', { value: 'europe-west4' }), 'europe-west4');
  const map = { default: 'us-central1', 'claude-sonnet-4-20250514': 'us-east5' };
  assert.equal(vertexRegion('claude-sonnet-4-20250514', { region: map }), 'us-east5');
  assert.equal(vertexRegion(['x', 'claude-sonnet-4-20250514'], { region: map }), 'us-east5');
  assert.equal(vertexRegion('gemini-2.5-flash', { region: map }), 'us-central1');
  assert.equal(vertexRegion('gemini-2.5-flash', { value: JSON.stringify(map) }), 'us-central1');
  assert.throws(() => vertexRegion('m', { region: 'evil.example/x' }),
    (e) => e instanceof ChannelError && e.code === 'channel_config_invalid');
});

t('endpoints: regional / global host, publisher action, express mode', () => {
  assert.equal(
    vertexEndpoint('', { region: 'us-central1', projectId: 'my-proj', publisher: 'google', model: 'gemini-2.5-flash' }),
    'https://us-central1-aiplatform.googleapis.com/v1/projects/my-proj/locations/us-central1/publishers/google/models/gemini-2.5-flash:generateContent',
  );
  assert.equal(
    vertexEndpoint('', { region: 'us-central1', projectId: 'my-proj', publisher: 'google', model: 'gemini-2.5-flash', stream: true }),
    'https://us-central1-aiplatform.googleapis.com/v1/projects/my-proj/locations/us-central1/publishers/google/models/gemini-2.5-flash:streamGenerateContent?alt=sse',
  );
  assert.equal(
    vertexEndpoint('', { region: 'global', projectId: 'my-proj', publisher: 'anthropic', model: 'claude-sonnet-4@20250514' }),
    'https://aiplatform.googleapis.com/v1/projects/my-proj/locations/global/publishers/anthropic/models/claude-sonnet-4@20250514:rawPredict',
  );
  assert.equal(
    vertexEndpoint('', { region: 'us-east5', projectId: 'my-proj', publisher: 'anthropic', model: 'claude-sonnet-4@20250514', stream: true }),
    'https://us-east5-aiplatform.googleapis.com/v1/projects/my-proj/locations/us-east5/publishers/anthropic/models/claude-sonnet-4@20250514:streamRawPredict?alt=sse',
  );
  assert.equal(
    vertexEndpoint('', { region: 'global', publisher: 'google', model: 'gemini-2.5-flash' }),
    'https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-flash:generateContent',
  );
  assert.equal(
    vertexEndpoint('https://vertex-proxy.example/', { region: 'us-central1', projectId: 'p-1234', publisher: 'google', model: 'gemini-2.5-flash' }),
    'https://vertex-proxy.example/v1/projects/p-1234/locations/us-central1/publishers/google/models/gemini-2.5-flash:generateContent',
  );
});

// ---- service-account OAuth --------------------------------------------------

await ta('the JWT assertion is RS256-signed with the service-account key', async () => {
  const creds = parseVertexKey(SA_KEY);
  const jwt = await buildServiceAccountJwt(creds, { now: NOW });
  const [h, c, s] = jwt.split('.');
  assert.deepEqual(b64urlToJson(h), { alg: 'RS256', typ: 'JWT', kid: 'kid-1' });
  assert.deepEqual(b64urlToJson(c), {
    iss: SA.client_email,
    scope: VERTEX_SCOPE,
    aud: GOOGLE_TOKEN_URI,
    iat: 1_700_000_000,
    exp: 1_700_003_600,
  });
  const ok = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5', pair.publicKey,
    Buffer.from(s, 'base64url'), new TextEncoder().encode(`${h}.${c}`),
  );
  assert.equal(ok, true);
});

await ta('a PEM with literal \\n escapes still imports; a bad key is a local fault', async () => {
  const escaped = { ...parseVertexKey(SA_KEY), privateKey: PEM.replace(/\n/g, '\\n') };
  assert.equal((await buildServiceAccountJwt(escaped, { now: NOW })).split('.').length, 3);
  const isLocal = (e) => e instanceof ChannelError && e.local === true && e.status === 500;
  await assert.rejects(() => buildServiceAccountJwt({
    ...escaped, privateKey: '-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY-----',
  }, { now: NOW }), isLocal);
  await assert.rejects(() => buildServiceAccountJwt({
    ...escaped, privateKey: '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----',
  }, { now: NOW }), isLocal);
});

await ta('the token is exchanged once and then served from the isolate cache', async () => {
  __resetVertexTokenCacheForTests();
  const creds = parseVertexKey(SA_KEY);
  const fetchFn = tokenFetch();
  const first = await vertexAccessToken(creds, { fetch: fetchFn, now: NOW });
  assert.equal(first, 'ya29.T1');
  assert.equal(fetchFn.calls.length, 1);
  const call = fetchFn.calls[0];
  assert.equal(call.url, GOOGLE_TOKEN_URI);
  assert.equal(call.init.method, 'POST');
  assert.equal(call.init.headers['content-type'], 'application/x-www-form-urlencoded');
  const form = new URLSearchParams(call.init.body);
  assert.equal(form.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
  assert.equal(form.get('assertion').split('.').length, 3);

  // Still fresh 50 minutes later; refreshed once inside the 60-second skew.
  assert.equal(await vertexAccessToken(creds, { fetch: fetchFn, now: NOW + 50 * 60_000 }), 'ya29.T1');
  assert.equal(fetchFn.calls.length, 1);
  assert.equal(await vertexAccessToken(creds, { fetch: fetchFn, now: NOW + 59 * 60_000 }), 'ya29.T2');
  assert.equal(fetchFn.calls.length, 2);
});

await ta('concurrent callers share one exchange', async () => {
  __resetVertexTokenCacheForTests();
  const creds = parseVertexKey(SA_KEY);
  const fetchFn = tokenFetch();
  const tokens = await Promise.all([1, 2, 3].map(() => vertexAccessToken(creds, { fetch: fetchFn, now: NOW })));
  assert.deepEqual(tokens, ['ya29.T1', 'ya29.T1', 'ya29.T1']);
  assert.equal(fetchFn.calls.length, 1);
});

await ta('an optional KV-shaped cache shares the token across isolates', async () => {
  __resetVertexTokenCacheForTests();
  const creds = parseVertexKey(SA_KEY);
  const store = new Map();
  const puts = [];
  const cache = {
    get: async (k) => (store.has(k) ? store.get(k) : null),
    put: async (k, v, opts) => { store.set(k, v); puts.push({ k, opts }); },
  };
  const fetchFn = tokenFetch();
  assert.equal(await vertexAccessToken(creds, { fetch: fetchFn, cache, now: NOW }), 'ya29.T1');
  assert.equal(puts.length, 1);
  assert.equal(puts[0].opts.expirationTtl, 3540);
  assert.match(puts[0].k, /^vertex:tok:[0-9a-f]{64}$/);
  assert.equal(puts[0].k.includes('my-proj'), false);

  // A cold isolate (empty memory cache) reads KV instead of exchanging again.
  __resetVertexTokenCacheForTests();
  assert.equal(await vertexAccessToken(creds, { fetch: fetchFn, cache, now: NOW + 60_000 }), 'ya29.T1');
  assert.equal(fetchFn.calls.length, 1);

  // A broken cache degrades to a normal exchange.
  __resetVertexTokenCacheForTests();
  const broken = { get: async () => { throw new Error('kv down'); }, put: async () => { throw new Error('kv down'); } };
  assert.equal(await vertexAccessToken(creds, { fetch: fetchFn, cache: broken, now: NOW }), 'ya29.T2');
});

await ta('a rejected key surfaces as a 401 channel fault and is not cached', async () => {
  __resetVertexTokenCacheForTests();
  const creds = parseVertexKey(SA_KEY);
  const fetchFn = tokenFetch((n) => (n === 1
    ? { status: 400, body: { error: 'invalid_grant', error_description: 'Invalid JWT Signature.' } }
    : { status: 200, body: { access_token: 'ya29.OK', expires_in: 3600 } }));
  await assert.rejects(() => vertexAccessToken(creds, { fetch: fetchFn, now: NOW }), (e) => {
    assert.ok(e instanceof ChannelUpstreamError);
    assert.equal(e.local, false);
    assert.equal(e.status, 401);
    assert.equal(e.mapped.type, 'authentication_error');
    assert.equal(e.mapped.code, 'invalid_grant');
    assert.match(e.mapped.message, /invalid_grant: Invalid JWT Signature\./);
    assert.equal(e.mapped.body.error.type, 'authentication_error');
    return true;
  });
  assert.equal(await vertexAccessToken(creds, { fetch: fetchFn, now: NOW }), 'ya29.OK');
  assert.equal(fetchFn.calls.length, 2);
});

await ta('token endpoint outages keep a retryable 5xx status', async () => {
  __resetVertexTokenCacheForTests();
  const creds = parseVertexKey(SA_KEY);
  await assert.rejects(
    () => vertexAccessToken(creds, { fetch: tokenFetch(() => ({ status: 503, body: 'unavailable' })), now: NOW }),
    (e) => e instanceof ChannelUpstreamError && e.status === 503 && e.mapped.type === 'api_error',
  );
  await assert.rejects(
    () => vertexAccessToken(creds, { fetch: tokenFetch(() => new Error('connect timeout')), now: NOW }),
    (e) => e instanceof ChannelUpstreamError && e.status === 502 && /connect timeout/.test(e.mapped.message),
  );
});

// ---- request ----------------------------------------------------------------

t('Claude body: Vertex anthropic_version, no model, stream flag kept', () => {
  const body = {
    model: 'claude-sonnet-4-20250514',
    messages: [{ role: 'system', content: 'be terse' }, { role: 'user', content: 'hi' }],
    max_tokens: 64,
  };
  assert.deepEqual(vertexClaudeRequest(body, { stream: true }), {
    anthropic_version: 'vertex-2023-10-16',
    max_tokens: 64,
    system: 'be terse',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    stream: true,
  });
  const native = vertexClaudeRequest(
    { model: 'x', stream: true, max_tokens: 5, anthropic_beta: ['b'], messages: [{ role: 'user', content: 'hi' }] },
    { clientWire: 'anthropic', stream: false },
  );
  assert.deepEqual(native, {
    max_tokens: 5, messages: [{ role: 'user', content: 'hi' }], anthropic_version: 'vertex-2023-10-16',
  });
});

t('Gemini body: converted from OpenAI, or passed through for a Gemini client', () => {
  assert.deepEqual(vertexGeminiRequest({
    messages: [{ role: 'system', content: 's' }, { role: 'user', content: 'hi' }],
    max_tokens: 32,
  }), {
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    systemInstruction: { parts: [{ text: 's' }] },
    generationConfig: { maxOutputTokens: 32 },
  });
  const native = { contents: [{ role: 'user', parts: [{ text: 'hi' }] }], safetySettings: [] };
  assert.deepEqual(vertexGeminiRequest(native, { clientWire: 'gemini' }), native);
});

await ta('prepareRequest: Gemini through a service account', async () => {
  __resetVertexTokenCacheForTests();
  const fetchFn = tokenFetch();
  const req = await prepareRequest({
    baseUrl: '', apiKey: SA_KEY, model: 'gemini-2.5-flash', stream: false, now: NOW, fetch: fetchFn,
    body: { model: 'gemini-2.5-flash', messages: [{ role: 'user', content: 'hi' }] },
    options: { region: 'us-central1' },
  });
  assert.equal(req.method, 'POST');
  assert.equal(
    req.url,
    'https://us-central1-aiplatform.googleapis.com/v1/projects/my-proj/locations/us-central1/publishers/google/models/gemini-2.5-flash:generateContent',
  );
  assert.equal(req.headers.authorization, 'Bearer ya29.T1');
  assert.equal(req.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(req.body), { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] });
  assert.deepEqual(req.meta, {
    provider: 'vertex', kind: 'chat', wire: 'gemini', publisher: 'google', modelId: 'gemini-2.5-flash',
    region: 'us-central1', auth: 'service_account', clientWire: 'openai', stream: false,
  });

  const streamReq = await prepareRequest({
    baseUrl: '', apiKey: SA_KEY, model: 'gemini-2.5-flash', stream: true, now: NOW, fetch: fetchFn,
    body: { messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(
    streamReq.url,
    'https://aiplatform.googleapis.com/v1/projects/my-proj/locations/global/publishers/google/models/gemini-2.5-flash:streamGenerateContent?alt=sse',
  );
  assert.equal(streamReq.headers.accept, 'text/event-stream');
  assert.equal(fetchFn.calls.length, 1);
});

await ta('prepareRequest: Claude through a service account, region per model', async () => {
  __resetVertexTokenCacheForTests();
  const fetchFn = tokenFetch();
  const req = await prepareRequest({
    baseUrl: '', apiKey: SA_KEY, model: 'claude-sonnet-4-20250514', stream: true, now: NOW, fetch: fetchFn,
    body: { messages: [{ role: 'user', content: 'hi' }], max_tokens: 8 },
    options: {
      region: { default: 'us-central1', 'claude-sonnet-4-20250514': 'us-east5' },
      anthropic_beta: 'context-1m-2025-08-07',
    },
  });
  assert.equal(
    req.url,
    'https://us-east5-aiplatform.googleapis.com/v1/projects/my-proj/locations/us-east5/publishers/anthropic/models/claude-sonnet-4@20250514:streamRawPredict?alt=sse',
  );
  assert.equal(req.headers['anthropic-beta'], 'context-1m-2025-08-07');
  assert.deepEqual(JSON.parse(req.body), {
    anthropic_version: 'vertex-2023-10-16',
    max_tokens: 8,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    stream: true,
  });
  assert.equal(req.meta.publisher, 'anthropic');
  assert.equal(req.meta.wire, 'anthropic');
  assert.equal(req.meta.modelId, 'claude-sonnet-4@20250514');
});

await ta('prepareRequest: API key (express mode) keeps the key out of the URL', async () => {
  const fetchFn = tokenFetch();
  const req = await prepareRequest({
    baseUrl: '', apiKey: 'AIza-express-key', model: 'gemini-2.5-flash', fetch: fetchFn,
    body: { messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(req.url, 'https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-flash:generateContent');
  assert.equal(req.headers['x-goog-api-key'], 'AIza-express-key');
  assert.equal(req.headers.authorization, undefined);
  assert.equal(req.url.includes('AIza'), false);
  assert.equal(fetchFn.calls.length, 0);
  await assert.rejects(() => prepareRequest({
    baseUrl: '', apiKey: 'AIza-express-key', model: 'claude-sonnet-4-20250514', fetch: fetchFn,
    body: { messages: [] },
  }), (e) => e instanceof ChannelError && e.status === 500);
});

await ta('prepareRequest: unsupported combinations are local faults before any token exchange', async () => {
  __resetVertexTokenCacheForTests();
  const fetchFn = tokenFetch();
  const base = { baseUrl: '', apiKey: SA_KEY, fetch: fetchFn, now: NOW, body: { messages: [] } };
  const is400 = (e) => e instanceof ChannelError && e.status === 400 && e.local === true;
  await assert.rejects(() => prepareRequest({ ...base, model: 'gemini-2.5-flash', kind: 'embeddings' }), is400);
  await assert.rejects(() => prepareRequest({ ...base, model: 'gemini-2.5-flash', clientWire: 'anthropic' }), is400);
  await assert.rejects(() => prepareRequest({ ...base, model: 'claude-sonnet-4-20250514', clientWire: 'gemini' }), is400);
  await assert.rejects(() => prepareRequest({ ...base, model: 'publishers/meta/models/llama-4' }),
    (e) => is400(e) && e.code === 'model_not_supported');
  assert.equal(fetchFn.calls.length, 0);
});

await ta('prepareRequest: a rejected service account propagates as a channel fault', async () => {
  __resetVertexTokenCacheForTests();
  const fetchFn = tokenFetch(() => ({ status: 400, body: { error: 'invalid_grant', error_description: 'account deleted' } }));
  await assert.rejects(() => prepareRequest({
    baseUrl: '', apiKey: SA_KEY, model: 'gemini-2.5-flash', fetch: fetchFn, now: NOW,
    body: { messages: [{ role: 'user', content: 'hi' }] },
  }), (e) => e instanceof ChannelUpstreamError && e.status === 401);
});

// ---- replies ----------------------------------------------------------------

const GEMINI_META = { publisher: 'google', clientWire: 'openai' };
const CLAUDE_META = { publisher: 'anthropic', clientWire: 'openai' };

t('replies convert to chat.completion; native clients get them untouched', () => {
  const gemini = {
    candidates: [{ content: { role: 'model', parts: [{ text: 'Hello' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 2, totalTokenCount: 9 },
  };
  const a = parseResponse(gemini, { model: 'gemini-2.5-flash', meta: GEMINI_META });
  assert.equal(a.object, 'chat.completion');
  assert.equal(a.choices[0].message.content, 'Hello');
  assert.equal(a.choices[0].finish_reason, 'stop');
  assert.equal(a.usage.prompt_tokens, 7);
  assert.equal(a.usage.completion_tokens, 2);
  assert.equal(a.usage.total_tokens, 9);
  assert.equal(parseResponse(gemini, { meta: { publisher: 'google', clientWire: 'gemini' } }), gemini);

  const claude = {
    id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'Hi' }],
    stop_reason: 'max_tokens', usage: { input_tokens: 3, output_tokens: 1 },
  };
  const b = parseResponse(claude, { model: 'claude', meta: CLAUDE_META });
  assert.equal(b.choices[0].message.content, 'Hi');
  assert.equal(b.choices[0].finish_reason, 'length');
  assert.equal(b.usage.prompt_tokens, 3);
  assert.equal(parseResponse(claude, { meta: { publisher: 'anthropic', clientWire: 'anthropic' } }), claude);
  assert.throws(() => parseResponse({}, {}), /meta from prepareRequest is required/);
});

// ---- streams ----------------------------------------------------------------

await ta('Gemini SSE → OpenAI chunks (thought parts become reasoning)', async () => {
  const upstream = streamResponse([
    data({ candidates: [{ content: { role: 'model', parts: [{ text: 'plan', thought: true }] } }] }),
    data({ candidates: [{ content: { role: 'model', parts: [{ text: 'Hel' }] } }] }),
    data({
      candidates: [{ content: { role: 'model', parts: [{ text: 'lo' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 2, totalTokenCount: 9 },
    }),
  ]);
  const usages = [];
  const frames = parseSse(await transformStream(upstream, {
    meta: GEMINI_META, model: 'gemini-2.5-flash', includeUsage: true, onUsage: (u) => usages.push(u),
  }).text());
  assert.equal(deltaReasoning(frames), 'plan');
  assert.equal(deltaText(frames), 'Hello');
  assert.deepEqual(finishReasons(frames), ['stop']);
  assert.equal(usageFrame(frames).usage.prompt_tokens, 7);
  assert.equal(frames[frames.length - 1], '[DONE]');
  assert.equal(usages.length, 1);
  assert.equal(usages[0].completion_tokens, 2);
});

await ta('Gemini function calls → tool_calls; an error frame ends the stream', async () => {
  const calls = parseSse(await transformStream(streamResponse([
    data({
      candidates: [{ content: { parts: [{ functionCall: { name: 'f', args: { a: 1 } } }] }, finishReason: 'STOP' }],
    }),
  ]), { meta: GEMINI_META, model: 'g' }).text());
  const deltas = toolDeltas(calls);
  assert.equal(deltas.length, 1);
  assert.equal(deltas[0].index, 0);
  assert.deepEqual(deltas[0].function, { name: 'f', arguments: '{"a":1}' });
  assert.deepEqual(finishReasons(calls), ['tool_calls']);

  const failed = parseSse(await transformStream(streamResponse([
    data({ candidates: [{ content: { parts: [{ text: 'par' }] } }] }),
    data({ error: { code: 429, message: 'Quota exceeded', status: 'RESOURCE_EXHAUSTED' } }),
  ]), { meta: GEMINI_META, model: 'g' }).text());
  assert.equal(deltaText(failed), 'par');
  assert.equal(errorFrame(failed).error.message, 'Quota exceeded');
});

await ta('a blocked prompt finishes as content_filter', async () => {
  const frames = parseSse(await transformStream(streamResponse([
    data({ promptFeedback: { blockReason: 'SAFETY' }, usageMetadata: { promptTokenCount: 4, totalTokenCount: 4 } }),
  ]), { meta: GEMINI_META, model: 'g' }).text());
  assert.deepEqual(finishReasons(frames), ['content_filter']);
});

const CLAUDE_EVENTS = [
  { type: 'message_start', message: { id: 'msg_1', usage: { input_tokens: 12, output_tokens: 1 } } },
  { type: 'ping' },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } },
  { type: 'message_stop' },
];

await ta('Claude SSE → OpenAI chunks', async () => {
  const usages = [];
  const frames = parseSse(await transformStream(
    streamResponse(CLAUDE_EVENTS.map((e) => event(e.type, e))),
    { meta: CLAUDE_META, model: 'claude', includeUsage: true, onUsage: (u) => usages.push(u) },
  ).text());
  assert.equal(deltaText(frames), 'Hi');
  assert.deepEqual(finishReasons(frames), ['stop']);
  assert.equal(usageFrame(frames).usage.prompt_tokens, 12);
  assert.equal(usageFrame(frames).usage.completion_tokens, 3);
  assert.equal(usages.length, 1);
});

await ta('native clients get the upstream stream in their own dialect', async () => {
  const claudeUsage = [];
  const claudeOut = parseSseEvents(await transformStream(
    streamResponse(CLAUDE_EVENTS.map((e) => event(e.type, e))),
    { meta: { publisher: 'anthropic', clientWire: 'anthropic' }, onUsage: (u) => claudeUsage.push(u) },
  ).text());
  assert.deepEqual(claudeOut.map((e) => e.data), CLAUDE_EVENTS);
  assert.deepEqual(claudeUsage, [{
    input_tokens: 12, output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
  }]);

  const g1 = { candidates: [{ content: { role: 'model', parts: [{ text: 'Hi' }] } }] };
  const g2 = {
    candidates: [{ content: { role: 'model', parts: [{ text: '!' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 2, totalTokenCount: 9 },
  };
  const geminiUsage = [];
  const geminiOut = parseSse(await transformStream(
    streamResponse([data(g1), data(g2)]),
    { meta: { publisher: 'google', clientWire: 'gemini' }, onUsage: (u) => geminiUsage.push(u) },
  ).text());
  assert.deepEqual(geminiOut, [g1, g2]);
  assert.equal(geminiUsage.length, 1);
  assert.equal(geminiUsage[0].promptTokenCount, 7);
  assert.equal(geminiUsage[0].candidatesTokenCount, 2);
});

// ---- errors -----------------------------------------------------------------

t('Google and Anthropic error envelopes map to OpenAI envelopes', () => {
  const quota = mapError(429, { error: { code: 429, message: 'Quota exceeded', status: 'RESOURCE_EXHAUSTED' } });
  assert.equal(quota.status, 429);
  assert.equal(quota.type, 'rate_limit_error');
  assert.equal(quota.code, 'RESOURCE_EXHAUSTED');
  assert.equal(quota.errorText, 'vertex: Quota exceeded');
  assert.deepEqual(quota.body, {
    error: { message: 'Quota exceeded', type: 'rate_limit_error', code: 'RESOURCE_EXHAUSTED' },
  });

  const wrapped = mapError(403, [{ error: { code: 403, message: 'Permission denied on resource project x', status: 'PERMISSION_DENIED' } }]);
  assert.equal(wrapped.type, 'permission_error');
  assert.equal(wrapped.code, 'PERMISSION_DENIED');

  const claude = mapError(529, { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } });
  assert.equal(claude.status, 529);
  assert.equal(claude.type, 'api_error');
  assert.equal(claude.code, 'overloaded_error');

  assert.equal(mapError(500, '<html>bad gateway</html>').message, '<html>bad gateway</html>');
});

t('softError takes the real status from the envelope', () => {
  assert.equal(softError({ candidates: [] }), null);
  const e = softError({ error: { code: 403, message: 'Permission denied', status: 'PERMISSION_DENIED' } });
  assert.equal(e.status, 403);
  assert.equal(e.type, 'permission_error');
  assert.equal(softError({ type: 'error', error: { type: 'api_error', message: 'x' } }).status, 502);
});

t('adapter object implements the unified contract', () => {
  assert.equal(VERTEX_ADAPTER.id, 'vertex');
  assert.equal(VERTEX_ADAPTER.channelType, 41);
  assert.equal(VERTEX_ADAPTER.protocol, 'openai');
  assert.deepEqual([...VERTEX_ADAPTER.kinds], ['chat']);
  for (const fn of ['prepareRequest', 'parseResponse', 'transformStream', 'mapError', 'softError']) {
    assert.equal(typeof VERTEX_ADAPTER[fn], 'function', fn);
  }
});

done();
