// GAP-026 (批次 4) 单元测试：fetch_models / copy / plugin login / ollama pull SSE
// 运行：node tests/test_channel_ops_gap026_p4.mjs
// 上游基线 QuantumNous/new-api @185e1e5 router/channel-router.go
//   channelPermissionRoutes + controller/channel.go / provider_plugin.go
// HTTP 鉴权、step-up、admin_audit 的接线用 index.js / authz_guard.js 源码级断言核对。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import {
  COPY_DEFAULT_SUFFIX, PLUGIN_LOGIN_SCOPE, PLUGIN_LOGIN_TTL_SEC, PLUGIN_FLOW_DDL,
  parseGoBool, parseCopyParams, dropPluginCredentials, buildCopiedChannel,
  previewChannelFromRequest, buildPluginStartState, validPluginCredential,
  credentialLine, applyCredentialToKey, advancePluginLogin,
  ensurePluginFlowSchema, insertPluginFlow, loadPluginFlow, updatePluginFlow,
  findCallbackFlow, consumePluginFlow, ollamaPullStreamSpec, parseOllamaPullLine, sseFrame,
} from '../src/channel_ops_gap026_p4.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}
async function ta(name, fn) {
  try { await fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}

const source = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
const authz = readFileSync(new URL('../src/auth/authz_guard.js', import.meta.url), 'utf8');
const now = 1_800_000_000;
const seq = () => 'fixed-token-' + Math.random().toString(36).slice(2);

t('copy defaults match upstream suffix and reset_balance=true', () => {
  assert.equal(COPY_DEFAULT_SUFFIX, '_copy');
  assert.equal(parseCopyParams(new URL('http://x/copy/1')).resetBalance, true);
  assert.equal(parseCopyParams(new URL('http://x/copy/1')).suffix, '_copy');
  assert.equal(parseCopyParams(new URL('http://x/copy/1?suffix=-副本&reset_balance=false')).suffix, '-副本');
  assert.equal(parseCopyParams(new URL('http://x/copy/1?reset_balance=false')).resetBalance, false);
  assert.equal(parseGoBool('TRUE'), true);
  assert.equal(parseGoBool('0'), false);
  assert.equal(parseGoBool('maybe'), true); // upstream ignores ParseBool errors
});

t('copy drops plugin credential lines and resets server-managed telemetry', () => {
  const key = 'sk-orig\n{"plugin":"codex","data":{"x":1}}\n{"plugin":"other","account_id":"a2"}';
  const origin = { id: 7, name: 'origin', key, type: 1, base_url: 'http://up/v1',
    balance: 12.5, used_quota: 300, test_time: 99, response_time: 4,
    balance_updated_at: 123, balance_error: 'boom' };
  assert.equal(dropPluginCredentials(key), 'sk-orig');
  const copied = buildCopiedChannel(origin, { now }).channel;
  assert.equal(copied.name, 'origin_copy');
  assert.equal(copied.id, undefined);
  assert.equal(copied.key, 'sk-orig');
  assert.equal(copied.balance, 0);
  assert.equal(copied.used_quota, 0);
  assert.equal(copied.test_time, 0);
  assert.equal(copied.response_time, 0);
  assert.equal(copied.balance_error, '');
  const kept = buildCopiedChannel(origin, { resetBalance: false, now }).channel;
  assert.equal(kept.balance, 12.5);
  assert.equal(kept.used_quota, 300);
  assert.equal(kept.test_time, 0);
});

t('fetch_models preview validates type/base and keeps codex JSON key whole', () => {
  assert.deepEqual(previewChannelFromRequest({ type: 1, base_url: 'http://up/v1', key: 'a\nb' }), {
    channel: { type: 1, base_url: 'http://up/v1', key: 'a' },
  });
  assert.equal(previewChannelFromRequest({ type: 57, base_url: 'http://up', key: '{json}\nx' }).channel.key, '{json}\nx');
  assert.equal(previewChannelFromRequest({ type: 1, key: 'x' }, { baseUrls: { 1: 'http://fallback/v1' } }).channel.base_url, 'http://fallback/v1');
  assert.equal(previewChannelFromRequest({ type: 1 }).error, 'NO_BASE_URL');
  assert.equal(previewChannelFromRequest({}).error, 'INVALID_TYPE');
  assert.equal(previewChannelFromRequest({ type: 1, base_url: 'http://up' }, { channel: { type: 4, base_url: 'http://ch', key: 'k' } }).channel.type, 4);
});

t('plugin flow starts with a device view and no nonce/verifier leak', () => {
  const started = buildPluginStartState({ channelId: 5, plugin: 'codex', userId: 1,
    sessionBasis: 'session', now, random: seq });
  assert.equal(started.state.step, 'device');
  assert.equal(started.state.channel_id, 5);
  assert.equal(started.state.expires_at, now + PLUGIN_LOGIN_TTL_SEC);
  assert.equal(started.view.type, 'device');
  assert.match(started.view.verification_uri_complete, /code=/);
  assert.ok(!('nonce' in started.view));
  assert.ok(!('code_verifier' in started.view));
  assert.equal(buildPluginStartState({ plugin: 'x', now }).error, 'CHANNEL_REQUIRED');
  assert.equal(buildPluginStartState({ channelId: 1, keyIndex: 0, add: true, now }).error,
    'ADD_TARGETS_EXISTING_CREDENTIAL');
});

t('credential line is compatible with p3 plugin credential views', () => {
  const good = validPluginCredential({ plugin: 'codex', account_id: 'acct', expires_at: now + 60,
    data: { access_token: 'secret' }, label: 'label' });
  assert.deepEqual(good.plugin, 'codex');
  const line = credentialLine({ ...good });
  assert.equal(line.error, undefined);
  assert.equal(JSON.parse(line.line).data.access_token, 'secret');
  assert.equal(validPluginCredential({ data: [] }), null);
  assert.equal(credentialLine({}).error, 'INVALID_CREDENTIAL');
});

t('credential replacement/add keeps existing plain keys untouched', () => {
  const { line } = credentialLine({ plugin: 'codex', data: { token: 't' }, account_id: 'a1' });
  assert.equal(applyCredentialToKey('sk-1\nsk-2', { index: 1, line }).key, `sk-1\n${line}`);
  assert.equal(applyCredentialToKey('sk-1', { add: true, line }).key, `sk-1\n${line}`);
  assert.equal(applyCredentialToKey('sk-1', { line }).key, line);
  assert.equal(applyCredentialToKey('', { add: true, line }).key, line);
  assert.equal(applyCredentialToKey('sk-1', { index: 5, line }).error, 'INDEX_OUT_OF_RANGE');
});

t('flow advances device -> pending -> done, rejects polls too early and bad nonce', () => {
  const started = buildPluginStartState({ channelId: 5, plugin: 'codex', userId: 1,
    sessionBasis: 'session', now, random: seq });
  const pending = advancePluginLogin(started.state, { callback_url: 'https://cb.example/ok' }, { now });
  assert.equal(pending.view.type, 'pending');
  assert.equal(pending.state.step, 'pending');
  assert.equal(advancePluginLogin(pending.state, { poll: true }, { now }).error, 'POLL_TOO_EARLY');
  const polled = advancePluginLogin(pending.state, { poll: true }, { now: now + 5 });
  assert.equal(polled.view.interval, 5);
  const cred = { plugin: 'codex', account_id: 'acct', data: { token: 't' } };
  assert.equal(advancePluginLogin(pending.state, { credential: cred, nonce: 'wrong' }, { now }).error, 'NONCE_MISMATCH');
  const done = advancePluginLogin(pending.state, { credential: cred, nonce: started.state.nonce }, { now });
  assert.equal(done.view.type, 'done');
  assert.equal(done.state.nonce, '');
  assert.equal(advancePluginLogin(done.state, { poll: true }, { now }).error, 'FLOW_CONSUMED');
  assert.equal(advancePluginLogin(started.state, { credential: cred }, { now: now + 10000 }).error, 'FLOW_EXPIRED');
});

t('ollama stream spec and SSE frames follow upstream protocol', () => {
  const spec = ollamaPullStreamSpec('pull_stream', {
    baseUrl: 'http://ollama:11434/v1', modelName: 'qwen2.5', key: 'sk-1\nsk-2',
  });
  assert.equal(spec.url, 'http://ollama:11434/api/pull');
  assert.equal(spec.method, 'POST');
  assert.equal(spec.headers.authorization, 'Bearer sk-1');
  assert.deepEqual(JSON.parse(spec.body), { name: 'qwen2.5', stream: true });
  assert.equal(ollamaPullStreamSpec('pull_stream', { baseUrl: 'ftp://x', modelName: 'm' }).error, 'INVALID_BASE_URL');
  assert.equal(ollamaPullStreamSpec('pull_stream', { baseUrl: 'http://x', modelName: '' }).error, 'MODEL_NAME_REQUIRED');
  assert.deepEqual(parseOllamaPullLine('{"status":"pulling manifest","completed":10,"total":100}'), {
    status: 'pulling manifest', digest: '', total: 100, completed: 10, error: '',
  });
  assert.equal(parseOllamaPullLine('{"error":"not found"}').error, 'not found');
  assert.equal(parseOllamaPullLine(''), null);
  assert.equal(sseFrame('[DONE]'), 'data: [DONE]\n\n');
  assert.equal(sseFrame({ status: 'success' }), 'data: {"status":"success"}\n\n');
});

await ta('fake-D1 flow table supports insert / CAS / nonce lookup / consume', async () => {
  const DB = createFakeD1();
  await ensurePluginFlowSchema(DB);
  assert.match(PLUGIN_FLOW_DDL, /CREATE TABLE IF NOT EXISTS channel_plugin_login_flows/);
  const started = buildPluginStartState({ channelId: 9, plugin: 'codex', userId: 3,
    sessionBasis: 'session', now, random: seq });
  await insertPluginFlow(DB, started.state, now);
  const row = await loadPluginFlow(DB, started.flow);
  assert.equal(row.channel_id, 9);
  assert.equal(row.seq, 1);
  const pending = advancePluginLogin(JSON.parse(row.state), { callback_url: 'https://cb.example' }, { now });
  const swapped = await updatePluginFlow(DB, row, pending.state);
  assert.equal(swapped.ok, true);
  assert.equal(swapped.state.seq, 2);
  // stale seq is rejected: two concurrent submits cannot complete one flow
  assert.equal((await updatePluginFlow(DB, row, pending.state)).ok, false);
  const found = await findCallbackFlow(DB, { plugin: 'codex', nonce: started.state.nonce, now });
  assert.equal(found.flow_id, started.flow);
  assert.equal(await findCallbackFlow(DB, { plugin: 'other', nonce: started.state.nonce, now }), null);
  await consumePluginFlow(DB, found);
  assert.equal(await loadPluginFlow(DB, started.flow), null);
});

t('router mounts every deferred endpoint with sensitive-write permission', () => {
  for (const needle of [
    'const fetchModelsById = path.match(/^\\/api\\/channel\\/fetch_models\\/(\\d+)\\/?$/);',
    "path === '/api/channel/fetch_models' && method === 'POST'",
    'const copyMatch = path.match(/^\\/api\\/channel\\/copy\\/(\\d+)\\/?$/);',
    'const pluginStart = path.match(/^\\/api\\/channel\\/(\\d+)\\/plugin_login\\/?$/);',
    'const pluginContinue = path.match(/^\\/api\\/channel\\/(\\d+)\\/plugin_login\\/continue\\/?$/);',
    "path === '/api/channel/plugin_login/callback' && method === 'POST'",
    "path === '/api/channel/ollama/pull/stream' && method === 'POST'",
    "action: 'channel_fetch_models_read'", "action: 'channel_fetch_models_preview'",
    "action: 'channel_copy'", "action: 'channel_plugin_login_start'",
    "action: 'channel_plugin_login_continue'", "action: 'channel_plugin_login_callback'",
    "action: 'channel_ollama_pull_stream'",
    'channelOpsP4.PLUGIN_LOGIN_SCOPE', 'stepUp.consumeSecurityProof',
    'channelOpsP4.ensurePluginFlowSchema(env.DB)', 'channelOpsP4.applyCredentialToKey',
  ]) assert.ok(source.includes(needle), `missing in src/index.js: ${needle}`);
  assert.match(authz, /fetch_models[\s\S]*channel:operate[\s\S]*channel:sensitive_write/);
  for (const needle of ['channel\\/copy\\/', 'plugin_login', 'ollama\\/pull\\/stream']) {
    assert.ok(authz.includes(needle), `missing authz mapping: ${needle}`);
  }
  assert.equal(PLUGIN_LOGIN_SCOPE, 'channel.plugin.login');
  // key route stays owned by GAP-024, not duplicated in batch 4
  const keyRoute = '\\/api\\/channel\\/(\\d+)\\/key';
  assert.equal(source.split(keyRoute).length - 1, 1);
});

console.log(`\ngap026-p4: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exitCode = 1;
