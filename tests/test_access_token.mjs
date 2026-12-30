// newapi · iteration G · unit tests for src/auth/access_token.js (panel access tokens + scopes)
// Run: node tests/test_access_token.mjs
import assert from 'node:assert/strict';
import { initFakeD1 } from './auth_fake_db.mjs';
const createFakeD1 = await initFakeD1();
import {
  ensureTokenSchema, createAccessToken, listTokens, updateAccessToken, deleteAccessToken,
  authenticateAccessToken, authorizeAccessToken, handleAccessTokenRoutes, checkRoute, routeRule,
  normalizeAndValidateScopes, grantableScopes, scopeDictionary, tokenScopeOf, PAT_PREFIX,
  MAX_TOKENS_PER_USER, MIN_LIFETIME_SEC, DEFAULT_EXPIRY_DAYS, hashToken, tokenHint, KIND_SESSION,
} from '../src/auth/access_token.js';
import { ALL_PERMISSIONS, ensureAuthzSchema, createRole, assignRoles } from '../src/auth/authz.js';

let pass = 0; let fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log('  PASS ' + name); } catch (e) { fail++; console.log('  FAIL ' + name + ' :: ' + e.message); }
}

const env = { DB: createFakeD1() };
await ensureTokenSchema(env);
await ensureAuthzSchema(env);
const now = Math.floor(Date.now() / 1000);
// createAccessToken validates against the *current* clock, not the frozen test
// clock: keep a generous margin so a second boundary cannot make these flaky.
const futureExpiry = () => Math.floor(Date.now() / 1000) + MIN_LIFETIME_SEC + 60;
const user = { id: 11, username: 'u', role: 1 };
const admin = { id: 12, username: 'a', role: 10 };
const root = { id: 13, username: 'r', role: 100 };

function bearer(token, path = '/api/user/self', method = 'GET') {
  return new Request(`http://127.0.0.1:8787${path}`, { method, headers: { authorization: `Bearer ${token}` } });
}

// ---------- scope model ----------
await t('grantableScopes: personal for users, everything (minus authz:write) for admins', () => {
  const u = grantableScopes(user);
  assert.ok(u.includes('profile:read') && u.includes('api_key:reveal') && u.includes('account_security:write'));
  assert.equal(u.some((s) => s.startsWith('user:') || s.startsWith('log:')), false);
  const a = grantableScopes(admin);
  assert.ok(a.includes('user:read') && a.includes('channel:secret_view') && a.includes('log:read'));
  assert.equal(a.includes('authz:write'), false);
  assert.deepEqual(grantableScopes(root).sort(), grantableScopes(admin).sort());
});
await t('normalizeAndValidateScopes: trims/dedupes/sorts, and separates invalid from forbidden', () => {
  const ok = normalizeAndValidateScopes(user, [' profile:read', 'profile:read', 'usage:read']);
  assert.deepEqual(ok.value, ['profile:read', 'usage:read']);
  const inv = normalizeAndValidateScopes(user, ['nonsense', 'profile']);
  assert.equal(inv.code, 'ACCESS_TOKEN_SCOPE_INVALID');
  assert.deepEqual(inv.invalid, ['nonsense', 'profile']);
  const forb = normalizeAndValidateScopes(user, ['profile:read', 'user:read']);
  assert.equal(forb.code, 'ACCESS_TOKEN_SCOPE_FORBIDDEN');
  assert.deepEqual(forb.forbidden, ['user:read']);
  assert.equal(normalizeAndValidateScopes(user, 'profile:read').code, 'ACCESS_TOKEN_SCOPE_INVALID');
  assert.equal(normalizeAndValidateScopes(user, ['a:b:c']).code, 'ACCESS_TOKEN_SCOPE_INVALID');
});
await t('every authz permission has a known scope; dictionary lists resources', () => {
  const dict = scopeDictionary();
  const keys = new Set(dict.map((d) => d.resource));
  for (const p of ALL_PERMISSIONS) assert.ok(keys.has(p.split(':')[0]), p);
  assert.equal(tokenScopeOf({ resource: 'channel', action: 'read' }), 'channel:read');
});
await t('scopeDictionary marks CF-vacant resources', () => {
  const dict = scopeDictionary();
  assert.equal(dict.find((d) => d.resource === 'billing'), undefined); // no scopes known yet => absent
  assert.ok(dict.every((d) => d.actions.length > 0));
});

// ---------- route rules ----------
await t('route rules mirror upstream kinds (scope / any / session) and numeric ids normalise', () => {
  assert.deepEqual(routeRule('GET', '/api/token/17'), { kind: 'scope', scope: 'api_key:read' });
  assert.deepEqual(routeRule('POST', '/api/token/17/key'), { kind: 'scope', scope: 'api_key:reveal' });
  assert.deepEqual(routeRule('POST', '/api/user/passkey/verify/begin'), { kind: 'any' });
  assert.equal(routeRule('GET', '/api/user/sessions').kind, KIND_SESSION);
  assert.equal(routeRule('GET', '/api/user/access_tokens').kind, KIND_SESSION);
  // GAP-024 parity: channel routes derive their scope from the same guard
  // checkPermission() uses, so DELETE is channel:sensitive_write (not write).
  assert.deepEqual(routeRule('DELETE', '/api/channel/5'), { kind: 'scope', scope: 'channel:sensitive_write' });
  assert.equal(routeRule('DELETE', '/api/subscription/admin/plans/5'), null); // not declared => fail closed
  assert.equal(routeRule('GET', '/api/whatever'), null);
});
await t('checkRoute: unknown routes, session routes and missing scopes are denied', () => {
  assert.equal(checkRoute(['log:read'], null).ok, false);
  assert.equal(checkRoute(['log:read'], { kind: 'session' }).code, 'ACCESS_TOKEN_SESSION_REQUIRED');
  assert.equal(checkRoute(['log:read'], { kind: 'scope', scope: 'log:read' }).ok, true);
  assert.equal(checkRoute(['log:read'], { kind: 'scope', scope: 'user:read' }).required, 'user:read');
  assert.equal(checkRoute([], { kind: 'any' }).ok, false);
  assert.equal(checkRoute(['x'], { kind: 'any' }).ok, true);
  assert.equal(checkRoute(null, { kind: 'scope', scope: 'log:read' }).ok, false);
});

// ---------- lifecycle ----------
let created;
await t('createAccessToken returns the raw token once; only a hash and hint are stored', async () => {
  const r = await createAccessToken(env, admin, { name: 'ci', scopes: ['log:read', 'profile:read'] });
  assert.equal(r.ok, true, JSON.stringify(r));
  created = r;
  assert.match(r.token, /^pat-[A-Za-z0-9]{44}$/);
  assert.equal(r.item.token, undefined);
  assert.match(r.item.token_hint, /^pat-[A-Za-z0-9]{8}…[A-Za-z0-9]{4}$/);
  assert.deepEqual(r.item.scopes, ['log:read', 'profile:read']);
  const row = env.DB.q('SELECT token_hash FROM auth_access_tokens WHERE id = ?').get(r.item.id);
  assert.equal(row.token_hash, await hashToken(r.token));
  assert.notEqual(row.token_hash, r.token);
});
await t('createAccessToken validation: name, expiry, scopes, role', async () => {
  assert.equal((await createAccessToken(env, admin, { name: ' ', scopes: [] })).code, 'ACCESS_TOKEN_NAME_INVALID');
  assert.equal((await createAccessToken(env, admin, { name: 'x'.repeat(65), scopes: [] })).code, 'ACCESS_TOKEN_NAME_INVALID');
  assert.equal((await createAccessToken(env, admin, { name: 'x', scopes: [], expires_at: now + 10 })).code, 'ACCESS_TOKEN_EXPIRY_INVALID');
  assert.equal((await createAccessToken(env, admin, { name: 'x', scopes: ['bogus'] })).code, 'ACCESS_TOKEN_SCOPE_INVALID');
  const forb = await createAccessToken(env, user, { name: 'x', scopes: ['log:read'] });
  assert.equal(forb.status, 403);
  assert.equal(forb.code, 'ACCESS_TOKEN_SCOPE_FORBIDDEN');
  const good = await createAccessToken(env, admin, { name: 'exp', scopes: [], expires_at: futureExpiry() });
  assert.equal(good.ok, true);
  await deleteAccessToken(env, admin, good.item.id);
});
await t('per-user cap of MAX_TOKENS_PER_USER is enforced', async () => {
  const dbUser = { id: 21, role: 1 };
  const made = [];
  for (let i = 0; i < MAX_TOKENS_PER_USER; i++) made.push((await createAccessToken(env, dbUser, { name: `t${i}`, scopes: ['profile:read'] })).ok);
  assert.ok(made.every(Boolean));
  const extra = await createAccessToken(env, dbUser, { name: 'one-too-many', scopes: ['profile:read'] });
  assert.equal(extra.status, 409);
  assert.equal(extra.code, 'ACCESS_TOKEN_LIMIT');
});
await t('listTokens / updateAccessToken (rename, replace scopes) / deleteAccessToken with ownership', async () => {
  const list = await listTokens(env, admin.id);
  assert.equal(list.length, 1);
  const up = await updateAccessToken(env, admin, created.item.id, { name: 'renamed', scopes: ['user:read'] });
  assert.equal(up.ok, true, JSON.stringify(up));
  assert.equal(up.item.name, 'renamed');
  assert.deepEqual(up.item.scopes, ['user:read']);
  assert.equal((await updateAccessToken(env, admin, created.item.id, { scopes: ['bogus'] })).status, 400);
  assert.equal((await updateAccessToken(env, user, created.item.id, { name: 'steal' })).status, 404);
  assert.equal((await updateAccessToken(env, admin, created.item.id, {})).code, 'ACCESS_TOKEN_NOTHING_TO_UPDATE');
  assert.equal((await deleteAccessToken(env, user, created.item.id)).status, 404);
  assert.equal((await deleteAccessToken(env, admin, created.item.id)).ok, true);
  assert.equal((await deleteAccessToken(env, admin, created.item.id)).status, 404);
});

// ---------- request authentication ----------
let live = null;
await t('authenticateAccessToken resolves a live token; rejects malformed / unknown / expired', async () => {
  live = await createAccessToken(env, admin, { name: 'live', scopes: ['log:read', 'user:read'] });
  await env.DB.prepare('UPDATE auth_access_tokens SET last_used_at = 0 WHERE id = ?').bind(live.item.id).run();
  await env.DB.prepare('UPDATE auth_access_tokens SET last_used_at = 0, last_used_ip = ? WHERE id = ?').bind('', live.item.id).run();
  assert.equal(live.ok, true);
  assert.equal(await authenticateAccessToken(env, bearer('sk-relayKeyWhatever')), null); // not a PAT
  assert.equal(await authenticateAccessToken(env, new Request('http://x/')), null);
  assert.equal((await authenticateAccessToken(env, bearer('pat-SHORT'))).code, 'AUTH_TOKEN_INVALID');
  assert.equal((await authenticateAccessToken(env, bearer(`pat-${'a'.repeat(44)}`))).code, 'AUTH_TOKEN_INVALID');
  const a = await authenticateAccessToken(env, bearer(live.token));
  assert.equal(a.ok, true);
  assert.equal(a.userId, admin.id);
  assert.deepEqual(a.scopes, ['log:read', 'user:read']);
  const exp = await createAccessToken(env, admin, { name: 'old', scopes: [], expires_at: futureExpiry() });
  await env.DB.prepare('UPDATE auth_access_tokens SET expires_at = ? WHERE id = ?').bind(now - 1, exp.item.id).run();
  assert.equal((await authenticateAccessToken(env, bearer(exp.token))).code, 'AUTH_TOKEN_EXPIRED');
  await deleteAccessToken(env, admin, exp.item.id);
});
await t('authenticateAccessToken records last_used_at / ip (throttled)', async () => {
  await env.DB.prepare('UPDATE auth_access_tokens SET last_used_at = 0, last_used_ip = ? WHERE id = ?').bind('', live.item.id).run();
  const a = await authenticateAccessToken(env, new Request('http://x/', { headers: { authorization: `Bearer ${live.token}`, 'cf-connecting-ip': '198.51.100.4' } }));
  assert.equal(a.ok, true);
  const row = env.DB.q('SELECT last_used_ip, last_used_at FROM auth_access_tokens WHERE id = ?').get(live.item.id);
  assert.equal(row.last_used_ip, '198.51.100.4');
  assert.ok(Number(row.last_used_at) > 0);
});

// ---------- middleware ----------
await t('authorizeAccessToken is a pass-through for requests without a PAT', async () => {
  assert.equal(await authorizeAccessToken(new Request('http://x/api/log/', { headers: { authorization: 'Bearer sk-x' } }), env), null);
});
await t('authorizeAccessToken enforces the route scope and session-only routes', async () => {
  const ok = await authorizeAccessToken(bearer(live.token, '/api/log/search'), env);
  assert.equal(ok.auth.userId, admin.id);
  const deny = await authorizeAccessToken(bearer(live.token, '/api/channel/search'), env);
  assert.equal(deny.response.status, 403);
  assert.equal(deny.response.body.code, 'ACCESS_TOKEN_SCOPE_FORBIDDEN'); // token lacks channel:read
  const sess = await authorizeAccessToken(bearer(live.token, '/api/user/sessions'), env);
  assert.equal(sess.response.body.code, 'ACCESS_TOKEN_SESSION_REQUIRED');
  // POST /api/token (bare, create) is api_key:write; the live token only holds log:/user:.
  const scope = await authorizeAccessToken(bearer(live.token, '/api/token/', 'POST'), env);
  assert.equal(scope.response.body.code, 'ACCESS_TOKEN_SCOPE_FORBIDDEN');
  assert.equal(scope.response.body.scope, 'api_key:write');
  // A route declared nowhere fails closed with ROUTE_FORBIDDEN.
  const unknown = await authorizeAccessToken(bearer(live.token, '/api/subscription/admin/plans/5', 'DELETE'), env);
  assert.equal(unknown.response.body.code, 'ACCESS_TOKEN_ROUTE_FORBIDDEN');
  const bad = await authorizeAccessToken(bearer('pat-' + 'z'.repeat(44)), env);
  assert.equal(bad.response.status, 401);
});

// ---------- route handlers ----------
await t('access-token routes require a browser session (403 AUTH_SESSION_REQUIRED)', async () => {
  const out = await handleAccessTokenRoutes(new Request('http://x/api/user/access_tokens'), env, new URL('http://x/api/user/access_tokens'), {});
  assert.equal(out.status, 403);
  assert.equal(out.body.code, 'AUTH_SESSION_REQUIRED');
});
await t('GET list / catalog / scopes for a session user', async () => {
  const ctx = { sessionAuth: { ok: true, mode: 'session', userId: admin.id }, user: admin };
  let out = await handleAccessTokenRoutes(new Request('http://x/api/user/access_tokens'), env, new URL('http://x/api/user/access_tokens'), ctx);
  assert.equal(out.status, 200);
  assert.ok(out.body.data.items.some((i) => i.id === live.item.id));
  assert.equal(out.body.data.max_tokens, MAX_TOKENS_PER_USER);
  assert.equal(out.body.data.default_expiry_days, DEFAULT_EXPIRY_DAYS);
  out = await handleAccessTokenRoutes(new Request('http://x/api/user/access_tokens/catalog'), env, new URL('http://x/api/user/access_tokens/catalog'), ctx);
  assert.ok(out.body.data.scopes.includes('user:read'));
  out = await handleAccessTokenRoutes(new Request('http://x/api/user/access_tokens/scopes'), env, new URL('http://x/api/user/access_tokens/scopes'), ctx);
  assert.ok(out.body.data.resources.length > 5);
});
await t('POST create returns the raw token once; PATCH and DELETE work by id', async () => {
  const ctx = { sessionAuth: { ok: true, mode: 'session', userId: admin.id }, user: admin };
  const post = new Request('http://x/api/user/access_tokens', { method: 'POST', body: JSON.stringify({ name: 'via route', scopes: ['profile:read'] }) });
  let out = await handleAccessTokenRoutes(post, env, new URL('http://x/api/user/access_tokens'), ctx);
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.match(out.body.data.token, /^pat-/);
  const id = out.body.data.item.id;
  const patch = new Request(`http://x/api/user/access_tokens/${id}`, { method: 'PATCH', body: JSON.stringify({ name: 'p2' }) });
  out = await handleAccessTokenRoutes(patch, env, new URL(`http://x/api/user/access_tokens/${id}`), ctx);
  assert.equal(out.body.data.name, 'p2');
  const del = new Request(`http://x/api/user/access_tokens/${id}`, { method: 'DELETE' });
  out = await handleAccessTokenRoutes(del, env, new URL(`http://x/api/user/access_tokens/${id}`), ctx);
  assert.equal(out.status, 200);
  out = await handleAccessTokenRoutes(del, env, new URL(`http://x/api/user/access_tokens/${id}`), ctx);
  assert.equal(out.status, 404);
});
await t('a session user id that does not match the loaded user is rejected', async () => {
  const ctx = { sessionAuth: { ok: true, mode: 'session', userId: 999 }, user: admin };
  const out = await handleAccessTokenRoutes(new Request('http://x/api/user/access_tokens'), env, new URL('http://x/api/user/access_tokens'), ctx);
  assert.equal(out.status, 401);
});
await t('tokenHint / PAT_PREFIX helpers', () => {
  assert.equal(tokenHint(`${PAT_PREFIX}abcdefghijklmnopqrstuvwxyz0123456789abcdefg`), 'pat-abcdefgh…defg');
});

console.log(`\naccess_token: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
