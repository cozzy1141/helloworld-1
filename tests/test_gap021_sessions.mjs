// newapi · GAP-021(new-api) session management regression suite.
// Run with `node tests/test_gap021_sessions.mjs` (also in package.json test:unit).
//
// Covers: sid/av pinning in signSession, login-issued sid, refresh rotation,
// logout revocation, revoke-others, auth_version bump on password change,
// revoked-session rejection, and the GAP-050 KV hot path (no table scan).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import {
  signSession, verifySession, clearCookieHeader,
} from '../src/lib.js';
import { bindKV, CACHE_KEYS } from '../src/hotpath_cache.js';
import * as sessions from '../src/user_sessions.js';
import * as userFieldEndpoints from '../src/users/field_endpoints.js';
import * as userSelf from '../src/users/self_account.js';
import { routeRule, KIND_SESSION } from '../src/auth/access_token.js';

const SCHEMA = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
const SECRET = 'gap021-test-secret';
let pass = 0, fail = 0;
async function ta(name, fn) {
  try { await fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}

function fakeKV() {
  const map = new Map();
  const counts = { get: 0, put: 0, delete: 0 };
  return {
    counts,
    async get(key, type) {
      counts.get++;
      if (!map.has(key)) return null;
      const raw = map.get(key);
      return type === 'json' ? JSON.parse(raw) : raw;
    },
    async put(key, value) { counts.put++; map.set(key, String(value)); },
    async delete(key) { counts.delete++; map.delete(key); },
    has: (key) => map.has(key),
  };
}

function fresh() {
  const DB = createFakeD1();
  DB._exec(SCHEMA);
  // auth_user_versions is created lazily by src/auth/schema.js in the Worker.
  DB._exec('CREATE TABLE IF NOT EXISTS auth_user_versions (user_id INTEGER PRIMARY KEY, auth_version INTEGER NOT NULL DEFAULT 1, updated_at INTEGER)');
  DB.prepare(`INSERT INTO users (id, username, password_hash, email, role, status, group_name, quota,
     used_quota, request_count, aff_code, created_at, updated_at)
     VALUES (?, ?, 'x', ?, 1, 1, 'default', 1000, 0, 0, '', 1, 1)`)
    .bind(1, 'alice', 'alice@x.test').run();
  DB.prepare(`INSERT INTO users (id, username, password_hash, email, role, status, group_name, quota,
     used_quota, request_count, aff_code, created_at, updated_at)
     VALUES (?, ?, 'x', ?, 1, 1, 'default', 1000, 0, 0, '', 1, 1)`)
    .bind(2, 'bob', 'bob@x.test').run();
  const KV = fakeKV();
  bindKV(DB, KV);
  const queries = { sessions: 0 };
  const nativePrepare = DB.prepare.bind(DB);
  DB.prepare = (sql) => {
    if (/FROM sessions/i.test(String(sql))) queries.sessions++;
    return nativePrepare(sql);
  };
  return { env: { DB, KV, JWT_SECRET: SECRET }, DB, KV, queries };
}

function req(cookie, method = 'GET') {
  return {
    method,
    headers: { get: (name) => (String(name).toLowerCase() === 'cookie' ? cookie : null) },
  };
}
const cookieOf = (res) => String(res.headers['set-cookie'] || '').split(';', 1)[0]
  .replace(/^newapi_session=/, '');
// Use the D1 API directly: tests/fake_d1_node_sqlite's q() convenience calls
// StatementSync.finalize(), which this Node build does not provide.
const one = (DB, sql, ...args) => DB.prepare(sql).bind(...args).first();

console.log('== GAP-021 sessions ==');

await ta('signSession pins sid + av while legacy payload stays v1', async () => {
  const token = await signSession(1, SECRET, 600, { sid: 'abc', av: 4 });
  const payload = await verifySession(token, SECRET);
  assert.equal(payload.uid, 1);
  assert.equal(payload.sid, 'abc');
  assert.equal(payload.av, 4);
  const legacy = await verifySession(await signSession(1, SECRET, 600), SECRET);
  assert.equal(legacy.sid, undefined);
  assert.equal(legacy.av, undefined);
  assert.ok(legacy.iat && legacy.exp > legacy.iat);
});

await ta('login-style session issuance writes a D1 row and a signed sid cookie', async () => {
  const { env, DB, KV } = fresh();
  const issued = await sessions.createSession(env, 1, req(null, 'POST'));
  const payload = await verifySession(issued.token, SECRET);
  assert.ok(payload.sid);
  assert.equal(payload.av, 1);
  const row = await one(DB, 'SELECT * FROM sessions WHERE sid = ?', payload.sid);
  assert.equal(Number(row.user_id), 1);
  assert.equal(Number(row.revoked), 0);
  assert.ok(row.created_at && row.last_active);
  assert.equal(KV.has(CACHE_KEYS.session(payload.sid)), true);
  const resolved = await sessions.resolveFromRequest(env, req(issued.cookie));
  assert.equal(resolved.ok, true);
  assert.equal(resolved.kind, 'session');
  assert.equal(resolved.sid, payload.sid);
});

await ta('refresh rotates the sid, revokes the old one and returns a new cookie', async () => {
  const { env, DB } = fresh();
  const first = await sessions.createSession(env, 1, req(null, 'POST'));
  const out = await sessions.handleSessionRoute(req(first.cookie, 'POST'), env, 'auth/refresh');
  assert.equal(out.status, 200);
  assert.equal(out.body.success, true);
  const freshCookie = out.headers['set-cookie'];
  const rotated = cookieOf({ headers: out.headers });
  assert.ok(rotated && rotated !== first.token);
  assert.equal((await sessions.identifySession(env, first.token)).code, 'AUTH_SESSION_REVOKED');
  assert.equal((await sessions.identifySession(env, rotated)).ok, true);
  assert.equal(Number((await one(DB, 'SELECT revoked FROM sessions WHERE sid = ?', first.sid)).revoked), 1);
  assert.equal(Number((await one(DB, 'SELECT revoked FROM sessions WHERE sid = ?', out.body.data.session.sid)).revoked), 0);
  assert.equal(out.body.data.access_token, rotated);
  assert.ok(freshCookie.includes('HttpOnly'));
});

await ta('logout revokes the current sid only and clears the cookie', async () => {
  const { env, DB } = fresh();
  const a = await sessions.createSession(env, 1, req(null, 'POST'));
  const b = await sessions.createSession(env, 1, req(null, 'POST'));
  const out = await sessions.handleSessionRoute(req(a.cookie, 'POST'), env, 'auth/logout');
  assert.equal(out.status, 200);
  assert.equal(out.headers['set-cookie'], clearCookieHeader());
  assert.equal((await sessions.identifySession(env, a.token)).code, 'AUTH_SESSION_REVOKED');
  assert.equal((await sessions.identifySession(env, b.token)).ok, true);
  const unlocked = await sessions.handleSessionRoute(req(a.cookie, 'POST'), env, 'auth/logout');
  assert.equal(unlocked.status, 200); // logout is idempotent
});

await ta('revoke-others leaves only the calling session live', async () => {
  const { env, DB } = fresh();
  const mine = await sessions.createSession(env, 1, req(null, 'POST'));
  const other = await sessions.createSession(env, 1, req(null, 'POST'));
  const otherUser = await sessions.createSession(env, 2, req(null, 'POST'));
  const out = await sessions.handleSessionRoute(req(mine.cookie, 'POST'), env, 'sessions/revoke-others');
  assert.equal(out.status, 200);
  assert.equal(out.body.data.revoked, 1);
  assert.equal((await sessions.identifySession(env, mine.token)).ok, true);
  assert.equal((await sessions.identifySession(env, other.token)).ok, false);
  assert.equal((await sessions.identifySession(env, otherUser.token)).ok, true); // another user's row is untouched
  const list = await sessions.handleSessionRoute(req(mine.cookie, 'GET'), env, 'sessions');
  assert.equal(list.status, 200);
  assert.equal(list.body.data.length, 2);
  assert.equal(list.body.data.filter((s) => !s.revoked).length, 1);
  assert.equal(list.body.data.find((s) => s.current).sid, mine.sid);
  assert.equal(Number((await one(DB, 'SELECT COUNT(*) n FROM sessions WHERE revoked = 0')).n), 2);
});

await ta('password change bumps users.auth_version, revokes other sessions, advances current', async () => {
  const { env, DB } = fresh();
  const current = await sessions.createSession(env, 1, req(null, 'POST'));
  const stale = await sessions.createSession(env, 1, req(null, 'POST'));
  const version = await userFieldEndpoints.bumpAndSyncAuthVersion(env.DB, 1);
  assert.ok(version >= 2);
  assert.equal(Number((await one(DB, 'SELECT auth_version FROM users WHERE id = 1')).auth_version), version);
  const advanced = await sessions.advanceCurrentSession(env, req(current.cookie, 'PUT'), 1, { reason: 'password_change' });
  assert.equal(advanced.av, version);
  assert.equal((await sessions.identifySession(env, stale.token)).code, 'AUTH_SESSION_REVOKED');
  assert.equal((await sessions.identifySession(env, current.token)).ok, true); // upstream advances the current session
  assert.equal(Number((await one(DB, 'SELECT auth_version FROM sessions WHERE sid = ?', current.sid)).auth_version), version);
  const renewed = cookieOf({ headers: { 'set-cookie': advanced.cookie } });
  assert.equal((await verifySession(renewed, SECRET)).av, version);
  // Explicit invalidation (or a password reset with no current session) drops
  // every remaining session, including the advanced one.
  await sessions.revokeAllUserSessions(env, 1, 'password_reset');
  assert.equal((await sessions.identifySession(env, current.token)).code, 'AUTH_SESSION_REVOKED');
  assert.equal((await sessions.identifySession(env, renewed)).code, 'AUTH_SESSION_REVOKED');
});

await ta('service-layer password change without a request revokes all sessions', async () => {
  const { env, DB } = fresh();
  const a = await sessions.createSession(env, 2, req(null, 'POST'));
  const b = await sessions.createSession(env, 2, req(null, 'POST'));
  const v = await userSelf.bumpAuthVersion(DB, 2);
  assert.equal(v, 1); // preserves the historical first-bump value
  assert.equal(Number((await one(DB, 'SELECT auth_version FROM users WHERE id = 2')).auth_version), 1);
  assert.equal((await sessions.identifySession(env, a.token)).code, 'AUTH_SESSION_REVOKED');
  assert.equal((await sessions.identifySession(env, b.token)).code, 'AUTH_SESSION_REVOKED');
});

await ta('a revoked sid cannot list sessions or mutate anyone else\'s', async () => {
  const { env } = fresh();
  const s = await sessions.createSession(env, 1, req(null, 'POST'));
  await sessions.revokeSessionById(env, 1, s.sid, 'test');
  const list = await sessions.handleSessionRoute(req(s.cookie, 'GET'), env, 'sessions');
  assert.equal(list.status, 403);
  assert.equal(list.body.error, 'AUTH_SESSION_REQUIRED');
  const del = await sessions.handleSessionRoute(req(s.cookie, 'DELETE'), env, `sessions/${s.sid}`);
  assert.equal(del.status, 403);
});

await ta('another user cannot revoke a session by id', async () => {
  const { env } = fresh();
  const mine = await sessions.createSession(env, 1, req(null, 'POST'));
  const theirs = await sessions.createSession(env, 2, req(null, 'POST'));
  const out = await sessions.handleSessionRoute(req(mine.cookie, 'DELETE'), env, `sessions/${theirs.sid}`);
  assert.equal(out.status, 404);
  assert.equal((await sessions.identifySession(env, theirs.token)).ok, true);
});

await ta('session lookups use the GAP-050 KV hot path and invalidation is immediate', async () => {
  const { env, KV, queries } = fresh();
  const s = await sessions.createSession(env, 1, req(null, 'POST'));
  await KV.delete(CACHE_KEYS.session(s.sid)); // force a cold read
  await sessions.identifySession(env, s.token); // cold: one D1 lookup
  const baseline = queries.sessions;
  assert.ok(baseline >= 1);
  for (let i = 0; i < 5; i++) {
    const verdict = await sessions.identifySession(env, s.token);
    assert.equal(verdict.ok, true);
  }
  assert.equal(queries.sessions, baseline, 'cache hit must not read sessions');
  await sessions.revokeSessionById(env, 1, s.sid, 'hotpath-test');
  assert.equal(KV.has(CACHE_KEYS.session(s.sid)), false);
  const after = await sessions.identifySession(env, s.token);
  assert.equal(after.code, 'AUTH_SESSION_REVOKED');
  assert.equal(queries.sessions > baseline, true, 'revocation is visible after cache drop');
});

await ta('PAT route table rejects session endpoints', async () => {
  for (const [method, path] of [
    ['GET', '/api/user/sessions'],
    ['DELETE', '/api/user/sessions/:sid'],
    ['POST', '/api/user/sessions/revoke-others'],
    ['POST', '/api/user/auth/refresh'],
    ['POST', '/api/user/auth/logout'],
  ]) {
    assert.equal(routeRule(method, path)?.kind, KIND_SESSION, `${method} ${path}`);
  }
});

console.log(`GAP-021 sessions: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
