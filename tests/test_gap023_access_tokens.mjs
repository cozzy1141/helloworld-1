// GAP-023 · access tokens & scopes — lifecycle, legacy cleanup, audit,
// permission-scope parity and PAT/session isolation.
//
//   node tests/test_gap023_access_tokens.mjs
//
// Fully in-process: the real Worker entry (src/index.js), the real PAT module
// and a node:sqlite D1 shim. No wrangler instance is required.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import worker from '../src/index.js';
import * as db from '../src/db.js';
import { hashPassword } from '../src/lib.js';
import { applyAuthSchema } from '../src/auth/schema.js';
import {
  handleAccessTokenRoutes, revokeLegacyAccessToken, authenticateAccessToken,
  permissionScopeParity, routeRule, KIND_SESSION, hashToken, PAT_PREFIX,
} from '../src/auth/access_token.js';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const SCHEMA = readFileSync(join(here, '..', 'schema.sql'), 'utf8');
const INDEX = readFileSync(join(here, '..', 'src/index.js'), 'utf8');
const PKG = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8'));
const SECRET = 'dev-only-insecure-secret-change-me';
const ctx = { waitUntil() {}, passThroughOnException() {} };

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`  PASS ${name}`); }
  catch (e) { failed++; console.error(`  FAIL ${name}\n       ${e.stack || e.message}`); }
}

// The lazy schema singleton in index.js is shared per isolate. Warm it on a
// throwaway DB with a serialised batch wrapper (node:sqlite has one connection;
// production D1 uses a pool).
{
  const warm = createFakeD1();
  const batch = warm.batch.bind(warm);
  let queue = Promise.resolve();
  warm.batch = (...args) => {
    const p = queue.then(() => batch(...args));
    queue = p.catch(() => {});
    return p;
  };
  await worker.fetch(new Request('http://gw.test/api/user/self'), { DB: warm }, ctx);
}

const DB = createFakeD1();
DB._exec(SCHEMA);
const env = { DB, JWT_SECRET: SECRET, APP_NAME: 'NewAPI' };
await applyAuthSchema(env);
const admin = await db.createUser(DB, {
  username: 'pat-admin', password_hash: await hashPassword('Passw0rd!'), role: 10,
  aff_code: 'PATADMIN', quota: 1000000,
});
const demo = await db.createUser(DB, {
  username: 'pat-user', password_hash: await hashPassword('Passw0rd!'), role: 1,
  aff_code: 'PATUSER', quota: 1000,
});
const sessionCtx = (user) => ({
  sessionAuth: { ok: true, mode: 'session', userId: user.id }, user, requestId: 'req-gap023',
});

function url(path) { return new URL(`http://gw.test${path}`); }
function request(method, path, body) {
  return new Request(`http://gw.test${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
async function handle(method, path, user, body) {
  const out = await handleAccessTokenRoutes(request(method, path, body), env, url(path), sessionCtx(user));
  return { status: out.status, body: out.body };
}
async function call(method, path, { token, cookie } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (cookie) headers.cookie = cookie;
  const res = await worker.fetch(new Request(`http://gw.test${path}`, { method, headers }), env, ctx);
  let body = null;
  try { body = await res.json(); } catch { /* non-json */ }
  return { status: res.status, body };
}
async function auditRows() {
  return (await DB.prepare('SELECT * FROM access_token_audit ORDER BY id').all()).results;
}

console.log('== GAP-023 existing-work anchors ==');

await t('PAT module, middleware, route segment and wiring test are all present', () => {
  for (const path of [
    'src/auth/access_token.js', 'src/auth/least_privilege.js',
    'tests/test_access_token.mjs', 'tests/test_gap023_pat_wiring.mjs',
  ]) assert.ok(readFileSync(join(here, '..', path), 'utf8').length > 100, path);
  assert.match(INDEX, /from '\.\/auth\/access_token\.js'/);
  assert.match(INDEX, /patAuthGate\(request, env\)/);
  assert.match(INDEX, /sub === 'access_tokens'/);
  assert.match(PKG.scripts['test:unit'], /tests\/test_gap023_access_tokens\.mjs/);
});

await t('scope table matches GAP-024 permission guard (no @casbin/casbin at runtime)', () => {
  const parity = permissionScopeParity();
  assert.equal(parity.ok, true, JSON.stringify(parity));
  assert.ok(parity.count >= 50);
  assert.deepEqual(routeRule('GET', '/api/authz/catalog'), { kind: 'scope', scope: 'authz:read' });
  assert.deepEqual(routeRule('DELETE', '/api/channel/5'), { kind: 'scope', scope: 'channel:sensitive_write' });
  assert.equal(routeRule('DELETE', '/api/user/access_tokens/legacy').kind, KIND_SESSION);
  assert.equal(routeRule('GET', '/api/user/access_tokens').kind, KIND_SESSION);
  const pkg = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8'));
  assert.ok(!JSON.stringify(pkg).includes('casbin'), 'no casbin runtime dependency');
});

console.log('== lifecycle ==');

let raw = '';
let tokenId = 0;
await t('POST creates a bearer token; only a fingerprint is stored', async () => {
  const r = await handle('POST', '/api/user/access_tokens', admin,
    { name: 'gap023', scopes: ['profile:read', 'profile:read', 'api_key:read'] });
  assert.equal(r.status, 200, JSON.stringify(r));
  assert.match(r.body.data.token, /^pat-[A-Za-z0-9]{44}$/);
  raw = r.body.data.token; tokenId = r.body.data.item.id;
  assert.deepEqual(r.body.data.item.scopes, ['api_key:read', 'profile:read']);
  const row = await DB.prepare('SELECT * FROM auth_access_tokens WHERE id = ?').bind(tokenId).first();
  assert.equal(row.token_hash, await hashToken(raw));
  assert.equal(row.token_hint.endsWith(raw.slice(-4)), true);
  assert.ok(!JSON.stringify(row).includes(raw));
});

await t('GET list and catalog/scopes return upstream-shaped data', async () => {
  const list = await handle('GET', '/api/user/access_tokens', admin);
  assert.equal(list.status, 200);
  assert.ok(list.body.data.items.find((x) => x.id === tokenId));
  assert.equal(list.body.data.max_tokens, 20);
  assert.equal(list.body.data.default_expiry_days, 30);
  const catalog = await handle('GET', '/api/user/access_tokens/catalog', admin);
  assert.equal(catalog.status, 200);
  assert.ok(catalog.body.data.scopes.includes('channel:sensitive_write'));
  const scopes = await handle('GET', '/api/user/access_tokens/scopes', demo);
  assert.equal(scopes.status, 200);
  assert.ok(scopes.body.data.resources.some((r) => r.resource === 'channel'));
});

await t('unknown and ungrantable scopes are refused at creation', async () => {
  const bad = await handle('POST', '/api/user/access_tokens', admin,
    { name: 'bad', scopes: ['not:a:scope'] });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.code, 'ACCESS_TOKEN_SCOPE_INVALID');
  const forbidden = await handle('POST', '/api/user/access_tokens', demo,
    { name: 'escalate', scopes: ['user:read'] });
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.body.code, 'ACCESS_TOKEN_SCOPE_FORBIDDEN');
  const cap = await DB.prepare('SELECT COUNT(*) AS n FROM auth_access_tokens WHERE user_id = ?').bind(demo.id).first();
  assert.equal(cap.n, 0, 'a rejected create never writes a row');
});

await t('PATCH renames / re-scopes immediately; invalid scopes are refused', async () => {
  const bad = await handle('PATCH', `/api/user/access_tokens/${tokenId}`, admin,
    { scopes: ['bogus:scope'] });
  assert.equal(bad.body.code, 'ACCESS_TOKEN_SCOPE_INVALID');
  const r = await handle('PATCH', `/api/user/access_tokens/${tokenId}`, admin,
    { name: 'gap023-renamed', scopes: ['profile:read', 'usage:read'] });
  assert.equal(r.status, 200);
  assert.equal(r.body.data.name, 'gap023-renamed');
  assert.deepEqual(r.body.data.scopes, ['profile:read', 'usage:read']);
  const auth = await authenticateAccessToken(env, new Request('http://gw.test/api/log/self/stat', {
    headers: { authorization: `Bearer ${raw}` },
  }));
  assert.equal(auth.ok, true);
  assert.ok(auth.scopes.includes('usage:read'));
});

console.log('== PAT versus sessions, audit and revocation ==');

await t('PAT authenticates without a cookie and never touches auth_sessions', async () => {
  const before = (await DB.prepare('SELECT COUNT(*) AS n FROM auth_sessions').first()).n;
  const r = await call('GET', '/api/user/self', { token: raw });
  assert.equal(r.status, 200, JSON.stringify(r));
  assert.equal(r.body.data.username, admin.username);
  const after = (await DB.prepare('SELECT COUNT(*) AS n FROM auth_sessions').first()).n;
  assert.equal(after, before, 'PAT lookup created no dashboard session');
  const denied = await call('GET', '/api/user/access_tokens', { token: raw });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.code, 'ACCESS_TOKEN_SESSION_REQUIRED');
});

await t('AccessTokenAudit records success and scope-denied rejections', async () => {
  const denied = await call('GET', '/api/log/search', { token: raw });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.code, 'ACCESS_TOKEN_SCOPE_FORBIDDEN');
  const rows = await auditRows();
  const okRow = rows.find((x) => x.path === '/api/user/self' && x.status === 200);
  assert.ok(okRow, 'a successful PAT request is audited');
  assert.equal(okRow.auth_method, 'access_token');
  assert.equal(okRow.token_ref, await hashToken(raw), 'audit stores a fingerprint');
  assert.ok(!JSON.stringify(okRow).includes(raw));
  const deniedRow = rows.find((x) => x.path === '/api/log/search' && x.status === 403);
  assert.ok(deniedRow, 'a rejected PAT request is audited');
  assert.equal(deniedRow.failure_reason, 'ACCESS_TOKEN_SCOPE_FORBIDDEN');
  assert.equal(deniedRow.required_scope, 'log:read');
  await call('GET', '/config');
  assert.equal((await auditRows()).length, rows.length, 'non-PAT requests write no audit row');
});

await t('DELETE revokes immediately and is audited as a security operation', async () => {
  const r = await handle('DELETE', `/api/user/access_tokens/${tokenId}`, admin);
  assert.equal(r.status, 200);
  const after = await call('GET', '/api/user/self', { token: raw });
  assert.equal(after.status, 401);
  assert.equal(after.body.code, 'AUTH_TOKEN_INVALID', 'revocation is not expiry-based');
  const rows = await auditRows();
  assert.ok(rows.some((x) => x.action === 'access_token.revoke' && x.category === 'security'));
  assert.ok(rows.some((x) => x.path === '/api/user/self' && x.status === 401));
  const foreign = await handle('DELETE', `/api/user/access_tokens/${tokenId}`, demo);
  assert.equal(foreign.status, 404);
  assert.equal(foreign.body.code, 'ACCESS_TOKEN_NOT_FOUND');
});

await t('DELETE /legacy is session-only and cleans a legacy column when present', async () => {
  const retired = await revokeLegacyAccessToken(env, admin);
  assert.equal(retired.ok, false);
  assert.equal(retired.code, 'ACCESS_TOKEN_NOT_FOUND');
  const sessionOnly = await call('DELETE', '/api/user/access_tokens/legacy');
  assert.equal(sessionOnly.status, 401, 'legacy cleanup is not anonymous');
  DB._exec('ALTER TABLE users ADD COLUMN access_token TEXT NOT NULL DEFAULT \'\'');
  const legacy = `legacy-${'x'.repeat(40)}`;
  await DB.prepare('UPDATE users SET access_token = ? WHERE id = ?').bind(legacy, admin.id).run();
  const cleaned = await handle('DELETE', '/api/user/access_tokens/legacy', admin);
  assert.equal(cleaned.status, 200, JSON.stringify(cleaned));
  assert.equal(cleaned.body.data.legacy, true);
  const row = await DB.prepare('SELECT access_token FROM users WHERE id = ?').bind(admin.id).first();
  assert.equal(row.access_token, '');
  const again = await handle('DELETE', '/api/user/access_tokens/legacy', admin);
  assert.equal(again.status, 404, 'cleanup is idempotent');
});

console.log(`\n${passed}/${passed + failed} passed`);
if (failed) process.exit(1);
