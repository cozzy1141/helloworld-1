// Azure OpenAI native channel (type 3) — src/channels/azure.js
import assert from 'node:assert/strict';
import {
  AZURE_ADAPTER, AZURE_DEFAULT_API_VERSION,
  azureEndpoint, azureAuthHeaders, azureBuildBody, azureApiVersion,
  prepareRequest, parseResponse, transformStream, mapError, softError,
} from '../src/channels/azure.js';
import { ChannelError } from '../src/channels/common.js';
import { suite, streamResponse, data, parseSse } from './helpers_channels_c.mjs';

const { t, ta, done } = suite('channel: azure');
const BASE = 'https://res.openai.azure.com';

// ---- endpoint ---------------------------------------------------------------

t('deployment path carries the model and the default api-version', () => {
  assert.equal(
    azureEndpoint(`${BASE}/`, { model: 'gpt-4o' }),
    `${BASE}/openai/deployments/gpt-4o/chat/completions?api-version=${AZURE_DEFAULT_API_VERSION}`,
  );
});

t('api-version comes from options (named field or bare upstream `other` string)', () => {
  assert.equal(azureApiVersion({}), AZURE_DEFAULT_API_VERSION);
  assert.equal(azureApiVersion({ api_version: '2024-10-21' }), '2024-10-21');
  assert.equal(azureApiVersion({ value: '2024-06-01' }), '2024-06-01');
  assert.equal(
    azureEndpoint(BASE, { model: 'd1', options: { api_version: '2024-10-21' } }),
    `${BASE}/openai/deployments/d1/chat/completions?api-version=2024-10-21`,
  );
});

t('a pasted /openai suffix is not duplicated', () => {
  assert.equal(
    azureEndpoint(`${BASE}/openai/`, { model: 'd1', options: { api_version: '2024-10-21' } }),
    `${BASE}/openai/deployments/d1/chat/completions?api-version=2024-10-21`,
  );
});

t('deployment names are path-encoded; remove_dots is opt-in', () => {
  const opts = { api_version: '2024-10-21' };
  assert.ok(azureEndpoint(BASE, { model: 'gpt-3.5-turbo', options: opts })
    .includes('/deployments/gpt-3.5-turbo/'));
  assert.ok(azureEndpoint(BASE, { model: 'gpt-3.5-turbo', options: { ...opts, remove_dots: true } })
    .includes('/deployments/gpt-35-turbo/'));
  assert.ok(azureEndpoint(BASE, { model: 'my deploy/x', options: opts })
    .includes('/deployments/my%20deploy%2Fx/'));
});

t('each request kind maps to its Azure task path', () => {
  const opts = { api_version: '2024-10-21' };
  const path = (kind) => new URL(azureEndpoint(BASE, { model: 'd', kind, options: opts })).pathname;
  assert.equal(path('chat'), '/openai/deployments/d/chat/completions');
  assert.equal(path('completions'), '/openai/deployments/d/completions');
  assert.equal(path('embeddings'), '/openai/deployments/d/embeddings');
  assert.equal(path('images/generations'), '/openai/deployments/d/images/generations');
  assert.equal(path('audio/transcriptions'), '/openai/deployments/d/audio/transcriptions');
  assert.equal(path('audio/speech'), '/openai/deployments/d/audio/speech');
});

t('an unknown kind is a local 400, a missing base_url a local config fault', () => {
  assert.throws(() => azureEndpoint(BASE, { model: 'd', kind: 'rerank' }),
    (e) => e instanceof ChannelError && e.status === 400 && e.local === true);
  assert.throws(() => azureEndpoint('', { model: 'd' }),
    (e) => e instanceof ChannelError && e.status === 500 && e.code === 'channel_config_invalid');
  assert.throws(() => azureEndpoint('res.openai.azure.com', { model: 'd' }),
    (e) => e instanceof ChannelError && e.status === 500);
  assert.throws(() => azureEndpoint(BASE, { model: '' }),
    (e) => e instanceof ChannelError && e.status === 400);
});

t('api version "v1" selects the v1 surface (model in the body, no query)', () => {
  assert.equal(
    azureEndpoint(BASE, { model: 'd', options: { api_version: 'v1' } }),
    `${BASE}/openai/v1/chat/completions`,
  );
  assert.equal(
    azureEndpoint(BASE, { model: 'd', kind: 'embeddings', options: { api_version: 'v1' } }),
    `${BASE}/openai/v1/embeddings`,
  );
});

t('responses routing follows upstream (v1 preview / cognitiveservices dated)', () => {
  assert.equal(
    azureEndpoint(BASE, { model: 'd', kind: 'responses' }),
    `${BASE}/openai/v1/responses?api-version=preview`,
  );
  const cog = 'https://res.cognitiveservices.azure.com';
  assert.equal(
    azureEndpoint(cog, { model: 'd', kind: 'responses', options: { api_version: '2025-03-01-preview' } }),
    `${cog}/openai/responses?api-version=2025-03-01-preview`,
  );
  assert.equal(
    azureEndpoint(BASE, { model: 'd', kind: 'responses', options: { azure_responses_version: '2025-04-01-preview' } }),
    `${BASE}/openai/v1/responses?api-version=2025-04-01-preview`,
  );
});

// ---- auth / body ------------------------------------------------------------

t('the key is sent as api-key, never as a Bearer token', () => {
  assert.deepEqual(azureAuthHeaders({ apiKey: ' k1 ' }), { 'api-key': 'k1' });
});

t('Entra ID tokens use Bearer when auth_mode is bearer', () => {
  assert.deepEqual(
    azureAuthHeaders({ apiKey: 'tok', options: { auth_mode: 'bearer' } }),
    { authorization: 'Bearer tok' },
  );
});

t('a missing key is a local config fault', () => {
  assert.throws(() => azureAuthHeaders({ apiKey: '' }),
    (e) => e instanceof ChannelError && e.code === 'channel_config_invalid');
});

t('body shaping sets the deployment as model and never mutates the input', () => {
  const body = { model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }], stream: true };
  const out = azureBuildBody(body, { model: 'prod-gpt4o', stream: false });
  assert.equal(out.model, 'prod-gpt4o');
  assert.equal('stream' in out, false);
  assert.equal(body.model, 'gpt-4o');
  assert.equal(body.stream, true);
  assert.equal(azureBuildBody(body, { model: 'd', stream: true }).stream, true);
});

await ta('prepareRequest builds a fetch-ready JSON request', async () => {
  const req = await prepareRequest({
    baseUrl: BASE, apiKey: 'k1', model: 'prod-gpt4o', stream: true,
    body: { model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] },
    options: { api_version: '2024-10-21' },
  });
  assert.equal(req.method, 'POST');
  assert.equal(req.url, `${BASE}/openai/deployments/prod-gpt4o/chat/completions?api-version=2024-10-21`);
  assert.equal(req.headers['api-key'], 'k1');
  assert.equal(req.headers.authorization, undefined);
  assert.equal(req.headers['content-type'], 'application/json');
  assert.equal(req.headers.accept, 'text/event-stream');
  const sent = JSON.parse(req.body);
  assert.equal(sent.model, 'prod-gpt4o');
  assert.equal(sent.stream, true);
  assert.deepEqual(sent.messages, [{ role: 'user', content: 'hi' }]);
  assert.deepEqual(req.meta, { provider: 'azure', kind: 'chat', wire: 'openai' });
});

await ta('multipart bodies pass through untouched (fetch sets the boundary)', async () => {
  const form = new FormData();
  form.set('model', 'whisper-1');
  const req = await prepareRequest({
    baseUrl: BASE, apiKey: 'k1', model: 'whisper', body: form, kind: 'audio/transcriptions',
  });
  assert.equal(req.body, form);
  assert.equal(req.headers['content-type'], undefined);
  assert.ok(req.url.includes('/openai/deployments/whisper/audio/transcriptions?api-version='));
});

await ta('prepareRequest rejects a channel without base_url before any I/O', async () => {
  await assert.rejects(
    () => prepareRequest({ baseUrl: '', apiKey: 'k', model: 'd', body: {} }),
    (e) => e instanceof ChannelError && e.local === true,
  );
});

// ---- replies / errors -------------------------------------------------------

t('replies are returned as-is (already OpenAI-shaped)', () => {
  const reply = { id: 'x', choices: [{ index: 0, message: { role: 'assistant', content: 'hi' } }] };
  assert.equal(parseResponse(reply), reply);
});

t('content filter → 400 invalid_request_error / content_filter', () => {
  const e = mapError(400, {
    error: {
      code: 'content_filter', message: 'The response was filtered',
      innererror: { code: 'ResponsibleAIPolicyViolation' },
    },
  });
  assert.equal(e.status, 400);
  assert.equal(e.type, 'invalid_request_error');
  assert.equal(e.code, 'content_filter');
  assert.equal(e.errorText, 'azure: The response was filtered');
  assert.deepEqual(e.body, {
    error: { message: 'The response was filtered', type: 'invalid_request_error', code: 'content_filter' },
  });
});

t('a numeric code only restates the status and is dropped', () => {
  const e = mapError(401, {
    error: { code: '401', message: 'Access denied due to invalid subscription key' },
  });
  assert.equal(e.status, 401);
  assert.equal(e.type, 'authentication_error');
  assert.equal(e.code, null);
});

t('DeploymentNotFound and rate limits map to their OpenAI types', () => {
  const nf = mapError(404, { error: { code: 'DeploymentNotFound', message: 'no such deployment' } });
  assert.equal(nf.type, 'not_found_error');
  assert.equal(nf.code, 'DeploymentNotFound');
  const rl = mapError(429, { statusCode: 429, message: 'Rate limit is exceeded' });
  assert.equal(rl.type, 'rate_limit_error');
  assert.equal(rl.message, 'Rate limit is exceeded');
});

t('non-JSON error bodies and unusable statuses still map', () => {
  const e = mapError(503, 'upstream connect error');
  assert.equal(e.status, 503);
  assert.equal(e.type, 'api_error');
  assert.equal(e.message, 'upstream connect error');
  assert.equal(mapError(0, null).status, 502);
});

t('softError spots an error envelope inside an HTTP 200 body', () => {
  assert.equal(softError({ id: 'x', choices: [] }), null);
  const e = softError({ error: { message: 'model overloaded' } });
  assert.equal(e.status, 502);
  assert.equal(e.message, 'model overloaded');
});

// ---- stream -----------------------------------------------------------------

await ta('stream frames are forwarded verbatim and usage settles once', async () => {
  const f1 = { id: '1', choices: [{ index: 0, delta: { content: 'Hi' }, logprobs: null }] };
  const f2 = { id: '1', choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } };
  const upstream = streamResponse([data(f1), data(f2), data('[DONE]')]);
  const usages = [];
  const res = transformStream(upstream, { onUsage: (u) => usages.push(u) });
  assert.equal(res.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  const frames = parseSse(await res.text());
  assert.deepEqual(frames, [f1, f2, '[DONE]']);
  assert.equal(usages.length, 1);
  assert.equal(usages[0].prompt_tokens, 3);
  assert.equal(usages[0].completion_tokens, 2);
  assert.equal(usages[0].total_tokens, 5);
});

await ta('a stream cut before [DONE] is terminated and billed from the fallback', async () => {
  const f1 = { id: '1', choices: [{ index: 0, delta: { content: 'Hi' } }] };
  const upstream = streamResponse([data(f1)]);
  const usages = [];
  const res = transformStream(upstream, {
    fallbackUsage: { prompt_tokens: 7 }, onUsage: (u) => usages.push(u),
  });
  const frames = parseSse(await res.text());
  assert.deepEqual(frames, [f1, '[DONE]']);
  assert.equal(usages.length, 1);
  assert.equal(usages[0].prompt_tokens, 7);
});

// ---- contract ---------------------------------------------------------------

t('adapter object implements the unified contract', () => {
  assert.equal(AZURE_ADAPTER.id, 'azure');
  assert.equal(AZURE_ADAPTER.channelType, 3);
  assert.equal(AZURE_ADAPTER.protocol, 'openai');
  assert.equal(AZURE_ADAPTER.streamPassthrough, true);
  assert.ok(AZURE_ADAPTER.kinds.includes('chat') && AZURE_ADAPTER.kinds.includes('embeddings'));
  for (const fn of ['prepareRequest', 'parseResponse', 'transformStream', 'mapError', 'softError']) {
    assert.equal(typeof AZURE_ADAPTER[fn], 'function', fn);
  }
});

done();
