#!/usr/bin/env node
// 用户端 + 管理端订阅接口的联调冒烟（手动/可选，不进 test:unit）。
//
// 需要一台带 schema 与种子用户的本地 Worker（默认 :8799，避免占用共享 :8787）：
//   ./node_modules/.bin/wrangler d1 execute newapi-db --local --file=schema.sql -y
//   python3 scripts/seed.py --local --admin-password 'AdminPass123!'
//   ./node_modules/.bin/wrangler dev --local --port 8799 --var ENVIRONMENT:local
//   BASE=http://127.0.0.1:8799 node tests/test_subscription_frontend_live.mjs
//
// 覆盖面：本仓库前端真实生成的载荷（AdminSubscriptionLogic.validatePlanForm）
// 能被后端 normalizePlanInput 接受，且用户端 /api/subscription/self、余额购买、
// 管理端计划增改/启停/重置/失效/删除、epay 计划支付返回业务错误。
// Worker 不可达时打印 SKIP 并以 0 退出，方便随手执行。

// 用户/管理端订阅接口联调冒烟：用前端生成的载荷打真实 Worker（:8799 本地 dev）。
const BASE = process.env.BASE || 'http://127.0.0.1:8799';
await import(new URL('../public/js/admin-subscriptions-logic.js', import.meta.url).href);
const Logic = globalThis.AdminSubscriptionLogic;
// ---- Worker 可达性 ----
try {
  const probe = await fetch(BASE + '/api/status', { signal: AbortSignal.timeout(3000) });
  if (!probe.ok) throw new Error('status ' + probe.status);
} catch (e) {
  console.log(`SKIP 本地 Worker 不可达（${BASE}）：${e.message}`);
  process.exit(0);
}


function newJar() {
  const jar = new Map();
  return {
    header: () => [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; '),
    store(res) {
      const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
      for (const c of raw) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar.set(kv.slice(0, i), kv.slice(i + 1)); }
    },
  };
}
let ip = 0;
async function call(who, method, path, body) {
  ip += 1;
  const headers = { Accept: 'application/json', 'X-Forwarded-For': `10.77.${ip}.9` };
  const cookie = who.jar.header();
  if (cookie) headers.Cookie = cookie;
  if (who.id) headers['New-Api-User'] = String(who.id);
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  who.jar.store(res);
  let json = null; try { json = await res.json(); } catch { json = null; }
  return { status: res.status, json };
}
const out = [];
const check = (name, ok, detail) => { out.push(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ' :: ' + JSON.stringify(detail).slice(0, 300)}`); return ok; };

const admin = { jar: newJar(), id: 0 };
const demo = { jar: newJar(), id: 0 };

let r = await call(admin, 'POST', '/api/user/login', { username: 'admin', password: 'AdminPass123!' });
check('admin login', r.json?.success === true, r.json);
admin.id = r.json?.data?.id;

r = await call(admin, 'POST', '/api/option/payment_compliance', { confirmed: true });
check('admin confirms compliance', r.json?.success === true, r.json);

// 前端计划表单 → 后端载荷
const fe = Logic.validatePlanForm({
  title: '冒烟月卡', subtitle: 'smoke', price_amount: '9.9', duration_unit: 'month', duration_value: '1',
  custom_seconds: '0', total_amount: '5000000', max_purchase_per_user: '0', sort_order: '0',
  allow_balance_pay: '', allow_wallet_overflow: '', quota_reset_period: 'monthly',
  quota_reset_custom_seconds: '0', upgrade_group: '', downgrade_group: '',
  stripe_price_id: '', creem_product_id: '', waffo_pancake_product_id: '', enabled: true,
}, { knownGroups: { default: 1, vip: 1 } });
check('frontend payload valid', fe.ok === true, fe);
const body = { plan: fe.value.plan };

r = await call(admin, 'POST', '/api/subscription/admin/plans', body);
const plan = r.json?.data;
check('POST admin/plans', r.json?.success === true && plan?.id > 0, r.json);

r = await call(admin, 'GET', '/api/subscription/admin/plans');
check('GET admin/plans lists it', (r.json?.data || []).some((x) => x.plan.id === plan.id && x.plan.title === '冒烟月卡'), r.json?.data?.length);

r = await call(admin, 'PUT', `/api/subscription/admin/plans/${plan.id}`, { plan: { ...fe.value.plan, title: '冒烟月卡 v2' } });
check('PUT admin/plans/:id', r.json?.data?.title === '冒烟月卡 v2', r.json);

r = await call(demo, 'POST', '/api/user/login', { username: 'demo', password: 'DemoPass123' });
// demo 登录前 plans 是匿名；登录后再取
demo.id = r.json?.data?.id;
check('demo login', r.json?.success === true, r.json);

r = await call(admin, 'PATCH', `/api/subscription/admin/plans/${plan.id}`, { enabled: false });
check('PATCH enabled:false', r.json?.success === true, r.json);

r = await call(demo, 'GET', '/api/subscription/plans');
check('disabled plan hidden', !((r.json?.data || []).some((x) => (x.plan || x).id === plan.id)), r.json?.data);

r = await call(admin, 'PATCH', `/api/subscription/admin/plans/${plan.id}`, { enabled: true });
check('PATCH enabled:true', r.json?.success === true, r.json);
r = await call(demo, 'GET', '/api/subscription/plans');
const listed = (r.json?.data || []).find((x) => (x.plan || x).id === plan.id);
check('enabled plan listed for user', !!listed, r.json?.data);
check('plan payload carries the fields the UI renders', !!listed && listed.plan.price_amount === 9.9 && listed.plan.duration_unit === 'month' && listed.plan.total_amount === 5000000, listed?.plan);

r = await call(demo, 'GET', '/api/user/topup/info');
check('GET topup/info', r.json?.success === true && r.json?.data?.payment_compliance_confirmed === true, r.json?.data);

r = await call(demo, 'POST', '/api/subscription/balance/pay', { plan_id: plan.id });
check('POST balance/pay', r.json?.success === true && r.json?.data?.subscription_id > 0, r.json);

r = await call(demo, 'GET', '/api/subscription/self');
const subs = (r.json?.data?.subscriptions || []).map((x) => x.subscription || x);
check('GET self returns active subscription', subs.some((s) => s.plan_id === plan.id && s.status === 'active' && s.source === 'balance'), r.json?.data);

r = await call(demo, 'PUT', '/api/subscription/self/preference', { billing_preference: 'subscription_first' });
check('PUT self/preference', r.json?.success === true, r.json);
r = await call(demo, 'GET', '/api/subscription/self');
check('preference persisted', r.json?.data?.billing_preference === 'subscription_first', r.json?.data?.billing_preference);

r = await call(admin, 'GET', `/api/subscription/admin/users/${demo.id}/subscriptions`);
const adminSubs = (r.json?.data || []).map((x) => x.subscription || x);
check('admin GET users/:id/subscriptions', adminSubs.some((s) => s.plan_id === plan.id), r.json?.data);

r = await call(admin, 'POST', `/api/subscription/admin/users/${demo.id}/subscriptions/reset`, { plan_id: plan.id });
check('admin reset user plan', r.json?.success === true && r.json?.data?.reset_count >= 1, r.json);

r = await call(admin, 'POST', `/api/subscription/admin/plans/${plan.id}/subscriptions/reset`, {});
check('admin reset plan', r.json?.success === true && r.json?.data?.reset_count >= 1, r.json);

const subId = adminSubs.find((s) => s.plan_id === plan.id)?.id;
r = await call(admin, 'POST', `/api/subscription/admin/user_subscriptions/${subId}/invalidate`, {});
check('admin invalidate', r.json?.success === true, r.json);

r = await call(demo, 'GET', '/api/subscription/self');
const afterInvalidate = (r.json?.data?.subscriptions || []).map((x) => x.subscription || x);
check('invalidated sub leaves the active list', !afterInvalidate.some((s) => s.id === subId), r.json?.data);

r = await call(admin, 'DELETE', `/api/subscription/admin/user_subscriptions/${subId}`);
check('admin delete', r.json?.success === true, r.json);

r = await call(demo, 'POST', '/api/subscription/epay/pay', { plan_id: plan.id, payment_method: 'alipay' });
check('epay/pay answers with a business message (no invented flow)', r.json && typeof r.json.message === 'string' && r.json.message.length > 0, r.json);

console.log(out.join('\n'));
const failed = out.filter((l) => l.startsWith('FAIL')).length;
console.log(`\n== smoke: ${out.length - failed} passed, ${failed} failed ==`);
process.exit(failed ? 1 : 0);
