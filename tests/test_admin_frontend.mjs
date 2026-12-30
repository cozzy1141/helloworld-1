// 迭代 F：管理前端（public/admin.html + public/js/admin-*.js）的测试。
//
//   node tests/test_admin_frontend.mjs
//   ADMIN_BASE=http://127.0.0.1:8787 node tests/test_admin_frontend.mjs   # 额外检查静态资源可访问
//
// 前端没有构建步骤也没有浏览器测试框架，所以这里做三类不依赖浏览器的检查：
//   1. 语法：每个 admin-*.js 都能被 V8 编译（不执行）；
//   2. 纯逻辑：AdminLogic 的换算 / 校验 / 载荷构建，并与后端校验模块交叉验证
//      —— 前端判定为合法的值，后端 src/* 的校验函数也必须接受；
//   3. 接线：JS 里引用的元素 id、data-action / data-change / data-submit 在
//      admin.html 与各模块之间一一对应，HTML 引用的静态文件都存在。
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { isOpenAICompatibleChannelType, CHANNEL_TYPE_ANTHROPIC, CHANNEL_TYPE_GEMINI } from '../src/channel_types.js';
import { NATIVE_ADAPTERS } from '../src/channels/native_adapters.js';
import { REGISTRY as ADVANCEDCUSTOM_REGISTRY } from '../src/channel_registry_gap008.js';
import { normalizeKeyText } from '../src/channel_keys.js';
import { parseModelRateLimitOption, MODEL_RATE_LIMIT_OPTION_KEYS } from '../src/model_rate_limit.js';
import { parsePricingValue, PRICING_OPTION_KEYS } from '../src/model_pricing.js';
import { validateRatioMap, validateGroupGroupRatio } from '../src/groups.js';
import { AUTO_DISABLE_KEY_OPTION_KEYS, parseKeyAutoDisableOption } from '../src/key_auto_disable.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');
const read = (rel) => readFileSync(path.join(PUBLIC, rel), 'utf8');

const JS_FILES = [
  'js/admin-logic.js', 'js/admin-core.js', 'js/admin-channels.js',
  'js/admin-users.js', 'js/admin-redemptions.js', 'js/admin-options.js',
  // GAP-055: new admin surfaces (channel ops, model metadata, analytics).
  'js/admin-channel-ops.js', 'js/admin-models.js', 'js/admin-dashboard.js',
  // P0-2: subscription plans + user subscriptions admin surface.
  'js/admin-subscriptions-logic.js', 'js/admin-subscriptions.js',
  // P0-3: admin system settings (schema + pure logic + view).
  'js/admin-settings-schema.js', 'js/admin-settings-logic.js', 'js/admin-settings.js',
];
// GAP-055 also adds plain-frontend modules loaded by dashboard.html.
const DASHBOARD_JS_FILES = ['js/account.js', 'js/security.js', 'js/subscription.js'];
// dashboard.html uses a switch-based dispatcher in dashboard.js, which the
// Admin.actions registry check below cannot see; only include pages whose
// handlers are registered through Admin.actions / direct listeners.
const HTML_FILES = ['admin.html', 'pages/security.html', 'pages/settings.html', 'pages/subscription.html'];
const WIRING_HTML_FILES = [...HTML_FILES, 'dashboard.html'];

let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}

await import('../public/js/admin-logic.js');
const L = globalThis.AdminLogic;
const html = read('admin.html');
const allHtml = HTML_FILES.map((f) => read(f)).join('\n');
const wiringHtml = WIRING_HTML_FILES.map((f) => read(f)).join('\n');
const sources = Object.fromEntries([...JS_FILES, ...DASHBOARD_JS_FILES].map((f) => [f, read(f)]));
const allJs = Object.values(sources).join('\n');

// ---------- 1. 语法 ----------

for (const file of JS_FILES) {
  await t(`syntax: ${file} compiles`, () => { new vm.Script(sources[file], { filename: file }); });
}

// ---------- 2. 纯逻辑 ----------

await t('AdminLogic is exported', () => {
  assert.equal(typeof L, 'object');
  assert.equal(L.QUOTA_PER_USD, 500000);
});

await t('quota conversion round-trips integer quota units', () => {
  assert.equal(L.usdToQuota('1', 500000), 500000);
  assert.equal(L.usdToQuota('0.000002', 500000), 1);
  assert.equal(L.quotaToUsd(250000, 500000), 0.5);
  assert.ok(Number.isNaN(L.usdToQuota('', 500000)));
  assert.ok(Number.isNaN(L.usdToQuota('abc', 500000)));
  for (const q of [1, 7, 12345, 500000, 987654321]) {
    const usd = Number(L.quotaToUsd(q, 500000).toFixed(6));
    assert.equal(L.usdToQuota(usd, 500000), q, `quota ${q}`);
  }
});

await t('formatUsd keeps small non-zero balances visible', () => {
  assert.equal(L.formatUsd(500000, 500000), '$1.00');
  assert.equal(L.formatUsd(0, 500000), '$0.00');
  assert.equal(L.formatUsd(1000, 500000), '$0.0020');
  assert.equal(L.formatUsd(-250000, 500000), '-$0.50');
});

await t('datetime-local <-> unix seconds', () => {
  assert.equal(L.datetimeLocalToUnix(''), 0);
  assert.equal(L.datetimeLocalToUnix('not a date'), null);
  const ts = L.datetimeLocalToUnix('2030-01-02T03:04');
  assert.equal(L.unixToDatetimeLocal(ts), '2030-01-02T03:04');
  assert.equal(L.unixToDatetimeLocal(0), '');
});

await t('channel type support matches the backend routing matrix', () => {
  // 原生适配器：内置 1/14/24 + NATIVE_ADAPTERS + 58 AdvancedCustom。
  const nativeTypes = new Set([
    1, CHANNEL_TYPE_ANTHROPIC, CHANNEL_TYPE_GEMINI,
    ...Object.keys(NATIVE_ADAPTERS).map(Number),
    ...Object.keys(ADVANCEDCUSTOM_REGISTRY).map(Number),
  ]);
  for (const type of L.CHANNEL_TYPES) {
    const backendCompatible = isOpenAICompatibleChannelType(type.id);
    const isNative = nativeTypes.has(Number(type.id));
    if (type.support === 'native') assert.equal(isNative, true, `type ${type.id}`);
    if (type.support === 'compatible') {
      assert.equal(isNative, false, `type ${type.id} has a native adapter`);
      assert.equal(backendCompatible, true, `type ${type.id}`);
    }
    if (type.support === 'unsupported') {
      assert.equal(isNative, false, `type ${type.id} has a native adapter`);
      assert.equal(backendCompatible, false, `type ${type.id}`);
    }
  }
  // 前端 native 集合与后端一致（P1-5：不再漏标 3/4/15/18/23/33/34/37/39/41/46/49）。
  const feNative = L.CHANNEL_TYPES.filter((x) => x.support === 'native').map((x) => Number(x.id));
  assert.deepEqual(feNative.sort((a, b) => a - b), [...nativeTypes].sort((a, b) => a - b));
  assert.equal(L.channelTypeSupport(1), 'native');
  assert.equal(L.channelTypeSupport(CHANNEL_TYPE_ANTHROPIC), 'native');
  assert.equal(L.channelTypeSupport(CHANNEL_TYPE_GEMINI), 'native');
  for (const id of [3, 4, 15, 17, 18, 23, 33, 34, 37, 39, 41, 44, 46, 47, 49, 58]) {
    assert.equal(L.channelTypeSupport(id), 'native', `type ${id}`);
  }
  // 未登记的类型号后端按 OpenAI 兼容处理
  assert.equal(L.channelTypeSupport(999), 'compatible');
  assert.equal(isOpenAICompatibleChannelType(999), true);
  const ids = L.CHANNEL_TYPES.map((x) => x.id);
  assert.equal(new Set(ids).size, ids.length, 'duplicate channel type id');
});

await t('parseModels splits, trims and de-duplicates', () => {
  assert.deepEqual(L.parseModels(' gpt-4o, gpt-4o-mini\ngpt-4o ,, '), ['gpt-4o', 'gpt-4o-mini']);
  assert.deepEqual(L.parseModels(''), []);
});

await t('channel payload: create', () => {
  const r = L.buildChannelPayload({
    name: '  main ', type: '1', base_url: 'https://api.example.com/', key: 'sk-a\n\nsk-b ',
    models: 'a,b', group: '', weight: '', priority: '5', model_mapping: '{"a":"b"}', remark: '', status: false,
  }, { editing: false });
  assert.equal(r.ok, true);
  assert.deepEqual(r.value, {
    name: 'main', type: 1, base_url: 'https://api.example.com', key: 'sk-a\nsk-b',
    multi_key_mode: 'random', models: ['a', 'b'], group: 'default', weight: 0, priority: 5,
    model_mapping: '{"a":"b"}', remark: '', status: false,
  });
  assert.equal(r.keyCount, 2);
  // 前端规范化后的密钥文本，后端 normalizeKeyText 必须原样接受
  assert.equal(normalizeKeyText(r.value.key).key, r.value.key);
});

await t('channel payload: edit keeps the key and never sends status', () => {
  const r = L.buildChannelPayload({ name: 'x', type: '14', key: '   ' }, { editing: true });
  assert.equal(r.ok, true);
  assert.equal('key' in r.value, false);
  assert.equal('status' in r.value, false);
  const replaced = L.buildChannelPayload({ name: 'x', type: '14', key: 'sk-new' }, { editing: true });
  assert.equal(replaced.value.key, 'sk-new');
});

await t('channel payload: status is always a boolean', () => {
  // 后端是 `body.status ? 1 : 2`：数字 2 会被当成"启用"
  for (const status of [true, false, undefined]) {
    const r = L.buildChannelPayload({ name: 'x', type: '1', status }, { editing: false });
    assert.equal(typeof r.value.status, 'boolean');
  }
});

await t('channel payload: rejects invalid input', () => {
  const base = { name: 'x', type: '1' };
  const bad = (patch) => L.buildChannelPayload({ ...base, ...patch }, { editing: false });
  assert.equal(bad({ name: ' ' }).ok, false);
  assert.equal(bad({ type: '' }).ok, false);
  assert.equal(bad({ type: '1.5' }).ok, false);
  assert.equal(bad({ type: '1001' }).ok, false);
  assert.equal(bad({ base_url: 'api.example.com' }).ok, false);
  assert.equal(bad({ weight: '-1' }).ok, false);
  assert.equal(bad({ priority: 'abc' }).ok, false);
  assert.equal(bad({ model_mapping: '[1]' }).ok, false);
  assert.equal(bad({ model_mapping: '{"a":1}' }).ok, false);
  assert.equal(bad({ multi_key_mode: 'weighted' }).ok, false);
  assert.equal(bad({ key: Array.from({ length: 101 }, (_, i) => 'k' + i).join('\n') }).ok, false);
  assert.equal(bad({ key: 'a\u0001b' }).ok, false);
  const e = bad({ name: '' }).error;
  assert.ok(e.zh && e.en, 'errors are bilingual');
});

await t('user permission matrix mirrors canManageTargetRole', () => {
  const root = { id: 1, role: 100 };
  const admin = { id: 2, role: 10 };
  const user = { id: 3, role: 1, status: 1 };
  assert.equal(L.canManage(100, 100), true);
  assert.equal(L.canManage(10, 10), false);
  assert.equal(L.canManage(10, 1), true);

  const adminOnUser = L.userActions(admin, user);
  assert.deepEqual(adminOnUser, {
    edit: true, quota: true, enable: false, disable: true, promote: false, demote: false, remove: true,
  });
  // 普通管理员不能管理同级管理员
  const adminOnPeer = L.userActions(admin, { id: 4, role: 10, status: 1 });
  assert.equal(Object.values(adminOnPeer).some(Boolean), false);
  // root 可提升普通用户、降级管理员
  assert.equal(L.userActions(root, user).promote, true);
  assert.equal(L.userActions(root, { id: 4, role: 10, status: 1 }).demote, true);
  // 超级管理员不可被修改 / 禁用 / 删除 / 降级
  const rootOnRoot = L.userActions(root, { id: 5, role: 100, status: 1 });
  assert.equal(rootOnRoot.edit, false);
  assert.equal(rootOnRoot.disable, false);
  assert.equal(rootOnRoot.remove, false);
  assert.equal(rootOnRoot.demote, false);
  // 不能禁用自己
  assert.equal(L.userActions(root, { id: 1, role: 100, status: 1 }).disable, false);
  // 已禁用的用户只出现"启用"
  const disabled = L.userActions(admin, { id: 3, role: 1, status: 2 });
  assert.equal(disabled.enable, true);
  assert.equal(disabled.disable, false);
});

await t('user create validation', () => {
  const ok = L.validateUserCreate({ username: ' alice ', password: 'password1', role: '1', group: '', quota_usd: '2' }, 10, 500000);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.value, { username: 'alice', password: 'password1', role: 1, quota: 1000000, group: 'default', email: '' });
  assert.equal(L.validateUserCreate({ username: 'ab', password: 'password1' }, 100).ok, false);
  assert.equal(L.validateUserCreate({ username: 'alice', password: 'short' }, 100).ok, false);
  assert.equal(L.validateUserCreate({ username: 'alice', password: 'password1', role: '10' }, 10).ok, false);
  assert.equal(L.validateUserCreate({ username: 'alice', password: 'password1', role: '10' }, 100).ok, true);
  assert.equal(L.validateUserCreate({ username: 'alice', password: 'password1', role: '5' }, 100).ok, false);
  assert.equal(L.validateUserCreate({ username: 'alice', password: 'password1', quota_usd: '-1' }, 100).ok, false);
  assert.equal(L.validateUserCreate({ username: 'alice', password: 'password1', email: 'nope' }, 100).ok, false);
});

await t('user update sends only changed fields', () => {
  const original = { id: 7, username: 'alice', email: 'a@example.com', group: 'default' };
  const same = L.buildUserUpdatePayload(original, { username: 'alice', email: 'a@example.com', group: 'default' });
  assert.equal(same.ok, false);
  const changed = L.buildUserUpdatePayload(original, { username: 'alice', email: 'a@example.com', group: 'vip' });
  assert.deepEqual(changed.value, { id: 7, group: 'vip' });
  assert.deepEqual(changed.changed, ['group']);
  assert.equal(L.buildUserUpdatePayload(original, { username: 'x', email: '', group: 'vip' }).ok, false);
});

await t('quota adjustment modes', () => {
  assert.deepEqual(L.validateQuotaAdjust('add', '1', 500000, 500000), { ok: true, value: { mode: 'add', value: 500000 }, next: 1000000 });
  assert.equal(L.validateQuotaAdjust('subtract', '3', 500000, 500000).next, -1000000);
  assert.equal(L.validateQuotaAdjust('override', '0', 500000, 500000).next, 0);
  assert.equal(L.validateQuotaAdjust('add', '0', 0, 500000).ok, false);
  assert.equal(L.validateQuotaAdjust('add', '', 0, 500000).ok, false);
  assert.equal(L.validateQuotaAdjust('override', '-1', 0, 500000).ok, false);
  assert.equal(L.validateQuotaAdjust('multiply', '1', 0, 500000).ok, false);
});

await t('redemption status has four states', () => {
  const now = 1000;
  assert.equal(L.redemptionStatus({ status: 1, expired_time: 0 }, now), 'enabled');
  assert.equal(L.redemptionStatus({ status: 1, expired_time: 2000 }, now), 'enabled');
  assert.equal(L.redemptionStatus({ status: 1, expired_time: 999 }, now), 'expired');
  assert.equal(L.redemptionStatus({ status: 2, expired_time: 999 }, now), 'disabled');
  assert.equal(L.redemptionStatus({ status: 3, expired_time: 999 }, now), 'used');
});

await t('redemption validation', () => {
  const now = 1_900_000_000;
  const create = L.validateRedemption({ name: '活动码', quota_usd: '5', expired_at: '', count: '3' }, { now, perUsd: 500000 });
  assert.deepEqual(create.value, { name: '活动码', count: 3, quota: 2500000, expired_time: 0 });
  const edit = L.validateRedemption({ id: 9, name: 'x', quota_usd: '1', expired_at: '', count: '' }, { editing: true, now, perUsd: 500000 });
  assert.deepEqual(edit.value, { id: 9, name: 'x', quota: 500000, expired_time: 0 });
  const bad = (patch) => L.validateRedemption({ name: 'x', quota_usd: '1', expired_at: '', count: '1', ...patch }, { now, perUsd: 500000 });
  assert.equal(bad({ name: '' }).ok, false);
  assert.equal(bad({ name: 'x'.repeat(21) }).ok, false);
  assert.equal(bad({ name: '码'.repeat(20) }).ok, true);
  assert.equal(bad({ quota_usd: '0' }).ok, false);
  assert.equal(bad({ quota_usd: '' }).ok, false);
  assert.equal(bad({ count: '0' }).ok, false);
  assert.equal(bad({ count: '101' }).ok, false);
  assert.equal(bad({ count: '1.5' }).ok, false);
  assert.equal(bad({ expired_at: '2001-01-01T00:00' }).ok, false);
  assert.equal(bad({ expired_at: 'garbage' }).ok, false);
});

await t('pricing maps accepted by the frontend are accepted by the backend', () => {
  for (const key of L.PRICING_OPTION_KEYS) {
    const parsed = L.parsePricingMapText(key, '{"gpt-4o": 1.25, "gpt-4o-gizmo-*": "2", "free": 0}');
    assert.equal(parsed.ok, true, key);
    assert.deepEqual(parsed.value, { 'gpt-4o': 1.25, 'gpt-4o-gizmo-*': 2, free: 0 });
    assert.equal(parsePricingValue(key, JSON.stringify(parsed.value)).ok, true, key);
  }
  assert.deepEqual([...L.PRICING_OPTION_KEYS].sort(), [...PRICING_OPTION_KEYS].sort());
  assert.equal(L.parsePricingMapText('ModelRatio', '').ok, false);
  assert.equal(L.parsePricingMapText('ModelRatio', '[]').ok, false);
  assert.equal(L.parsePricingMapText('ModelRatio', '{"a": -1}').ok, false);
  assert.equal(L.parsePricingMapText('ModelRatio', '{"a": true}').ok, false);
  assert.equal(L.parsePricingMapText('ModelRatio', '{"a*b": 1}').ok, false);
  assert.equal(L.parsePricingMapText('ModelPrice', '{"a": 1000001}').ok, false);
  assert.equal(L.parsePricingMapText('Unknown', '{}').ok, false);
  assert.equal(L.parsePricingMapText('ModelRatio', '{}').count, 0);
});

await t('group ratio maps accepted by the frontend are accepted by the backend', () => {
  const ratio = L.parseGroupRatioText('{"default": 1, "vip": 0.8}');
  assert.equal(ratio.ok, true);
  assert.equal(validateRatioMap(ratio.value).ok, true);
  const special = L.parseGroupGroupRatioText('{"vip": {"default": 0.5}}');
  assert.equal(special.ok, true);
  assert.equal(validateGroupGroupRatio(special.value).ok, true);
  assert.equal(L.parseGroupRatioText('{"vip": -1}').ok, false);
  assert.equal(L.parseGroupGroupRatioText('{"vip": 1}').ok, false);
  assert.equal(L.parseGroupGroupRatioText('{}').ok, true);
});

await t('rate limit form values are accepted by the backend option parser', () => {
  const checked = L.validateRateLimitForm({
    enabled: true, duration: '5', count: '0', success: '1000', group: '{"default": [200, 100], "vip": [0, "1000"]}',
  });
  assert.equal(checked.ok, true);
  assert.deepEqual(Object.keys(checked.value).sort(), [...MODEL_RATE_LIMIT_OPTION_KEYS].sort());
  for (const key of MODEL_RATE_LIMIT_OPTION_KEYS) {
    const backend = parseModelRateLimitOption(key, checked.value[key]);
    assert.equal(backend.ok, true, `${key}: ${backend.error || ''}`);
  }
  assert.deepEqual(checked.value[L.RATE_LIMIT_KEYS.group], { default: [200, 100], vip: [0, 1000] });
  const bad = (patch) => L.validateRateLimitForm({ enabled: false, duration: '1', count: '0', success: '1', group: '', ...patch });
  assert.equal(bad({}).ok, true);
  assert.equal(bad({ duration: '0' }).ok, false);
  assert.equal(bad({ duration: '1441' }).ok, false);
  assert.equal(bad({ count: '1.5' }).ok, false);
  assert.equal(bad({ success: '-1' }).ok, false);
  assert.equal(bad({ group: '{"vip": [1]}' }).ok, false);
  assert.equal(bad({ group: '{"vip": [1, 0]}' }).ok, false);
});

await t('key auto-disable option name matches the backend', () => {
  assert.deepEqual([L.KEY_AUTO_DISABLE_OPTION], [...AUTO_DISABLE_KEY_OPTION_KEYS]);
  assert.equal(parseKeyAutoDisableOption(L.KEY_AUTO_DISABLE_OPTION, true).ok, true);
  assert.equal(parseKeyAutoDisableOption(L.KEY_AUTO_DISABLE_OPTION, false).ok, true);
});

await t('changedOptionKeys only reports real changes', () => {
  const original = L.optionRowsToMap([
    { key: 'ModelRequestRateLimitEnabled', value: 'false' },
    { key: 'ModelRequestRateLimitCount', value: '0' },
    { key: 'ModelRequestRateLimitGroup', value: '{"vip":[0,1000]}' },
  ]);
  assert.deepEqual(L.changedOptionKeys(original, {
    ModelRequestRateLimitEnabled: false,
    ModelRequestRateLimitCount: 0,
    ModelRequestRateLimitGroup: { vip: [0, 1000] },
  }), []);
  assert.deepEqual(L.changedOptionKeys(original, {
    ModelRequestRateLimitEnabled: true,
    ModelRequestRateLimitCount: 10,
    ModelRequestRateLimitGroup: { vip: [0, 1000] },
  }), ['ModelRequestRateLimitEnabled', 'ModelRequestRateLimitCount']);
  assert.equal(L.parseBoolOption('true'), true);
  assert.equal(L.parseBoolOption('false'), false);
  assert.equal(L.parseBoolOption(undefined), false);
});

// ---------- 3. 接线 ----------

await t('admin.html references only files that exist', () => {
  const refs = [...html.matchAll(/(?:src|href)="((?:js|styles)\/[^"]+)"/g)].map((m) => m[1]);
  assert.ok(refs.length >= 10, 'expected scripts and stylesheets');
  for (const ref of refs) assert.ok(existsSync(path.join(PUBLIC, ref)), `missing ${ref}`);
  for (const file of JS_FILES) assert.ok(refs.includes(file), `${file} is not loaded by admin.html`);
  // admin-logic / admin-core 必须先于各页面模块加载
  assert.ok(html.indexOf('js/admin-logic.js') < html.indexOf('js/admin-core.js'));
  assert.ok(html.indexOf('js/admin-core.js') < html.indexOf('js/admin-channels.js'));
  // 不能加载会直接操作 dashboard.html DOM 的脚本
  for (const forbidden of ['js/api.js', 'js/ui.js', 'js/app.js', 'js/router.js', 'js/dashboard.js']) {
    assert.equal(refs.includes(forbidden), false, `${forbidden} must not be loaded`);
  }
});

await t('element ids are unique and every id used in JS exists', () => {
  for (const file of HTML_FILES) {
    const pageIds = [...read(file).matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
    assert.equal(new Set(pageIds).size, pageIds.length, `duplicate id in ${file}`);
  }
  const ids = [...allHtml.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  const used = new Set([...allJs.matchAll(/(?:\$|getElementById)\('([A-Za-z0-9_-]+)'\)/g)].map((m) => m[1]));
  assert.ok(used.size > 50);
  // 运行时生成的输入框 / 模态框，以及跨页动态注入的页面容器。
  const dynamic = new Set([...L.PRICING_OPTION_KEYS.map((key) => 'option-' + key),
    'model-form-modal', 'model-form-title', 'mf-name', 'mf-desc', 'mf-icon', 'mf-tags',
    'mf-vendor', 'mf-endpoints', 'mf-rule', 'mf-status', 'mf-sync']);
  for (const id of used) {
    if (dynamic.has(id)) continue;
    assert.ok(ids.includes(id), `id "${id}" is used in JS but missing from admin.html`);
  }
});

await t('every data-action / data-change / data-submit has a handler', () => {
  for (const kind of ['action', 'change', 'submit']) {
    // 管理页用 Admin.actions，控制台页面用同风格的 PageActions（见 account.js / security.js）。
    const registryPattern = kind === 'action'
      ? `(?:Admin\\.actions|PageActions)\\['([a-z-]+)'\\]\\s*= `
      : `Admin\\.${kind}s\\['([a-z-]+)'\\]\\s*= `;
    const registered = new Set([...allJs.matchAll(new RegExp(registryPattern.trim(), 'g'))].map((m) => m[1]));
    const used = new Set([...(wiringHtml + allJs).matchAll(new RegExp(`data-${kind}="([a-z-]+)"`, 'g'))].map((m) => m[1]));
    // dashboard.js 用 switch/case 分派部分通用动作（close-token-modal / reset-password-form 等）。
    for (const m of read('js/dashboard.js').matchAll(/case '([a-z-]+)':/g)) {
      if (used.has(m[1])) registered.add(m[1]);
    }
    if (kind === 'action') {
      // 行内按钮通过 btn('action-name', ...) 生成；分页按钮是 prefix + '-prev' / '-next'
      for (const m of allJs.matchAll(/\bbtn\('([a-z-]+)'/g)) used.add(m[1]);
      for (const m of allJs.matchAll(/renderPager\([^;]*?,\s*'([a-z-]+)'\)/g)) {
        used.add(m[1] + '-prev');
        used.add(m[1] + '-next');
      }
    }
    assert.ok(used.size > 0, `no data-${kind} found`);
    for (const name of used) assert.ok(registered.has(name), `data-${kind}="${name}" has no handler`);
    for (const name of registered) assert.ok(used.has(name), `handler ${kind} "${name}" is never triggered`);
  }
});

await t('every view in the sidebar is registered and has a section', () => {
  const navs = [...html.matchAll(/data-nav="([a-z]+)"/g)].map((m) => m[1]);
  assert.deepEqual(navs, ['channels', 'users', 'redemptions', 'models', 'subscriptions', 'dashboard', 'options', 'settings']);
  for (const name of navs) {
    assert.ok(html.includes(`id="view-${name}"`), `missing section view-${name}`);
    assert.ok(allJs.includes(`Admin.views.${name} =`), `view ${name} is not registered`);
  }
});

await t('only existing admin API routes are called', () => {
  const called = new Set([...allJs.matchAll(/'(\/api\/[a-z_\/]+)/g)].map((m) => m[1].replace(/\/$/, '')));
  const known = new Set([
    '/api/user/self', '/api/user/logout', '/api/user', '/api/user/manage',
    '/api/channel', '/api/channel/test', '/api/channel/update_balance',
    '/api/channel/status/batch', '/api/channel/multi_key/manage',
    '/api/redemption', '/api/redemption/batch', '/api/redemption/invalid',
    '/api/option', '/api/option/model_pricing', '/api/option/rest_model_ratio',
    '/api/option/request_policy', '/api/option/passkey/domains',
    '/api/option/model_pricing/issues', '/api/option/model_pricing/preview',
    '/api/option/model_pricing/convert', '/api/group', '/api/group/ratio',
    '/api/audit', '/api/status',
    '/api/data', '/api/data/users', '/api/data/flow',
    '/api/models', '/api/models/missing', '/api/models/search',
    '/api/models/sync_upstream/preview', '/api/models/sync_upstream', '/api/models/delete',
    '/api/vendors', '/api/vendors/operations/preview', '/api/vendors/operations',
    '/api/prefill_group',
    '/api/pricing/sync/sources', '/api/pricing/sync/fetch', '/api/pricing/sync/apply',
    '/api/channel/ops', '/api/channel/default_base_urls', '/api/channel/tag',
    '/api/channel/tag/disabled', '/api/channel/tag/enabled', '/api/channel/batch/tag',
    '/api/channel/priority/order',
    '/api/channel/priority/reorder', '/api/channel/upstream_updates/detect_all',
    '/api/channel/fix',
    '/api/user/2fa', '/api/user/2fa/status', '/api/user/2fa/setup', '/api/user/2fa/enable',
    '/api/user/2fa/disable', '/api/user/2fa/backup_codes',
    '/api/user/access_tokens', '/api/user/access_tokens/catalog',
    // P0-1: 安全中心的登录会话与 Passkey（src/user_sessions.js + src/auth/passkey_http.js）
    '/api/user/sessions', '/api/user/sessions/revoke',
    '/api/user/passkey', '/api/user/passkey/register/begin', '/api/user/passkey/register/finish',
    '/api/user/passkey/verify/begin', '/api/user/passkey/verify/finish',
    // 用户端订阅页：src/billing/index.js handleSubscription 的路由
    '/api/subscription/plans', '/api/subscription/self', '/api/subscription/self/preference',
    '/api/subscription/balance/pay', '/api/subscription/epay/pay', '/api/subscription/stripe/pay',
    '/api/subscription/creem/pay', '/api/subscription/waffo-pancake/pay', '/api/subscription/orders',
    '/api/subscription/waffo', // 上一步的截断形式（路由正则不包含 '-'）
    '/api/subscription/invoices',
    // 用户端订阅页：可用支付方式来自 topup/info（同 dashboard 的充值面板）
    '/api/user/topup/info',
    // P0-2: src/billing/index.js handleSubscriptionAdmin 的路由前缀
    '/api/subscription/admin/plans', '/api/subscription/admin/users',
    '/api/subscription/admin/user_subscriptions',
  ]);
  for (const route of called) assert.ok(known.has(route), `unexpected API route ${route}`);
  const backend = readFileSync(path.join(ROOT, 'src/index.js'), 'utf8');
  for (const route of ['/api/channel/status/batch', '/api/channel/multi_key/manage', '/api/option/rest_model_ratio',
    '/api/option/model_pricing', '/api/option/request_policy', '/api/option/passkey/domains',
    '/api/group/ratio', '/api/audit/', '/api/redemption/']) {
    assert.ok(backend.includes(route), `backend no longer mentions ${route}`);
  }
});

await t('no inline event handlers or inline scripts (CSP-friendly)', () => {
  assert.equal(/\son[a-z]+="/.test(html), false, 'inline on*="" handler found');
  assert.equal(/<script(?![^>]*\ssrc=)[^>]*>/.test(html), false, 'inline <script> found');
});

// ---------- 可选：静态资源可访问 ----------

const base = process.env.ADMIN_BASE;
if (base) {
  for (const rel of ['admin.html', 'styles/admin.css', ...JS_FILES]) {
    await t(`live: GET /${rel} is 200`, async () => {
      const res = await fetch(`${base.replace(/\/$/, '')}/${rel}`);
      assert.equal(res.status, 200);
      const body = await res.text();
      assert.ok(body.length > 100);
    });
  }
  await t('live: admin API still rejects anonymous callers', async () => {
    for (const route of ['/api/channel/', '/api/redemption/', '/api/option/', '/api/audit/']) {
      const res = await fetch(`${base.replace(/\/$/, '')}${route}`);
      assert.ok(res.status === 401 || res.status === 403, `${route} -> ${res.status}`);
    }
  });
} else {
  console.log('  skip - live checks (set ADMIN_BASE=http://127.0.0.1:8787 to enable)');
}

console.log(`\n== RESULT: ${pass} passed, ${fail} failed ==`);
process.exit(fail ? 1 : 0);
