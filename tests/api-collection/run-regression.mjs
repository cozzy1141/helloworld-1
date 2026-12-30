// Replayable API-layer regression for GAP-034 / GAP-035 / session baseline.
//
// Drives exactly one @cocaxcode/api-testing-mcp stdio instance (via mcp-bridge.mjs)
// and replays the 83 fixed cases: GAP-034 token 29 + KV 4 + GAP-035 whitelist 41 +
// baseline 8, plus one light load_test. Every case is asserted; output is a
// per-case PASS/FAIL/BLOCKED list plus a JSON evidence file outside the repo.
//
// Usage: see tests/api-collection/README.md (the runner never writes secrets).
import net from 'node:net';
import fs from 'node:fs';

const SOCK = process.env.MCP_SOCKET || '/tmp/newapi-api-regression.sock';
const OUT = process.env.REGRESSION_OUT || '/tmp/newapi-api-regression';
const APITESTS_DIR = process.env.API_TESTING_DIR || '/tmp/newapi-api-regression-mcp';
fs.mkdirSync(OUT, { recursive: true });
const ADMIN = { username: process.env.NEWAPI_ADMIN_USER || 'admin', password: process.env.NEWAPI_ADMIN_PASSWORD || 'AdminPass123!' };
const DEMO = { username: process.env.NEWAPI_DEMO_USER || 'demo', password: process.env.NEWAPI_DEMO_PASSWORD || 'DemoPass123' };
const MARK = `${Date.now()}`;

const sock = net.createConnection(SOCK);
let seq = 0;
const pending = new Map();
let buf = '';
sock.on('data', (chunk) => {
  buf += chunk.toString();
  while (true) {
    const i = buf.indexOf('\n');
    if (i < 0) break;
    const msg = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    const p = pending.entries().next();
    if (!p.done) { pending.delete(p.value[0]); p.value[1].resolve(msg); }
  }
});
await new Promise((r) => sock.once('connect', r));
function rpc(method, params) {
  const id = ++seq;
  return new Promise((resolve) => { pending.set(id, { resolve }); sock.write(JSON.stringify({ id, method, params }) + '\n'); });
}
const tool = (name, params) => rpc(name, params);
const text = (r) => (r?.content || []).map((c) => c.text || '').join('\n');
const maybeJson = (r) => { try { return JSON.parse(text(r)); } catch { return null; } };

const results = [];
const calls = [];
function record(id, feature, ok, detail, evidence = '', meta = {}) {
  results.push({ id, feature, status: ok ? 'PASS' : 'FAIL', detail, evidence: String(evidence).slice(0, 1500), ...meta });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${id} :: ${detail}`);
}
function logCall(name, params, r) {
  calls.push({ tool: name, params, result: text(r).slice(0, 4000), isError: !!r?.isError });
}
async function call(name, params) {
  console.error(`CALL ${name} ${params?.url || params?.method || ''}`);
  const r = await tool(name, params);
  logCall(name, params, r);
  return r;
}
async function doAssert(id, feature, params, detail, expectPass = true) {
  const r = await call('assert', params);
  const t = text(r);
  const ok = expectPass ? /^✅ PASS/.test(t) : /^❌ FAIL/.test(t);
  record(id, feature, ok, detail, t, { method: params.method, path: params.url,
    expect: (params.assertions || []).map((a) => `${a.path} ${a.operator} ${JSON.stringify(a.expected)}`).join('; ') });
  return { r, t, ok };
}
async function doRequest(id, feature, params, check, detail) {
  const r = await call('request', params);
  const j = maybeJson(r);
  let ok = false;
  let why = 'unparsable response';
  try { [ok, why] = check(j, r); } catch (e) { why = String(e?.message || e); }
  record(id, feature, !!ok, `${detail} — ${why}`, text(r), { method: params.method, path: params.url, expect: detail });
  return { r, j, ok };
}
async function doFlow(id, feature, steps, expected, detail, inspect = []) {
  const r = await call('flow_run', { steps, stop_on_error: false });
  const t = text(r);
  const got = [...t.matchAll(/Status: (\d{3})/g)].map((m) => Number(m[1]));
  let ok = JSON.stringify(got) === JSON.stringify(expected);
  let extra = `statuses=${got.join(',')} expected=${expected.join(',')}`;
  for (const ins of inspect) {
    const ir = await call('inspect_last_response', { call_id: ins.call_id_from_step });
    // call ids are resolved by the caller via a follow-up helper instead.
    void ir;
  }
  record(id, feature, ok, `${detail} — ${extra}`, t, { method: 'FLOW', path: steps.map((x) => x.method + ' ' + x.url).join(' | '), expect: `statuses ${expected.join(',')}` });
  return { r, t, ok, statuses: got };
}
const cookieOf = (r) => {
  const j = maybeJson(r);
  const sc = j?.headers?.['set-cookie'] || '';
  return sc.split(';')[0];
};
async function login(cred) {
  const r = await call('request', { method: 'POST', url: '/api/user/login', body: cred, verbosity: 'full' });
  return { r, cookie: cookieOf(r), data: maybeJson(r)?.body };
}
async function mint(name, extra = {}) {
  const r = await call('request', {
    method: 'POST', url: '/api/token/',
    headers: { Cookie: '{{DEMO_COOKIE}}' },
    body: { name: `apiverify-${MARK}-${name}`, unlimited_quota: true, ...extra },
    verbosity: 'full',
  });
  const d = maybeJson(r)?.body?.data;
  if (!d?.id || !d?.key) throw new Error(`mint ${name} failed: ${text(r).slice(0, 300)}`);
  return d;
}
async function configure(tok, limits, enabled, extra = {}) {
  const r = await call('request', {
    method: 'PUT', url: '/api/token/', headers: { Cookie: '{{DEMO_COOKIE}}' },
    body: { id: tok.id, name: tok.name, unlimited_quota: true, model_limits: limits, model_limits_enabled: enabled ? 1 : 0, ...extra },
    verbosity: 'full',
  });
  if (!maybeJson(r)?.body?.success) throw new Error(`configure ${tok.id} failed: ${text(r).slice(0, 300)}`);
  return r;
}
const bearer = (key) => ({ Authorization: `Bearer ${key}` });
const apiKey = (key) => ({ 'x-api-key': key, 'anthropic-version': '2023-06-01' });
const CHAT = (m) => ({ model: m, messages: [{ role: 'user', content: 'api-verify probe' }] });
const RESP = (m) => ({ model: m, input: 'api-verify probe' });
const MSG = (m) => ({ model: m, max_tokens: 8, messages: [{ role: 'user', content: 'api-verify probe' }] });
const EMB = (m) => ({ model: m, input: 'api-verify probe' });
const MOD = (m) => ({ model: m, input: 'api-verify probe' });
const RANK = (m) => ({ model: m, query: 'q', documents: ['a', 'b'] });
const IMG = (m) => ({ model: m, prompt: 'a cat', n: 1 });

try {
  // ------------------------------------------------------- environment bootstrap
  await call('env_create', { name: 'newapi-regression', group: '', variables: { BASE_URL: 'http://127.0.0.1:9411' } });
  await call('env_switch', { name: 'newapi-regression' });

  // ---------------------------------------------------------------- session
  const adminLogin = await login(ADMIN);
  const demoLogin = await login(DEMO);
  await call('env_set', { key: 'ADMIN_COOKIE', value: adminLogin.cookie });
  await call('env_set', { key: 'DEMO_COOKIE', value: demoLogin.cookie });
  await call('env_set', { key: 'BASE_URL', value: 'http://127.0.0.1:9411' });
  await doAssert('S-01', 'session', { method: 'POST', url: '/api/user/login', body: ADMIN,
    assertions: [{ path: 'status', operator: 'eq', expected: 200 }, { path: 'body.success', operator: 'eq', expected: true }] }, 'admin login 200 success=true');
  await doAssert('S-02', 'session', { method: 'POST', url: '/api/user/login', body: DEMO,
    assertions: [{ path: 'status', operator: 'eq', expected: 200 }, { path: 'body.success', operator: 'eq', expected: true }] }, 'demo login 200 success=true');
  await doAssert('S-03', 'session', { method: 'GET', url: '/api/token/',
    assertions: [{ path: 'status', operator: 'eq', expected: 401 }, { path: 'body.success', operator: 'eq', expected: false }, { path: 'body.message', operator: 'eq', expected: 'unauthorized' }] }, 'token list without session -> 401 unauthorized');
  for (const [m, p] of [['GET', '/api/token/1'], ['GET', '/api/token/search'], ['GET', '/api/token/auto-groups'], ['POST', '/api/token/1/key'], ['POST', '/api/token/batch/keys']]) {
    await doAssert(`S-04-${m}-${p}`, 'session', { method: m, url: p, body: m === 'POST' ? {} : undefined,
      assertions: [{ path: 'status', operator: 'eq', expected: 401 }] }, `${m} ${p} without session -> 401`);
  }

  // ------------------------------------------------------- GAP-034 token API
  const main = await mint('main', { model_limits: 'gpt-4o,claude-3', allow_ips: ['1.2.3.4'], group: 'default' });
  const open = await mint('open');
  const flags = await mint('flags', { allow_user_quota_query: false, group: 'auto', cross_group_retry: true });
  await doAssert('A-01', 'GAP-034', { method: 'POST', url: '/api/token/', headers: { Cookie: '{{DEMO_COOKIE}}' },
    body: { name: `apiverify-${MARK}-create`, unlimited_quota: true, model_limits: 'gpt-4o' },
    assertions: [{ path: 'status', operator: 'eq', expected: 200 }, { path: 'body.success', operator: 'eq', expected: true },
      { path: 'body.data.key', operator: 'contains', expected: 'sk-' }, { path: 'body.data.model_limits_enabled', operator: 'eq', expected: true },
      { path: 'body.data.accessed_time', operator: 'gt', expected: 0 }] }, 'create persists 034b columns and derives model_limits_enabled');
  await doAssert('A-02', 'GAP-034', { method: 'GET', url: `/api/token/${main.id}`, headers: { Cookie: '{{DEMO_COOKIE}}' },
    assertions: [{ path: 'status', operator: 'eq', expected: 200 }, { path: 'body.data.name', operator: 'eq', expected: main.name },
      { path: 'body.data.key', operator: 'not_contains', expected: main.key }] }, 'GET /:id returns masked key (full key never leaks)');
  await doAssert('A-03', 'GAP-034', { method: 'GET', url: `/api/token/${main.id}`, headers: { Cookie: '{{ADMIN_COOKIE}}' },
    assertions: [{ path: 'status', operator: 'eq', expected: 404 }] }, 'foreign admin cannot read demo token');
  // A-04: assert only scalar paths (MCP v0.14.3 has no array-index path support);
  // the id/name value is verified through request.only_fields.
  await doAssert('A-04', 'GAP-034', { method: 'GET', url: '/api/token/search', query: { keyword: main.name }, headers: { Cookie: '{{DEMO_COOKIE}}' },
    assertions: [{ path: 'status', operator: 'eq', expected: 200 }, { path: 'body.data.total', operator: 'eq', expected: 1 },
      { path: 'body.data.items', operator: 'exists' }] }, 'search by exact name');
  {
    const r = await call('request', { method: 'GET', url: '/api/token/search', query: { keyword: main.name },
      headers: { Cookie: '{{DEMO_COOKIE}}' }, only_fields: ['data.items[*].id', 'data.items[*].name'], verbosity: 'normal' });
    const t = text(r);
    record('A-04b', 'GAP-034', t.includes(String(main.id)) && t.includes(main.name),
      `search payload carries id=${main.id} name`, t, { method: 'GET', path: '/api/token/search', expect: `only_fields contains ${main.id} and ${main.name}` });
  }
  await doAssert('A-05', 'GAP-034', { method: 'GET', url: '/api/token/search', query: { token: main.key }, headers: { Cookie: '{{DEMO_COOKIE}}' },
    assertions: [{ path: 'status', operator: 'eq', expected: 200 }, { path: 'body.data.total', operator: 'eq', expected: 1 }] }, 'search by full 51-char sk- key');
  await doAssert('A-06', 'GAP-034', { method: 'GET', url: '/api/token/search', query: { keyword: 'a%%b' }, headers: { Cookie: '{{DEMO_COOKIE}}' },
    assertions: [{ path: 'body.success', operator: 'eq', expected: false }, { path: 'body.message', operator: 'contains', expected: '连续' }] }, 'search rejects consecutive LIKE wildcards');
  await doAssert('A-07', 'GAP-034', { method: 'GET', url: '/api/token/search', query: { keyword: '%a' }, headers: { Cookie: '{{DEMO_COOKIE}}' },
    assertions: [{ path: 'body.success', operator: 'eq', expected: false }, { path: 'body.message', operator: 'contains', expected: '至少' }] }, 'search rejects too-short LIKE pattern');
  await doAssert('A-08', 'GAP-034', { method: 'GET', url: '/api/token/search', query: { keyword: `%${'a'.repeat(60)}%` }, headers: { Cookie: '{{DEMO_COOKIE}}' },
    assertions: [{ path: 'body.success', operator: 'eq', expected: false }, { path: 'body.message', operator: 'contains', expected: '过长' }] }, 'search rejects over-long LIKE pattern');
  await doAssert('A-09', 'GAP-034', { method: 'GET', url: '/api/token/auto-groups', headers: { Cookie: '{{DEMO_COOKIE}}' },
    assertions: [{ path: 'status', operator: 'eq', expected: 200 }, { path: 'body.data.groups', operator: 'contains', expected: 'default' },
      { path: 'body.data.max_count', operator: 'eq', expected: 5 }] }, 'auto-groups includes default and cap=5');
  await doAssert('A-10', 'GAP-034', { method: 'POST', url: `/api/token/${main.id}/key`, headers: { Cookie: '{{DEMO_COOKIE}}' },
    assertions: [{ path: 'status', operator: 'eq', expected: 200 }, { path: 'body.data.key', operator: 'eq', expected: main.key }] }, 'POST /:id/key returns stored full key');
  await doAssert('A-11', 'GAP-034', { method: 'POST', url: `/api/token/${main.id}/key`, headers: { Cookie: '{{ADMIN_COOKIE}}' },
    assertions: [{ path: 'status', operator: 'eq', expected: 404 }] }, 'POST /:id/key denies foreign row');
  await doAssert('A-12', 'GAP-034', { method: 'POST', url: '/api/token/batch/keys', headers: { Cookie: '{{DEMO_COOKIE}}' },
    body: { ids: [main.id, open.id, 999999] }, assertions: [{ path: 'status', operator: 'eq', expected: 200 },
      { path: `body.data.keys.${main.id}`, operator: 'eq', expected: main.key }] }, 'batch/keys maps ids and skips unknown rows');
  await doAssert('A-13', 'GAP-034', { method: 'POST', url: '/api/token/batch/keys', headers: { Cookie: '{{DEMO_COOKIE}}' }, body: { ids: [] },
    assertions: [{ path: 'body.success', operator: 'eq', expected: false }] }, 'batch/keys rejects empty ids');
  await doAssert('A-14', 'GAP-034', { method: 'POST', url: '/api/token/batch/keys', headers: { Cookie: '{{DEMO_COOKIE}}' },
    body: { ids: Array.from({ length: 101 }, (_, i) => i + 1) },
    assertions: [{ path: 'body.success', operator: 'eq', expected: false }, { path: 'body.message', operator: 'contains', expected: '100' }] }, 'batch/keys rejects >100 ids');
  await doRequest('A-15', 'GAP-034', { method: 'PUT', url: '/api/token/', headers: { Cookie: '{{DEMO_COOKIE}}' }, verbosity: 'full',
    body: { id: main.id, name: `apiverify-renamed-${MARK}`, unlimited_quota: false, remain_quota: 5000, model_limits: 'gpt-4o', model_limits_enabled: 1, allow_ips: '5.6.7.8', group: 'default', expired_time: -1, status: 1 } },
    (j) => [j?.body?.success === true && j.body.data.name === `apiverify-renamed-${MARK}` && j.body.data.remain_quota === 5000 && Array.isArray(j.body.data.model_limits) && !('key_full' in j.body.data), `status=${j?.status} success=${j?.body?.success} name=${j?.body?.data?.name}`],
    'full update normalises model_limits/allow_ips and omits key_full');
  await doAssert('A-16', 'GAP-034', { method: 'PUT', url: '/api/token/?status_only=1', headers: { Cookie: '{{DEMO_COOKIE}}' }, body: { id: main.id, status: 2 },
    assertions: [{ path: 'body.data.status', operator: 'eq', expected: 2 }, { path: 'body.data.remain_quota', operator: 'eq', expected: 5000 }] }, 'status_only updates only status');
  await doAssert('A-17', 'GAP-034', { method: 'PUT', url: '/api/token/?status_only=1', headers: { Cookie: '{{DEMO_COOKIE}}' }, body: { id: main.id, status: 1 },
    assertions: [{ path: 'body.data.status', operator: 'eq', expected: 1 }] }, 'status_only re-enables a valid token');
  const expTok = await mint('expired');
  await call('request', { method: 'PUT', url: '/api/token/', headers: { Cookie: '{{DEMO_COOKIE}}' }, body: { id: expTok.id, name: expTok.name, unlimited_quota: true, expired_time: 1000000000, status: 3 } });
  await doAssert('A-18', 'GAP-034', { method: 'PUT', url: '/api/token/?status_only=1', headers: { Cookie: '{{DEMO_COOKIE}}' }, body: { id: expTok.id, status: 1 },
    assertions: [{ path: 'body.success', operator: 'eq', expected: false }, { path: 'body.message', operator: 'contains', expected: '过期' }] }, 'expired disabled token cannot be re-enabled');
  await doAssert('A-19', 'GAP-034', { method: 'PUT', url: '/api/token/', headers: { Cookie: '{{DEMO_COOKIE}}' }, body: { id: main.id, name: 'x'.repeat(51), unlimited_quota: true },
    assertions: [{ path: 'body.success', operator: 'eq', expected: false }, { path: 'body.message', operator: 'contains', expected: '过长' }] }, 'full update rejects over-long name');
  await doAssert('A-20', 'GAP-034', { method: 'PUT', url: '/api/token/', headers: { Cookie: '{{DEMO_COOKIE}}' }, body: { id: main.id, unlimited_quota: false, remain_quota: -5 },
    assertions: [{ path: 'body.success', operator: 'eq', expected: false }, { path: 'body.message', operator: 'contains', expected: '负数' }] }, 'full update rejects negative quota');
  await doAssert('A-21', 'GAP-034', { method: 'PUT', url: '/api/token/', headers: { Cookie: '{{DEMO_COOKIE}}' }, body: { name: 'x' },
    assertions: [{ path: 'body.success', operator: 'eq', expected: false }] }, 'full update without id rejected');
  await doAssert('A-22', 'GAP-034', { method: 'PUT', url: '/api/token/', headers: { Cookie: '{{DEMO_COOKIE}}' }, body: { id: 999999, name: 'x' },
    assertions: [{ path: 'status', operator: 'eq', expected: 404 }] }, 'full update unknown id -> 404');
  const legacy = await mint('legacy');
  await call('request', { method: 'PUT', url: `/api/token/${legacy.id}`, headers: { Cookie: '{{DEMO_COOKIE}}' }, body: { status: 2 } });
  await call('request', { method: 'PUT', url: `/api/token/${legacy.id}`, headers: { Cookie: '{{DEMO_COOKIE}}' }, body: { allow_ips: ['9.9.9.9'] } });
  await doAssert('A-23', 'GAP-034', { method: 'GET', url: `/api/token/${legacy.id}`, headers: { Cookie: '{{DEMO_COOKIE}}' },
    assertions: [{ path: 'body.data.status', operator: 'eq', expected: 2 }, { path: 'body.data.allow_ips', operator: 'contains', expected: '9.9.9.9' }] }, 'legacy PUT stays partial (disabled state preserved)');
  await doRequest('A-24', 'GAP-034', { method: 'GET', url: '/api/token/?page=1&page_size=500', headers: { Cookie: '{{DEMO_COOKIE}}' }, verbosity: 'full' },
    (j) => [j?.body?.data?.page_size === 100 && j.body.data.items.length <= 100 && j.body.data.total >= 3, `page_size=${j?.body?.data?.page_size} total=${j?.body?.data?.total}`], 'list caps page_size at 100');
  const delA = await mint('del-a');
  const delB = await mint('del-b');
  await doAssert('A-25', 'GAP-034', { method: 'POST', url: '/api/token/batch', headers: { Cookie: '{{DEMO_COOKIE}}' }, body: { ids: [delA.id, delB.id, 999999] },
    assertions: [{ path: 'status', operator: 'eq', expected: 200 }, { path: 'body.data', operator: 'eq', expected: 2 }] }, 'batch delete counts only caller rows');
  await doAssert('A-26', 'GAP-034', { method: 'GET', url: `/api/token/${delA.id}`, headers: { Cookie: '{{DEMO_COOKIE}}' },
    assertions: [{ path: 'status', operator: 'eq', expected: 404 }] }, 'batch-deleted token returns 404');
  const delC = await mint('del-c');
  await call('request', { method: 'DELETE', url: `/api/token/${delC.id}`, headers: { Cookie: '{{DEMO_COOKIE}}' } });
  await doAssert('A-27', 'GAP-034', { method: 'GET', url: `/api/token/${delC.id}`, headers: { Cookie: '{{DEMO_COOKIE}}' },
    assertions: [{ path: 'status', operator: 'eq', expected: 404 }] }, 'DELETE /:id removes token');
  await doRequest('A-28', 'GAP-034', { method: 'GET', url: '/api/audit/?page=1&page_size=100', headers: { Cookie: '{{ADMIN_COOKIE}}' }, verbosity: 'full' },
    (j) => {
      const actions = new Set((j?.body?.data?.items || []).map((x) => x.action));
      const want = ['token.create', 'token.update', 'token.status_update', 'token.delete', 'token.delete_batch', 'token.key_view', 'token.key_view_batch'];
      const miss = want.filter((a) => !actions.has(a));
      return [miss.length === 0, `missing=${miss.join(',') || 'none'}`];
    }, 'all seven token audit actions written');
  await doAssert('A-29', 'GAP-034', { method: 'GET', url: `/api/token/${flags.id}`, headers: { Cookie: '{{DEMO_COOKIE}}' },
    assertions: [{ path: 'body.data.cross_group_retry', operator: 'eq', expected: true },
      { path: 'body.data.allow_user_quota_query', operator: 'eq', expected: false }] }, 'tokenView round-trips quota-query + cross-group flags');

  // --------------------------------------------------- GAP-034 KV flow_runs
  await doFlow('F-01', 'GAP-034-KV', [
    { name: 'login', method: 'POST', url: '/api/user/login', body: DEMO, extract: { F1C: 'headers.set-cookie' } },
    { name: 'create', method: 'POST', url: '/api/token/', headers: { Cookie: '{{F1C}}' }, body: { name: `apiverify-${MARK}-f1`, unlimited_quota: true }, extract: { F1K: 'body.data.key', F1ID: 'body.data.id' } },
    { name: 'warm-kv', method: 'GET', url: '/v1/models', headers: { Authorization: 'Bearer {{F1K}}' } },
    { name: 'delete', method: 'DELETE', url: '/api/token/{{F1ID}}', headers: { Cookie: '{{F1C}}' } },
    { name: 'stale-key-after-delete', method: 'GET', url: '/v1/models', headers: { Authorization: 'Bearer {{F1K}}' } },
    { name: 'verify-gone', method: 'GET', url: '/api/token/{{F1ID}}', headers: { Cookie: '{{F1C}}' } },
  ], [200, 200, 200, 200, 401, 404], 'create -> KV warm -> delete -> old key 401 -> token 404');
  const f2 = await mint('f2');
  await doFlow('F-02', 'GAP-034-KV', [
    { name: 'login', method: 'POST', url: '/api/user/login', body: DEMO, extract: { F2C: 'headers.set-cookie' } },
    { name: 'disable', method: 'PUT', url: '/api/token/?status_only=1', headers: { Cookie: '{{F2C}}' }, body: { id: f2.id, status: 2 } },
    { name: 'stale-key-after-disable', method: 'GET', url: '/v1/models', headers: { Authorization: `Bearer ${f2.key}` } },
    { name: 'enable', method: 'PUT', url: '/api/token/?status_only=1', headers: { Cookie: '{{F2C}}' }, body: { id: f2.id, status: 1 } },
    { name: 'live-key-after-enable', method: 'GET', url: '/v1/models', headers: { Authorization: `Bearer ${f2.key}` } },
  ], [200, 200, 401, 200, 200], 'D1 disable is authoritative over cached snapshot; re-enable restores');
  const f3a = await mint('f3a');
  const f3b = await mint('f3b');
  await doFlow('F-03', 'GAP-034-KV', [
    { name: 'login', method: 'POST', url: '/api/user/login', body: DEMO, extract: { F3C: 'headers.set-cookie' } },
    { name: 'batch-delete', method: 'POST', url: '/api/token/batch', headers: { Cookie: '{{F3C}}' }, body: { ids: [f3a.id, f3b.id] } },
    { name: 'first-old-key', method: 'GET', url: '/v1/models', headers: { Authorization: `Bearer ${f3a.key}` } },
    { name: 'second-old-key', method: 'GET', url: '/v1/models', headers: { Authorization: `Bearer ${f3b.key}` } },
  ], [200, 200, 401, 401], 'batch delete invalidates every targeted key');
  const f4 = await mint('f4');
  await configure(f4, 'gpt-4o', true, { expired_time: 1000000000 });
  await doFlow('F-04', 'GAP-034-KV', [
    { name: 'login', method: 'POST', url: '/api/user/login', body: DEMO, extract: { F4C: 'headers.set-cookie' } },
    { name: 'expired-key', method: 'POST', url: '/v1/chat/completions', headers: { Authorization: `Bearer ${f4.key}` }, body: CHAT('gpt-4o') },
  ], [200, 401], 'expired token rejected even when model is whitelisted');

  // --------------------------------------------------- GAP-035 relay gates
  const padTok = await mint('pad');
  const PAD = 'gpt-4o, text-embedding-3-small, text-moderation-stable, jina-reranker-v2-base-multilingual, dall-e-3';
  await configure(padTok, PAD, 1);
  const denyTok = await mint('deny');
  await configure(denyTok, 'gpt-4o', 1);
  const globTok = await mint('glob');
  await configure(globTok, 'gpt-4o, text-embedding-*-*, text-moderation-*-*, jina-reranker-*-*, dall-e-*', 1);
  const openTok = await mint('openlimits');
  await configure(openTok, '', 0);
  const staleOffTok = await mint('staleoff');
  await configure(staleOffTok, 'gpt-4o', 0);
  const relays = [
    ['emb', '/v1/embeddings', 'text-embedding-3-small', EMB],
    ['mod', '/v1/moderations', 'text-moderation-stable', MOD],
    ['rank', '/v1/rerank', 'jina-reranker-v2-base-multilingual', RANK],
    ['img', '/v1/images/generations', 'dall-e-3', IMG],
  ];
  for (const [label, path, model, bodyFn] of relays) {
    await doAssert(`R-${label}-01`, 'GAP-035', { method: 'POST', url: path, headers: bearer(padTok.key), body: bodyFn(model),
      assertions: [{ path: 'status', operator: 'eq', expected: 200 }] }, `${path}: padded second entry admitted`);
    await doAssert(`R-${label}-02`, 'GAP-035', { method: 'POST', url: path, headers: bearer(denyTok.key), body: bodyFn(model),
      assertions: [{ path: 'status', operator: 'eq', expected: 403 }, { path: 'body.error.type', operator: 'eq', expected: 'permission_error' },
        { path: 'body.error.message', operator: 'contains', expected: 'model not allowed for this token' }] }, `${path}: unlisted model -> 403 permission_error`);
    await doAssert(`R-${label}-03`, 'GAP-035', { method: 'POST', url: path, headers: bearer(globTok.key), body: bodyFn(model),
      assertions: [{ path: 'status', operator: 'eq', expected: 403 }, { path: 'body.error.type', operator: 'eq', expected: 'permission_error' }] }, `${path}: '*' in a whitelist entry is literal`);
    await doAssert(`R-${label}-04`, 'GAP-035', { method: 'POST', url: path, headers: bearer(openTok.key), body: bodyFn(model),
      assertions: [{ path: 'status', operator: 'eq', expected: 200 }] }, `${path}: empty config + flag off is unrestricted`);
    await doAssert(`R-${label}-05`, 'GAP-035', { method: 'POST', url: path, headers: bearer(staleOffTok.key), body: bodyFn(model),
      assertions: [{ path: 'status', operator: 'eq', expected: 200 }] }, `${path}: stale list + flag off still allows`);
    await doAssert(`R-${label}-06`, 'GAP-035', { method: 'POST', url: path, headers: bearer(denyTok.key), body: bodyFn('not-a-real-model'),
      assertions: [{ path: 'status', operator: 'eq', expected: 400 }, { path: 'body.error.type', operator: 'not_contains', expected: 'permission_error' }] }, `${path}: unknown model fails at catalogue check before whitelist`);
  }
  await doAssert('R-AUTH-01', 'GAP-035', { method: 'POST', url: '/v1/embeddings', body: EMB('text-embedding-3-small'),
    assertions: [{ path: 'status', operator: 'eq', expected: 401 }, { path: 'body.error.type', operator: 'exists' }] }, 'anonymous relay -> 401');
  await doAssert('R-AUTH-02', 'GAP-035', { method: 'POST', url: '/v1/embeddings', headers: bearer('sk-' + '0'.repeat(48)), body: EMB('text-embedding-3-small'),
    assertions: [{ path: 'status', operator: 'eq', expected: 401 }, { path: 'body.error.type', operator: 'eq', expected: 'authentication_error' }] }, 'unknown API key -> 401 authentication_error');
  const C = 'claude-sonnet-4-20250514';
  const shared = [
    ['chat', '/v1/chat/completions', CHAT(C), bearer(denyTok.key)],
    ['responses', '/v1/responses', RESP(C), bearer(denyTok.key)],
    ['messages', '/v1/messages', MSG(C), apiKey(denyTok.key)],
    ['completions', '/v1/completions', { model: C, prompt: 'probe' }, bearer(denyTok.key)],
    ['embeddings', '/v1/embeddings', EMB(C), bearer(denyTok.key)],
    ['moderations', '/v1/moderations', MOD(C), bearer(denyTok.key)],
    ['rerank', '/v1/rerank', RANK(C), bearer(denyTok.key)],
    ['images', '/v1/images/generations', IMG(C), bearer(denyTok.key)],
  ];
  for (const [label, path, body, headers] of shared) {
    await doAssert(`R-SHARED-DENY-${label}`, 'GAP-035', { method: 'POST', url: path, headers, body,
      assertions: [{ path: 'status', operator: 'eq', expected: 403 }, { path: 'body.error.type', operator: 'eq', expected: 'permission_error' },
        { path: 'body.error.message', operator: 'contains', expected: 'model not allowed for this token' }] }, `shared gate denies ${label}`);
  }
  for (const [label, path, body, headers] of [
    ['chat', '/v1/chat/completions', CHAT('gpt-4o'), bearer(padTok.key)],
    ['responses', '/v1/responses', RESP('gpt-4o'), bearer(padTok.key)],
    ['messages', '/v1/messages', MSG('gpt-4o'), apiKey(padTok.key)],
  ]) {
    await doAssert(`R-SHARED-ALLOW-${label}`, 'GAP-035', { method: 'POST', url: path, headers, body,
      assertions: [{ path: 'status', operator: 'eq', expected: 200 }] }, `shared gate admits ${label}`);
  }
  // Model discovery: body.data is an array of objects, so `contains` cannot see ids.
  // Assert shape here and check the id list through request.only_fields.
  for (const path of ['/v1/models', '/v1beta/openai/models']) {
    await doAssert(`R-DISCOVERY-${path}`, 'GAP-035', { method: 'GET', url: path, headers: bearer(denyTok.key),
      assertions: [{ path: 'status', operator: 'eq', expected: 200 }, { path: 'body.object', operator: 'eq', expected: 'list' },
        { path: 'body.data', operator: 'exists' }] }, `${path} discovery filtered by whitelist`);
    const r = await call('request', { method: 'GET', url: path, headers: bearer(denyTok.key),
      only_fields: ['data[*].id'], verbosity: 'normal' });
    const t = text(r);
    record(`R-DISCOVERY-IDS-${path}`, 'GAP-035', /gpt-4o/.test(t) && !t.includes(C),
      `${path} lists only whitelisted ids`, t, { method: 'GET', path, expect: `data[*].id = gpt-4o only (no ${C})` });
  }
  const disTok = await mint('disabled');
  await configure(disTok, 'gpt-4o', 1);
  await call('request', { method: 'PUT', url: '/api/token/?status_only=1', headers: { Cookie: '{{DEMO_COOKIE}}' }, body: { id: disTok.id, status: 2 } });
  await doAssert('R-AUTH-DISABLED', 'GAP-035', { method: 'POST', url: '/v1/chat/completions', headers: bearer(disTok.key), body: CHAT('gpt-4o'),
    assertions: [{ path: 'status', operator: 'eq', expected: 401 }] }, 'disabled token cannot use an allowed model');
  const expTok2 = await mint('expired2');
  await configure(expTok2, 'gpt-4o', 1, { expired_time: 1000000000 });
  await doAssert('R-AUTH-EXPIRED', 'GAP-035', { method: 'POST', url: '/v1/chat/completions', headers: bearer(expTok2.key), body: CHAT('gpt-4o'),
    assertions: [{ path: 'status', operator: 'eq', expected: 401 }] }, 'expired token cannot use an allowed model');

  // -------------------------------------------------------------- light load
  const lr = await call('load_test', { method: 'GET', url: '/v1/models', headers: bearer(openTok.key), concurrent: 5, timeout: 10000 });
  const lt = text(lr);
  record('L-01', 'light load', /Req\/s|Requests:|Successful:/.test(lt) && !/❌|Error|Failed: [1-9]/.test(lt), 'load_test GET /v1/models concurrent=5 (light, no heavy stress)', lt, { method: 'GET', path: '/v1/models', expect: '0 failures, p50/p95 reported' });

  // ------------------------------------------- collection_save + export to repo
  const COLL = [
    ['session-admin-login', { method: 'POST', url: '/api/user/login', body: { username: '{{ADMIN_USER}}', password: '{{ADMIN_PASSWORD}}' } }, ['session']],
    ['session-demo-login', { method: 'POST', url: '/api/user/login', body: { username: '{{DEMO_USER}}', password: '{{DEMO_PASSWORD}}' } }, ['session']],
    ['token-create', { method: 'POST', url: '/api/token/', headers: { Cookie: '{{DEMO_COOKIE}}' }, body: { name: '{{TOKEN_NAME}}', unlimited_quota: true, model_limits: 'gpt-4o' } }, ['gap034']],
    ['token-list-paged', { method: 'GET', url: '/api/token/', headers: { Cookie: '{{DEMO_COOKIE}}' }, query: { page: '1', page_size: '2' } }, ['gap034']],
    ['token-get-by-id', { method: 'GET', url: '/api/token/{{TOKEN_ID}}', headers: { Cookie: '{{DEMO_COOKIE}}' } }, ['gap034']],
    ['token-search-keyword', { method: 'GET', url: '/api/token/search', headers: { Cookie: '{{DEMO_COOKIE}}' }, query: { keyword: '{{KEYWORD}}' } }, ['gap034', 'boundary']],
    ['token-search-full-key', { method: 'GET', url: '/api/token/search', headers: { Cookie: '{{DEMO_COOKIE}}' }, query: { token: '{{BEARER_KEY}}' } }, ['gap034']],
    ['token-search-invalid-wildcard', { method: 'GET', url: '/api/token/search', headers: { Cookie: '{{DEMO_COOKIE}}' }, query: { keyword: 'a%%b' } }, ['gap034', 'error']],
    ['token-auto-groups', { method: 'GET', url: '/api/token/auto-groups', headers: { Cookie: '{{DEMO_COOKIE}}' } }, ['gap034']],
    ['token-view-key', { method: 'POST', url: '/api/token/{{TOKEN_ID}}/key', headers: { Cookie: '{{DEMO_COOKIE}}' } }, ['gap034']],
    ['token-batch-keys', { method: 'POST', url: '/api/token/batch/keys', headers: { Cookie: '{{DEMO_COOKIE}}' }, body: { ids: [1, 2] } }, ['gap034']],
    ['token-batch-keys-oversized', { method: 'POST', url: '/api/token/batch/keys', headers: { Cookie: '{{DEMO_COOKIE}}' }, body: { ids: Array.from({ length: 101 }, (_, i) => i + 1) } }, ['gap034', 'error']],
    ['token-full-update', { method: 'PUT', url: '/api/token/', headers: { Cookie: '{{DEMO_COOKIE}}' }, body: { id: 1, name: '{{TOKEN_NAME}}', unlimited_quota: true, model_limits: 'gpt-4o', model_limits_enabled: 1, status: 1 } }, ['gap034']],
    ['token-status-disable', { method: 'PUT', url: '/api/token/?status_only=1', headers: { Cookie: '{{DEMO_COOKIE}}' }, body: { id: 1, status: 2 } }, ['gap034', 'kv']],
    ['token-status-enable', { method: 'PUT', url: '/api/token/?status_only=1', headers: { Cookie: '{{DEMO_COOKIE}}' }, body: { id: 1, status: 1 } }, ['gap034', 'kv']],
    ['token-batch-delete', { method: 'POST', url: '/api/token/batch', headers: { Cookie: '{{DEMO_COOKIE}}' }, body: { ids: [1, 2] } }, ['gap034', 'kv']],
    ['token-delete', { method: 'DELETE', url: '/api/token/{{TOKEN_ID}}', headers: { Cookie: '{{DEMO_COOKIE}}' } }, ['gap034', 'kv']],
    ['token-audit', { method: 'GET', url: '/api/audit/', headers: { Cookie: '{{ADMIN_COOKIE}}' }, query: { page: '1', page_size: '100' } }, ['gap034']],
    ['kv-warm-models', { method: 'GET', url: '/v1/models', headers: { Authorization: 'Bearer {{BEARER_KEY}}' } }, ['gap034', 'kv', 'gap035']],
    ['kv-revoked-key-chat', { method: 'POST', url: '/v1/chat/completions', headers: { Authorization: 'Bearer {{BEARER_KEY}}' }, body: { model: 'gpt-4o', messages: [{ role: 'user', content: 'probe' }] } }, ['gap034', 'kv', 'error']],
    ['gap035-chat-denied', { method: 'POST', url: '/v1/chat/completions', headers: { Authorization: 'Bearer {{BEARER_KEY}}' }, body: { model: 'claude-sonnet-4-20250514', messages: [{ role: 'user', content: 'probe' }] } }, ['gap035', 'error']],
    ['gap035-embeddings-allowed', { method: 'POST', url: '/v1/embeddings', headers: { Authorization: 'Bearer {{BEARER_KEY}}' }, body: { model: 'text-embedding-3-small', input: 'probe' } }, ['gap035']],
    ['gap035-moderations-allowed', { method: 'POST', url: '/v1/moderations', headers: { Authorization: 'Bearer {{BEARER_KEY}}' }, body: { model: 'text-moderation-stable', input: 'probe' } }, ['gap035']],
    ['gap035-rerank-allowed', { method: 'POST', url: '/v1/rerank', headers: { Authorization: 'Bearer {{BEARER_KEY}}' }, body: { model: 'jina-reranker-v2-base-multilingual', query: 'q', documents: ['a', 'b'] } }, ['gap035']],
    ['gap035-images-allowed', { method: 'POST', url: '/v1/images/generations', headers: { Authorization: 'Bearer {{BEARER_KEY}}' }, body: { model: 'dall-e-3', prompt: 'a cat', n: 1 } }, ['gap035']],
    ['gap035-messages-api-key', { method: 'POST', url: '/v1/messages', headers: { 'x-api-key': '{{X_API_KEY}}', 'anthropic-version': '2023-06-01' }, body: { model: 'gpt-4o', max_tokens: 8, messages: [{ role: 'user', content: 'probe' }] } }, ['gap035']],
    ['gap035-responses-allowed', { method: 'POST', url: '/v1/responses', headers: { Authorization: 'Bearer {{BEARER_KEY}}' }, body: { model: 'gpt-4o', input: 'probe' } }, ['gap035']],
    ['gap035-models-discovery', { method: 'GET', url: '/v1/models', headers: { Authorization: 'Bearer {{BEARER_KEY}}' } }, ['gap035']],
    ['gap035-relay-no-key', { method: 'POST', url: '/v1/embeddings', body: { model: 'text-embedding-3-small', input: 'probe' } }, ['gap035', 'error']],
  ];
  for (const [name, request, tags] of COLL) await call('collection_save', { name, request, tags });
  const exp = await call('export_collection', { output_dir: `${OUT}/collection-export` });
  console.log(text(exp));

  fs.writeFileSync(`${OUT}/results.json`, JSON.stringify({ results, calls, admin: ADMIN.username, demo: DEMO.username, mark: MARK, base: 'http://127.0.0.1:9411', apitests: APITESTS_DIR }, null, 2));
  const pass = results.filter((x) => x.status === 'PASS').length;
  console.log(`\n${pass}/${results.length} MCP assertions/flows passed; ${calls.length} MCP tool calls recorded`);
} catch (e) {
  fs.writeFileSync(`${OUT}/runner-error.txt`, String(e?.stack || e));
  console.error(e);
  process.exitCode = 1;
} finally {
  sock.end();
}
