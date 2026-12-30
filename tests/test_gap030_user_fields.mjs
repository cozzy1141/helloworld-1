// GAP-030 · user field module + self-account service.
//
//   node tests/test_gap030_user_fields.mjs
//
// src/users/fields.js      — missing-column DDL, UserSetting JSON, self projection
// src/users/self_account.js — GET/PUT/DELETE /api/user/self, GET aff,
//                             GET self/groups, PUT setting
//
// The DB-facing tests use the dependency-free node:sqlite D1 fake
// (tests/fake_d1_node_sqlite.mjs), so the SQL (soft delete, upserts, uniqueness
// checks) still runs with real SQLite semantics and a clean checkout needs no
// external/tools (no sql.js) install.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFakeD1 as createNodeD1 } from './fake_d1_node_sqlite.mjs';
import worker from '../src/index.js';
import * as dbApi from '../src/db.js';
import { applyAuthSchema } from '../src/auth/schema.js';
import { createSession } from '../src/auth/session.js';
const here = dirname(fileURLToPath(import.meta.url));
const src = (rel) => readFileSync(join(here, '..', rel), 'utf8');

import {
  USER_FIELD_COLUMNS, USER_FIELD_DDL, USER_FIELD_INDEXES, USER_FIELD_ORDER,
  DEPRECATED_USER_FIELDS, ROLE_ADMIN, ROLE_ROOT, ROLE_USER,
  USER_SETTING_DEFAULTS, NOTIFY_TYPES, SELF_USER_COLUMNS,
  parseUserSetting, serializeUserSetting, mergeUserSetting, normalizeSidebarModules,
  normalizeEmail, isValidEmail, validateUsername, validateDisplayName,
  validateRemark, validatePassword, calculateUserPermissions, selfUserView,
} from '../src/users/fields.js';
import {
  getSelf, updateSelf, updateUserSetting, getAffCode, getSelfGroups,
  deleteSelf, changeEmail, touchLastLogin, bumpAuthVersion, missingUserColumns,
} from '../src/users/self_account.js';
import { hashPassword, verifyPassword } from '../src/lib.js';

let pass = 0; let fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log('  PASS ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + ' :: ' + (e && e.message)); }
}

const BASE_USERS = `CREATE TABLE users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  email TEXT NOT NULL DEFAULT '',
  role INTEGER NOT NULL DEFAULT 1,
  status INTEGER NOT NULL DEFAULT 1,
  group_name TEXT NOT NULL DEFAULT 'default',
  quota INTEGER NOT NULL DEFAULT 0,
  used_quota INTEGER NOT NULL DEFAULT 0,
  request_count INTEGER NOT NULL DEFAULT 0,
  aff_code TEXT NOT NULL DEFAULT '',
  aff_count INTEGER NOT NULL DEFAULT 0,
  aff_quota INTEGER NOT NULL DEFAULT 0,
  aff_history_quota INTEGER NOT NULL DEFAULT 0,
  github_id TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
)`;

async function freshDb() {
  const DB = createNodeD1();
  DB._exec(BASE_USERS);
  for (const name of USER_FIELD_ORDER) {
    DB._exec(`ALTER TABLE users ADD COLUMN ${name} ${USER_FIELD_COLUMNS[name].sql}`);
  }
  // GAP-034 turned token deletion into a GORM-style soft delete; the fixture
  // must expose the columns deleteTokensForUser() updates.
  DB._exec(`CREATE TABLE tokens (
    id INTEGER PRIMARY KEY, user_id INTEGER, name TEXT,
    deleted_at INTEGER, status INTEGER NOT NULL DEFAULT 1, updated_at INTEGER
  )`);
  DB._exec(`CREATE TABLE auth_sessions (
    sid TEXT PRIMARY KEY, user_id INTEGER NOT NULL, auth_version INTEGER NOT NULL DEFAULT 1,
    ip TEXT DEFAULT '', user_agent TEXT DEFAULT '', created_at INTEGER, last_active_at INTEGER,
    expires_at INTEGER, revoked_at INTEGER DEFAULT 0, revoked_reason TEXT DEFAULT '')`);
  DB._exec(`CREATE TABLE auth_user_versions (
    user_id INTEGER PRIMARY KEY, auth_version INTEGER NOT NULL DEFAULT 1, updated_at INTEGER)`);
  DB._exec('CREATE TABLE options (key TEXT PRIMARY KEY, value TEXT)');
  return DB;
}

async function seed(DB, { id, username, password = 'password123', role = ROLE_USER, email = '', aff = '', group = 'default', setting = '{}' }) {
  const now = 1700000000;
  const hash = password === null ? '' : await hashPassword(password);
  await DB.prepare(
    `INSERT INTO users (id, username, password_hash, email, role, status, group_name, aff_code, setting, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`
  ).bind(id, username, hash, email, role, group, aff, setting, now, now).run();
}

// ---------- fields ----------

await t('DDL covers every non-deprecated missing column in order', () => {
  assert.deepEqual([...USER_FIELD_ORDER], [
    'display_name', 'remark', 'setting', 'inviter_id', 'last_login_at',
    'auth_version', 'deleted_at', 'stripe_customer', 'discord_id', 'oidc_id',
    'wechat_id', 'telegram_id', 'linux_do_id',
  ]);
  assert.equal(USER_FIELD_DDL.length, USER_FIELD_ORDER.length);
  for (const ddl of USER_FIELD_DDL) {
    assert.match(ddl, /^ALTER TABLE users ADD COLUMN /);
    assert.doesNotMatch(ddl, /access_token/);
  }
  assert.deepEqual([...DEPRECATED_USER_FIELDS], ['access_token', 'access_token_created_at']);
  assert.match(USER_FIELD_INDEXES.join('\n'), /idx_users_telegram/);
});

await t('parseUserSetting tolerates empty / bad JSON and drops unknown keys', () => {
  assert.deepEqual(parseUserSetting(''), USER_SETTING_DEFAULTS);
  assert.deepEqual(parseUserSetting('{broken'), USER_SETTING_DEFAULTS);
  assert.deepEqual(parseUserSetting('null'), USER_SETTING_DEFAULTS);
  const parsed = parseUserSetting('{"language":"en","evil":"x"}');
  assert.equal(parsed.language, 'en');
  assert.equal(Object.prototype.hasOwnProperty.call(parsed, 'evil'), false);
});

await t('serializeUserSetting drops empty values and round-trips', () => {
  const json = serializeUserSetting({ language: 'en', notify_type: '', record_ip_log: false, gotify_priority: 0 });
  assert.deepEqual(JSON.parse(json), { language: 'en' });
  const merged = mergeUserSetting('{"language":"en"}', { notify_type: 'email' });
  assert.equal(merged.language, 'en');
  assert.equal(merged.notify_type, 'email');
});

await t('normalizeSidebarModules accepts string and object', () => {
  assert.equal(normalizeSidebarModules('{"a":1}'), '{"a":1}');
  assert.equal(normalizeSidebarModules({ a: 1 }), '{"a":1}');
  assert.equal(normalizeSidebarModules(7), null);
});

await t('permissions mirror upstream calculateUserPermissions', () => {
  assert.deepEqual(calculateUserPermissions(ROLE_ROOT), { sidebar_settings: false, sidebar_modules: {} });
  assert.deepEqual(calculateUserPermissions(ROLE_ADMIN), { sidebar_settings: true, sidebar_modules: { admin: { setting: false } } });
  assert.deepEqual(calculateUserPermissions(ROLE_USER), { sidebar_settings: true, sidebar_modules: { admin: false } });
});

await t('selfUserView maps group_name, has_password, sidebar_modules and hides the hash', () => {
  const row = {
    id: 1, username: 'alice', display_name: '', role: 1, status: 1, email: 'a@b.co',
    group_name: 'vip', quota: 5, used_quota: 2, request_count: 3, aff_code: 'AB12',
    aff_count: 1, aff_quota: 2, aff_history_quota: 3, inviter_id: 9, linux_do_id: 'ld',
    setting: '{"sidebar_modules":"{\\"x\\":1}","language":"en"}', has_password: 1,
    discord_id: 'd', oidc_id: 'o', wechat_id: 'w', telegram_id: 't', stripe_customer: 'cus',
  };
  const view = selfUserView(row);
  assert.equal(view.group, 'vip');
  assert.equal(view.display_name, 'alice');
  assert.equal(view.has_password, true);
  assert.equal(view.aff_history_quota, 3);
  assert.equal(view.sidebar_modules, '{"x":1}');
  assert.equal(view.permissions.sidebar_settings, true);
  assert.equal('password_hash' in view, false);
  assert.match(SELF_USER_COLUMNS, /CASE WHEN password_hash/);
});

await t('email + name/password validators match upstream limits', () => {
  assert.equal(normalizeEmail('  A@B.CO '), 'a@b.co');
  assert.equal(isValidEmail('a@b.co'), true);
  assert.equal(isValidEmail('nope'), false);
  assert.equal(validateUsername('x'.repeat(21)).ok, false);
  assert.equal(validateDisplayName('x'.repeat(21)).ok, false);
  assert.equal(validateRemark('x'.repeat(256)).ok, false);
  assert.equal(validatePassword('short').ok, false);
  assert.equal(validatePassword('x'.repeat(128)).ok, true);
  assert.equal(validatePassword('x'.repeat(129)).ok, false);
});

// ---------- self / profile ----------

await t('GET self returns the upstream-shaped profile without the hash', async () => {
  const DB = await freshDb();
  await seed(DB, { id: 1, username: 'alice', email: 'alice@example.com' });
  const r = await getSelf(DB, 1);
  assert.equal(r.ok, true);
  assert.equal(r.data.username, 'alice');
  assert.equal(r.data.display_name, 'alice');
  assert.equal(r.data.has_password, true);
  assert.equal(r.data.group, 'default');
  assert.equal(JSON.stringify(r.data).includes('pbkdf2$'), false);
});

await t('GET self on a missing/soft-deleted user is 404', async () => {
  const DB = await freshDb();
  const r = await getSelf(DB, 99);
  assert.equal(r.ok, false);
  assert.equal(r.status, 404);
});

await t('PUT self updates display_name and username, rejects duplicates', async () => {
  const DB = await freshDb();
  await seed(DB, { id: 1, username: 'alice' });
  await seed(DB, { id: 2, username: 'bob' });

  let r = await updateSelf(DB, 1, { display_name: 'Alice A', username: '' });
  assert.equal(r.ok, true);
  let row = await DB.prepare('SELECT username, display_name FROM users WHERE id = 1').first();
  assert.equal(row.display_name, 'Alice A');
  assert.equal(row.username, 'alice');

  r = await updateSelf(DB, 1, { username: 'bob' });
  assert.equal(r.ok, false);
  assert.equal(r.status, 409);

  r = await updateSelf(DB, 1, { username: 'alice2' });
  assert.equal(r.ok, true);
  row = await DB.prepare('SELECT username FROM users WHERE id = 1').first();
  assert.equal(row.username, 'alice2');

  r = await updateSelf(DB, 1, { display_name: 'x'.repeat(21) });
  assert.equal(r.ok, false);
});

await t('PUT self sidebar_modules / language update only the setting blob', async () => {
  const DB = await freshDb();
  await seed(DB, { id: 1, username: 'alice', setting: '{"language":"zh"}' });

  let r = await updateSelf(DB, 1, { sidebar_modules: { console: { token: true } } });
  assert.equal(r.ok, true);
  let setting = JSON.parse((await DB.prepare('SELECT setting FROM users WHERE id = 1').first()).setting);
  assert.equal(setting.sidebar_modules, '{"console":{"token":true}}');
  assert.equal(setting.language, 'zh');

  r = await updateSelf(DB, 1, { language: 'en' });
  assert.equal(r.ok, true);
  setting = JSON.parse((await DB.prepare('SELECT setting FROM users WHERE id = 1').first()).setting);
  assert.equal(setting.language, 'en');
  assert.equal(setting.sidebar_modules, '{"console":{"token":true}}');
});

await t('PUT self password requires the original password and bumps auth version', async () => {
  const DB = await freshDb();
  await seed(DB, { id: 1, username: 'alice', password: 'password123' });
  await DB.prepare("INSERT INTO auth_sessions (sid, user_id) VALUES ('s1', 1)").run();

  let r = await updateSelf(DB, 1, { original_password: 'wrong', password: 'newpassword1' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'invalid_password');

  r = await updateSelf(DB, 1, { original_password: 'password123', password: 'short' });
  assert.equal(r.ok, false);

  r = await updateSelf(DB, 1, { original_password: 'password123', password: 'newpassword1' });
  assert.equal(r.ok, true);
  assert.equal(r.data.has_password, true);
  const hash = (await DB.prepare('SELECT password_hash FROM users WHERE id = 1').first()).password_hash;
  assert.equal(await verifyPassword('newpassword1', hash), true);
  const version = await DB.prepare('SELECT auth_version FROM auth_user_versions WHERE user_id = 1').first();
  assert.equal(Number(version.auth_version), 1);
  const session = await DB.prepare("SELECT revoked_at, revoked_reason FROM auth_sessions WHERE sid = 's1'").first();
  assert.notEqual(Number(session.revoked_at), 0);
  assert.equal(session.revoked_reason, 'user_security_changed');
});

await t('PUT self ignores role/status/quota escalation attempts', async () => {
  const DB = await freshDb();
  await seed(DB, { id: 1, username: 'alice' });
  const r = await updateSelf(DB, 1, { display_name: 'A', role: 100, status: 2, quota: 999999 });
  assert.equal(r.ok, true);
  const row = await DB.prepare('SELECT role, status, quota FROM users WHERE id = 1').first();
  assert.equal(Number(row.role), ROLE_USER);
  assert.equal(Number(row.status), 1);
  assert.equal(Number(row.quota), 0);
});

// ---------- user setting ----------

await t('PUT setting rejects invalid type / threshold / URLs', async () => {
  const DB = await freshDb();
  await seed(DB, { id: 1, username: 'alice' });
  for (const body of [
    { notify_type: 'nope', quota_warning_threshold: 1 },
    { notify_type: 'email', quota_warning_threshold: -1 },
    { notify_type: 'webhook', quota_warning_threshold: 1 },
    { notify_type: 'webhook', quota_warning_threshold: 1, webhook_url: 'ftp://x' },
    { notify_type: 'email', quota_warning_threshold: 1, notification_email: 'bad' },
    { notify_type: 'gotify', quota_warning_threshold: 1, gotify_url: 'https://g' },
  ]) {
    const r = await updateUserSetting(DB, 1, body);
    assert.equal(r.ok, false, JSON.stringify(body));
  }
});

await t('PUT setting persists the selected channel and clears the rest', async () => {
  const DB = await freshDb();
  await seed(DB, { id: 1, username: 'alice', setting: '{"language":"en","notification_email":"old@example.com"}' });
  const r = await updateUserSetting(DB, 1, {
    notify_type: 'webhook', quota_warning_threshold: 10,
    webhook_url: 'https://hooks.example.com/x', webhook_secret: 's',
    notification_email: 'ignored@example.com', bark_url: 'https://bark', record_ip_log: true,
  });
  assert.equal(r.ok, true);
  const setting = parseUserSetting((await DB.prepare('SELECT setting FROM users WHERE id = 1').first()).setting);
  assert.equal(setting.notify_type, 'webhook');
  assert.equal(setting.webhook_url, 'https://hooks.example.com/x');
  assert.equal(setting.webhook_secret, 's');
  assert.equal(setting.notification_email, '');
  assert.equal(setting.bark_url, '');
  assert.equal(setting.record_ip_log, true);
  assert.equal(setting.language, 'en');
});

await t('PUT setting admin-only notify flags are ignored for normal users', async () => {
  const DB = await freshDb();
  await seed(DB, { id: 1, username: 'alice', role: ROLE_USER });
  const r = await updateUserSetting(DB, 1, {
    notify_type: 'email', quota_warning_threshold: 1,
    notification_email: 'a@b.co', channel_notify_enabled: true,
  });
  assert.equal(r.ok, true);
  const setting = JSON.parse((await DB.prepare('SELECT setting FROM users WHERE id = 1').first()).setting);
  assert.equal(setting.channel_notify_enabled, null);
});

// ---------- aff / groups ----------

await t('GET aff generates a stable code when empty', async () => {
  const DB = await freshDb();
  await seed(DB, { id: 1, username: 'alice', aff: '' });
  const first = await getAffCode(DB, 1);
  assert.equal(first.ok, true);
  assert.equal(typeof first.data, 'string');
  assert.equal(first.data.length, 4);
  const second = await getAffCode(DB, 1);
  assert.equal(second.data, first.data);
  const stored = (await DB.prepare('SELECT aff_code FROM users WHERE id = 1').first()).aff_code;
  assert.equal(stored, first.data);
});

await t('GET self/groups returns usable groups and ratios', async () => {
  const DB = await freshDb();
  await seed(DB, { id: 1, username: 'alice', group: 'vip' });
  const r = await getSelfGroups(DB, 1, {
    maps: { groupRatio: { default: 1, vip: 0.8 }, groupGroupRatio: {} },
  });
  assert.equal(r.ok, true);
  assert.equal(r.data.default.ratio, 1);
  assert.equal(r.data.vip.ratio, 0.8);
  assert.equal(typeof r.data.vip.desc, 'string');
});

// ---------- email / last login ----------

await t('changeEmail normalises, checks uniqueness and persists', async () => {
  const DB = await freshDb();
  await seed(DB, { id: 1, username: 'alice' });
  await seed(DB, { id: 2, username: 'bob', email: 'bob@example.com' });

  let r = await changeEmail(DB, 1, 'not-an-email');
  assert.equal(r.ok, false);
  r = await changeEmail(DB, 1, ' BOB@example.com ');
  assert.equal(r.ok, false);
  assert.equal(r.status, 409);
  r = await changeEmail(DB, 1, ' Alice@New.example ');
  assert.equal(r.ok, true);
  assert.equal(r.data.email, 'alice@new.example');
  const row = await DB.prepare('SELECT email FROM users WHERE id = 1').first();
  assert.equal(row.email, 'alice@new.example');
});

await t('touchLastLogin writes the new column', async () => {
  const DB = await freshDb();
  await seed(DB, { id: 1, username: 'alice' });
  await touchLastLogin(DB, 1, { now: 12345 });
  const row = await DB.prepare('SELECT last_login_at FROM users WHERE id = 1').first();
  assert.equal(Number(row.last_login_at), 12345);
});

// ---------- delete self ----------

await t('DELETE self is soft, removes tokens, bumps auth and refuses root', async () => {
  const DB = await freshDb();
  await seed(DB, { id: 1, username: 'alice' });
  await seed(DB, { id: 2, username: 'root', role: ROLE_ROOT });
  await DB.prepare("INSERT INTO tokens (id, user_id, name) VALUES (1, 1, 't'), (2, 1, 't2'), (3, 2, 'root')").run();
  await DB.prepare("INSERT INTO auth_sessions (sid, user_id) VALUES ('s1', 1)").run();

  const denied = await deleteSelf(DB, 2);
  assert.equal(denied.ok, false);
  assert.equal(denied.status, 403);

  const r = await deleteSelf(DB, 1, { now: 999 });
  assert.equal(r.ok, true);
  assert.equal(r.data.revoked_access_tokens, 2);
  const row = await DB.prepare('SELECT status, deleted_at FROM users WHERE id = 1').first();
  assert.equal(Number(row.status), 2);
  assert.equal(Number(row.deleted_at), 999);
  // GAP-034: deleteTokensForUser() is a GORM-style soft delete, so no live
  // token remains but the retired rows stay for retention/audit.
  const tokenCount = await DB.prepare(
    'SELECT COUNT(*) AS n FROM tokens WHERE user_id = 1 AND deleted_at IS NULL'
  ).first();
  assert.equal(Number(tokenCount.n), 0, 'no live token remains');
  const retired = await DB.prepare(
    'SELECT COUNT(*) AS n FROM tokens WHERE user_id = 1 AND deleted_at > 0 AND status = 2'
  ).first();
  assert.equal(Number(retired.n), 2, 'both tokens are soft-deleted for retention');
  const session = await DB.prepare("SELECT revoked_reason FROM auth_sessions WHERE sid = 's1'").first();
  assert.equal(session.revoked_reason, 'user_deleted');
  // soft-deleted users are no longer readable through the self endpoints
  assert.equal((await getSelf(DB, 1)).status, 404);
});

await t('missingUserColumns reports nothing after the migration', async () => {
  const DB = await freshDb();
  assert.deepEqual(await missingUserColumns(DB), []);
});

// ---------------------------------------------------------------------------
// Worker route acceptance · real router + in-process D1 (no :8787 needed).
// This is what makes the suite safe to include in `npm run test:unit`.
const SCHEMA_SQL = src('schema.sql');
const WORKER_SECRET = 'gap030-test-only-secret';
const WCTX = { waitUntil() {}, passThroughOnException() {} };
let wt = 0; let wf = 0;
async function wtCase(name, fn) {
  try { await fn(); wt++; console.log(`  PASS ${name}`); }
  catch (e) { wf++; console.error(`  FAIL ${name}\n       ${e.stack || e.message}`); }
}
async function workerFixture() {
  const DB = createNodeD1();
  // A single in-memory SQLite connection serialises lazy `batch()` schema setup.
  const batch = DB.batch.bind(DB);
  let queue = Promise.resolve();
  DB.batch = (...args) => {
    const p = queue.then(() => batch(...args));
    queue = p.catch(() => {});
    return p;
  };
  DB._exec(SCHEMA_SQL);
  const env = {
    DB, JWT_SECRET: WORKER_SECRET, APP_NAME: 'NewAPI',
    EMAIL_MOCK: '1', EMAIL_VERIFY_ENABLED: 'true', GITHUB_OAUTH_MOCK: '1',
  };
  await applyAuthSchema(env);
  // Warm the router's remaining lazily-created schemas.
  await worker.fetch(new Request('http://gw.test/api/user/2fa/stats'), env, WCTX);
  const PW_HASH = await hashPassword('GapPass123!');
  const users = {};
  for (const [name, role] of [['alice', 1], ['bob', 1]]) {
    users[name] = await dbApi.createUser(DB, {
      username: name, password_hash: PW_HASH, role, aff_code: name.toUpperCase(), quota: 1000000,
    });
  }
  const s = await createSession(env, users.alice.id, new Request('http://gw.test/'));
  return { env, DB, users, cookie: s.cookie.split(';')[0] };
}
async function callWorker(env, method, path, { body, cookie, ip = '198.51.100.31' } = {}) {
  const headers = { 'cf-connecting-ip': ip };
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await worker.fetch(new Request(`http://gw.test${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  }), env, WCTX);
  let data = null;
  try { data = await res.json(); } catch { /* non-JSON */ }
  return { status: res.status, data };
}
const workerOk = (r) => { assert.equal(r.status, 200, JSON.stringify(r.data)); assert.equal(r.data.success, true, JSON.stringify(r.data)); return r.data.data; };

console.log('\nGAP-030 Worker routes');

await wtCase('worker dispatch table wires all three selfRoute additions and the email gate', () => {
  const code = src('src/index.js');
  assert.match(code, /sub === 'aff' && method === 'GET'/);
  assert.match(code, /sub === 'self\/groups' && method === 'GET'/);
  assert.match(code, /sub === 'setting' && method === 'PUT'/);
  assert.match(code, /userSelf\.getAffCode\(env\.DB, user\.id\)/);
  assert.match(code, /userSelf\.getSelfGroups\(env\.DB, user\.id\)/);
  assert.match(code, /userSelf\.updateUserSetting\(env\.DB, user\.id, body\)/);
  assert.match(code, /userSelf\.changeEmail\(env\.DB, user\.id, email\)/);
  assert.match(JSON.parse(src('package.json')).scripts['test:unit'], /tests\/test_gap030_user_fields\.mjs/);
});

await wtCase('GET /api/user/aff is authenticated and returns a persisted code', async () => {
  const { env, DB, users, cookie } = await workerFixture();
  assert.equal((await callWorker(env, 'GET', '/api/user/aff')).status, 401);
  const first = workerOk(await callWorker(env, 'GET', '/api/user/aff', { cookie }));
  assert.match(String(first), /^[A-Z2-9]{4,32}$/);
  const again = workerOk(await callWorker(env, 'GET', '/api/user/aff', { cookie }));
  assert.equal(again, first);
  const row = await DB.prepare('SELECT aff_code FROM users WHERE id = ?').bind(users.alice.id).first();
  assert.equal(row.aff_code, first);
});

await wtCase('GET /api/user/self/groups resolves the usable groups', async () => {
  const { env, cookie } = await workerFixture();
  assert.equal((await callWorker(env, 'GET', '/api/user/self/groups')).status, 401);
  const groups = workerOk(await callWorker(env, 'GET', '/api/user/self/groups', { cookie }));
  assert.ok(groups.default && Number(groups.default.ratio) > 0, JSON.stringify(groups));
});

await wtCase('PUT /api/user/setting persists validated settings and rejects bad input', async () => {
  const { env, DB, users, cookie } = await workerFixture();
  const bad = await callWorker(env, 'PUT', '/api/user/setting', { cookie, body: { notify_type: 'carrier-pigeon' } });
  assert.equal(bad.data.success, false);
  const good = await callWorker(env, 'PUT', '/api/user/setting', {
    cookie, body: { notify_type: 'webhook', webhook_url: 'https://hooks.example.test/gap030' },
  });
  workerOk(good);
  const row = await DB.prepare('SELECT setting FROM users WHERE id = ?').bind(users.alice.id).first();
  const setting = JSON.parse(row.setting);
  assert.equal(setting.notify_type, 'webhook');
  assert.equal(setting.webhook_url, 'https://hooks.example.test/gap030');
});

await wtCase('changeEmail gate refuses a request without a verified mailbox code', async () => {
  const { env, DB, users, cookie } = await workerFixture();
  const noAuth = await callWorker(env, 'PUT', '/api/user/self/email', { body: { email: 'taken@example.test' } });
  assert.equal(noAuth.status, 401);
  const noCode = await callWorker(env, 'PUT', '/api/user/self/email', { cookie, body: { email: 'new@example.test' } });
  assert.equal(noCode.data.success, false);
  const row = await DB.prepare('SELECT email FROM users WHERE id = ?').bind(users.alice.id).first();
  assert.equal(row.email, '');
});

await wtCase('changeEmail runs only after GAP-027 mailbox codes are consumed', async () => {
  const { env, DB, cookie } = await workerFixture();
  const started = workerOk(await callWorker(env, 'POST', '/api/oauth/email/bind/start', {
    cookie, body: { email: 'NEW@Example.test' },
  }));
  assert.match(String(started.new_code), /^\d{6}$/);
  const wrong = await callWorker(env, 'PUT', '/api/user/self/email', {
    cookie, body: { email: 'new@example.test', code: '000000' },
  });
  assert.equal(wrong.data.success, false);
  const right = workerOk(await callWorker(env, 'PUT', '/api/user/self/email', {
    cookie, body: { email: 'new@example.test', code: started.new_code },
  }));
  assert.equal(right.email, 'new@example.test');
  const row = await DB.prepare('SELECT email FROM users WHERE id = ?').bind(1).first();
  assert.equal(row.email, 'new@example.test');
  const replay = await callWorker(env, 'PUT', '/api/user/self/email', {
    cookie, body: { email: 'new@example.test', code: started.new_code },
  });
  assert.equal(replay.data.success, false);
});

await wtCase('changing an existing address requires the old mailbox code too', async () => {
  const { env, DB, cookie } = await workerFixture();
  await DB.prepare('UPDATE users SET email = ? WHERE id = ?').bind('old@example.test', 1).run();
  const first = workerOk(await callWorker(env, 'POST', '/api/oauth/email/bind/start', {
    cookie, body: { email: 'second@example.test' },
  }));
  assert.equal(first.requires_old_code, true);
  const missingOld = await callWorker(env, 'PUT', '/api/user/self/email', {
    cookie, body: { email: 'second@example.test', code: first.new_code },
  });
  assert.equal(missingOld.data.success, false);
  const row = await DB.prepare('SELECT email FROM users WHERE id = ?').bind(1).first();
  assert.equal(row.email, 'old@example.test');
  const second = workerOk(await callWorker(env, 'POST', '/api/oauth/email/bind/start', {
    cookie, body: { email: 'second@example.test' },
  }));
  const done = workerOk(await callWorker(env, 'PUT', '/api/user/self/email', {
    cookie, body: {
      email: 'second@example.test',
      code: second.new_code,
      old_code: second.old_code,
    },
  }));
  assert.equal(done.email, 'second@example.test');
});

await wtCase('PUT /api/user/self email alias uses the same verification gate', async () => {
  const { env, DB, cookie } = await workerFixture();
  const started = workerOk(await callWorker(env, 'POST', '/api/oauth/email/bind/start', {
    cookie, body: { email: 'alias@example.test' },
  }));
  const done = workerOk(await callWorker(env, 'PUT', '/api/user/self', {
    cookie, body: { email: 'alias@example.test', verification_code: started.new_code },
  }));
  assert.equal(done.email, 'alias@example.test');
  const row = await DB.prepare('SELECT email FROM users WHERE id = ?').bind(1).first();
  assert.equal(row.email, 'alias@example.test');
});

console.log(`\nGAP-030 Worker routes: ${wt} passed, ${wf} failed`);

// ---------------------------------------------------------------------------
// HTTP acceptance (optional) · routes wired into src/index.js. Start an
// isolated worker and set BASE_URL, e.g.:
//   BASE_URL=http://127.0.0.1:8793 node tests/test_gap030_user_fields.mjs
// A fresh client IP is used so the GAP-028a critical limiter cannot affect the
// assertions below.
let hp = 0; let hf = 0;
if (process.env.BASE_URL) {
const BASE_HTTP = process.env.BASE_URL || 'http://127.0.0.1:8787';
const STAMP = Math.random().toString(36).slice(2, 8);
const IP30 = '198.51.100.' + (10 + Math.floor(Math.random() * 180));
async function ht(name, fn) {
  try { await fn(); hp++; console.log('  PASS ' + name); }
  catch (e) { hf++; console.log('  FAIL ' + name + ' :: ' + (e && e.message)); }
}
async function api(method, path, { body, cookie, ip = IP30 } = {}) {
  const headers = { 'cf-connecting-ip': ip };
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(BASE_HTTP + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* non-JSON error body */ }
  return { status: res.status, data, headers: res.headers };
}
const cookieOf = (res) => String(res.headers.get('set-cookie') || '').split(';')[0];
const ctx = {};
const FIELD_NAMES = [
  'display_name', 'remark', 'setting', 'inviter_id', 'last_login_at',
  'auth_version', 'deleted_at', 'stripe_customer', 'discord_id', 'oidc_id',
  'wechat_id', 'telegram_id', 'linux_do_id',
];

await ht('admin login for HTTP checks', async () => {
  const r = await api('POST', '/api/user/login', {
    body: { username: 'admin', password: process.env.ADMIN_PASSWORD || 'AdminPass123!' },
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.success, true);
  ctx.adminCookie = cookieOf(r);
  assert.ok(ctx.adminCookie);
});

await ht('GET /api/user/fields exposes all 13 migrated columns', async () => {
  const r = await api('GET', '/api/user/fields', { cookie: ctx.adminCookie });
  assert.equal(r.status, 200);
  assert.deepEqual(new Set(r.data.data.columns), new Set(FIELD_NAMES));
  assert.equal(r.data.data.columns.length, 13);
});

await ht('GET /api/user/self exposes the new field set', async () => {
  const r = await api('GET', '/api/user/self', { cookie: ctx.adminCookie });
  assert.equal(r.status, 200);
  for (const k of FIELD_NAMES) assert.ok(Object.hasOwn(r.data.data, k), 'missing ' + k);
  assert.ok(!Object.hasOwn(r.data.data, 'password_hash'));
});

await ht('register with aff_code persists inviter_id', async () => {
  ctx.user = 'g030u' + STAMP;
  // The seed generates a random admin aff_code, so read it from the live API
  // instead of hard-coding one from an earlier snapshot.
  const aff = await api('GET', '/api/user/aff', { cookie: ctx.adminCookie });
  assert.equal(aff.status, 200, JSON.stringify(aff.data));
  assert.equal(aff.data.success, true);
  ctx.aff = aff.data.data;
  assert.ok(ctx.aff);
  const r = await api('POST', '/api/user/register', {
    body: { username: ctx.user, password: 'GapPass123!', aff_code: ctx.aff },
  });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.success, true);
  ctx.userId = r.data.data?.id;
  assert.ok(ctx.userId);
});

await ht('login touches last_login_at', async () => {
  const r = await api('POST', '/api/user/login', {
    body: { username: ctx.user, password: 'GapPass123!' },
  });
  assert.equal(r.status, 200);
  ctx.userCookie = cookieOf(r);
  const me = await api('GET', '/api/user/self', { cookie: ctx.userCookie });
  assert.ok(Number(me.data.data.last_login_at) > 0);
  assert.equal(Number(me.data.data.auth_version) >= 1, true);
  assert.equal(me.data.data.deleted_at, null);
  assert.equal(Number(me.data.data.inviter_id), 1);
});

await ht('PUT /api/user/self updates display_name, remark and setting', async () => {
  const r = await api('PUT', '/api/user/self', {
    cookie: ctx.userCookie,
    body: {
      display_name: 'Gap030 ' + STAMP, remark: 'note-' + STAMP,
      setting: { language: 'en', sidebar_modules: ['home', 'playground'] },
    },
  });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const me = await api('GET', '/api/user/self', { cookie: ctx.userCookie });
  assert.equal(me.data.data.display_name, 'Gap030 ' + STAMP);
  assert.equal(me.data.data.remark, 'note-' + STAMP);
  const setting = JSON.parse(me.data.data.setting);
  assert.equal(setting.language, 'en');
  const sidebar = setting.sidebar_modules;
  assert.deepEqual(typeof sidebar === 'string' ? JSON.parse(sidebar) : sidebar, ['home', 'playground']);
});

await ht('PUT /api/user/self ignores role/status/quota escalation', async () => {
  const before = await api('GET', '/api/user/self', { cookie: ctx.userCookie });
  const r = await api('PUT', '/api/user/self', {
    cookie: ctx.userCookie, body: { role: 10, status: 1, quota: 999999999 },
  });
  assert.equal(r.status, 200);
  const after = await api('GET', '/api/user/self', { cookie: ctx.userCookie });
  assert.equal(after.data.data.role, before.data.data.role);
  assert.equal(after.data.data.quota, before.data.data.quota);
});

await ht('admin query by indexed inviter_id field', async () => {
  const r = await api('GET', '/api/user/search?field=inviter_id&value=1', { cookie: ctx.adminCookie });
  assert.equal(r.status, 200);
  assert.ok(r.data.data.items.some((u) => u.username === ctx.user), JSON.stringify(r.data).slice(0, 200));
  const shortcut = await api('GET', '/api/user/?inviter_id=1', { cookie: ctx.adminCookie });
  assert.ok(shortcut.data.data.items.some((u) => u.username === ctx.user));
});

await ht('admin lookup rejects unwhitelisted query fields', async () => {
  const r = await api('GET', '/api/user/query?field=password_hash&value=x', { cookie: ctx.adminCookie });
  assert.equal(r.status, 400);
});

await ht('GET /api/user/aff is reachable and returns a code', async () => {
  const r = await api('GET', '/api/user/aff', { cookie: ctx.userCookie });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.success, true);
  assert.ok(String(r.data.data).length >= 4);
});

await ht('GET /api/user/self/groups is reachable and distinct from /api/user/groups', async () => {
  const r = await api('GET', '/api/user/self/groups', { cookie: ctx.userCookie });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.success, true);
  assert.ok(r.data.data.default && Number(r.data.data.default.ratio) > 0);
});

await ht('PUT /api/user/setting is reachable and persists settings', async () => {
  const r = await api('PUT', '/api/user/setting', {
    cookie: ctx.userCookie,
    body: { notify_type: 'webhook', webhook_url: 'https://example.test/gap030' },
  });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.success, true);
  const me = await api('GET', '/api/user/self', { cookie: ctx.userCookie });
  assert.equal(JSON.parse(me.data.data.setting).notify_type, 'webhook');
});

await ht('email change without a verification code is refused', async () => {
  const before = await api('GET', '/api/user/self', { cookie: ctx.userCookie });
  const r = await api('PUT', '/api/user/self/email', {
    cookie: ctx.userCookie, body: { email: 'takeover@example.test' },
  });
  assert.equal(r.data.success, false);
  const after = await api('GET', '/api/user/self', { cookie: ctx.userCookie });
  assert.equal(after.data.data.email, before.data.data.email);
});

await ht('admin detail and list expose the new fields without hashes', async () => {
  const one = await api('GET', '/api/user/' + ctx.userId, { cookie: ctx.adminCookie });
  assert.equal(one.status, 200);
  assert.equal(one.data.data.display_name, 'Gap030 ' + STAMP);
  assert.equal(one.data.data.remark, 'note-' + STAMP);
  assert.ok(Object.hasOwn(one.data.data, 'auth_version'));
  assert.ok(!Object.hasOwn(one.data.data, 'password_hash'));
  const list = await api('GET', '/api/user/?page=1&page_size=100', { cookie: ctx.adminCookie });
  assert.equal(list.status, 200);
  assert.ok(list.data.data.items.every((u) => u.display_name !== undefined));
});

await ht('DELETE /api/user/self soft-deletes and hides the account', async () => {
  const r = await api('DELETE', '/api/user/self', { cookie: ctx.userCookie });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const me = await api('GET', '/api/user/self', { cookie: ctx.userCookie });
  assert.equal(me.status, 401);
  const adminDetail = await api('GET', '/api/user/' + ctx.userId, { cookie: ctx.adminCookie });
  assert.equal(adminDetail.status, 404);
  const list = await api('GET', '/api/user/?page=1&page_size=100', { cookie: ctx.adminCookie });
  assert.ok(!list.data.data.items.some((u) => u.username === ctx.user));
  const login = await api('POST', '/api/user/login', {
    body: { username: ctx.user, password: 'GapPass123!' },
  });
  assert.equal(login.data.success, false);
});

await ht('auth_version bump invalidates older sessions', async () => {
  const name = 'g030v' + STAMP;
  const reg = await api('POST', '/api/user/register', {
    body: { username: name, password: 'GapPass123!' },
  });
  assert.equal(reg.data.success, true);
  const login = await api('POST', '/api/user/login', {
    body: { username: name, password: 'GapPass123!' },
  });
  const cookie = cookieOf(login);
  const invalidate = await api('POST', '/api/user/auth/invalidate', { cookie });
  assert.equal(invalidate.status, 200, JSON.stringify(invalidate.data));
  const stale = await api('GET', '/api/user/self', { cookie });
  assert.equal(stale.status, 401);
  const detail = await api('GET', '/api/user/' + reg.data.data.id, { cookie: ctx.adminCookie });
  assert.ok(Number(detail.data.data.auth_version) >= 2);
  // v1 session timestamps have one-second granularity; the bump writes a
  // future second so wait past it before proving a fresh login works.
  await new Promise((r) => setTimeout(r, 1100));
  const again = await api('POST', '/api/user/login', {
    body: { username: name, password: 'GapPass123!' },
  });
  assert.equal(again.data.success, true);
});

}

console.log(`\nGAP-030: ${pass} passed, ${fail} failed`);
console.log(`GAP-030 HTTP: ${hp} passed, ${hf} failed${process.env.BASE_URL ? '' : ' (skipped: BASE_URL unset)'}`);
if (fail || hf || wf) process.exit(1);
