// P0-2：订阅前端（用户端 pages/subscription.html + js/subscription.js，
// 管理端 admin.html + js/admin-subscriptions{,-logic}.js）的测试。
//
//   node tests/test_subscription_frontend.mjs
//
// 前端没有构建步骤，也不引浏览器测试框架，所以这里做四类离线检查：
//   1. 语法：三个模块都能被 V8 编译；
//   2. 行为：在 vm 沙箱里跑用户端页面模块，用假 fetch 驱动
//      「加载计划/我的订阅 → 选支付方式 → 余额支付 / epay 跳转」全流程；
//   3. 纯逻辑：AdminSubscriptionLogic 的表单校验与后端
//      src/billing/subscription.js 的 normalizePlanInput 交叉验证
//      （前端接受的载荷后端必须接受，且规范化结果一致）；
//   4. 接线：页面 id / data-action / 路由 / 静态文件引用一一对应。
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { normalizePlanInput, planFromRow } from '../src/billing/subscription.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');
const read = (rel) => readFileSync(path.join(PUBLIC, rel), 'utf8');

let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}

// ---------- 假 DOM ----------

class FakeElement {
  constructor(attrs = {}) {
    this.attrs = { ...attrs };
    this.dataset = { ...(attrs.dataset || {}) };
    this.innerHTML = '';
    this.textContent = '';
    this.value = attrs.value === undefined ? '' : attrs.value;
    this.checked = !!attrs.checked;
    this.disabled = false;
    this.type = attrs.type || '';
    const classes = new Set(String(attrs.class || '').split(/\s+/).filter(Boolean));
    this.classList = {
      add: (...c) => c.forEach((x) => classes.add(x)),
      remove: (...c) => c.forEach((x) => classes.delete(x)),
      contains: (c) => classes.has(c),
      toggle: (c, on) => { if (on === undefined ? !classes.has(c) : on) classes.add(c); else classes.delete(c); },
    };
  }
  closest(selector) {
    if (selector === '[data-action]') return this.dataset.action ? this : null;
    return null;
  }
}

function makeDocument(ids) {
  const listeners = {};
  const elements = {};
  for (const id of ids) elements[id] = new FakeElement({ id });
  return {
    elements,
    readyState: 'complete',
    _listeners: listeners,
    getElementById(id) { return elements[id] || null; },
    querySelectorAll() { return []; },
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    createElement() { return new FakeElement(); },
  };
}

// 用户端沙箱：fetchWithAuth 按 URL 分发；记录 POST 请求与 window.open 目标。
function userSandbox(responses) {
  const calls = [];
  const toasts = [];
  const opened = [];
  const doc = makeDocument([
    'sub-mine', 'sub-plans', 'sub-plans-empty', 'sub-pay-modal', 'sub-pay-title',
    'sub-pay-summary', 'sub-pay-methods', 'sub-pay-hint', 'sub-pay-submit',
  ]);
  const context = {
    document: doc,
    Element: FakeElement,
    URLSearchParams,
    console,
    setTimeout,
    fetchWithAuth: async (url, options) => {
      const key = String(url);
      calls.push({ url: key, options: options || {} });
      const handler = responses[key];
      const body = handler ? (typeof handler === 'function' ? handler(calls) : handler) : { success: false, message: 'unexpected ' + key };
      return { status: 200, json: async () => body };
    },
    showToast: (message, type) => toasts.push({ message, type }),
    formatDate: (ts) => 'D' + ts,
    QUOTA_PER_DOLLAR: 500000,
    I18n: { t: (en, zh) => zh },
    loadUserSelf: () => { calls.push({ url: 'loadUserSelf', options: {} }); },
  };
  context.window = context;
  context.window.open = (url) => { opened.push(url); return { closed: false }; };
  context.window.location = { href: '' };
  vm.createContext(context);
  new vm.Script(read('js/subscription.js'), { filename: 'js/subscription.js' }).runInContext(context);
  const flush = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };
  const click = async (dataset) => {
    const handlers = doc._listeners.click || [];
    assert.ok(handlers.length, 'no click listener registered');
    const el = new FakeElement({ dataset });
    for (const fn of handlers) fn({ target: el });
    await flush();
    return el;
  };
  return { context, doc, calls, toasts, opened, flush, click };
}

const PLAN = {
  id: 1, title: 'Pro', subtitle: '专业版', price_amount: 10, currency: 'USD',
  duration_unit: 'month', duration_value: 1, custom_seconds: 0, enabled: true,
  sort_order: 0, allow_balance_pay: true, allow_wallet_overflow: null,
  stripe_price_id: '', creem_product_id: '', waffo_pancake_product_id: '',
  max_purchase_per_user: 0, upgrade_group: '', downgrade_group: '',
  total_amount: 5000000, quota_reset_period: 'monthly', quota_reset_custom_seconds: 0,
};

const SELF = {
  success: true,
  data: {
    billing_preference: 'wallet_first',
    subscriptions: [{ subscription: {
      id: 5, user_id: 7, plan_id: 1, amount_total: 5000000, amount_used: 1000000,
      start_time: 1767225600, end_time: 1769904000, status: 'active', source: 'balance',
      last_reset_time: 0, next_reset_time: 0,
    } }],
    all_subscriptions: [],
  },
};

function baseResponses(extra = {}) {
  return {
    '/api/subscription/plans': { success: true, data: [{ plan: PLAN }] },
    '/api/subscription/self': SELF,
    '/api/user/topup/info': {
      success: true,
      data: {
        payment_compliance_confirmed: true,
        pay_methods: [{ name: '支付宝', type: 'alipay' }, { name: 'Stripe', type: 'stripe' }],
        enable_stripe_topup: false,
      },
    },
    ...extra,
  };
}

// ================= 1. 语法 =================

for (const file of ['js/subscription.js', 'js/admin-subscriptions.js', 'js/admin-subscriptions-logic.js']) {
  await t(`syntax: ${file} compiles`, () => { new vm.Script(read(file), { filename: file }); });
}

// ================= 2. 用户端行为 =================

await t('user page renders plan cards and my subscriptions', async () => {
  const page = userSandbox(baseResponses());
  await page.context.window.loadSubscriptionPage();
  await page.flush();

  const mine = page.doc.elements['sub-mine'].innerHTML;
  assert.match(mine, /Pro/);
  assert.match(mine, /生效中/);
  assert.match(mine, /\$2\.00 \/ \$10\.00/);       // amount_used / amount_total
  assert.match(mine, /D1769904000/);               // end_time via formatDate
  assert.match(mine, /width:20%/);                 // usage bar 1M/5M

  const plans = page.doc.elements['sub-plans'].innerHTML;
  assert.match(plans, /data-action="sub-buy"/);
  assert.match(plans, /data-plan-id="1"/);
  assert.match(plans, /\$10\.00/);
  assert.match(plans, /每月/);
  assert.equal(page.doc.elements['sub-plans-empty'].classList.contains('is-hidden'), true);
});

await t('user page shows the empty state when no plan is available', async () => {
  const responses = baseResponses();
  responses['/api/subscription/plans'] = { success: true, data: [] };
  const page = userSandbox(responses);
  await page.context.window.loadSubscriptionPage();
  await page.flush();
  assert.equal(page.doc.elements['sub-plans'].innerHTML, '');
  assert.equal(page.doc.elements['sub-plans-empty'].classList.contains('is-hidden'), false);
});

await t('my subscriptions dedupe all_subscriptions and list active ones first', async () => {
  const responses = baseResponses();
  responses['/api/subscription/self'] = {
    success: true,
    data: {
      billing_preference: 'wallet_first',
      subscriptions: [SELF.data.subscriptions[0].subscription],
      all_subscriptions: [
        { subscription: { ...SELF.data.subscriptions[0].subscription } },
        { subscription: { id: 9, plan_id: 1, amount_total: 5000000, amount_used: 5000000,
          start_time: 1760000000, end_time: 1761000000, status: 'expired', source: 'balance' } },
      ],
    },
  };
  const page = userSandbox(responses);
  await page.context.window.loadSubscriptionPage();
  await page.flush();
  const mine = page.doc.elements['sub-mine'].innerHTML;
  assert.equal((mine.match(/生效中/g) || []).length, 1, 'the active subscription must not be duplicated');
  assert.equal((mine.match(/已过期/g) || []).length, 1);
  assert.ok(mine.indexOf('生效中') < mine.indexOf('已过期'), 'active subscriptions come first');
});

await t('plans hidden by the compliance gate explain why instead of "no plans"', async () => {
  const responses = baseResponses();
  responses['/api/subscription/plans'] = { success: true, data: [] };
  responses['/api/user/topup/info'] = {
    success: true,
    data: { payment_compliance_confirmed: false, pay_methods: [] },
  };
  const page = userSandbox(responses);
  await page.context.window.loadSubscriptionPage();
  await page.flush();
  assert.equal(page.doc.elements['sub-plans-empty'].textContent, '订阅购买尚未开放');
});

await t('pay modal offers wallet + configured epay methods only', async () => {
  const page = userSandbox(baseResponses());
  await page.context.window.loadSubscriptionPage();
  await page.flush();
  await page.click({ action: 'sub-buy', planId: '1' });

  assert.equal(page.doc.elements['sub-pay-modal'].classList.contains('is-hidden'), false);
  assert.match(page.doc.elements['sub-pay-summary'].innerHTML, /Pro/);
  const methods = page.doc.elements['sub-pay-methods'].innerHTML;
  assert.match(methods, /data-method="balance"/);
  assert.match(methods, /data-method="epay:alipay"/);
  assert.equal(methods.includes('epay:stripe'), false, 'stripe must not be offered as an epay method');
  assert.equal(methods.includes('data-method="stripe"'), false, 'plan has no stripe_price_id');
  assert.equal(page.doc.elements['sub-pay-submit'].disabled, false);
});

await t('balance payment posts plan_id and reloads subscriptions', async () => {
  let selfCalls = 0;
  const responses = baseResponses({
    '/api/subscription/balance/pay': { success: true, data: { subscription_id: 9 } },
  });
  const page = userSandbox(responses);
  const original = responses['/api/subscription/self'];
  responses['/api/subscription/self'] = () => { selfCalls++; return original; };

  await page.context.window.loadSubscriptionPage();
  await page.flush();
  await page.click({ action: 'sub-buy', planId: '1' });
  await page.click({ action: 'sub-pay-submit' });
  await page.flush();

  const post = page.calls.find((c) => c.url === '/api/subscription/balance/pay');
  assert.ok(post, 'balance pay was not requested');
  assert.equal(post.options.method, 'POST');
  assert.deepEqual(JSON.parse(post.options.body), { plan_id: 1 });
  assert.ok(selfCalls >= 2, 'subscriptions were not reloaded');
  assert.ok(page.toasts.some((x) => x.type === 'success'));
  assert.equal(page.doc.elements['sub-pay-modal'].classList.contains('is-hidden'), true);
});

await t('balance payment failure surfaces the backend message', async () => {
  const responses = baseResponses({
    '/api/subscription/balance/pay': { success: false, message: '余额不足' },
  });
  const page = userSandbox(responses);
  await page.context.window.loadSubscriptionPage();
  await page.flush();
  await page.click({ action: 'sub-buy', planId: '1' });
  await page.click({ action: 'sub-pay-submit' });
  await page.flush();
  const toast = page.toasts.find((x) => x.type === 'error');
  assert.ok(toast, 'no error toast');
  assert.equal(toast.message, '余额不足');
  assert.equal(page.doc.elements['sub-pay-modal'].classList.contains('is-hidden'), false);
});

await t('epay payment opens the redirect url built from url + params', async () => {
  const responses = baseResponses({
    '/api/subscription/epay/pay': {
      message: 'success',
      url: 'https://pay.example/submit.php',
      data: { pid: '1001', out_trade_no: 'SUBUSR1NO1', sign: 'abc' },
    },
  });
  const page = userSandbox(responses);
  await page.context.window.loadSubscriptionPage();
  await page.flush();
  await page.click({ action: 'sub-buy', planId: '1' });
  await page.click({ action: 'sub-pay-method', method: 'epay:alipay' });
  await page.click({ action: 'sub-pay-submit' });
  await page.flush();

  const post = page.calls.find((c) => c.url === '/api/subscription/epay/pay');
  assert.ok(post, 'epay pay was not requested');
  assert.deepEqual(JSON.parse(post.options.body), { plan_id: 1, payment_method: 'alipay' });
  assert.equal(page.opened.length, 1, 'payment page was not opened');
  const url = new URL(page.opened[0]);
  assert.equal(url.origin + url.pathname, 'https://pay.example/submit.php');
  assert.equal(url.searchParams.get('pid'), '1001');
  assert.equal(url.searchParams.get('out_trade_no'), 'SUBUSR1NO1');
});

await t('stripe payment falls back to data.pay_link', async () => {
  const stripePlan = { ...PLAN, stripe_price_id: 'price_123' };
  const responses = baseResponses({
    '/api/subscription/plans': { success: true, data: [{ plan: stripePlan }] },
    '/api/user/topup/info': {
      success: true,
      data: { payment_compliance_confirmed: true, pay_methods: [], enable_stripe_topup: true },
    },
    '/api/subscription/stripe/pay': { message: 'success', data: { pay_link: 'https://checkout.stripe.com/c/pay/abc' } },
  });
  const page = userSandbox(responses);
  await page.context.window.loadSubscriptionPage();
  await page.flush();
  await page.click({ action: 'sub-buy', planId: '1' });
  assert.match(page.doc.elements['sub-pay-methods'].innerHTML, /data-method="stripe"/);
  await page.click({ action: 'sub-pay-method', method: 'stripe' });
  await page.click({ action: 'sub-pay-submit' });
  await page.flush();
  assert.deepEqual(page.opened, ['https://checkout.stripe.com/c/pay/abc']);
});

await t('payment-compliance gate hides online methods but keeps wallet', async () => {
  const page = userSandbox(baseResponses({
    '/api/user/topup/info': {
      success: true,
      data: { payment_compliance_confirmed: false, pay_methods: [{ name: '支付宝', type: 'alipay' }] },
    },
  }));
  await page.context.window.loadSubscriptionPage();
  await page.flush();
  await page.click({ action: 'sub-buy', planId: '1' });
  const methods = page.doc.elements['sub-pay-methods'].innerHTML;
  assert.match(methods, /data-method="balance"/);
  assert.equal(methods.includes('epay:'), false);
});

await t('plan without any usable method disables submit and explains why', async () => {
  const page = userSandbox(baseResponses({
    '/api/subscription/plans': { success: true, data: [{ plan: { ...PLAN, allow_balance_pay: false } }] },
    '/api/user/topup/info': { success: true, data: { payment_compliance_confirmed: false, pay_methods: [] } },
  }));
  await page.context.window.loadSubscriptionPage();
  await page.flush();
  await page.click({ action: 'sub-buy', planId: '1' });
  assert.equal(page.doc.elements['sub-pay-methods'].innerHTML, '');
  assert.equal(page.doc.elements['sub-pay-submit'].disabled, true);
  assert.match(page.doc.elements['sub-pay-hint'].textContent, /支付方式/);
});

await t('refresh action clears cached subscriptions and refetches', async () => {
  const page = userSandbox(baseResponses());
  await page.context.window.loadSubscriptionPage();
  await page.flush();
  const before = page.calls.filter((c) => c.url === '/api/subscription/self').length;
  await page.click({ action: 'sub-refresh' });
  const after = page.calls.filter((c) => c.url === '/api/subscription/self').length;
  assert.ok(after > before, 'refresh did not refetch /self');
});

await t('failed /self renders the backend message instead of the cards', async () => {
  const responses = baseResponses();
  responses['/api/subscription/self'] = { success: false, message: '需要登录' };
  const page = userSandbox(responses);
  await page.context.window.loadSubscriptionPage();
  await page.flush();
  assert.match(page.doc.elements['sub-mine'].innerHTML, /需要登录/);
});

// ================= 3. 管理端纯逻辑 vs 后端 =================

await import('../public/js/admin-subscriptions-logic.js');
const Logic = globalThis.AdminSubscriptionLogic;

const KNOWN = { default: 1, vip: 1 };
// normalizePlanInput 输出的是入库表示（-1 继承默认 / 0 禁止 / 1 允许），
// planFromRow 再映射成 null/false/true；前端表单载荷直接用后者，比较前统一。
const canon = (plan) => {
  const out = { ...plan };
  for (const key of ['allow_balance_pay', 'allow_wallet_overflow']) {
    if (out[key] === -1) out[key] = null;
    else if (out[key] === 1) out[key] = true;
    else if (out[key] === 0) out[key] = false;
  }
  return out;
};
const form = (patch = {}) => ({
  title: 'Pro', subtitle: '', price_amount: '9.9', duration_unit: 'month', duration_value: '1',
  custom_seconds: '0', total_amount: '5000000', max_purchase_per_user: '0', sort_order: '0',
  allow_balance_pay: '', allow_wallet_overflow: '', quota_reset_period: 'never',
  quota_reset_custom_seconds: '0', upgrade_group: '', downgrade_group: '',
  stripe_price_id: '', creem_product_id: '', waffo_pancake_product_id: '', enabled: true,
  ...patch,
});

await t('AdminSubscriptionLogic is exported with backend enums', () => {
  assert.equal(typeof Logic, 'object');
  assert.deepEqual([...Logic.DURATION_UNITS], ['year', 'month', 'day', 'hour', 'custom']);
  assert.deepEqual([...Logic.RESET_PERIODS], ['never', 'daily', 'weekly', 'monthly', 'custom']);
});

await t('frontend payload is accepted by normalizePlanInput and normalises identically', () => {
  const cases = [
    form(),
    form({ duration_unit: 'custom', custom_seconds: '3600' }),
    form({ quota_reset_period: 'custom', quota_reset_custom_seconds: '86400' }),
    form({ allow_balance_pay: 'false', allow_wallet_overflow: 'true' }),
    form({ upgrade_group: 'vip', downgrade_group: 'default' }),
    form({ title: '  Spaced  ', subtitle: 'x'.repeat(300) }),
    form({ duration_unit: 'year', duration_value: '0' }),
    form({ price_amount: '0' }),
    form({ price_amount: '9999', enabled: false }),
    form({ duration_unit: 'bogus' }),
    form({ max_purchase_per_user: '3', sort_order: '-5' }),
    form({ stripe_price_id: ' price_1 ', creem_product_id: ' prod_1 ', waffo_pancake_product_id: ' pp_1 ' }),
  ];
  for (const values of cases) {
    const fe = Logic.validatePlanForm(values, { knownGroups: KNOWN });
    assert.equal(fe.ok, true, `frontend rejected ${JSON.stringify(values)}: ${fe.ok ? '' : fe.error.zh}`);
    const be = normalizePlanInput(fe.value.plan, { knownGroups: KNOWN });
    assert.deepEqual(canon(be), canon(fe.value.plan), `normalisation mismatch for ${JSON.stringify(values)}`);
  }
});

await t('frontend rejects what the backend rejects', () => {
  const bad = [
    form({ title: '   ' }),
    form({ price_amount: '-1' }),
    form({ price_amount: '10000' }),
    form({ price_amount: 'abc' }),
    form({ duration_unit: 'custom', custom_seconds: '0' }),
    form({ quota_reset_period: 'custom', quota_reset_custom_seconds: '0' }),
    form({ max_purchase_per_user: '-1' }),
    form({ total_amount: '-1' }),
    form({ upgrade_group: 'nope' }),
    form({ downgrade_group: 'nope' }),
  ];
  for (const values of bad) {
    assert.equal(Logic.validatePlanForm(values, { knownGroups: KNOWN }).ok, false,
      `frontend accepted ${JSON.stringify(values)}`);
    assert.throws(() => normalizePlanInput({ ...values, enabled: undefined }, { knownGroups: KNOWN }),
      `backend accepted ${JSON.stringify(values)}`);
  }
});

await t('optional bool: empty inherits the backend default, explicit values pass through', () => {
  assert.equal(Logic.validatePlanForm(form({ allow_balance_pay: '' })).value.plan.allow_balance_pay, null);
  assert.equal(Logic.validatePlanForm(form({ allow_balance_pay: 'true' })).value.plan.allow_balance_pay, true);
  assert.equal(Logic.validatePlanForm(form({ allow_balance_pay: 'false' })).value.plan.allow_balance_pay, false);
  // null（继承）在库里存 -1 → planFromRow 再读回 null，round-trip 不变。
  const inherited = planFromRow({ id: 1, title: 't', price_amount: 1, duration_unit: 'month', duration_value: 1, allow_balance_pay: -1, allow_wallet_overflow: 1, enabled: 1 });
  assert.equal(inherited.allow_balance_pay, null);
  assert.equal(Logic.planToForm(inherited).allow_balance_pay, '');
});

await t('planToForm round-trips a stored plan through the backend', () => {
  const rows = [
    { id: 3, title: 'Yearly', subtitle: 's', price_amount: 99, currency: 'USD', duration_unit: 'year', duration_value: 1,
      custom_seconds: 0, enabled: 1, sort_order: 2, allow_balance_pay: 1, allow_wallet_overflow: -1,
      stripe_price_id: '', creem_product_id: '', waffo_pancake_product_id: '',
      max_purchase_per_user: 2, upgrade_group: 'vip', downgrade_group: 'default', total_amount: 100000000,
      quota_reset_period: 'weekly', quota_reset_custom_seconds: 0, created_at: 1, updated_at: 2 },
    { id: 4, title: 'Custom', subtitle: '', price_amount: 0.5, currency: 'CNY', duration_unit: 'custom', duration_value: 0,
      custom_seconds: 7200, enabled: 0, sort_order: 0, allow_balance_pay: 0, allow_wallet_overflow: 0,
      stripe_price_id: 'price_x', creem_product_id: '', waffo_pancake_product_id: '',
      max_purchase_per_user: 0, upgrade_group: '', downgrade_group: '', total_amount: 0,
      quota_reset_period: 'custom', quota_reset_custom_seconds: 600, created_at: 3, updated_at: 4 },
  ];
  for (const row of rows) {
    const stored = planFromRow(row);
    const values = Logic.planToForm(stored);
    const fe = Logic.validatePlanForm(values, { knownGroups: KNOWN });
    assert.equal(fe.ok, true, `form from plan ${row.id} was rejected: ${fe.ok ? '' : fe.error.zh}`);
    const expected = normalizePlanInput(stored, { knownGroups: KNOWN });
    // currency 由后端固定为 USD，前端同样固定，因此 CNY 行会收敛到 USD。
    assert.deepEqual(canon(fe.value.plan), canon(expected), `plan ${row.id} round-trip mismatch`);
  }
});

await t('durationText matches the backend duration unit semantics', () => {
  assert.deepEqual(Logic.durationText({ duration_unit: 'month', duration_value: 3 }), { zh: '3 个月', en: '3 months' });
  assert.deepEqual(Logic.durationText({ duration_unit: 'year', duration_value: 1 }), { zh: '1 年', en: '1 year' });
  assert.deepEqual(Logic.durationText({ duration_unit: 'custom', custom_seconds: 90 }), { zh: '90 秒', en: '90s' });
  assert.deepEqual(Logic.durationText({ duration_unit: 'bogus' }), { zh: '--', en: '--' });
});

await t('validatePlanForm mirrors unknown-enum fallbacks', () => {
  const fe = Logic.validatePlanForm(form({ duration_unit: 'bogus', quota_reset_period: 'bogus', duration_value: '0' }));
  assert.equal(fe.value.plan.duration_unit, 'month');
  assert.equal(fe.value.plan.duration_value, 1);
  assert.equal(fe.value.plan.quota_reset_period, 'never');
});

// ================= 4. 接线 =================

const userPage = read('pages/subscription.html');
const userJs = read('js/subscription.js');
const adminJs = read('js/admin-subscriptions.js');
const adminLogic = read('js/admin-subscriptions-logic.js');
const adminHtml = read('admin.html');
const dashboardHtml = read('dashboard.html');
const router = read('js/router.js');
const ui = read('js/ui.js');
const adminCore = read('js/admin-core.js');
const billingIndex = readFileSync(path.join(ROOT, 'src/billing/index.js'), 'utf8');

await t('user page fragment uses the view-<tab> convention', () => {
  assert.match(userPage, /<section id="view-subscription" class="view-section">/);
  for (const id of ['sub-mine', 'sub-plans', 'sub-plans-empty', 'sub-pay-modal', 'sub-pay-summary', 'sub-pay-methods', 'sub-pay-submit', 'sub-pay-hint']) {
    assert.ok(userPage.includes(`id="${id}"`), `pages/subscription.html misses #${id}`);
  }
  assert.ok(userPage.includes('data-action="sub-refresh"'));
  assert.ok(userPage.includes('data-action="sub-pay-cancel"'));
  assert.ok(userPage.includes('data-action="sub-pay-submit"'));
  assert.equal(/\son[a-z]+="/.test(userPage), false, 'inline event handler found');
  assert.equal(/<script(?![^>]*\ssrc=)[^>]*>/.test(userPage), false, 'inline <script> found');
});

await t('page fragment keeps a single root element (ui.js keeps only the first child)', () => {
  // ui.js: mainContent.appendChild(tempDiv.firstElementChild) —— 第二个顶层节点会被丢弃，
  // 所以支付模态框必须留在 <section> 内部。
  const body = userPage.trim();
  assert.ok(body.startsWith('<section id="view-subscription"'), 'first root must be the view section');
  assert.ok(body.endsWith('</section>'), 'fragment must end with the view section');
  const topLevel = body.split('\n').filter((line) => /^</.test(line));
  assert.equal(topLevel.length, 2, 'fragment must not contain a second top-level element');
  assert.match(topLevel[0], /^<section id="view-subscription"/);
  assert.equal(topLevel[1], '</section>');
});

await t('every id used by the user module exists in its page fragment', () => {
  const ids = [...userPage.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  const used = [...userJs.matchAll(/\$\('([A-Za-z0-9_-]+)'\)/g)].map((m) => m[1]);
  assert.ok(used.length >= 8);
  for (const id of new Set(used)) assert.ok(ids.includes(id), `js/subscription.js uses #${id} but the fragment has no such id`);
});

await t('every user-side data-action has a PageActions handler and vice versa', () => {
  const registered = new Set([...userJs.matchAll(/PageActions\['([a-z-]+)'\]\s*=\s*function/g)].map((m) => m[1]));
  const used = new Set([...userPage.matchAll(/data-action="([a-z-]+)"/g),
    ...userJs.matchAll(/data-action="([a-z-]+)"/g)].map((m) => m[1]));
  assert.deepEqual([...registered].sort(), [...used].sort());
});

await t('subscription tab is wired into the router, sidebar and tab loader', () => {
  assert.match(router, /'subscription': 'subscription'/);
  assert.match(dashboardHtml, /data-nav="subscription"/);
  assert.ok(dashboardHtml.includes('<script src="js/subscription.js"></script>'));
  assert.ok(dashboardHtml.indexOf('js/ui.js') < dashboardHtml.indexOf('js/subscription.js'), 'ui.js must load first');
  assert.match(ui, /tabId === 'subscription' && typeof loadSubscriptionPage === 'function'/);
});

await t('user endpoints called by the module exist in src/billing/index.js', () => {
  const called = new Set([...userJs.matchAll(/'(\/api\/subscription\/[^']*)'/g)].map((m) => m[1]));
  assert.ok(called.size >= 6, 'unexpected number of subscription endpoints');
  // 逐个 endpoint 字面量匹配（/plans、/self、/balance/pay 等）。
  for (const route of ['/api/subscription/plans', '/api/subscription/self',
    '/api/subscription/self/preference', '/api/subscription/balance/pay']) {
    assert.ok(billingIndex.includes(`path === '${route}'`), `backend does not route ${route}`);
  }
  // 在线支付四个 provider 共用一个正则分派：/^\/api\/subscription\/(epay|stripe|creem|waffo-pancake)\/pay$/
  assert.ok(billingIndex.includes('(epay|stripe|creem|waffo-pancake)\\/pay$/'), 'sub pay dispatcher is gone');
  for (const provider of ['epay', 'stripe', 'creem', 'waffo-pancake']) {
    assert.ok(called.has(`/api/subscription/${provider}/pay`) || provider === 'waffo-pancake',
      `user module does not call ${provider}/pay`);
  }
});

await t('admin page is wired: script, nav, section, view registration, route list', () => {
  assert.ok(adminHtml.includes('<script src="js/admin-subscriptions-logic.js"></script>'));
  assert.ok(adminHtml.includes('<script src="js/admin-subscriptions.js"></script>'));
  assert.ok(adminHtml.indexOf('js/admin-core.js') < adminHtml.indexOf('js/admin-subscriptions.js'));
  assert.ok(adminHtml.includes('data-nav="subscriptions"'));
  assert.ok(adminHtml.includes('id="view-subscriptions"'));
  assert.match(adminCore, /const ROUTES = \[[^\]]*'subscriptions'/);
  assert.match(adminJs, /Admin\.views\.subscriptions = \{/);
});

await t('every admin data-action / data-change / data-submit has a handler', () => {
  for (const kind of ['action', 'change', 'submit']) {
    const registered = new Set([...adminJs.matchAll(new RegExp(`Admin\\.${kind}s\\['([a-z-]+)'\\]\\s*=`, 'g'))].map((m) => m[1]));
    const used = new Set([...(adminHtml + adminJs).matchAll(new RegExp(`data-${kind}="([a-z-]+)"`, 'g'))].map((m) => m[1]));
    for (const name of registered) assert.ok(used.has(name), `handler ${kind} "${name}" is never triggered`);
  }
  // 反向：页面上引用的订阅动作都必须有处理器。
  const wired = new Set([...(adminHtml + adminJs).matchAll(/data-(action|change|submit)="(sub[a-z-]*)"/g)].map((m) => m[2]));
  const registered = new Set([...adminJs.matchAll(/Admin\.(?:actions|changes|submits)\['([a-z-]+)'\]/g)].map((m) => m[1]));
  for (const name of wired) assert.ok(registered.has(name), `data-* "${name}" has no handler`);
});

await t('every id used by the admin module exists in admin.html', () => {
  const ids = [...adminHtml.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  const used = [...adminJs.matchAll(/\$\('([A-Za-z0-9_-]+)'\)/g)].map((m) => m[1]);
  const readParts = [...adminJs.matchAll(/val\('([A-Za-z0-9_-]+)'\)/g)].map((m) => m[1]);
  const checkedParts = [...adminJs.matchAll(/checked\('([A-Za-z0-9_-]+)'\)/g)].map((m) => m[1]);
  assert.ok(used.length >= 10);
  for (const id of new Set([...used, ...readParts, ...checkedParts])) {
    assert.ok(ids.includes(id), `js/admin-subscriptions.js uses #${id} but admin.html has no such id`);
  }
});

await t('admin endpoints called by the module exist in src/billing/index.js', () => {
  for (const route of ['/api/subscription/admin/plans', '/api/subscription/admin/users',
    '/api/subscription/admin/user_subscriptions']) {
    assert.ok(billingIndex.includes(`'/api/subscription/admin'`) || billingIndex.includes(route),
      `backend does not route ${route}`);
  }
  // 与后端的匹配正则对齐：/plans/<id>、/plans/<id>/subscriptions/reset、
  // /users/<id>/subscriptions(/reset)、/user_subscriptions/<id>(/invalidate)。
  assert.ok(billingIndex.includes("rest === '/plans'"));
  assert.ok(billingIndex.includes('subscriptions\\/reset$/'), 'plan/user reset route is gone');
  assert.ok(billingIndex.includes('invalidate$/'), 'invalidate route is gone');
  assert.ok(billingIndex.includes("const del = rest.match(/^\\/user_subscriptions\\/(\\d+)$/)"));
  const adminCalls = [...adminJs.matchAll(/'(\/api\/subscription\/admin\/[^']*)'/g)].map((m) => m[1].replace(/\/$/, ''));
  for (const call of new Set(adminCalls)) {
    const known = ['/api/subscription/admin/plans', '/api/subscription/admin/users',
      '/api/subscription/admin/user_subscriptions', '/api/subscription/admin/users/'];
    assert.ok(known.includes(call), `unexpected admin route ${call}`);
  }
});

await t('admin page references only files that exist', () => {
  const refs = [...adminHtml.matchAll(/(?:src|href)="((?:js|styles)\/[^"]+)"/g)].map((m) => m[1]);
  for (const ref of refs) assert.ok(existsSync(path.join(PUBLIC, ref)), `missing ${ref}`);
});

await t('no subscription page loads a forbidden dashboard-only script', () => {
  assert.equal(adminHtml.includes('js/ui.js'), false);
  assert.equal(adminHtml.includes('js/subscription.js'), false);
  assert.equal(userPage.includes('<script'), false);
});

console.log(`\n== RESULT: ${pass} passed, ${fail} failed ==`);
process.exit(fail ? 1 : 0);
