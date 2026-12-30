// GAP-023 wiring acceptance — panel access tokens (PAT) in src/index.js.
//
// Fully in-process: the real Worker entry (src/index.js) is driven through
// worker.fetch(), on top of a node:sqlite D1 shim with a seeded fake database.
// No wrangler instance, no port, no network — and therefore no self-gate and
// no short-circuit path: all assertions always run, whatever the environment.
//
// It exercises only the integration points owned by index.js:
//   * patAuthGate runs before every /api/* route and fails closed,
//   * the PAT identity wins over a session cookie and is reused (no double
//     lookup, no identity mixing),
//   * /api/user/access_tokens* is a session-only surface,
//   * the module's route table stays the source of truth for scope checks.
//
// usage: node tests/test_gap023_pat_wiring.mjs

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import worker from '../src/index.js';
import * as db from '../src/db.js';
import { hashPassword } from '../src/lib.js';
import { applyAuthSchema } from '../src/auth/schema.js';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const SCHEMA = readFileSync(join(here, '..', 'schema.sql'), 'utf8');
const SECRET = 'dev-only-insecure-secret-change-me';
const ORIGIN = 'http://gw.test';
const ctx = { waitUntil() {}, passThroughOnException() {} };

// Seed credentials are fixed constants now (no env: the seeded D1 is ours).
const ADMIN = { username: 'admin', password: 'AdminPass123!' };
const DEMO = { username: 'demo', password: 'DemoPass123' };

// R2: node:sqlite hands out a single connection, so overlapping batch() calls
// would nest BEGIN and throw "cannot start a transaction within a transaction";
// the worker's user-critical gate swallows that error (fail-open), so the suite
// could go green for the wrong reason. production D1 pools transactions, so
// serialising here reproduces the platform rather than weakening the test.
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

// index.js keeps one lazily-created schema promise per isolate. Resolve it on a
// throwaway binding so the seeded database below owns exactly schema.sql plus
// the auth schema (same warm-up as tests/test_gap023_access_tokens.mjs).
{
  const warm = serialiseBatch(createFakeD1());
  await worker.fetch(new Request(`${ORIGIN}/api/user/self`), { DB: warm }, ctx);
}

const DB = serialiseBatch(createFakeD1());
DB._exec(SCHEMA);
const env = { DB, JWT_SECRET: SECRET, APP_NAME: 'NewAPI' };
await applyAuthSchema(env);
await db.createUser(DB, {
  username: ADMIN.username, password_hash: await hashPassword(ADMIN.password), role: 10,
  aff_code: 'PATADMIN', quota: 1000000,
});
await db.createUser(DB, {
  username: DEMO.username, password_hash: await hashPassword(DEMO.password), role: 1,
  aff_code: 'PATUSER', quota: 1000,
});

let passed = 0, failed = 0;
const failures = [];
// R2 evidence: swallow nothing, but keep a copy of everything the Worker logs on
// stderr so the suite can prove no nested-transaction (or fail-open) happened.
const errorLog = [];
const realError = console.error.bind(console);
console.error = (...args) => { errorLog.push(args.map((a) => String(a)).join(' ')); realError(...args); };

async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok ${passed + failed} - ${name}`); }
  catch (e) { failed++; failures.push([name, e]); console.log(`not ok ${passed + failed} - ${name}\n  ${e?.message || e}`); }
}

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

async function call(method, path, { body, session, token, headers = {} } = {}) {
  const h = { ...headers };
  if (body !== undefined) h['content-type'] = 'application/json';
  if (session) h.cookie = session.header();
  if (token) h.authorization = `Bearer ${token}`;
  const res = await worker.fetch(new Request(ORIGIN + path, {
    method, headers: h, body: body === undefined ? undefined : JSON.stringify(body),
  }), env, ctx);
  session?.absorb(res);
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: res.status, data };
}

async function login(cred) {
  const s = jar();
  const r = await call('POST', '/api/user/login', { body: cred, session: s });
  assert.equal(r.status, 200, `login ${cred.username}`);
  assert.equal(r.data?.success, true, `login body: ${JSON.stringify(r.data)}`);
  return s;
}

const admin = await login(ADMIN);
const demo = await login(DEMO);
const created = [];

async function issue(session, body) {
  const r = await call('POST', '/api/user/access_tokens', { body, session });
  assert.equal(r.status, 200, `issue ${JSON.stringify(body)} -> ${r.status} ${JSON.stringify(r.data)}`);
  assert.equal(r.data?.success, true);
  created.push({ session, id: r.data.data.item.id });
  return r.data.data;
}

// ---------------------------------------------------------------------------
await t('access-token management requires a dashboard session', async () => {
  const anon = await call('GET', '/api/user/access_tokens');
  assert.equal(anon.status, 401, 'anonymous is unauthorized');

  const token = (await issue(admin, { name: 'session-only', scopes: ['profile:read'] })).token;
  const viaPat = await call('GET', '/api/user/access_tokens', { token });
  assert.equal(viaPat.status, 403, 'a PAT cannot manage PATs');
  assert.equal(viaPat.data?.code, 'ACCESS_TOKEN_SESSION_REQUIRED');

  const catalogViaPat = await call('GET', '/api/user/access_tokens/catalog', { token });
  assert.equal(catalogViaPat.status, 403, 'catalog is session-only too');
});

// ---------------------------------------------------------------------------
await t('catalog lists grantable scopes and limits', async () => {
  const r = await call('GET', '/api/user/access_tokens/catalog', { session: admin });
  assert.equal(r.status, 200);
  const d = r.data.data;
  assert.ok(Array.isArray(d.scopes) && d.scopes.includes('profile:read'));
  assert.equal(d.max_tokens, 20);
  assert.equal(d.default_expiry_days, 30);
});

// ---------------------------------------------------------------------------
await t('scope dictionary exposes resources', async () => {
  const r = await call('GET', '/api/user/access_tokens/scopes', { session: demo });
  assert.equal(r.status, 200);
  const resources = r.data.data.resources;
  assert.ok(Array.isArray(resources) && resources.length > 0);
  assert.ok(resources.every((x) => typeof x.resource === 'string' && Array.isArray(x.actions)));
});

// ---------------------------------------------------------------------------
let adminToken = '';
let adminTokenId = 0;
await t('creation returns the raw token exactly once, scopes normalized', async () => {
  const data = await issue(admin, { name: 'gap023-admin', scopes: ['profile:read', 'api_key:read', 'profile:read'] });
  assert.match(data.token, /^pat-[A-Za-z0-9]{44}$/);
  adminToken = data.token; adminTokenId = data.item.id;
  assert.deepEqual(data.item.scopes, ['api_key:read', 'profile:read'], 'sorted + unique');
  assert.ok(data.item.token_hint.startsWith('pat-'));
  assert.ok(!data.item.token_hint.includes(data.token.slice(12, 20)), 'hint never carries the secret');
  assert.equal(data.item.expires_at, 0);
});

// ---------------------------------------------------------------------------
await t('list hides hashes and reports metadata', async () => {
  const r = await call('GET', '/api/user/access_tokens', { session: admin });
  assert.equal(r.status, 200);
  const items = r.data.data.items;
  const mine = items.find((x) => x.id === adminTokenId);
  assert.ok(mine, 'issued token is listed');
  assert.equal(mine.token_hint.endsWith(adminToken.slice(-4)), true);
  assert.ok(!('token_hash' in mine) && !('token' in mine), 'no secret material in list');
});

// ---------------------------------------------------------------------------
await t('PAT authenticates and is tracked', async () => {
  const r = await call('GET', '/api/user/self', { token: adminToken });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.data.username, ADMIN.username);

  const list = await call('GET', '/api/user/access_tokens', { session: admin });
  const mine = list.data.data.items.find((x) => x.id === adminTokenId);
  assert.ok(mine.last_used_at > 0, 'last_used_at updated');
});

// ---------------------------------------------------------------------------
await t('PAT fails closed on undeclared / session-only routes', async () => {
  const manage = await call('DELETE', `/api/user/access_tokens/${adminTokenId}`, { token: adminToken });
  assert.equal(manage.status, 403);
  assert.equal(manage.data?.code, 'ACCESS_TOKEN_SESSION_REQUIRED');

  // /api/user/login is not declared in the route table: a PAT must not be able
  // to drive the login surface either.
  const login = await call('POST', '/api/user/login', { body: ADMIN, token: adminToken });
  assert.equal(login.status, 403);
});

// ---------------------------------------------------------------------------
await t('scope check enforces the missing scope', async () => {
  const r = await call('GET', '/api/log/self/stat', { token: adminToken });
  assert.equal(r.status, 403);
  assert.equal(r.data?.code, 'ACCESS_TOKEN_SCOPE_FORBIDDEN');
  assert.equal(r.data?.scope, 'usage:read');
});

// ---------------------------------------------------------------------------
await t('malformed and unknown tokens are rejected before routing', async () => {
  const malformed = await call('GET', '/api/user/self', { token: 'pat-short' });
  assert.equal(malformed.status, 401);
  assert.equal(malformed.data?.code, 'AUTH_TOKEN_INVALID');

  const unknown = await call('GET', '/api/user/self', { token: 'pat-' + 'a'.repeat(44) });
  assert.equal(unknown.status, 401);
  assert.equal(unknown.data?.code, 'AUTH_TOKEN_INVALID');

  const notPat = await call('GET', '/api/user/self', { token: 'sk-abcdef' });
  assert.equal(notPat.status, 401, 'sk- keys must not authenticate the dashboard');
});

// ---------------------------------------------------------------------------
await t('creation validates name and expiry', async () => {
  const noName = await call('POST', '/api/user/access_tokens', { body: { name: '', scopes: [] }, session: admin });
  assert.equal(noName.status, 400);
  assert.equal(noName.data?.code, 'ACCESS_TOKEN_NAME_INVALID');

  const soon = await call('POST', '/api/user/access_tokens', {
    body: { name: 'soon', scopes: [], expires_at: Math.floor(Date.now() / 1000) + 60 }, session: admin,
  });
  assert.equal(soon.status, 400);
  assert.equal(soon.data?.code, 'ACCESS_TOKEN_EXPIRY_INVALID');

  const unknownScope = await call('POST', '/api/user/access_tokens', { body: { name: 'x', scopes: ['nope:nope'] }, session: admin });
  assert.equal(unknownScope.status, 400);
  assert.equal(unknownScope.data?.code, 'ACCESS_TOKEN_SCOPE_INVALID');
});

// ---------------------------------------------------------------------------
let demoToken = '';
let demoTokenId = 0;
await t('a non-admin cannot grant itself admin scopes', async () => {
  const data = await issue(demo, { name: 'gap023-demo', scopes: ['profile:read'] });
  demoToken = data.token; demoTokenId = data.item.id;
  assert.match(demoToken, /^pat-/);

  const escalate = await call('PATCH', `/api/user/access_tokens/${demoTokenId}`, {
    body: { scopes: ['option:write'] }, session: demo,
  });
  assert.equal(escalate.status, 403, JSON.stringify(escalate.data));
  assert.equal(escalate.data?.code, 'ACCESS_TOKEN_SCOPE_FORBIDDEN');

  const target = await call('POST', '/api/user/access_tokens', {
    body: { name: 'escalate', scopes: ['option:write'] }, session: demo,
  });
  assert.equal(target.status, 403, 'forbidden scopes cannot be issued at all');
});

// ---------------------------------------------------------------------------
await t('owner can rename and re-scope a token', async () => {
  const r = await call('PATCH', `/api/user/access_tokens/${demoTokenId}`, {
    body: { name: 'gap023-demo-renamed', scopes: ['profile:read', 'usage:read'] }, session: demo,
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.data.name, 'gap023-demo-renamed');
  assert.deepEqual(r.data.data.scopes, ['profile:read', 'usage:read']);

  const usable = await call('GET', '/api/log/self/stat', { token: demoToken });
  assert.equal(usable.status, 200, 'newly granted scope takes effect immediately');
});

// ---------------------------------------------------------------------------
await t('deletion is owner-scoped and returns 404 for foreign ids', async () => {
  const foreign = await call('DELETE', `/api/user/access_tokens/${demoTokenId}`, { session: admin });
  assert.equal(foreign.status, 404);
  assert.equal(foreign.data?.code, 'ACCESS_TOKEN_NOT_FOUND');

  const self = await call('DELETE', `/api/user/access_tokens/${demoTokenId}`, { session: demo });
  assert.equal(self.status, 200);
});

// ---------------------------------------------------------------------------
await t('a deleted token stops working immediately', async () => {
  const r = await call('GET', '/api/user/self', { token: demoToken });
  assert.equal(r.status, 401);
  assert.equal(r.data?.code, 'AUTH_TOKEN_INVALID');
});

// ---------------------------------------------------------------------------
await t('expiring tokens are issued with their expiry', async () => {
  const future = Math.floor(Date.now() / 1000) + 7200;
  const data = await issue(admin, { name: 'gap023-expiring', scopes: [], expires_at: future });
  assert.equal(Number(data.item.expires_at), future);
  const r = await call('GET', '/api/user/self', { token: data.token });
  assert.equal(r.status, 403, 'no scopes: route is still enforced');
  const del = await call('DELETE', `/api/user/access_tokens/${data.item.id}`, { session: admin });
  assert.equal(del.status, 200);
});

// ---------------------------------------------------------------------------
await t('PAT identity wins over the cookie and never falls back', async () => {
  const r = await call('GET', '/api/user/self', { session: demo, token: adminToken });
  assert.equal(r.status, 200);
  assert.equal(r.data.data.username, ADMIN.username, 'PAT user, not cookie user');

  const cookieOnly = await call('GET', '/api/user/self', { session: demo });
  assert.equal(cookieOnly.data.data.username, DEMO.username, 'cookie path unchanged');

  const invalid = await call('GET', '/api/user/self', { session: admin, token: 'pat-' + 'b'.repeat(44) });
  assert.equal(invalid.status, 401);
  assert.equal(invalid.data?.code, 'AUTH_TOKEN_INVALID');
});

// ---------------------------------------------------------------------------
// R2 self-proof: the serialised batch wrapper (above) must keep node:sqlite out
// of nested transactions, and the worker must not have failed anything open.
await t('serialised batch keeps node:sqlite free of nested transactions', async () => {
  const nested = errorLog.filter((line) => /cannot start a transaction|failed open/i.test(line));
  assert.deepEqual(nested, [], 'no nested transaction / fail-open log line');
  const alive = await call('GET', '/api/user/access_tokens', { session: admin });
  assert.equal(alive.status, 200, 'database still answers after the whole suite');
});

// ---------------------------------------------------------------------------
for (const c of created) {
  await call('DELETE', `/api/user/access_tokens/${c.id}`, { session: c.session }).catch(() => {});
}

console.log(`\n${passed}/${passed + failed} passed`);
if (failed) {
  for (const [name, e] of failures) console.error(`\n${name}\n${e?.stack || e}`);
  process.exit(1);
}
