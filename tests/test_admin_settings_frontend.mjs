// P0-3 验收 — 管理端「系统设置」前端（public/js/admin-settings*.js）。
//
//   node tests/test_admin_settings_frontend.mjs
//
// 四类检查，全部不依赖浏览器：
//   1. 语法：三个前端文件都能被 V8 编译；
//   2. 声明：字段键必须同时满足「在 src/option_registry.js 的 OPTION_KEYS 里」
//      和「在 src/**/*.js 里被真正读取」——后者防止暴露只存在于注册表、
//      改了也不生效的假开关；
//   3. 契约：前端 coerce() 产出的值必须被后端 validateOptionWrite /
//      validateRequestPolicyPatch 接受，回归用例必须被双方同时拒绝；
//   4. 往返：在进程内用真实 Worker（src/index.js + node:sqlite D1 垫片）登录
//      管理员，读取 → 构建保存请求 → 写入 → 再读取，断言值与"无剩余改动"。
//
// 口径说明：往返走真实 Worker 路由与真实 D1 垫片，只有浏览器 DOM 渲染不在
// 其中（前端无浏览器测试框架）；DOM 接线由 tests/test_admin_frontend.mjs 与
// 本文件的 HTML 接线断言覆盖。
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import worker from '../src/index.js';
import * as db from '../src/db.js';
import { hashPassword } from '../src/lib.js';
import { applyAuthSchema } from '../src/auth/schema.js';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import { OPTION_KEYS, isKnownOptionKey, isPrivateOptionKey, validateOptionWrite, OPTION_DEFAULTS } from '../src/option_registry.js';
import { validateRequestPolicyPatch, REQUEST_POLICY_OPTION_KEYS } from '../src/option_request_policy.js';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = join(here, '..');
const PUBLIC = join(ROOT, 'public');
const read = (rel) => readFileSync(join(PUBLIC, rel), 'utf8');

const FILES = ['js/admin-settings-schema.js', 'js/admin-settings-logic.js', 'js/admin-settings.js'];
const sources = Object.fromEntries(FILES.map((f) => [f, read(f)]));
const html = read('admin.html');

let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + (e && e.message ? e.message : e)); }
}

// ---------- 0. 加载前端模块（经典脚本语义：挂到 globalThis） ----------
await import('../public/js/admin-logic.js');
await import('../public/js/admin-settings-schema.js');
await import('../public/js/admin-settings-logic.js');
const AdminLogic = globalThis.AdminLogic;
const Schema = globalThis.AdminSettingsSchema;
const Settings = globalThis.AdminSettingsLogic;
const SECTIONS = Schema.SECTIONS;
const FIELDS = Schema.FIELDS;

// ---------- 1. 语法 ----------
for (const file of FILES) {
  await t(`syntax: ${file} compiles`, () => { new vm.Script(sources[file], { filename: file }); });
}

// ---------- 2. 声明 ----------

await t('schema exposes the three modules', () => {
  assert.equal(typeof Schema, 'object');
  assert.equal(typeof Settings, 'object');
  assert.ok(Array.isArray(SECTIONS) && SECTIONS.length >= 6, 'expected the settings partitions');
  assert.ok(FIELDS.length >= 60, `only ${FIELDS.length} fields`);
});

await t('section and field ids are unique and bilingual', () => {
  const ids = new Set();
  const keys = new Set();
  for (const section of SECTIONS) {
    assert.ok(/^[a-z]+$/.test(section.id), `bad section id ${section.id}`);
    assert.equal(ids.has(section.id), false, `duplicate section ${section.id}`);
    ids.add(section.id);
    assert.ok(section.zh && section.en, `section ${section.id} needs zh/en titles`);
    for (const field of section.fields) {
      assert.equal(keys.has(field.key), false, `duplicate key ${field.key}`);
      keys.add(field.key);
      assert.ok(field.zh && field.en, `${field.key} needs zh/en labels`);
      assert.ok(['bool', 'int', 'num', 'text', 'secret', 'textarea', 'json', 'jsonArray', 'select'].includes(field.type),
        `${field.key} has unknown type ${field.type}`);
      if (field.type === 'select') {
        assert.ok(Array.isArray(field.options) && field.options.length, `${field.key} select needs options`);
        for (const opt of field.options) assert.equal(typeof opt[0], 'string', `${field.key} option value`);
      }
    }
  }
});

await t('every field key is a known backend option key', () => {
  for (const field of FIELDS) {
    assert.ok(isKnownOptionKey(field.key), `${field.key} is not in src/option_registry.js OPTION_KEYS`);
    assert.ok(OPTION_KEYS.includes(field.key));
  }
});

await t('every exposed key is actually read by the runtime (no dead switches)', () => {
  // 注册表有 265 个键，但只有一部分被 src/**/*.js 读取；界面只暴露后者。
  const files = [];
  (function walk(dir) {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else if (name.endsWith('.js') && name !== 'option_registry.js') files.push(p);
    }
  })(join(ROOT, 'src'));
  // 注释里的同名引用不算"被读取"，先剥掉行注释与块注释再扫描。
  const stripComments = (src) => src
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/^\s*\/\/.*$/gm, ' ');
  const corpus = files.map((f) => stripComments(readFileSync(f, 'utf8'))).join('\n');
  const used = (key) => {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // 前后不能接标识符字符，避免 Price 命中 StripePriceId 这类子串。
    return new RegExp('(^|[^A-Za-z0-9_])' + escaped + '([^A-Za-z0-9_]|$)', 'm').test(corpus);
  };
  const dead = FIELDS.filter((f) => !used(f.key)).map((f) => f.key);
  assert.deepEqual(dead, [], `settings UI exposes registry-only keys: ${dead.join(', ')}`);
});

await t('request-policy section declares only request-policy keys', () => {
  const policy = Schema.section('policy');
  assert.ok(policy);
  assert.equal(policy.save, 'request_policy');
  for (const key of policy.keys) {
    assert.ok(REQUEST_POLICY_OPTION_KEYS.includes(key) || key.indexOf('.') > 0,
      `${key} is not a request-policy option`);
  }
});

// ---------- 3. 契约（前端 coerce ↔ 后端校验） ----------

const SAMPLES = {
  bool: true,
  int: '7',
  num: '1.5',
  text: 'sample value',
  secret: 'sk-sample-secret',
  textarea: 'line1\nline2',
  json: '{"a":1}',
  jsonArray: '[{"name":"x"}]',
  select: null,
};

// 请求策略里的非标量键有结构校验（状态码区间、亲和规则、枚举），用真实样例。
const POLICY_SAMPLES = {
  RetryTimes: '3',
  AutomaticRetryStatusCodes: '429,500-503',
  AutomaticDisableStatusCodes: '401,403',
  AutomaticDisableKeywords: 'insufficient_quota',
  AutomaticDisableChannelEnabled: true,
  AutomaticEnableChannelEnabled: true,
  ChannelDisableThreshold: '10',
  'monitor_setting.auto_test_channel_enabled': true,
  'monitor_setting.auto_test_channel_minutes': '30',
  'monitor_setting.channel_test_mode': 'scheduled_all',
  'monitor_setting.channel_test_concurrency': '4',
  'channel_affinity_setting.enabled': true,
  'channel_affinity_setting.session_mode': 'prefer',
  'channel_affinity_setting.switch_on_success': true,
  'channel_affinity_setting.keep_on_channel_disabled': false,
  'channel_affinity_setting.max_entries': '1000',
  'channel_affinity_setting.default_ttl_seconds': '600',
  'channel_affinity_setting.rules': '[{"rule_name":"cli","source":"response_header","header_name":"session_id"}]',
};

function sampleFor(field) {
  if (Object.prototype.hasOwnProperty.call(POLICY_SAMPLES, field.key)) return POLICY_SAMPLES[field.key];
  if (field.type === 'select') {
    // 选第一个非空值（空串也是合法取值，但用具体值更能证明枚举有效）
    const opt = field.options.map((o) => o[0]).find((v) => v !== '');
    return opt === undefined ? '' : opt;
  }
  // 个别 JSON 键有结构校验，用字段自己的示例（hint）最稳；这里统一用小样本，
  // 后端 validateOptionWrite 只做类型校验，结构由各自的子系统校验。
  return SAMPLES[field.type];
}

await t('frontend coercion output is accepted by validateOptionWrite / request policy', () => {
  for (const field of FIELDS) {
    const r = Settings.coerce(field, sampleFor(field));
    assert.equal(r.ok, true, `${field.key} coerce failed: ${JSON.stringify(r.error)}`);
    const section = SECTIONS.find((s) => s.keys.includes(field.key));
    if (section.save === 'request_policy') {
      const check = validateRequestPolicyPatch({ options: { [field.key]: r.value } });
      assert.equal(check.ok, true, `${field.key}: backend rejected ${JSON.stringify(r.value)} (${check.error})`);
    } else if (!isPrivateOptionKey(field.key) || true) {
      const check = validateOptionWrite(field.key, r.value);
      assert.equal(check.ok, true, `${field.key}: backend rejected ${JSON.stringify(r.value)} (${check.error})`);
      assert.equal(typeof check.value, 'string');
    }
  }
});

await t('invalid input is rejected by both sides', () => {
  // 双方都必须拒绝的输入。
  const cases = [
    ['quota', 'QuotaPerUnit', 'abc'],
    ['quota', 'AutoGroups', '{"a":1}'],
    ['payment', 'PayMethods', '{}'],
    ['policy', 'channel_affinity_setting.rules', '{}'],
    ['policy', 'monitor_setting.channel_test_concurrency', '99'],
    ['policy', 'AutomaticRetryStatusCodes', 'totally wrong'],
  ];
  for (const [sectionId, key, raw] of cases) {
    const field = Schema.field(key);
    const section = Schema.section(sectionId);
    assert.ok(field && section, `${key} missing`);
    const r = Settings.coerce(field, raw);
    assert.equal(r.ok, false, `frontend accepted ${key}=${raw}`);
    assert.ok(r.error.zh && r.error.en, 'errors are bilingual');
    // 后端同口径拒绝
    if (section.save === 'request_policy') {
      assert.equal(validateRequestPolicyPatch({ options: { [key]: raw } }).ok, false, `backend accepted ${key}=${raw}`);
    } else {
      assert.equal(validateOptionWrite(key, raw).ok, false, `backend accepted ${key}=${raw}`);
    }
  }
});

await t('frontend is stricter where the value would be nonsense (integer fields)', () => {
  // 后端 NUM_KEYS 只要求有限数字；额度单位 / 条目数写小数没有意义，前端提前拦。
  for (const key of ['QuotaPerUnit', 'MaxTokenAutoGroups', 'channel_affinity_setting.max_entries']) {
    const field = Schema.field(key);
    assert.ok(field, key);
    const r = Settings.coerce(field, '1.5');
    assert.equal(r.ok, false, `${key} accepted a fraction`);
    assert.equal(validateOptionWrite(key, '1.5').ok, true, 'backend numeric rule changed');
  }
});

await t('buildPatch reports only real changes', () => {
  const section = Schema.section('quota');
  const base = {};
  for (const field of section.fields) base[field.key] = String(OPTION_DEFAULTS[field.key] ?? '');
  const values = {};
  for (const field of section.fields) values[field.key] = Settings.displayValue(field, base[field.key]);

  const untouched = Settings.buildPatch(section, values, base);
  assert.equal(untouched.ok, true);
  assert.deepEqual(untouched.changed, [], 'untouched form must produce no patch');

  values.QuotaPerUnit = '750000';
  const changed = Settings.buildPatch(section, values, base);
  assert.equal(changed.ok, true);
  assert.deepEqual(changed.changed, ['QuotaPerUnit']);
  assert.deepEqual(changed.patch, { QuotaPerUnit: '750000' });

  values.QuotaPerUnit = 'nope';
  const bad = Settings.buildPatch(section, values, base);
  assert.equal(bad.ok, false);
  assert.equal(bad.errors[0].key, 'QuotaPerUnit');
});

await t('blank secret means "keep the stored value"', () => {
  const section = Schema.section('payment');
  const values = {};
  for (const field of section.fields) values[field.key] = Settings.displayValue(field, OPTION_DEFAULTS[field.key]);
  for (const field of section.fields) if (field.type === 'secret') values[field.key] = '';
  values.EpayKey = '';
  const r = Settings.buildPatch(section, values, {});
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.equal('EpayKey' in r.patch, false);
  values.EpayKey = 'epay-secret-new';
  assert.equal(Settings.buildPatch(section, values, {}).patch.EpayKey, 'epay-secret-new');
});

await t('save requests match the backend contract (per-key PUT, single PATCH)', () => {
  const quota = Settings.saveRequests(Schema.section('quota'), { QuotaPerUnit: '1', ExposeRatioEnabled: 'true' });
  assert.equal(quota.length, 2);
  for (const req of quota) {
    assert.equal(req.method, 'PUT');
    assert.equal(req.path, '/api/option/');
    assert.deepEqual(Object.keys(req.body).sort(), ['key', 'value']);
  }
  const policy = Settings.saveRequests(Schema.section('policy'), { RetryTimes: '3' });
  assert.equal(policy.length, 1);
  assert.equal(policy[0].method, 'PATCH');
  assert.equal(policy[0].path, '/api/option/request_policy');
  assert.deepEqual(policy[0].body, { options: { RetryTimes: '3' } });
});

// ---------- 4. 真实 Worker 往返 ----------

const SCHEMA_SQL = readFileSync(join(ROOT, 'schema.sql'), 'utf8');
const SECRET = 'dev-only-insecure-secret-change-me';
const ORIGIN = 'http://gw.test';
const ctx = { waitUntil() {}, passThroughOnException() {} };
const ADMIN = { username: 'admin', password: 'AdminPass123!' };

function serialiseBatch(fake) {
  const batch = fake.batch.bind(fake);
  let queue = Promise.resolve();
  fake.batch = (...args) => {
    const p = queue.then(() => batch(...args));
    queue = p.catch(() => {});
    return p;
  };
  return fake;
}

const DB = serialiseBatch(createFakeD1());
DB._exec(SCHEMA_SQL);
const env = { DB, JWT_SECRET: SECRET, APP_NAME: 'NewAPI' };
await applyAuthSchema(env);
await db.createUser(DB, {
  username: ADMIN.username, password_hash: await hashPassword(ADMIN.password), role: 10,
  aff_code: 'P0ADMIN', quota: 50000000,
});

function jar() {
  const cookies = new Map();
  return {
    header() { return [...cookies].map(([k, v]) => `${k}=${v}`).join('; '); },
    absorb(res) {
      for (const raw of res.headers.getSetCookie ? res.headers.getSetCookie() : []) {
        const [pair] = raw.split(';');
        const i = pair.indexOf('=');
        if (i > 0) cookies.set(pair.slice(0, i).trim(), pair.slice(i + 1));
      }
    },
  };
}
async function call(method, path, { body, session } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (session) headers.cookie = session.header();
  const res = await worker.fetch(new Request(ORIGIN + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  }), env, ctx);
  session?.absorb(res);
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: res.status, data };
}

const session = jar();
const login = await call('POST', '/api/user/login', { body: ADMIN, session });
assert.equal(login.status, 200, `admin login failed: ${JSON.stringify(login.data)}`);

async function readRows() {
  const r = await call('GET', '/api/option/', { session });
  assert.equal(r.status, 200, `GET /api/option/ -> ${r.status}`);
  assert.equal(r.data.success, true);
  return AdminLogic.optionRowsToMap(r.data.data);
}

const rows0 = await readRows();
const restore = {};
const touched = [];

await t('GET /api/option/ feeds the settings form (read side)', () => {
  for (const field of FIELDS) {
    if (isPrivateOptionKey(field.key)) continue;
    assert.ok(Object.prototype.hasOwnProperty.call(rows0, field.key),
      `${field.key} missing from GET /api/option/`);
  }
  const shown = Settings.displayValue(Schema.field('QuotaPerUnit'), rows0.QuotaPerUnit);
  assert.equal(shown, String(Number(rows0.QuotaPerUnit)));
});

await t('save round-trip: change → PUT → reload → no remaining diff', async () => {
  const section = Schema.section('quota');
  const values = {};
  for (const field of section.fields) values[field.key] = Settings.displayValue(field, rows0[field.key]);
  const before = rows0.QuotaPerUnit;
  restore.QuotaPerUnit = before;
  values.QuotaPerUnit = String(Number(before || 500000) + 12345);

  const patch = Settings.buildPatch(section, values, rows0);
  assert.equal(patch.ok, true);
  assert.deepEqual(patch.changed, ['QuotaPerUnit']);

  for (const req of Settings.saveRequests(section, patch.patch)) {
    const res = await call(req.method, req.path, { body: req.body, session });
    assert.equal(res.status, 200, `PUT failed: ${JSON.stringify(res.data)}`);
    assert.equal(res.data.success, true, JSON.stringify(res.data));
    assert.equal(res.data.data.value, patch.patch[req.body.key]);
  }
  touched.push('QuotaPerUnit');

  const rows1 = await readRows();
  assert.equal(rows1.QuotaPerUnit, values.QuotaPerUnit);
  const after = {};
  for (const field of section.fields) after[field.key] = Settings.displayValue(field, rows1[field.key]);
  const replay = Settings.buildPatch(section, after, rows1);
  assert.deepEqual(replay.changed, [], 'reloaded form must look untouched');
});

await t('save round-trip: request policy PATCH → reload', async () => {
  restore.RetryTimes = rows0.RetryTimes;
  const section = Schema.section('policy');
  const values = {};
  for (const field of section.fields) values[field.key] = Settings.displayValue(field, rows0[field.key]);
  values.RetryTimes = '5';
  const patch = Settings.buildPatch(section, values, rows0);
  assert.equal(patch.ok, true, JSON.stringify(patch.errors));
  assert.deepEqual(patch.changed, ['RetryTimes']);

  const [req] = Settings.saveRequests(section, patch.patch);
  const res = await call(req.method, req.path, { body: req.body, session });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.success, true, JSON.stringify(res.data));
  touched.push('RetryTimes');

  const rows1 = await readRows();
  assert.equal(rows1.RetryTimes, '5');
  const after = {};
  for (const field of section.fields) after[field.key] = Settings.displayValue(field, rows1[field.key]);
  assert.deepEqual(Settings.buildPatch(section, after, rows1).changed, []);
});

await t('save round-trip: passkey domain preview + apply', async () => {
  const body = {
    rp_id: rows0['passkey.rp_id'] || '',
    legacy_rp_ids: rows0['passkey.legacy_rp_ids'] || '',
    origins: rows0['passkey.origins'] || '',
  };
  restore.passkey = { ...body };
  body.origins = body.origins ? `${body.origins},https://passkey.example.test` : 'https://passkey.example.test';

  const preview = await call('PUT', '/api/option/passkey/domains', { body: { preview: true, ...body }, session });
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  assert.equal(preview.data.success, true);
  const change = preview.data.data;
  assert.ok(change && Array.isArray(change.removed_rp_ids));
  const info = Settings.describePasskeyChange(change);
  assert.equal(typeof info.zh, 'string');
  assert.equal(info.required, !!change.confirmation_required);

  const applied = await call('PUT', '/api/option/passkey/domains', {
    body: { preview: false, removal_confirmation: change.removal_confirmation || '', ...body }, session,
  });
  assert.equal(applied.status, 200, JSON.stringify(applied.data));
  assert.equal(applied.data.success, true);
  touched.push('passkey');

  const rows1 = await readRows();
  assert.ok(String(rows1['passkey.origins']).includes('passkey.example.test'));
});

await t('private keys are never echoed by GET (secret inputs stay blank)', async () => {
  const r = await call('GET', '/api/option/', { session });
  const rows = AdminLogic.optionRowsToMap(r.data.data);
  for (const field of FIELDS) {
    if (field.type !== 'secret') continue;
    if (!isPrivateOptionKey(field.key)) continue;
    assert.equal(Object.prototype.hasOwnProperty.call(rows, field.key), false, `${field.key} leaked`);
    assert.equal(Settings.displayValue(field, rows[field.key]), '');
  }
});

// 复原被改动的配置，避免污染同一进程里的其它用例。
if (restore.QuotaPerUnit !== undefined) {
  await call('PUT', '/api/option/', { body: { key: 'QuotaPerUnit', value: restore.QuotaPerUnit }, session });
}
if (restore.RetryTimes !== undefined) {
  await call('PATCH', '/api/option/request_policy', { body: { options: { RetryTimes: restore.RetryTimes } }, session });
}
if (restore.passkey) {
  await call('PUT', '/api/option/passkey/domains', {
    body: { preview: false, removal_confirmation: '', ...restore.passkey }, session,
  });
}

// ---------- 5. 视图渲染（最小 DOM 桩，不引入浏览器） ----------

// 用最小 DOM 桩执行真正的视图模块：能证明 render() 覆盖每个字段、读取的是
// 服务端值，并且"改一个输入 → 点保存"这条路走通（后端仍是上面的真实 Worker）。
function makeDom() {
  const nodes = new Map();
  const listeners = {};
  const node = (id) => ({
    id: id || '', innerHTML: '', textContent: '', value: '', checked: false, disabled: false,
    dataset: {}, style: {},
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    addEventListener() {}, setAttribute() {}, removeAttribute() {}, getAttribute: () => null,
    querySelector: () => null, closest: () => null,
  });
  const ensure = (id) => {
    if (!nodes.has(id)) nodes.set(id, node(id));
    return nodes.get(id);
  };
  return {
    nodes, ensure, listeners, node,
    getElementById: ensure,
    querySelector: (sel) => {
      const m = /^#([A-Za-z0-9_-]+)$/.exec(sel);
      return m ? ensure(m[1]) : null;
    },
    querySelectorAll: () => [],
    addEventListener: (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); },
    createElement: (tag) => node(''),
    readyState: 'complete',
  };
}

const dom = makeDom();
const toasts = [];
const stubAdmin = {
  views: {}, actions: {}, changes: {}, submits: {}, current: 'settings', me: { username: 'admin', role: 10 },
  esc: (v) => String(v === null || v === undefined ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
  L: (zh) => zh,
  toast: (message, type) => { toasts.push([type, message]); },
  withBusy: async (btn, fn) => fn(),
  confirm: async () => true,
  api: async (path, opts) => {
    const o = opts || {};
    const res = await call(o.method || 'GET', path, { body: o.body, session });
    const data = res.data && typeof res.data === 'object' ? res.data : {};
    return { ...data, success: data.success === true, http_status: res.status };
  },
};

globalThis.window = globalThis;
globalThis.document = dom;
globalThis.Admin = globalThis.window.Admin = stubAdmin;
await import('../public/js/admin-settings.js');

// 渲染后的"输入框"在真实浏览器里自带 value；桩里按渲染口径补齐，否则 capture()
// 会读到空值（那是桩的缺陷，不是界面的）。
function hydrateDom(rows) {
  for (const field of FIELDS) {
    const n = dom.node(Settings.inputId(field.key));
    n.dataset = { settingKey: field.key, change: 'settings-input' };
    const shown = Settings.displayValue(field, rows[field.key]);
    if (field.type === 'bool') n.checked = !!shown;
    else n.value = shown;
    const sectionId = SECTIONS.find((sec) => sec.keys.indexOf(field.key) >= 0).id;
    n.closest = (sel) => (sel === '[data-settings-section]' ? { dataset: { settingsSection: sectionId } } : null);
    dom.nodes.set(Settings.inputId(field.key), n);
  }
}

await t('settings view renders every field from server values', async () => {
  await stubAdmin.views.settings.show();
  const nav = dom.ensure('settings-section-nav').innerHTML;
  const body = dom.ensure('settings-sections').innerHTML;
  for (const section of SECTIONS) {
    assert.ok(nav.includes('data-section="' + section.id + '"'), `nav missing ${section.id}`);
    assert.ok(body.includes('data-settings-section="' + section.id + '"'), `card missing ${section.id}`);
  }
  assert.equal((nav.match(/data-action="settings-section"/g) || []).length, SECTIONS.length);
  assert.ok(body.includes('id="settings-passkey-card"'), 'passkey card missing');

  const rows = await readRows();
  for (const field of FIELDS) {
    const id = 'id="' + Settings.inputId(field.key) + '"';
    assert.ok(body.includes(id), `rendered form missing ${field.key} (${id})`);
    const shown = Settings.displayValue(field, rows[field.key]);
    if (field.type === 'bool') {
      assert.equal(body.includes(id + ' data-setting-key="' + field.key + '" data-change="settings-input"' +
        (shown ? ' checked' : '')), true, `bool ${field.key} not reflected`);
    } else if (field.type === 'select') {
      assert.ok(body.includes(id + ' data-setting-key="' + field.key + '"'), `select ${field.key} not rendered`);
    } else if (field.type === 'secret') {
      assert.ok(body.includes('value=""'), `${field.key}: secrets must render blank`);
    } else if (shown !== '') {
      assert.ok(body.includes('value="' + stubAdmin.esc(shown) + '"') || body.includes('>' + stubAdmin.esc(shown) + '</textarea>'),
        `${field.key} value not rendered`);
    }
  }
  // 渲染出来的每个 data-setting-key 都必须有对应输入节点（否则编辑无法回写）。
  const rendered = [...new Set([...body.matchAll(/data-setting-key="([^"]+)"/g)].map((m) => m[1]))];
  assert.equal(rendered.length, FIELDS.length);
});

await t('settings view: edit + save button writes through to the backend', async () => {
  const rows = await readRows();
  hydrateDom(rows);
  const before = rows.QuotaPerUnit;
  const next = String(Number(before || 500000) + 777);

  // 模拟用户在这一行输入新值后点保存。
  const input = dom.node('set-QuotaPerUnit');
  input.value = next;
  input.dataset = { settingKey: 'QuotaPerUnit', change: 'settings-input' };
  input.closest = (sel) => (sel === '[data-settings-section]' ? { dataset: { settingsSection: 'quota' } } : null);
  dom.nodes.set('set-QuotaPerUnit', input);
  stubAdmin.changes['settings-input'](input);

  const btn = { disabled: false, textContent: '保存', dataset: { section: 'quota' } };
  await stubAdmin.actions['settings-save'](btn);

  const after = await readRows();
  assert.equal(after.QuotaPerUnit, next, `value not persisted: ${JSON.stringify(toasts)}`);
  assert.ok(toasts.some(([type]) => type === 'success'), `no success toast: ${JSON.stringify(toasts)}`);

  // 复原
  await call('PUT', '/api/option/', { body: { key: 'QuotaPerUnit', value: before }, session });
  assert.equal((await readRows()).QuotaPerUnit, before);
});

await t('settings view: dirty marker and "nothing to save" guard', async () => {
  toasts.length = 0;
  const btn = { disabled: false, textContent: '保存', dataset: { section: 'quota' } };
  // 重新加载后没有任何改动 → 不应发请求，也不应报错。
  await stubAdmin.actions['settings-reload'](btn);
  hydrateDom(await readRows());
  await stubAdmin.actions['settings-save'](btn);
  assert.ok(toasts.some(([type, msg]) => type === 'info' && msg.indexOf('没有') >= 0), JSON.stringify(toasts));

  // 非法输入（小数）被前端拦下，不发请求。
  toasts.length = 0;
  const bad = dom.node('set-QuotaPerUnit');
  bad.value = '1.5';
  bad.dataset = { settingKey: 'QuotaPerUnit', change: 'settings-input' };
  bad.closest = () => ({ dataset: { settingsSection: 'quota' } });
  dom.nodes.set('set-QuotaPerUnit', bad);
  stubAdmin.changes['settings-input'](bad);
  assert.ok(dom.querySelector('#settings-sections') !== null);
  await stubAdmin.actions['settings-save'](btn);
  assert.ok(toasts.some(([type]) => type === 'error'), JSON.stringify(toasts));
});

await t('settings view: section switch keeps unsaved edits', async () => {
  toasts.length = 0;
  hydrateDom(await readRows());
  const edited = dom.node('set-RetryTimes');
  edited.value = '4';
  edited.dataset = { settingKey: 'RetryTimes', change: 'settings-input' };
  edited.closest = () => ({ dataset: { settingsSection: 'policy' } });
  dom.nodes.set('set-RetryTimes', edited);
  stubAdmin.actions['settings-section']({ dataset: { section: 'policy' } });
  const body = dom.ensure('settings-sections').innerHTML;
  assert.ok(body.includes('value="4"'), 'unsaved policy edit lost after switching sections');
  // 复原显示：重新加载服务端值
  stubAdmin.actions['settings-section']({ dataset: { section: 'quota' } });
});

// ---------- 5. 页面接线 ----------

await t('admin.html loads the settings modules in order and has the view', () => {
  const refs = [...html.matchAll(/<script src="(js\/[^"]+)"/g)].map((m) => m[1]);
  const at = (f) => refs.indexOf(f);
  assert.ok(at('js/admin-logic.js') >= 0);
  assert.ok(at('js/admin-logic.js') < at('js/admin-settings-schema.js'), 'schema must load after admin-logic');
  assert.ok(at('js/admin-settings-schema.js') < at('js/admin-settings-logic.js'), 'logic must load after schema');
  assert.ok(at('js/admin-settings-logic.js') < at('js/admin-settings.js'), 'view must load after logic');
  assert.ok(html.includes('id="view-settings"'), 'missing #view-settings');
  assert.ok(html.includes('data-nav="settings"'), 'missing sidebar entry');
  assert.ok(html.includes('id="settings-section-nav"') && html.includes('id="settings-sections"'),
    'missing settings containers');
  const routes = readFileSync(join(PUBLIC, 'js/admin-core.js'), 'utf8').match(/const ROUTES = \[([^\]]+)\]/);
  assert.ok(routes && routes[1].includes("'settings'"), 'admin-core ROUTES must include settings');
});

await t('view module registers the settings actions it renders', () => {
  const js = sources['js/admin-settings.js'];
  const actions = [...js.matchAll(/Admin\.actions\['([a-z-]+)'\]/g)].map((m) => m[1]).sort();
  assert.deepEqual(actions, ['settings-passkey-save', 'settings-reload', 'settings-save', 'settings-section']);
  for (const name of actions) {
    assert.ok(js.includes(`data-action="${name}"`), `action ${name} is never rendered`);
  }
  assert.ok(js.includes("Admin.changes['settings-input']"), 'missing change handler');
  assert.ok(js.includes('Admin.views.settings ='), 'view not registered');
});

console.log(`\n== RESULT: ${pass} passed, ${fail} failed ==`);
if (fail) process.exit(1);
