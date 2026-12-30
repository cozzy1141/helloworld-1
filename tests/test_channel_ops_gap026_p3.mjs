// GAP-026 (批次 3) 单元测试：codex / plugin 凭据视图 / ollama / vllm / sglang
// 运行：node tests/test_channel_ops_gap026_p3.mjs
// 上游基线 QuantumNous/new-api @185e1e5（controller/codex_usage.go、
// service/codex_credential_refresh.go、controller/channel.go Ollama*、
// controller/channel_inference.go、controller/provider_plugin.go）。
// HTTP 鉴权与 admin_audit 接线用 index.js 源码级静态断言核对。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import {
  CHANNEL_TYPE_OLLAMA, CHANNEL_TYPE_CODEX, CHANNEL_TYPE_VLLM, CHANNEL_TYPE_SGLANG,
  CODEX_OAUTH_TOKEN_URL, CODEX_OAUTH_CLIENT_ID, CODEX_WHAM_PATHS,
  firstKeyLine, isMultiKeyKey, parseCodexKey, codexWhamSpec, parseCodexWhamResponse,
  fetchText, randomId, codexAccountIdFromJwt, codexEmailFromJwt, refreshCodexCredential,
  pluginCredentialViews, ollamaSpec, parseOllamaVersion,
  inferenceBaseUrl, inferenceSettings, parseInferenceMetrics, buildInferenceStatus,
  fetchInferenceStatus,
} from '../src/channel_ops_gap026_p3.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}
async function ta(name, fn) {
  try { await fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}

const db = () => {
  const DB = createFakeD1();
  DB._exec(`CREATE TABLE channels (
    id INTEGER PRIMARY KEY, name TEXT DEFAULT '', type INTEGER DEFAULT 1,
    key TEXT DEFAULT '', base_url TEXT DEFAULT '', updated_at INTEGER DEFAULT 0)`);
  return DB;
};
const addChannel = (DB, row) => DB.prepare(
  'INSERT INTO channels (id, name, type, key, base_url, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
).bind(row.id, row.name ?? 'ch', row.type, row.key ?? '', row.base_url ?? '', 0).run();
const jwt = (payload) => `h.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.s`;
const stubFetch = (handler) => async (url, opts) => handler(url, opts);

console.log('== channel type constants (upstream constant/channel.go) ==');
t('upstream type numbers are preserved', () => {
  assert.equal(CHANNEL_TYPE_OLLAMA, 4);
  assert.equal(CHANNEL_TYPE_CODEX, 57);
  assert.equal(CHANNEL_TYPE_VLLM, 62);
  assert.equal(CHANNEL_TYPE_SGLANG, 63);
  assert.equal(CODEX_OAUTH_TOKEN_URL, 'https://auth.openai.com/oauth/token');
  assert.ok(CODEX_OAUTH_CLIENT_ID.startsWith('app_'));
});

console.log('== codex key parsing ==');
t('firstKeyLine / isMultiKeyKey use newline-separated key pool', () => {
  assert.equal(firstKeyLine('  sk-1 \n sk-2\n'), 'sk-1');
  assert.equal(firstKeyLine(''), '');
  assert.equal(isMultiKeyKey('k1'), false);
  assert.equal(isMultiKeyKey('k1\n k2 \n'), true);
});
t('parseCodexKey accepts upstream OAuth JSON fields', () => {
  const raw = JSON.stringify({
    id_token: 'id', access_token: '  at  ', refresh_token: ' rt ', account_id: ' acct ',
    last_refresh: 't', email: 'e@x', type: 'codex', expired: 'future',
  });
  const parsed = parseCodexKey(raw);
  assert.equal(parsed.error, undefined);
  assert.deepEqual(parsed.key, {
    id_token: 'id', access_token: 'at', refresh_token: 'rt', account_id: 'acct',
    last_refresh: 't', email: 'e@x', type: 'codex', expired: 'future',
  });
});
t('parseCodexKey errors never echo key material', () => {
  for (const raw of ['', '   ', 'not json', '[]', '42']) {
    const r = parseCodexKey(raw);
    assert.ok(r.error);
    assert.ok(!JSON.stringify(r).includes('not json'));
  }
});

console.log('== codex wham requests ==');
t('three wham paths and methods mirror upstream service', () => {
  assert.equal(CODEX_WHAM_PATHS.usage, '/backend-api/wham/usage');
  assert.equal(CODEX_WHAM_PATHS.reset_credits, '/backend-api/wham/rate-limit-reset-credits');
  const args = { baseUrl: 'https://codex.example/', accessToken: 'AT', accountId: 'ACCT' };
  const usage = codexWhamSpec('usage', args);
  assert.equal(usage.method, 'GET');
  assert.equal(usage.url, 'https://codex.example/backend-api/wham/usage');
  assert.equal(usage.headers.authorization, 'Bearer AT');
  assert.equal(usage.headers['chatgpt-account-id'], 'ACCT');
  assert.equal(usage.headers.originator, 'codex_cli_rs');
  const reset = codexWhamSpec('reset', args);
  assert.equal(reset.method, 'POST');
  assert.equal(reset.url, 'https://codex.example/backend-api/wham/rate-limit-reset-credits/consume');
  const body = JSON.parse(reset.body);
  assert.match(body.redeem_request_id, /^[0-9a-f-]{36}$/);
  assert.notEqual(body.redeem_request_id, JSON.parse(codexWhamSpec('reset', args).body).redeem_request_id);
});
t('wham spec fails closed on missing base/token/account', () => {
  assert.equal(codexWhamSpec('usage', { baseUrl: '', accessToken: 'a', accountId: 'b' }).error, 'NO_BASE_URL');
  assert.equal(codexWhamSpec('usage', { baseUrl: 'https://x', accessToken: '', accountId: 'b' }).error, 'ACCESS_TOKEN_REQUIRED');
  assert.equal(codexWhamSpec('usage', { baseUrl: 'https://x', accessToken: 'a', accountId: '' }).error, 'ACCOUNT_ID_REQUIRED');
  assert.equal(codexWhamSpec('other', { baseUrl: 'https://x', accessToken: 'a', accountId: 'b' }).error, 'UNSUPPORTED_WHAM_KIND');
});
t('parseCodexWhamResponse uses upstream status and non-json fallback', () => {
  assert.deepEqual(parseCodexWhamResponse(200, '{"x":1}'), {
    success: true, message: '', upstream_status: 200, data: { x: 1 },
  });
  assert.deepEqual(parseCodexWhamResponse(429, 'slow down'), {
    success: false, message: 'upstream status: 429', upstream_status: 429, data: 'slow down',
  });
});
t('jwt claims extract account id and email without verifying signature', () => {
  const token = jwt({
    email: 'user@example.com',
    'https://api.openai.com/auth': { chatgpt_account_id: 'acct_123' },
  });
  assert.equal(codexAccountIdFromJwt(token), 'acct_123');
  assert.equal(codexEmailFromJwt(token), 'user@example.com');
  assert.equal(codexAccountIdFromJwt('garbage'), '');
});
t('randomId generates distinct ids', () => {
  assert.notEqual(randomId(), randomId());
});

console.log('== codex credential refresh ==');
await ta('refresh persists rotated key and returns a secret-free summary', async () => {
  const D = db();
  addChannel(D, {
    id: 7, name: 'codex-main', type: CHANNEL_TYPE_CODEX,
    base_url: 'https://codex.example',
    key: JSON.stringify({ access_token: 'old', refresh_token: 'RT', account_id: 'acct_1', type: '' }),
  });
  const calls = [];
  const result = await refreshCodexCredential(D, { id: 7, name: 'codex-main', type: 57, key: (await D.prepare('SELECT key FROM channels WHERE id = 7').first()).key }, {
    now: 1700000000,
    fetchImpl: stubFetch(async (url, opts) => {
      calls.push({ url, body: opts.body });
      return { status: 200, text: JSON.stringify({ access_token: jwt({ email: 'new@x', 'https://api.openai.com/auth': { chatgpt_account_id: 'acct_1' } }), refresh_token: 'RT2', expires_in: 3600 }) };
    }),
  });
  assert.equal(result.error, undefined);
  assert.equal(calls[0].url, CODEX_OAUTH_TOKEN_URL);
  assert.match(calls[0].body, /grant_type=refresh_token/);
  assert.match(calls[0].body, /client_id=/);
  assert.equal(result.data.channel_id, 7);
  assert.equal(result.data.account_id, 'acct_1');
  assert.equal(result.data.email, 'new@x');
  assert.ok(!JSON.stringify(result.data).includes('RT2'));
  const stored = JSON.parse((await D.prepare('SELECT key FROM channels WHERE id = 7').first()).key);
  assert.equal(stored.refresh_token, 'RT2');
  assert.equal(stored.type, 'codex');
  assert.equal(stored.last_refresh, new Date(1700000000 * 1000).toISOString());
  assert.equal(stored.expired, new Date(1700003600 * 1000).toISOString());
  D._close();
});
await ta('refresh keeps the previous refresh token when rotation omits it', async () => {
  const D = db();
  addChannel(D, { id: 8, type: CHANNEL_TYPE_CODEX, key: JSON.stringify({ access_token: 'a', refresh_token: 'KEEP', account_id: 'x' }) });
  const ch = await D.prepare('SELECT * FROM channels WHERE id = 8').first();
  const result = await refreshCodexCredential(D, ch, {
    now: 1700000000,
    fetchImpl: async () => ({ status: 200, text: JSON.stringify({ access_token: 'next' }) }),
  });
  assert.equal(result.error, undefined);
  assert.equal(result.key.refresh_token, 'KEEP');
  D._close();
});
await ta('refresh rejects invalid key / missing refresh token / HTTP errors', async () => {
  const D = db();
  addChannel(D, { id: 9, key: 'plain-key' });
  const plain = await D.prepare('SELECT * FROM channels WHERE id = 9').first();
  assert.equal((await refreshCodexCredential(D, plain)).error, 'INVALID_OAUTH_KEY');
  const noRefresh = { id: 9, name: 'x', key: JSON.stringify({ access_token: 'a' }) };
  assert.equal((await refreshCodexCredential(D, noRefresh)).error, 'REFRESH_TOKEN_REQUIRED');
  const withRefresh = { id: 9, name: 'x', key: JSON.stringify({ refresh_token: 'r' }) };
  assert.equal((await refreshCodexCredential(D, withRefresh, {
    fetchImpl: async () => ({ status: 401, text: 'nope' }),
  })).error, 'UPSTREAM_HTTP_401');
  assert.equal((await refreshCodexCredential(D, withRefresh, {
    fetchImpl: async () => ({ status: 200, text: 'not json' }),
  })).error, 'INVALID_TOKEN_RESPONSE');
  D._close();
});
await ta('fetchText reports timeout and network failure distinctly', async () => {
  const ok = await fetchText('https://x', {}, { fetchImpl: async () => ({ status: 200, text: 'ok' }) });
  assert.deepEqual(ok, { status: 200, text: 'ok' });
  const timeout = await fetchText('https://x', {}, {
    fetchImpl: () => { const e = new Error('aborted'); e.name = 'AbortError'; throw e; },
  });
  assert.equal(timeout.error, 'UPSTREAM_TIMEOUT');
  const broken = await fetchText('https://x', {}, { fetchImpl: async () => { throw new Error('down'); } });
  assert.equal(broken.error, 'UPSTREAM_FETCH_FAILED');
});

console.log('== plugin credential read view ==');
t('plugin credential views redact secret data and flag expired creds', () => {
  const key = [
    'sk-plain',
    JSON.stringify({ plugin: 'p', label: 'main', account_id: 'a1', expires_at: 100, data: { refresh_token: 'SECRET' } }),
    JSON.stringify({ plugin: 'p', label: 'future', account_id: 'a2', expires_at: 9999999999, data: { key: 'SECRET2' } }),
    'not json',
  ].join('\n');
  const views = pluginCredentialViews(key, 170);
  assert.equal(views.length, 2);
  assert.deepEqual(views[0], { index: 1, label: 'main', account_id: 'a1', expires_at: 100, needs_login: true });
  assert.equal(views[1].needs_login, false);
  assert.ok(!JSON.stringify(views).includes('SECRET'));
});

console.log('== ollama operations ==');
t('ollamaSpec reuses ollamaRoot and builds management requests', () => {
  const args = { baseUrl: 'http://host:11434/v1', modelName: ' llama3 ', key: 'KEY\nOTHER' };
  const pull = ollamaSpec('pull', args);
  assert.equal(pull.url, 'http://host:11434/api/pull');
  assert.equal(pull.method, 'POST');
  assert.deepEqual(JSON.parse(pull.body), { name: 'llama3', stream: false });
  assert.equal(pull.headers.authorization, 'Bearer KEY');
  const del = ollamaSpec('delete', args);
  assert.equal(del.method, 'DELETE');
  assert.equal(del.url, 'http://host:11434/api/delete');
  assert.equal(ollamaSpec('version', args).url, 'http://host:11434/api/version');
});
t('ollamaSpec fails closed on missing model or base url', () => {
  assert.equal(ollamaSpec('pull', { baseUrl: 'http://h', modelName: '' }).error, 'MODEL_NAME_REQUIRED');
  assert.equal(ollamaSpec('pull', { baseUrl: '', modelName: 'm' }).error, 'INVALID_BASE_URL');
  assert.equal(ollamaSpec('nope', { baseUrl: 'http://h', modelName: 'm' }).error, 'UNSUPPORTED_OLLAMA_KIND');
});
t('parseOllamaVersion only accepts a non-empty version field', () => {
  assert.deepEqual(parseOllamaVersion('{"version":"0.5.1"}'), { version: '0.5.1' });
  assert.equal(parseOllamaVersion('{}').error, 'INVALID_VERSION_RESPONSE');
  assert.equal(parseOllamaVersion('nope').error, 'INVALID_VERSION_RESPONSE');
});

console.log('== vllm / sglang status ==');
t('inferenceBaseUrl rejects credentials, query and fragments', () => {
  assert.deepEqual(inferenceBaseUrl(' https://v.example/ '), { base: 'https://v.example' });
  for (const bad of ['', 'ftp://v', 'https://u:p@v', 'https://v?x=1', 'https://v#f']) {
    assert.equal(inferenceBaseUrl(bad).error, 'INVALID_INFERENCE_SERVER_ADDRESS', bad);
  }
});
t('inferenceSettings picks upstream version path and metric prefix', () => {
  assert.deepEqual(inferenceSettings(CHANNEL_TYPE_VLLM), {
    versionPath: '/version', prefix: 'vllm:',
    paths: ['/health', '/version', '/v1/models', '/metrics'],
  });
  assert.deepEqual(inferenceSettings(CHANNEL_TYPE_SGLANG), {
    versionPath: '/server_info', prefix: 'sglang:',
    paths: ['/health', '/server_info', '/v1/models', '/metrics'],
  });
  assert.equal(inferenceSettings(1), null);
});
t('parseInferenceMetrics filters buckets / negatives / non-finite', () => {
  const raw = [
    '# HELP vllm:running_requests x',
    '# TYPE vllm:running_requests gauge',
    'vllm:running_requests{model="m",gpu="0"} 3 1700000000',
    'vllm:request_latency_bucket{le="1"} 9',
    'vllm:bad -1',
    'vllm:nan NaN',
    'other:metric 5',
    'process_start_time_seconds 1700000000',
  ].join('\n');
  const metrics = parseInferenceMetrics(raw, 'vllm:');
  assert.deepEqual(metrics[0], {
    name: 'vllm:running_requests', labels: { model: 'm', gpu: '0' }, value: 3,
  });
  assert.deepEqual(metrics.map((m) => m.name), ['vllm:running_requests', 'process_start_time_seconds']);
});
t('buildInferenceStatus aggregates four independent endpoints', () => {
  const results = [
    { path: '/health', status: 200, at: 10 },
    { path: '/version', status: 200, text: '{"version":"0.6.1"}', at: 11 },
    { path: '/v1/models', status: 200, text: '{"data":[{"id":"m1","root":"/m","max_model_len":4096}]}', at: 12 },
    { path: '/metrics', status: 503, error: 'http_error', at: 13 },
  ];
  const status = buildInferenceStatus(62, results, { nowMs: 99, prefix: 'vllm:', versionPath: '/version' });
  assert.equal(status.version, '0.6.1');
  assert.deepEqual(status.models, [{ id: 'm1', root: '/m', max_model_len: 4096 }]);
  assert.deepEqual(status.endpoints['/metrics'], { status: 503, error: 'http_error' });
  assert.equal(status.metrics.length, 0);
});
t('buildInferenceStatus marks malformed payloads invalid_response', () => {
  const results = [
    { path: '/version', status: 200, text: 'not json' },
    { path: '/v1/models', status: 200, text: '{"data":"wrong"}' },
    { path: '/metrics', status: 200, text: 'vllm:x 1' },
  ];
  const status = buildInferenceStatus(62, results, { prefix: 'vllm:', versionPath: '/version' });
  assert.equal(status.endpoints['/version'].error, 'invalid_response');
  assert.equal(status.endpoints['/v1/models'].error, 'invalid_response');
  assert.equal(status.endpoints['/metrics'].error, undefined);
  assert.equal(status.raw_metrics, 'vllm:x 1');
});
await ta('fetchInferenceStatus honours type, auth and per-endpoint failures', async () => {
  const seen = [];
  const result = await fetchInferenceStatus(null, {
    id: 12, type: CHANNEL_TYPE_SGLANG, base_url: 'https://s.example', key: 'SECRET\nSECOND',
  }, {
    nowMs: 1000,
    fetchImpl: stubFetch(async (url, opts) => {
      seen.push({ url, auth: opts.headers.authorization });
      if (url.endsWith('/health')) return { status: 200, text: 'OK' };
      if (url.endsWith('/server_info')) return { status: 200, text: '{"version":"v1","key":"DO-NOT-ECHO"}' };
      if (url.endsWith('/v1/models')) return { status: 200, text: '{"data":[{"id":"m"}]}' };
      return { status: 200, text: 'sglang:running 1\n' };
    }),
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status.version, 'v1');
  assert.equal(result.status.models[0].id, 'm');
  assert.equal(seen.length, 4);
  assert.ok(seen.every((s) => s.auth === 'Bearer SECRET'));
  assert.ok(!JSON.stringify(result.status).includes('DO-NOT-ECHO'));
  assert.equal((await fetchInferenceStatus(null, { type: 1, base_url: 'https://x', key: '' })).error, 'TYPE_MISMATCH');
  assert.equal((await fetchInferenceStatus(null, { type: 62, base_url: '', key: '' })).error, 'INVALID_INFERENCE_SERVER_ADDRESS');
});

console.log('== static wiring (index.js router + admin_audit) ==');
const routerSrc = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
t('p3 module import is present', () => {
  assert.ok(routerSrc.includes("import * as channelOpsP3 from './channel_ops_gap026_p3.js';"));
});
t('all ten implemented routes are wired', () => {
  for (const route of [
    '\\/codex\\/(usage|usage\\/reset-credits|usage\\/reset)', '\\/codex\\/refresh',
    '\\/ollama\\/(pull|delete)', '\\/ollama\\/version\\/', '\\/(vllm|sglang)\\/status', '\\/plugin_credentials',
  ]) {
    assert.ok(routerSrc.includes(route), `missing route fragment ${route}`);
  }
});
t('every implemented endpoint writes admin_audit', () => {
  for (const action of [
    'channel_codex_refresh', 'channel_ollama_version', 'channel_plugin_credentials_read',
  ]) {
    assert.ok(routerSrc.includes(`'${action}'`), `missing audit action ${action}`);
  }
  assert.ok(routerSrc.includes("action: `channel_codex_${kind}`"));
  assert.ok(routerSrc.includes("action: `channel_ollama_${kind}`"));
  assert.ok(routerSrc.includes("action: `channel_${inferenceStatus[2]}_status`"));
});
t('batch 3 deferrals are now completed by batch 4 (no half-wiring)', () => {
  // The P3 report deferred these endpoints; p4 implements and audits them.
  for (const needle of ['/ollama/pull/stream', '/plugin_login',
    "action: 'channel_plugin_login_start'", "action: 'channel_ollama_pull_stream'"]) {
    assert.ok(routerSrc.includes(needle), `p4 did not complete ${needle}`);
  }
});

console.log('');
console.log(`channel_ops_gap026_p3: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
