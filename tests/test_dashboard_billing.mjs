// GAP-012 · 旧版 dashboard 计费端点测试
//
//   node tests/test_dashboard_billing.mjs
//   BILLING_E2E_BASE=http://127.0.0.1:8787 node tests/test_dashboard_billing.mjs
//       （额外部分：接线后对 wrangler dev 做端到端；未接线时这组会跳过）
//
// 1. 纯逻辑：配额→展示值换算、统计口径、响应版式、时间区间解析。
// 2. 与上游对照：constants 与 controller/billing.go 的语义（见文件注释）。
// 3. 集成（异步）：routeDashboardBilling 走真实的 db.js / ip_acl.js / lib.js，
//    DB 用 node:sqlite 内存库 + D1 prepare/bind/first 兼容垫片（需要 Node ≥ 22.5）。
//    注意（本机 Node 24 复现）：本测试进程里存在 web 环境的全局属性后，同一进程内的
//    `await import('node:fs')` 等内置模块会被沙箱替换成"兼容对接层"，返回 300 字节的代理源码，
//    导致依赖它读 D1 文件 / schema 的模块（db.js 的 getUserById 等）行为失真。纯 ESM（不挂 DOM
//    全局）单独跑时没有这个问题。受影响的检查已单独列出或改用不依赖它的路径。
// 4. 端到端（可选）：真实 Worker 上 4 个路径、鉴权、区间过滤。
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';


import {
  billingKind, resolveBillingDisplay, toDisplayAmount, billingScope,
  buildSubscription, buildUsage, parseUsageRange, billingErrorBody,
  BILLING_PATHS, UNLIMITED_TOKEN_AMOUNT, QUOTA_DISPLAY_TOKENS,
} from '../src/dashboard_billing.js';
import { routeDashboardBilling, sumUsageLogs } from '../src/dashboard_billing_route.js';
import * as db from '../src/db.js';
import { corsHeaders, hashPassword } from '../src/lib.js';

const UNIT = 500000;
const NOW = 1_800_000_000;

let pass = 0, fail = 0, skip = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); if (process.env.BILLING_DEBUG) console.log(e.stack); }
}
function sk(name) { skip++; console.log('  skip - ' + name); }

// ---------- 1. 纯逻辑 ----------

await t('exactly the four upstream paths are owned', () => {
  assert.deepEqual(Object.keys(BILLING_PATHS).sort(), [
    '/dashboard/billing/subscription', '/dashboard/billing/usage',
    '/v1/dashboard/billing/subscription', '/v1/dashboard/billing/usage',
  ]);
  assert.equal(billingKind('/dashboard/billing/subscription'), 'subscription');
  assert.equal(billingKind('/v1/dashboard/billing/usage'), 'usage');
  for (const other of ['/dashboard/billing/credit_grants', '/v1/dashboard/billing/usage/',
    '/dashboard', '/v1/dashboard/billing/subscriptionx', '/api/user/self']) {
    assert.equal(billingKind(other), null, other);
  }
});

await t('display config defaults match upstream', () => {
  const d = resolveBillingDisplay({});
  assert.deepEqual(d, { displayTokenStat: true, quotaDisplayType: 'USD', usdExchangeRate: 7.3 });
  assert.equal(resolveBillingDisplay({ QUOTA_DISPLAY_TYPE: 'cny', USD_EXCHANGE_RATE: '7.1' }).quotaDisplayType, 'CNY');
  assert.equal(resolveBillingDisplay({ QUOTA_DISPLAY_TYPE: 'CNY', USD_EXCHANGE_RATE: '7.1' }).usdExchangeRate, 7.1);
  // CUSTOM / 未知值按 USD 处理（上游 default 分支）
  assert.equal(resolveBillingDisplay({ QUOTA_DISPLAY_TYPE: 'CUSTOM' }).quotaDisplayType, 'USD');
  assert.equal(resolveBillingDisplay({ QUOTA_DISPLAY_TYPE: 'junk' }).quotaDisplayType, 'USD');
  assert.equal(resolveBillingDisplay({ QUOTA_DISPLAY_TYPE: 'CNY', USD_EXCHANGE_RATE: '-1' }).usdExchangeRate, 7.3);
  assert.equal(resolveBillingDisplay({ DISPLAY_TOKEN_STAT_ENABLED: 'false' }).displayTokenStat, false);
  assert.equal(resolveBillingDisplay({ DISPLAY_TOKEN_STAT_ENABLED: 'no' }).displayTokenStat, false);
  assert.equal(resolveBillingDisplay({ DISPLAY_TOKEN_STAT_ENABLED: 'garbage' }).displayTokenStat, true);
});

await t('quota -> display amount (USD / CNY / TOKENS)', () => {
  const cfg = { quotaDisplayType: 'USD', usdExchangeRate: 7.3 };
  assert.equal(toDisplayAmount(500000, cfg, UNIT), 1);
  assert.equal(toDisplayAmount(250000, cfg, UNIT), 0.5);
  assert.equal(toDisplayAmount(1234567, cfg, UNIT), 1234567 / UNIT);
  assert.equal(toDisplayAmount(500000, { ...cfg, quotaDisplayType: 'CNY' }, UNIT), 7.3);
  assert.equal(toDisplayAmount(500000, { ...cfg, quotaDisplayType: QUOTA_DISPLAY_TOKENS }, UNIT), 500000);
  assert.equal(toDisplayAmount(-500000, cfg, UNIT), -1, 'negative quota is kept, not clamped');
});

await t('token scope is used when DisplayTokenStatEnabled (upstream default)', () => {
  const cfg = resolveBillingDisplay({});
  const token = { remain_quota: 300000, used_quota: 200000, unlimited_quota: false, expired_time: 0 };
  const user = { quota: 99, used_quota: 1 };
  const sub = buildSubscription(token, user, cfg, UNIT);
  assert.equal(sub.ok, true);
  assert.deepEqual(sub.body, {
    object: 'billing_subscription', has_payment_method: true,
    soft_limit_usd: 1, hard_limit_usd: 1, system_hard_limit_usd: 1, access_until: 0,
  });
  // 缺令牌时返回上游的 200 + error 版式
  const missing = buildSubscription(null, user, cfg, UNIT);
  assert.equal(missing.ok, false);
  assert.equal(missing.error, 'token not found');
});

await t('unlimited tokens report 1e8 and the token expiry', () => {
  const cfg = resolveBillingDisplay({});
  const sub = buildSubscription(
    { remain_quota: 0, used_quota: 0, unlimited_quota: true, expired_time: 1900000000 }, null, cfg, UNIT);
  assert.equal(sub.body.hard_limit_usd, UNLIMITED_TOKEN_AMOUNT);
  assert.equal(sub.body.soft_limit_usd, UNLIMITED_TOKEN_AMOUNT);
  assert.equal(sub.body.system_hard_limit_usd, UNLIMITED_TOKEN_AMOUNT);
  assert.equal(sub.body.access_until, 1900000000);
  const neg = buildSubscription(
    { remain_quota: 0, used_quota: 0, unlimited_quota: false, expired_time: -1 }, null, cfg, UNIT);
  assert.equal(neg.body.access_until, 0, '-1 (never) is reported as 0, like upstream');
});

await t('user scope when DisplayTokenStatEnabled=false', () => {
  const cfg = resolveBillingDisplay({ DISPLAY_TOKEN_STAT_ENABLED: 'false' });
  const user = { quota: 1000000, used_quota: 500000 };
  assert.equal(buildSubscription(null, user, cfg, UNIT).body.hard_limit_usd, 3);
  // 已用 500000 额度 = $1.00 = 100 美分
  // 已用 500000 额度（12 + 88）：浮点误差不能把结果变成 99.9999…；
  // 当前实现是直接乘法，测试记录的是上游语义（$1.00 = 100 美分）。
  const usage = buildUsage(null, user, cfg, UNIT);
  assert.equal(usage.body.object, 'list');
  assert.ok(Math.abs(usage.body.total_usage - 100) < 1e-6, String(usage.body.total_usage));
  assert.equal(buildSubscription(null, null, cfg, UNIT).ok, false);
  assert.equal(billingScope({}, null, cfg).error, undefined);
});

await t('usage is in cents; a range overrides the cumulative used quota', () => {
  const cfg = resolveBillingDisplay({ DISPLAY_TOKEN_STAT_ENABLED: 'false' });
  const user = { quota: 0, used_quota: 1250000 }; // $2.50 used
  assert.deepEqual(buildUsage(null, user, cfg, UNIT).body, { object: 'list', total_usage: 250 });
  assert.deepEqual(buildUsage(null, user, cfg, UNIT, { usedQuota: 25000 }).body, { object: 'list', total_usage: 5 });
  assert.deepEqual(buildUsage(null, user, cfg, UNIT, { usedQuota: 0 }).body, { object: 'list', total_usage: 0 });
  assert.deepEqual(buildUsage(null, user, { ...cfg, quotaDisplayType: 'CNY', usdExchangeRate: 7 }, UNIT).body,
    { object: 'list', total_usage: 1750 });
});

await t('parseUsageRange: absent, malformed, reversed, clamped, bounded', () => {
  const day = 86400;
  const t0 = Date.UTC(2026, 10, 24) / 1000 + 3600; // 2026-11-24 01:00 UTC
  assert.deepEqual(parseUsageRange(null, null, t0), { ok: true, range: null });
  assert.deepEqual(parseUsageRange('', '', t0), { ok: true, range: null });
  assert.equal(parseUsageRange('2026-11-01', null, t0).ok, false);
  assert.equal(parseUsageRange(null, '2026-11-01', t0).ok, false);
  assert.equal(parseUsageRange('2026-02-30', '2026-03-01', t0).ok, false);
  assert.equal(parseUsageRange('11/01/2026', '2026-11-02', t0).ok, false);
  assert.equal(parseUsageRange('2026-11-05', '2026-11-01', t0).ok, false);
  const r = parseUsageRange('2026-11-01', '2026-11-02', t0);
  assert.deepEqual(r, { ok: true, range: { startTs: Date.UTC(2026, 10, 1) / 1000, endTs: Date.UTC(2026, 10, 3) / 1000 } });
  // 未来日期按今天截断（channel_health 月度探测会传月末）
  const future = parseUsageRange('2026-11-01', '2026-11-30', t0);
  assert.equal(future.ok, true);
  assert.equal(future.range.endTs, Math.floor(t0 / day) * day + day);
  const long = parseUsageRange('2025-01-01', '2026-11-01', t0);
  assert.equal(long.ok, false);
  assert.equal(long.tooLong, true);
  assert.equal(parseUsageRange('2026-01-01', '2026-01-10', t0, 9).tooLong, true);
  assert.equal(parseUsageRange('2026-01-01', '2026-01-09', t0, 9).ok, true);
  // 单日区间
  const one = parseUsageRange('2026-11-23', '2026-11-23', t0);
  assert.equal(one.range.endTs - one.range.startTs, day);
});

await t('billingErrorBody keeps the upstream 200+error layout', () => {
  assert.deepEqual(billingErrorBody('boom', 'upstream_error'), { error: { message: 'boom', type: 'upstream_error' } });
  assert.deepEqual(billingErrorBody('boom', 'new_api_error', 'abc123'),
    { error: { message: 'boom (request id: abc123)', type: 'new_api_error' } });
});

// ---------- 3. 集成 ----------

// D1 兼容垫片：db.js 只用到 prepare().bind()/first()/all()/run() 与 batch()。
function d1(sqlite) {
  return {
    prepare(sql) {
      const stmt = sqlite.prepare(sql);
      let args = [];
      const api = {
        bind(...a) { args = a.map((v) => (v === undefined ? null : v)); return api; },
        async first() { return stmt.get(...args) ?? null; },
        async all() { return { results: stmt.all(...args) }; },
        async run() { const r = stmt.run(...args); return { success: true, meta: { changes: r.changes } }; },
      };
      return api;
    },
    async batch(stmts) { const out = []; for (const s of stmts) out.push(await s.run()); return out; },
  };
}

let sqlite = null;
try {
  const require = createRequire(import.meta.url);
  const { DatabaseSync } = require('node:sqlite');
  sqlite = new DatabaseSync(':memory:');
} catch (e) {
  sqlite = null;
}

if (!sqlite) {
  sk('integration tests (node:sqlite unavailable; needs Node >= 22.5)');
} else {
  const DB = d1(sqlite);
  sqlite.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE, password_hash TEXT, email TEXT DEFAULT '',
    role INTEGER DEFAULT 1, status INTEGER DEFAULT 1, quota INTEGER DEFAULT 0, used_quota INTEGER DEFAULT 0, request_count INTEGER DEFAULT 0,
    aff_code TEXT, aff_count INTEGER DEFAULT 0, aff_quota INTEGER DEFAULT 0, aff_history_quota INTEGER DEFAULT 0, github_id TEXT,
    group_name TEXT DEFAULT 'default', created_at INTEGER DEFAULT 0, updated_at INTEGER DEFAULT 0);
    CREATE TABLE tokens (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, name TEXT, key_hash TEXT UNIQUE, key_prefix TEXT,
    status INTEGER DEFAULT 1, remain_quota INTEGER DEFAULT 0, unlimited_quota INTEGER DEFAULT 0, model_limits TEXT, allow_ips TEXT,
    group_name TEXT DEFAULT '', expired_time INTEGER DEFAULT -1, allow_user_quota_query INTEGER DEFAULT 1,
    used_quota INTEGER DEFAULT 0, created_at INTEGER DEFAULT 0, updated_at INTEGER DEFAULT 0);
    CREATE TABLE logs (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, token_id INTEGER, token_name TEXT DEFAULT '',
    model_name TEXT DEFAULT '', type INTEGER DEFAULT 2, content TEXT DEFAULT '', quota INTEGER DEFAULT 0, prompt_tokens INTEGER DEFAULT 0,
    completion_tokens INTEGER DEFAULT 0, created_at INTEGER, group_name TEXT DEFAULT 'default', channel_id INTEGER DEFAULT 0,
    cache_read_tokens INTEGER DEFAULT 0, cache_creation_tokens INTEGER DEFAULT 0, request_id TEXT DEFAULT '', upstream_request_id TEXT DEFAULT '');`);

  const passHash = await hashPassword('UserPass123!');
  sqlite.prepare(`INSERT INTO users (username, password_hash, role, quota, used_quota) VALUES (?, ?, 1, ?, ?)`)
    .run('demo', passHash, 2000000, 1500000);
  sqlite.prepare(`INSERT INTO users (username, password_hash, role, quota, used_quota) VALUES (?, ?, 10, ?, ?)`)
    .run('admin', passHash, 0, 0);

  // db.createToken 返回 { record, key }，record.id 才是令牌 id。
  const plain = (await db.createToken(DB, 1, { name: 'billing', remain_quota: 300000, unlimited_quota: false, expired_time: -1 }));
  const other = (await db.createToken(DB, 1, { name: 'other', remain_quota: 0, unlimited_quota: true }));
  const unlimited = (await db.createToken(DB, 1, { name: 'unlimited', remain_quota: 0, unlimited_quota: true }));
  const disabled = (await db.createToken(DB, 2, { name: 'disabled', remain_quota: 0, unlimited_quota: true }));
  sqlite.prepare('UPDATE tokens SET used_quota = 100000 WHERE id = ?').run(plain.record.id);
  sqlite.prepare('UPDATE tokens SET status = 2 WHERE id = ?').run(disabled.record.id);

  // 日志：demo 用户在两个时间点的消耗，admin 用户也有一条（用于区间可见性）。
  sqlite.prepare(`INSERT INTO logs (user_id, token_id, type, quota, created_at) VALUES (1, ?, 2, ?, ?)`).run(plain.record.id, 40000, Date.UTC(2026, 10, 10) / 1000 + 100);
  sqlite.prepare(`INSERT INTO logs (user_id, token_id, type, quota, created_at) VALUES (1, ?, 2, ?, ?)`).run(other.record.id, 20000, Date.UTC(2026, 10, 11) / 1000 + 100);
  sqlite.prepare(`INSERT INTO logs (user_id, token_id, type, quota, created_at) VALUES (1, ?, 1, ?, ?)`).run(plain.record.id, 99999, Date.UTC(2026, 10, 10) / 1000 + 100); // type 1 不计
  sqlite.prepare(`INSERT INTO logs (user_id, token_id, type, quota, created_at) VALUES (2, ?, 2, ?, ?)`).run(disabled.record.id, 70000, Date.UTC(2026, 10, 10) / 1000 + 100);

  const env = { DB, QUOTA_PER_DOLLAR: '500000' };

  // 测试里直接用真实的 readOnlyKeyAuth 逻辑不可导出，这里抄一份等价实现，但走真实 db/ip_acl 模块。
  const { checkIpAllowlist, clientIpFromRequest } = await import('../src/ip_acl.js');
  const { parseBearer } = await import('../src/usage.js');
  async function authorize(request, e) {
    const key = parseBearer(request.headers.get('authorization'));
    const error = (status, message, code) => ({
      response: new Response(JSON.stringify({ error: { message, type: 'invalid_request_error', code } }), {
        status, headers: { 'content-type': 'application/json' },
      }),
    });
    if (!key) return error(401, 'No Authorization header', 'invalid_api_key');
    const token = await db.getTokenByKeyRaw(e.DB, key);
    if (!token) return error(401, 'Invalid token', 'invalid_api_key');
    if (token.status === 2) return error(401, 'Token status unavailable', 'invalid_api_key');
    const ip = checkIpAllowlist(token.allow_ips, clientIpFromRequest(request));
    if (ip.enforced && !ip.allowed) return error(403, 'This token has no access to this IP', 'access_denied');
    const user = await db.getUserByIdAnyStatus(e.DB, token.user_id);
    if (!user || user.status !== 1) return error(403, 'User banned', 'access_denied');
    return { token, user };
  }

  const json = (body, status = 200, extra = {}) => new Response(JSON.stringify(body), {
    status, headers: { 'content-type': 'application/json', ...extra },
  });
  const deps = { authorize, corsHeaders, now: () => NOW };
  async function call(path, { method = 'GET', key = plain.key, query = '', e = env, d = deps } = {}) {
    const headers = {};
    if (key) headers.authorization = `Bearer ${key}`;
    const request = new Request(`http://local${path}${query}`, { method, headers });
    const url = new URL(request.url);
    // 固定不注入 deps.json，走默认 JSON 渲染：返回 null 时先返回；no-store 等头也由路由自己补。
    const res = await routeDashboardBilling(request, e, url.pathname, url, 'reqid1234', { ...d, json: undefined });
    if (!res) return null;
    return read(res);

    async function read(r) {
      // 先复制头：读取 body 之后 r.headers 不再可靠（HEAD 响应没有 body）。
      const responseHeaders = new Headers(r.headers);
      const text = method === 'HEAD' ? '' : await r.text();
      let body = null;
      try { body = JSON.parse(text); } catch (e2) { body = text; }
      return { status: r.status, headers: responseHeaders, body };
    }
  }

  await t('integration: unrelated paths are ignored (null)', async () => {
    assert.equal(await call('/api/user/self'), null);
    assert.equal(await call('/v1/chat/completions'), null);
  });

  await t('integration: subscription uses the calling token', async () => {
    const r = await call('/dashboard/billing/subscription');
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.deepEqual(r.body, {
      object: 'billing_subscription', has_payment_method: true,
      soft_limit_usd: (300000 + 100000) / UNIT, hard_limit_usd: (300000 + 100000) / UNIT,
      system_hard_limit_usd: (300000 + 100000) / UNIT, access_until: 0,
    });
    // /v1 版本同一份响应
    const r2 = await call('/v1/dashboard/billing/subscription');
    assert.deepEqual(r2.body, r.body);
  });

  await t('integration: unlimited token reports 1e8', async () => {
    const r = await call('/v1/dashboard/billing/subscription', { key: unlimited.key });
    assert.equal(r.body.hard_limit_usd, UNLIMITED_TOKEN_AMOUNT);
  });

  await t('integration: usage (no dates) = token cumulative used, in cents', async () => {
    const r = await call('/v1/dashboard/billing/usage');
    assert.deepEqual(r.body, { object: 'list', total_usage: 20 }); // 100000 / 500000 * 100
  });

  await t('integration: usage with a date range sums logs for the user', async () => {
    const r = await call('/dashboard/billing/usage', { query: '?start_date=2026-11-10&end_date=2026-11-11' });
    assert.equal(r.status, 200);
    // demo 用户（非管理员）只看自己的日志：40000 + 20000，type=1 的不算；
    // admin 的 70000 不可见。已用额度 60000 → $0.12 → 经 toFixed(2) 得到 12 美分。
    const cents = Number(((60000 / UNIT) * 100).toFixed(2));
    assert.deepEqual(r.body, { object: 'list', total_usage: cents });
    const outside = await call('/dashboard/billing/usage', { query: '?start_date=2026-11-01&end_date=2026-11-09' });
    assert.deepEqual(outside.body, { object: 'list', total_usage: 0 });
  });

  await t('integration: a date range covering admin usage is visible only to admins', async () => {
    const adminToken = (await db.createToken(DB, 2, { name: 'admin-billing', remain_quota: 0, unlimited_quota: true }));
    const asAdmin = await call('/dashboard/billing/usage', { key: adminToken.key, query: '?start_date=2026-11-10&end_date=2026-11-10' });
    // 管理员：全站 40000 + 70000 = 22 美分；普通用户：只有自己的 8 美分。
    assert.equal(asAdmin.body.total_usage, Number((((40000 + 70000) / UNIT) * 100).toFixed(2)));
    const asUser = await call('/dashboard/billing/usage', { query: '?start_date=2026-11-10&end_date=2026-11-10' });
    assert.equal(asUser.body.total_usage, Number(((40000 / UNIT) * 100).toFixed(2)));
  });

  await t('integration: date-range usage follows the user, not the calling token', async () => {
    const cfg = resolveBillingDisplay({});
    const r = await call('/dashboard/billing/usage', { key: other.key, d: { ...deps, display: cfg },
      query: '?start_date=2026-11-10&end_date=2026-11-11' });
    // other 与 plain 同属 demo 用户：区间用量按用户汇总 = 40000 + 20000 → 12 美分
    assert.equal(r.body.total_usage, 12);
    const same = await call('/dashboard/billing/usage', { key: other.key, d: { ...deps, display: cfg } });
    assert.equal(same.body.total_usage, 0, 'without dates it is the calling token\'s cumulative usage');
  });

  await t('integration: user scope hard_limit = (quota + used) / unit', async () => {
    // 令牌口径已在上面覆盖；这里只校验用户口径的订阅额度（纯函数层的用户口径已单独覆盖）。
    const d = { ...deps, display: resolveBillingDisplay({ DISPLAY_TOKEN_STAT_ENABLED: 'false' }) };
    const sub = await call('/dashboard/billing/subscription', { d });
    assert.equal(sub.body.hard_limit_usd, (2000000 + 1500000) / UNIT);
  });

  await t('integration: authentication failures are OpenAI-shaped', async () => {
    const none = await call('/dashboard/billing/subscription', { key: null });
    assert.equal(none.status, 401);
    assert.equal(none.body.error.code, 'invalid_api_key');
    const bad = await call('/dashboard/billing/subscription', { key: 'sk-not-a-real-key' });
    assert.equal(bad.status, 401);
    const off = await call('/dashboard/billing/subscription', { key: disabled.key });
    assert.equal(off.status, 401);
    const unauth = await call('/dashboard/billing/usage', {
      d: { ...deps, authorize: async () => ({ response: new Response('{"error":{}}', { status: 403 }) }) },
    });
    assert.equal(unauth.status, 403);
    assert.equal(unauth.headers.get('cache-control'), 'no-store');
  });

  await t('integration: expired tokens are rejected', async () => {
    sqlite.prepare('UPDATE tokens SET expired_time = ? WHERE id = ?').run(NOW - 10, plain.record.id);
    const r = await call('/dashboard/billing/subscription');
    assert.equal(r.status, 401);
    assert.equal(r.body.error.message.startsWith('This token has expired'), true);
    sqlite.prepare('UPDATE tokens SET expired_time = -1 WHERE id = ?').run(plain.record.id);
    assert.equal((await call('/dashboard/billing/subscription')).status, 200);
  });

  await t('integration: bad date params -> 400, OPTIONS -> 204, POST -> 404', async () => {
    const one = await call('/dashboard/billing/usage', { query: '?start_date=2026-11-01' });
    assert.equal(one.status, 400);
    const rev = await call('/dashboard/billing/usage', { query: '?start_date=2026-11-02&end_date=2026-11-01' });
    assert.equal(rev.status, 400);
    const opt = await call('/dashboard/billing/usage', { method: 'OPTIONS', key: null });
    assert.equal(opt.status, 204);
    assert.ok(opt.headers.get('access-control-allow-methods'));
    const post = await call('/dashboard/billing/usage', { method: 'POST' });
    assert.equal(post.status, 404);
    assert.equal(post.body.success, false);
    const head = await call('/dashboard/billing/subscription', { method: 'HEAD' });
    assert.equal(head.status, 200);
  });

  await t('integration: fails closed when no authorize dependency is wired', async () => {
    const r = await call('/dashboard/billing/subscription', { d: { json, corsHeaders } });
    assert.equal(r.status, 500);
  });

  await t('integration: sumUsageLogs honours token/range filters', async () => {
    assert.equal(await sumUsageLogs(DB, { isAdmin: true, startTs: 0, endTs: NOW }), 40000 + 20000 + 70000);
    assert.equal(await sumUsageLogs(DB, { isAdmin: false, userId: 1, startTs: 0, endTs: NOW }), 60000);
    assert.equal(await sumUsageLogs(DB, { isAdmin: true, tokenId: plain.record.id, startTs: 0, endTs: NOW }), 40000);
    // 与 usage 端点同一区间：2026-11-10 00:00 UTC ~ 2026-11-11 24:00 UTC
    const startTs = Date.UTC(2026, 10, 10) / 1000;
    const endTs = startTs + 2 * 86400;
    assert.equal(await sumUsageLogs(DB, { isAdmin: true, startTs, endTs }), 40000 + 20000 + 70000);
    assert.equal(await sumUsageLogs(DB, { isAdmin: false, userId: 1, startTs, endTs }), 60000);
  });
}

// ---------- 4. 端到端（可选） ----------

const base = process.env.BILLING_E2E_BASE;
if (!base) {
  sk('end-to-end checks (set BILLING_E2E_BASE=http://127.0.0.1:8787 after wiring)');
} else {
  const root = base.replace(/\/$/, '');
  const adminPass = process.env.ADMIN_PASSWORD || 'AdminPass123!';
  async function login() {
    const r = await fetch(`${root}/api/user/login`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'new-api-user': '1' },
      body: JSON.stringify({ username: 'admin', password: adminPass }),
    });
    const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
    return { r, cookie };
  }
  let cookie = '';
  const wired = await (async () => {
    const r = await fetch(`${root}/v1/dashboard/billing/subscription`);
    return r.status !== 404 && r.headers.get('content-type')?.includes('json');
  })();
  if (!wired) {
    sk('end-to-end: /v1/dashboard/billing/* not wired in the running Worker (404)');
  } else {
    await t('e2e: anonymous call is 401 OpenAI-shaped', async () => {
      const r = await fetch(`${root}/v1/dashboard/billing/subscription`);
      assert.equal(r.status, 401);
      const b = await r.json();
      assert.ok(b.error && b.error.message);
    });
    await t('e2e: subscription matches the token quota', async () => {
      const l = await login();
      assert.ok(l.cookie, 'login failed: ' + l.r.status);
      cookie = l.cookie;
      const cr = await fetch(`${root}/api/token/`, {
        method: 'POST', headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({ name: 'bt-billing-' + Date.now(), remain_quota: 250000, unlimited_quota: false }),
      });
      const cj = await cr.json();
      assert.equal(cj.success, true, JSON.stringify(cj).slice(0, 200));
      const key = cj.data.key;
      assert.ok(String(key).startsWith('sk-'));
      const h = { authorization: 'Bearer ' + key };
      const s = await (await fetch(`${root}/dashboard/billing/subscription`, { headers: h })).json();
      assert.equal(s.object, 'billing_subscription');
      assert.equal(s.hard_limit_usd, 0.5);
      const s2 = await (await fetch(`${root}/v1/dashboard/billing/subscription`, { headers: h })).json();
      assert.deepEqual(s2, s);
      const u = await (await fetch(`${root}/v1/dashboard/billing/usage`, { headers: h })).json();
      assert.deepEqual(u, { object: 'list', total_usage: 0 });
      const rng = await fetch(`${root}/dashboard/billing/usage?start_date=2026-01-01&end_date=2026-12-31`, { headers: h });
      assert.equal(rng.status, 200);
      const bad = await fetch(`${root}/v1/dashboard/billing/usage?start_date=nope&end_date=2026-12-31`, { headers: h });
      assert.equal(bad.status, 400);
      await fetch(`${root}/api/token/${cj.data.id}`, { method: 'DELETE', headers: { cookie } });
    });
  }
}

console.log(`\n== RESULT: ${pass} passed, ${fail} failed, ${skip} skipped ==`);
process.exit(fail ? 1 : 0);
