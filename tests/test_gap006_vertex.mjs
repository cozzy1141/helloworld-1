// GAP-006 · Vertex AI channel (type 41) — upstream relay/channel/vertex parity.
// All Google calls are mocked; every RSA key below is generated in-memory.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  serviceAccountJwt, accessToken, publisherModelUrl, prepareVertexRequest,
  vertexRowOptions, resetTokenCache, VERTEX_GAP006_TTL_MARGIN_SEC,
  GOOGLE_TOKEN_URI, VERTEX_SCOPE,
} from '../src/channels/vertex_gap006.js';
import { ChannelError, ChannelUpstreamError } from '../src/channels/common.js';
import { suite } from './helpers_channels_c.mjs';
import worker, {
  adapterForChannelType, adapterForRelay, channelSelectPlan,
} from '../src/index.js';

const { t, ta, done } = suite('GAP-006: vertex service account / KV / publisher URL');
const NOW = 1_700_000_000_000;
const te = new TextEncoder();

// Throwaway RSA key pair — never written to disk or committed.
const pair = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true, ['sign', 'verify'],
);
const pkcs8 = Buffer.from(await crypto.subtle.exportKey('pkcs8', pair.privateKey)).toString('base64');
const PEM = `-----BEGIN PRIVATE KEY-----\n${pkcs8.match(/.{1,64}/g).join('\n')}\n-----END PRIVATE KEY-----\n`;
const SA = {
  type: 'service_account', project_id: 'proj-gap006', private_key_id: 'kid-gap006', private_key: PEM,
  client_email: 'relay@proj-gap006.iam.gserviceaccount.com', token_uri: 'https://oauth2.googleapis.com/token',
};
const SA_KEY = JSON.stringify(SA);
const jsonUrl = (s) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));

function tokenFetch(responder) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url: String(url), init });
    const r = responder ? responder(calls.length) : { status: 200, body: { access_token: `ya29.G${calls.length}`, expires_in: 3600 } };
    if (r instanceof Error) throw r;
    return new Response(typeof r.body === 'string' ? r.body : JSON.stringify(r.body), {
      status: r.status, headers: { 'content-type': 'application/json' },
    });
  };
  fn.calls = calls;
  return fn;
}

function kvStore() {
  const store = new Map();
  const puts = [];
  return {
    store, puts,
    get: async (k) => (store.has(k) ? store.get(k) : null),
    put: async (k, v, opts) => { store.set(k, v); puts.push({ k, v, opts }); },
  };
}

// ---- 1) service-account JWT -------------------------------------------------

await ta('JWT is RS256, signed through WebCrypto importKey(pkcs8), with bounded expiry', async () => {
  const source = readFileSync(new URL('../src/channels/vertex.js', import.meta.url), 'utf8');
  assert.match(source, /importKey\(\s*['"]pkcs8['"]/);
  const jwt = await serviceAccountJwt({ clientEmail: SA.client_email, privateKey: PEM, privateKeyId: SA.private_key_id, tokenUri: GOOGLE_TOKEN_URI }, { now: NOW });
  const [h, c, s] = jwt.split('.');
  assert.deepEqual(jsonUrl(h), { alg: 'RS256', typ: 'JWT', kid: SA.private_key_id });
  const claims = jsonUrl(c);
  assert.equal(claims.iss, SA.client_email);
  assert.equal(claims.scope, VERTEX_SCOPE);
  assert.equal(claims.aud, GOOGLE_TOKEN_URI);
  assert.equal(claims.iat, NOW / 1000);
  assert.equal(claims.exp - claims.iat, 3600);
  const valid = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5', pair.publicKey, Buffer.from(s, 'base64url'), te.encode(`${h}.${c}`),
  );
  assert.equal(valid, true);
});

await ta('a PKCS#1 key or malformed PEM is a local config fault, never a network call', async () => {
  const base = { clientEmail: SA.client_email, privateKeyId: 'kid', tokenUri: GOOGLE_TOKEN_URI };
  const bad = [
    '-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY-----',
    '-----BEGIN PRIVATE KEY-----\nnot-base64!\n-----END PRIVATE KEY-----',
  ];
  for (const privateKey of bad) {
    await assert.rejects(() => serviceAccountJwt({ ...base, privateKey }, { now: NOW }),
      (e) => e instanceof ChannelError && e.local === true && e.status === 500);
  }
});

// ---- 2) token exchange + KV cache ------------------------------------------

await ta('OAuth token is cached in KV with expirationTtl = expires_in - 60', async () => {
  resetTokenCache();
  const creds = { mode: 'service_account', clientEmail: SA.client_email, privateKey: PEM, privateKeyId: 'kid', projectId: SA.project_id, tokenUri: GOOGLE_TOKEN_URI };
  const cache = kvStore();
  const fetchFn = tokenFetch();
  assert.equal(VERTEX_GAP006_TTL_MARGIN_SEC, 60);
  assert.equal(await accessToken(creds, { fetch: fetchFn, cache, now: NOW }), 'ya29.G1');
  assert.equal(fetchFn.calls.length, 1);
  assert.equal(cache.puts.length, 1);
  assert.equal(cache.puts[0].opts.expirationTtl, 3540); // 3600 - 60
  assert.match(cache.puts[0].k, /^vertex:tok:[0-9a-f]{64}$/);
  assert.equal(cache.puts[0].k.includes(SA.client_email), false);
  const form = new URLSearchParams(fetchFn.calls[0].init.body);
  assert.equal(form.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
  assert.equal(form.get('assertion').split('.').length, 3);

  // Cold isolate: only KV has the token, so no second token request.
  resetTokenCache();
  assert.equal(await accessToken(creds, { fetch: fetchFn, cache, now: NOW + 60_000 }), 'ya29.G1');
  assert.equal(fetchFn.calls.length, 1);

  // Inside the 60s margin the cached entry is considered stale and refreshed.
  resetTokenCache();
  assert.equal(await accessToken(creds, { fetch: fetchFn, cache, now: NOW + 59 * 60_000 }), 'ya29.G2');
  assert.equal(fetchFn.calls.length, 2);
  assert.equal(cache.puts[1].opts.expirationTtl, 3540);
});

await ta('short-lived tokens respect the KV 60s minimum without breaking the exchange', async () => {
  resetTokenCache();
  const creds = { mode: 'service_account', clientEmail: 'short@proj.iam.gserviceaccount.com', privateKey: PEM, privateKeyId: 'kid', projectId: SA.project_id, tokenUri: GOOGLE_TOKEN_URI };
  const cache = kvStore();
  const fetchFn = tokenFetch(() => ({ status: 200, body: { access_token: 'ya29.SHORT', expires_in: 120 } }));
  assert.equal(await accessToken(creds, { fetch: fetchFn, cache, now: NOW }), 'ya29.SHORT');
  assert.equal(cache.puts[0].opts.expirationTtl, 60);

  resetTokenCache();
  const cache2 = kvStore();
  const tooShort = tokenFetch(() => ({ status: 200, body: { access_token: 'ya29.TINY', expires_in: 90 } }));
  assert.equal(await accessToken({ ...creds, clientEmail: 'tiny@proj.iam.gserviceaccount.com' }, { fetch: tooShort, cache: cache2, now: NOW }), 'ya29.TINY');
  assert.equal(cache2.puts.length, 0); // KV rejects TTL < 60
});

await ta('token endpoint faults propagate (401 credential / 5xx retryable / 502 network) and are not cached', async () => {
  resetTokenCache();
  const creds = { mode: 'service_account', clientEmail: 'bad@proj.iam.gserviceaccount.com', privateKey: PEM, privateKeyId: 'kid', projectId: SA.project_id, tokenUri: GOOGLE_TOKEN_URI };
  const cache = kvStore();
  await assert.rejects(
    () => accessToken(creds, { fetch: tokenFetch(() => ({ status: 400, body: { error: 'invalid_grant', error_description: 'Bad signature' } })), cache, now: NOW }),
    (e) => e instanceof ChannelUpstreamError && e.status === 401 && e.mapped.code === 'invalid_grant',
  );
  await assert.rejects(
    () => accessToken({ ...creds, clientEmail: 'down@proj.iam.gserviceaccount.com' }, { fetch: tokenFetch(() => ({ status: 503, body: 'unavailable' })), cache, now: NOW }),
    (e) => e instanceof ChannelUpstreamError && e.status === 503,
  );
  await assert.rejects(
    () => accessToken({ ...creds, clientEmail: 'net@proj.iam.gserviceaccount.com' }, { fetch: tokenFetch(() => new Error('connect timeout')), cache, now: NOW }),
    (e) => e instanceof ChannelUpstreamError && e.status === 502 && /connect timeout/.test(e.mapped.message),
  );
  assert.equal(cache.puts.length, 0);
});

// ---- 3) publisher model URL -------------------------------------------------

t('publisherModelUrl mirrors upstream BuildPublisherModelURL', () => {
  const base = { projectId: 'proj-gap006', publisher: 'google', model: 'gemini-2.5-flash', action: 'generateContent' };
  assert.equal(publisherModelUrl('', { ...base, region: 'us-central1' }),
    'https://us-central1-aiplatform.googleapis.com/v1/projects/proj-gap006/locations/us-central1/publishers/google/models/gemini-2.5-flash:generateContent');
  assert.equal(publisherModelUrl('', { ...base, region: 'global' }),
    'https://aiplatform.googleapis.com/v1/projects/proj-gap006/locations/global/publishers/google/models/gemini-2.5-flash:generateContent');
  // Upstream's two multi-region hostnames.
  assert.equal(publisherModelUrl('', { ...base, region: 'us' }),
    'https://aiplatform.us.rep.googleapis.com/v1/projects/proj-gap006/locations/us/publishers/google/models/gemini-2.5-flash:generateContent');
  assert.equal(publisherModelUrl('', { ...base, region: 'eu' }),
    'https://aiplatform.eu.rep.googleapis.com/v1/projects/proj-gap006/locations/eu/publishers/google/models/gemini-2.5-flash:generateContent');
  assert.equal(publisherModelUrl('', { ...base, region: 'global', action: 'streamGenerateContent' }),
    'https://aiplatform.googleapis.com/v1/projects/proj-gap006/locations/global/publishers/google/models/gemini-2.5-flash:streamGenerateContent?alt=sse');
  assert.equal(publisherModelUrl('', {
    region: 'us-east5', projectId: 'proj-gap006', publisher: 'anthropic', model: 'claude-sonnet-4@20250514', action: 'rawPredict',
  }), 'https://us-east5-aiplatform.googleapis.com/v1/projects/proj-gap006/locations/us-east5/publishers/anthropic/models/claude-sonnet-4@20250514:rawPredict');
  // Express mode: no project/location path segment.
  assert.equal(publisherModelUrl('', { ...base, region: 'global', projectId: '' }),
    'https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-flash:generateContent');
});

t('custom base URL keeps one API version; a channel-selected version overrides v1', () => {
  const base = { region: 'us-central1', projectId: 'p-123', publisher: 'google', model: 'gemini-2.5-flash', action: 'generateContent' };
  assert.equal(publisherModelUrl('https://proxy.example/vertex/', base),
    'https://proxy.example/vertex/v1/projects/p-123/locations/us-central1/publishers/google/models/gemini-2.5-flash:generateContent');
  assert.equal(publisherModelUrl('https://proxy.example/vertex/v1/', base),
    'https://proxy.example/vertex/v1/projects/p-123/locations/us-central1/publishers/google/models/gemini-2.5-flash:generateContent');
  assert.equal(publisherModelUrl('', { ...base, version: 'v1beta1' }),
    'https://us-central1-aiplatform.googleapis.com/v1beta1/projects/p-123/locations/us-central1/publishers/google/models/gemini-2.5-flash:generateContent');
  assert.throws(() => publisherModelUrl('ftp://proxy.example', base), (e) => e instanceof ChannelError && e.local === true);
});

t('GAP-025 row projects setting/settings/other into adapter options', () => {
  const row = {
    type: 41, key: SA_KEY,
    setting: JSON.stringify({ vertex_api_version: 'v1beta1' }),
    settings: JSON.stringify({ project_id: 'proj-from-setting' }),
    other: 'europe-west4',
  };
  assert.deepEqual(vertexRowOptions(row), {
    vertex_api_version: 'v1beta1', project_id: 'proj-from-setting', region: 'europe-west4',
  });
  assert.equal(vertexRowOptions(row, { options: { project_id: 'override' } }).project_id, 'override');
  assert.deepEqual(vertexRowOptions({ other: '{"region":"us-central1","default":"x"}' }), { region: 'us-central1', default: 'x' });
});

// ---- 4) prepared request: KV from env, errors passed through ----------------

await ta('prepareVertexRequest uses GAP-025 project/region and env.KV for the token', async () => {
  resetTokenCache();
  const channel = {
    type: 41, key: SA_KEY,
    setting: JSON.stringify({ vertex_api_version: 'v1beta1' }),
    settings: JSON.stringify({ project_id: 'proj-from-setting' }),
    other: 'us-central1',
  };
  const cache = kvStore();
  const fetchFn = tokenFetch();
  const ctx = {
    channel, apiKey: SA_KEY, baseUrl: '', model: 'gemini-2.5-flash',
    body: { messages: [{ role: 'user', content: 'hi' }] }, stream: false,
    env: { KV: cache }, fetch: fetchFn, now: NOW,
  };
  const first = await prepareVertexRequest(ctx);
  assert.equal(first.url,
    'https://us-central1-aiplatform.googleapis.com/v1beta1/projects/proj-from-setting/locations/us-central1/publishers/google/models/gemini-2.5-flash:generateContent');
  assert.equal(first.headers.authorization, 'Bearer ya29.G1');
  assert.equal(first.meta.projectId, 'proj-from-setting');
  assert.equal(cache.puts.length, 1);
  assert.equal(cache.puts[0].opts.expirationTtl, 3540);

  // New isolate: token comes from KV, not the token endpoint.
  resetTokenCache();
  const second = await prepareVertexRequest(ctx);
  assert.equal(second.headers.authorization, 'Bearer ya29.G1');
  assert.equal(fetchFn.calls.length, 1);
});

await ta('prepareVertexRequest: express mode keeps the key out of the URL', async () => {
  const req = await prepareVertexRequest({
    channel: { type: 41, key: 'AIza-express' }, apiKey: 'AIza-express', baseUrl: '',
    model: 'gemini-2.5-flash', body: { messages: [] }, options: { region: 'global' },
  });
  assert.equal(req.url, 'https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-flash:generateContent');
  assert.equal(req.headers['x-goog-api-key'], 'AIza-express');
  assert.equal(req.url.includes('AIza-express'), false);
});

await ta('prepareVertexRequest: bad publisher and rejected credentials keep their typed errors', async () => {
  resetTokenCache();
  await assert.rejects(() => prepareVertexRequest({
    channel: { type: 41, key: SA_KEY }, apiKey: SA_KEY, baseUrl: '', model: 'publishers/meta/models/llama-4',
    body: {}, fetch: tokenFetch(), now: NOW,
  }), (e) => e instanceof ChannelError && e.local === true && e.status === 400 && e.code === 'model_not_supported');

  await assert.rejects(() => prepareVertexRequest({
    channel: { type: 41, key: SA_KEY }, apiKey: SA_KEY, baseUrl: '', model: 'gemini-2.5-flash', body: {}, now: NOW,
    fetch: tokenFetch(() => ({ status: 400, body: { error: 'invalid_grant' } })),
  }), (e) => e instanceof ChannelUpstreamError && e.status === 401 && e.mapped.code === 'invalid_grant');
});

// ---- 5) production adapter-lookup wiring (the audit's remaining gap) -------

const indexCode = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

t('Worker entry installs the GAP-006 registry and its resolvers are the lookup chain', () => {
  assert.match(indexCode, /import \{ installVertexAdapter \} from '\.\/channel_registry_vertex\.js'/);
  assert.match(indexCode, /const vertex41 = installVertexAdapter\(\)/);
  assert.ok(indexCode.indexOf('const vertex41 = installVertexAdapter()') < indexCode.indexOf('const worker ='),
    'install must run at Worker load');
  const wrappers = indexCode.slice(indexCode.indexOf('function adapterForChannelType('),
    indexCode.indexOf('export { adapterForChannelType,'));
  assert.match(wrappers, /vertex41\.adapterForChannelType\(/);
  assert.match(wrappers, /vertex41\.adapterForRelay\(/);
  assert.match(wrappers, /vertex41\.channelSelectPlanFor\(/);
  assert.match(wrappers, /adapterForChannelTypeGap008\(/, 'other types keep the existing chain');
  assert.match(indexCode, /adapterForRelay\(source, channelType\)/);
  assert.equal(typeof worker.fetch, 'function');
});

t('production resolvers expose the registry Vertex adapter on the OpenAI wire only', () => {
  const adapter = adapterForChannelType(41);
  assert.equal(adapter?.id, 'vertex');
  assert.equal(adapter.channelType, 41);
  assert.equal(adapter.gap006, true);
  assert.equal(adapter.source.channelType, 41, 'the source is channels/registry.js VERTEX_ADAPTER');
  assert.equal(typeof adapter.prepareRequest, 'function');
  assert.equal(adapterForRelay('openai', 41), adapter);
  // Other client wires need a registered converter first; the relay adapter
  // lookup itself stays fail-closed, exactly like the GAP-005/GAP-008 tiers.
  assert.equal(adapterForRelay('responses', 41), null);
  assert.equal(adapterForRelay('anthropic', 41), null);
  assert.equal(adapterForRelay('gemini', 41), null);
  assert.equal(adapterForChannelType(1)?.id, 'openai', 'base resolution is unchanged');
  assert.equal(adapterForChannelType(58)?.channelType, 58, 'GAP-008 is unchanged');
});

t('production selection plan carries a native Vertex tier', () => {
  const plan = channelSelectPlan('openai');
  const tiers = Array.isArray(plan.native) ? plan.native : [plan.native];
  const vertex = tiers.find((tier) => Array.isArray(tier?.types) && tier.types.includes(41));
  assert.ok(vertex, 'Vertex must be selectable as a native tier');
  assert.equal(vertex.requireExplicitModel, true);
  assert.equal(tiers[0].excludeTypes.includes(41), true, 'the base OpenAI tier still excludes Vertex');
  assert.deepEqual(channelSelectPlan('anthropic').native.types, [14], 'non-OpenAI plans unchanged');
});

t('test:unit registers both Vertex suites', () => {
  const script = pkg.scripts['test:unit'];
  assert.match(script, /tests\/test_channel_vertex\.mjs/);
  assert.match(script, /tests\/test_gap006_vertex\.mjs/);
});

t('production facade uses the publisher URL and header-based API key', () => {
  const adapter = adapterForChannelType(41);
  const url = adapter.endpoint('', { apiKey: 'AIza-express', model: 'gemini-2.5-flash' });
  assert.equal(url,
    'https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-flash:generateContent');
  assert.deepEqual(adapter.authHeaders({ apiKey: 'AIza-express' }), {
    'content-type': 'application/json', 'x-goog-api-key': 'AIza-express',
  });
  const body = adapter.buildChatRequest({ messages: [{ role: 'user', content: 'hi' }] },
    { model: 'gemini-2.5-flash' });
  assert.deepEqual(Object.keys(body), ['contents']);
});

await ta('production facade prepares a service-account request through KV', async () => {
  resetTokenCache();
  const adapter = adapterForChannelType(41);
  const cache = kvStore();
  const fetchFn = tokenFetch();
  const req = await adapter.prepareRequest({
    channel: { type: 41, key: SA_KEY, other: 'us-central1' }, apiKey: SA_KEY,
    baseUrl: '', model: 'gemini-2.5-flash',
    body: { messages: [{ role: 'user', content: 'hi' }] }, stream: false,
    env: { KV: cache }, fetch: fetchFn, now: NOW,
  });
  assert.equal(req.url,
    'https://us-central1-aiplatform.googleapis.com/v1/projects/proj-gap006/locations/us-central1/publishers/google/models/gemini-2.5-flash:generateContent');
  assert.equal(req.headers.authorization, 'Bearer ya29.G1');
  assert.equal(cache.puts[0].opts.expirationTtl, 3540);
});

done();
