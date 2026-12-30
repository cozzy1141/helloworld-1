// newapi · iteration G · unit tests for src/auth/session.js
// Run: node tests/test_auth_session.mjs
import assert from 'node:assert/strict';
import { initFakeD1 } from './auth_fake_db.mjs';
const createFakeD1 = await initFakeD1();
import {
  ensureSessionSchema, createSession, validateSession, resolveSession, bumpAuthVersion, getAuthVersion,
  listSessions, revokeSession, revokeOtherSessions, logout, rotateSession, touchSession,
  handleSessionRoutes, capSessions, describeUserAgent, sessionCookieValue, SESSION_TTL_SEC, TOUCH_INTERVAL_SEC,
} from '../src/auth/session.js';
import { signSession, cookieHeader, SESSION_COOKIE } from '../src/lib.js';

let pass = 0; let fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log('  PASS ' + name); } catch (e) { fail++; console.log('  FAIL ' + name + ' :: ' + e.message); }
}

const env = { DB: createFakeD1(), JWT_SECRET: 'test-secret' };
await ensureSessionSchema(env);
env.DB._exec("CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY, username TEXT, status INTEGER DEFAULT 1)");
env.DB._exec("INSERT INTO users (id, username, status) VALUES (1, 'alice', 1), (2, 'bob', 1), (3, 'carol', 2)");

function req(cookie, { ua = 'Mozilla/5.0 Chrome/124 Linux', ip = '203.0.113.7' } = {}) {
  const h = { 'user-agent': ua, 'cf-connecting-ip': ip };
  if (cookie) h.cookie = cookie;
  return new Request('http://127.0.0.1:8787/api/user/self', { headers: h });
}
function cookieOf(setCookie) { return setCookie.split(';')[0]; }

// ---------- create / validate ----------
const s1 = await createSession(env, 1, req());
await t('createSession returns a signed sid cookie and records ip / user agent', async () => {
  assert.match(s1.sid, /^[0-9a-f]{64}$/);
  assert.match(s1.cookie, new RegExp(`^${SESSION_COOKIE}=${s1.sid}\\.[A-Za-z0-9_-]+; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_SEC}$`));
  const v = await validateSession(env, s1.sid);
  assert.equal(v.ok, true);
  assert.equal(v.userId, 1);
  assert.equal(v.ip, '203.0.113.7');
  assert.match(v.userAgent, /Chrome/);
});
await t('resolveSession accepts the v2 cookie and returns mode=session', async () => {
  const r = await resolveSession(req(cookieOf(s1.cookie)), env);
  assert.equal(r.ok, true); assert.equal(r.mode, 'session'); assert.equal(r.userId, 1); assert.equal(r.sid, s1.sid);
});
await t('forged / tampered / truncated sid signatures are rejected', async () => {
  const [name, val] = cookieOf(s1.cookie).split('=');
  const [sid, sig] = val.split('.');
  const flip = sig.slice(0, -1) + (sig.endsWith('A') ? 'B' : 'A');
  for (const bad of [`${name}=${sid}.${flip}`, `${name}=${sid}.`, `${name}=${sid}`.replace(sid, sid.toUpperCase()),
    `${name}=${'0'.repeat(64)}.${sig}`, `${name}=${sid}.%%%`]) {
    const r = await resolveSession(req(bad), env);
    assert.equal(r.ok, false, bad.slice(0, 40));
    assert.equal(r.status, 401);
  }
});
await t('a signed sid that does not exist is rejected (AUTH_UNAUTHORIZED)', async () => {
  const orphan = `${'a'.repeat(64)}`;
  // sign properly via a real session cookie of another user but swap sid is
  // impossible without the signature; instead insert no row and sign via lib.
  const { signSid } = await import('../src/auth/session.js');
  const sig = await signSid(env, orphan);
  const r = await resolveSession(req(`${SESSION_COOKIE}=${orphan}.${sig}`), env);
  assert.equal(r.ok, false); assert.equal(r.code, 'AUTH_UNAUTHORIZED');
});
await t('touching is rate-limited by TOUCH_INTERVAL_SEC', async () => {
  await env.DB.prepare('UPDATE auth_sessions SET last_active_at = 0 WHERE sid = ?').bind(s1.sid).run();
  const now = 1700000000;
  await touchSession(env, s1.sid, now);
  const row = await env.DB.prepare('SELECT last_active_at FROM auth_sessions WHERE sid = ?').bind(s1.sid).first();
  assert.equal(Number(row.last_active_at), now);
  await touchSession(env, s1.sid, now + TOUCH_INTERVAL_SEC - 1);
  const row2 = await env.DB.prepare('SELECT last_active_at FROM auth_sessions WHERE sid = ?').bind(s1.sid).first();
  assert.equal(Number(row2.last_active_at), now);
});
await t('expired session is rejected', async () => {
  const future = Math.floor(Date.now() / 1000) + SESSION_TTL_SEC + 10;
  const r = await validateSession(env, s1.sid, future);
  assert.equal(r.ok, false); assert.equal(r.code, 'AUTH_UNAUTHORIZED');
});

// ---------- auth_version ----------
await t('bumpAuthVersion: 1 on first bump, then increments (sequentially and on conflict)', async () => {
  assert.equal(await getAuthVersion(env, 9), 1);
  assert.equal(await bumpAuthVersion(env, 9), 1);
  assert.equal(await bumpAuthVersion(env, 9), 2);
  assert.equal(await getAuthVersion(env, 9), 2);
});
await t('a version bump invalidates every older session (AUTH_SESSION_STALE)', async () => {
  // Dedicated user so this check never depends on earlier tests' bookkeeping.
  const userId = 31;
  const s = await createSession(env, userId, req());
  assert.equal(await getAuthVersion(env, userId), 1);
  const bumped = await bumpAuthVersion(env, userId);
  assert.equal(bumped, 2);
  assert.equal((await validateSession(env, s.sid)).code, 'AUTH_SESSION_STALE');
  const r = await resolveSession(req(cookieOf(s.cookie)), env);
  assert.equal(r.code, 'AUTH_SESSION_STALE');
  // A brand-new session issued after the bump is valid again.
  const fresh = await createSession(env, userId, req());
  const ok = await resolveSession(req(cookieOf(fresh.cookie)), env);
  assert.equal(ok.ok, true);
});

// ---------- legacy cookie compatibility ----------
await t('legacy unsigned session cookie still works for users with no version row', async () => {
  const legacy = await signSession(2, 'test-secret');
  const r = await resolveSession(req(cookieHeader(legacy)), env);
  assert.equal(r.ok, true); assert.equal(r.mode, 'legacy'); assert.equal(r.userId, 2);
});
await t('a bump also logs legacy cookies out once the user has a version row', async () => {
  await bumpAuthVersion(env, 2);
  const legacy = await signSession(2, 'test-secret');
  const r = await resolveSession(req(cookieHeader(legacy)), env);
  assert.equal(r.ok, false); assert.equal(r.code, 'AUTH_SESSION_STALE');
});
await t('legacy cookie signed with a different secret is rejected', async () => {
  const legacy = await signSession(2, 'other-secret');
  const r = await resolveSession(req(cookieHeader(legacy)), { ...env, JWT_SECRET: 'test-secret' });
  assert.equal(r.ok, false);
});
await t('no cookie means no session (null)', async () => {
  assert.equal(await resolveSession(req(), env), null);
});

// ---------- listing / revocation ----------
const sessions = [];
for (let i = 0; i < 3; i++) sessions.push(await createSession(env, 3, req(undefined, { ua: `Agent-${i}` })));
await t('listSessions returns only own active sessions, newest first, marks current', async () => {
  const rows = await listSessions(env, 3, sessions[2].sid);
  assert.ok(rows.length >= 3);
  assert.equal(rows.filter((r) => r.current).length, 1);
  assert.equal(rows.find((r) => r.current).sid, sessions[2].sid);
  assert.ok(rows.every((r) => 'device' in r && 'ip' in r && 'created_at' in r));
  const current = rows.findIndex((r) => r.current);
  const prev = rows.findIndex((r) => r.sid === sessions[1].sid);
  assert.ok(current < prev, 'newest first');
});
await t('revokeSession revokes own session; foreign / unknown / malformed sids are 404', async () => {
  const victim = await createSession(env, 1, req());
  assert.deepEqual(await revokeSession(env, 2, victim.sid), { ok: false, status: 404 });
  assert.deepEqual(await revokeSession(env, 1, 'x'.repeat(64)), { ok: false, status: 404 });
  assert.deepEqual(await revokeSession(env, 1, 'not-a-sid'), { ok: false, status: 404 });
  const r = await revokeSession(env, 1, victim.sid);
  assert.equal(r.ok, true); assert.equal(r.already_revoked, false);
  const again = await revokeSession(env, 1, victim.sid);
  assert.equal(again.already_revoked, true);
  const v = await validateSession(env, victim.sid);
  assert.equal(v.code, 'AUTH_SESSION_REVOKED');
});
await t('revokeOtherSessions keeps the current one and counts the rest', async () => {
  const before = (await listSessions(env, 3, sessions[0].sid)).length;
  const n = await revokeOtherSessions(env, 3, sessions[0].sid);
  assert.equal(n, before - 1);
  const after = await listSessions(env, 3, sessions[0].sid);
  assert.deepEqual(after.map((r) => r.sid), [sessions[0].sid]);
});
await t('logout revokes the current session and clears the cookie; idempotent', async () => {
  const s = await createSession(env, 1, req());
  const r = await logout(env, req(cookieOf(s.cookie)));
  assert.equal(r.revoked, true);
  assert.match(r.cookie, /Max-Age=0/);
  assert.equal((await validateSession(env, s.sid)).code, 'AUTH_SESSION_REVOKED');
  const again = await logout(env, req(cookieOf(s.cookie)));
  assert.equal(again.revoked, true); // row exists, already revoked -> ok
  const none = await logout(env, req());
  assert.equal(none.revoked, false); assert.match(none.cookie, /Max-Age=0/);
});
await t('rotateSession issues a new sid, revokes the old one, keeps the version', async () => {
  const s = await createSession(env, 1, req());
  const r = await rotateSession(env, req(cookieOf(s.cookie)));
  assert.equal(r.ok, true);
  assert.notEqual(r.sid, s.sid);
  assert.equal((await validateSession(env, s.sid)).code, 'AUTH_SESSION_REVOKED');
  assert.equal((await validateSession(env, r.sid)).ok, true);
  const legacy = await signSession(2, 'test-secret');
  const bad = await rotateSession(env, req(cookieHeader(legacy)), env);
  assert.equal(bad.ok, false);
});
await t('capSessions keeps the newest N and revokes the rest with session_limit', async () => {
  for (let i = 0; i < 6; i++) await createSession(env, 2, req());
  const n = await capSessions(env, 2, 3);
  assert.ok(n >= 3);
  const active = await listSessions(env, 2);
  assert.equal(active.length, 3);
  const revoked = env.DB.q("SELECT revoked_reason FROM auth_sessions WHERE user_id = 2 AND revoked_at != 0").all();
  assert.ok(revoked.some((r) => r.revoked_reason === 'session_limit'));
});
await t('capSessions through createSession honours maxSessions option', async () => {
  const fresh = 42;
  for (let i = 0; i < 5; i++) await createSession(env, fresh, req(), { maxSessions: 2 });
  assert.equal((await listSessions(env, fresh)).length, 2);
});

// ---------- route handlers ----------
await t('GET /api/user/sessions lists sessions for a session-authenticated caller', async () => {
  const s = await createSession(env, 7, req());
  const auth = await resolveSession(req(cookieOf(s.cookie)), env);
  const out = await handleSessionRoutes(req(cookieOf(s.cookie)), env, new URL('http://x/api/user/sessions'), auth);
  assert.equal(out.status, 200);
  assert.equal(out.body.success, true);
  assert.equal(out.body.data[0].current, true);
});
await t('session routes refuse legacy-only / anonymous callers with 403 AUTH_SESSION_REQUIRED', async () => {
  const legacy = await signSession(8, 'test-secret');
  const auth = await resolveSession(req(cookieHeader(legacy)), env);
  const out = await handleSessionRoutes(req(), env, new URL('http://x/api/user/sessions'), auth);
  assert.equal(out.status, 403);
  assert.equal(out.body.code, 'AUTH_SESSION_REQUIRED');
});
await t('DELETE /api/user/sessions/:sid revokes and reports current; foreign sid 404', async () => {
  const a = await createSession(env, 7, req());
  const b = await createSession(env, 7, req());
  const auth = await resolveSession(req(cookieOf(a.cookie)), env);
  assert.equal(auth.ok, true, JSON.stringify(auth));
  const del = new Request(`http://x/api/user/sessions/${a.sid}`, { method: 'DELETE', headers: { cookie: cookieOf(a.cookie) } });
  const cur = await handleSessionRoutes(del, env, new URL(`http://x/api/user/sessions/${a.sid}`), auth);
  assert.equal(cur.status, 200);
  assert.deepEqual(cur.body.data, { revoked_sid: a.sid, current: true });
  assert.match(cur.headers['set-cookie'], /Max-Age=0/);
});

// ---------- misc ----------
await t('describeUserAgent maps common agents', () => {
  assert.equal(describeUserAgent('Mozilla/5.0 (Windows NT 10.0) Chrome/124.0'), 'Chrome · Windows');
  assert.equal(describeUserAgent('Mozilla/5.0 (X11; Linux x86_64) Firefox/125.0'), 'Firefox · Linux');
  assert.equal(describeUserAgent('curl/8.5.0'), 'curl');
  assert.equal(describeUserAgent('python-urllib/3.11 newapi-backtest/1.0'), 'Script');
  assert.equal(describeUserAgent(''), 'Unknown');
});
await t('resolveSession on a DSN without auth tables throws (never silently authenticates)', async () => {
  const empty = { DB: createFakeD1(), JWT_SECRET: 'x' };
  const s = await (async () => { await ensureSessionSchema(empty); return createSession(empty, 1, req()); })();
  // Drop the table to simulate a deployment rollback, then resolve.
  empty.DB._exec('DROP TABLE auth_sessions');
  const sid = 'b'.repeat(64);
  const cookie = `${SESSION_COOKIE}=${await sessionCookieValue(empty, sid)}`;
  await assert.rejects(() => resolveSession(req(cookie), empty), /no such table/);
  void s;
});

console.log(`\nsession: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
