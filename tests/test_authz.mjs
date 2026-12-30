// newapi · iteration G · unit tests for src/auth/authz.js (RBAC / permission catalog)
// Run: node tests/test_authz.mjs
import assert from 'node:assert/strict';
import { initFakeD1 } from './auth_fake_db.mjs';
const createFakeD1 = await initFakeD1();
import {
  ALL_PERMISSIONS, catalog, parsePermission, isKnownPermission, normalizePermissionList,
  builtInRoleOf, isRoot, isAdminUser, evaluatePermission, canManageTarget, validateRoleKey,
  createRole, updateRole, deleteRole, assignRoles, loadRoles, loadPrincipal, can,
  permissionsFor, catalogForUser, ensureAuthzSchema, suggestRoleKey,
} from '../src/auth/authz.js';
import { applyAuthSchema } from '../src/auth/schema.js';
import { AUTHZ_SCOPES, restrictScopesToPrincipal } from '../src/auth/least_privilege.js';

let pass = 0; let fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log('  PASS ' + name); } catch (e) { fail++; console.log('  FAIL ' + name + ' :: ' + e.message); }
}

const root = { id: 1, role: 100, username: 'root' };
const admin = { id: 2, role: 10, username: 'admin' };
const user = { id: 3, role: 1, username: 'bob' };

// ---------- catalog ----------
await t('catalog exposes resources and unique action ids', () => {
  const c = catalog();
  assert.ok(c.length >= 10);
  assert.equal(new Set(ALL_PERMISSIONS).size, ALL_PERMISSIONS.length);
  const channel = c.find((r) => r.resource === 'channel');
  assert.deepEqual(channel.actions.map((a) => a.action).sort(), ['operate', 'read', 'secret_view', 'sensitive_write', 'write']);
});
await t('parsePermission accepts strings and objects, rejects unknown and ambiguous', () => {
  assert.equal(parsePermission('channel:write').id, 'channel:write');
  assert.equal(parsePermission({ resource: 'channel', action: 'write' }).id, 'channel:write');
  assert.equal(parsePermission('channel:nope'), null);
  assert.equal(parsePermission('nope:read'), null);
  assert.equal(parsePermission('channel'), null);
  assert.equal(parsePermission('channel:read:extra'), null);
  assert.equal(parsePermission(''), null);
  assert.equal(isKnownPermission('user:manage'), true);
  assert.equal(isKnownPermission('user:delete'), false);
});
await t('normalizePermissionList trims, dedupes, sorts and reports invalid', () => {
  const r = normalizePermissionList([' log:read ', 'channel:read', 'log:read']);
  assert.deepEqual(r.value, ['channel:read', 'log:read']);
  assert.deepEqual(normalizePermissionList(['x:y']).invalid, ['x:y']);
  assert.equal(normalizePermissionList('nope').ok, false);
});

// ---------- roles ----------
await t('builtInRoleOf maps numeric roles and upstream role keys', () => {
  assert.equal(builtInRoleOf({ role: 100 }), 'root');
  assert.equal(builtInRoleOf({ role: 50 }), 'admin');
  assert.equal(builtInRoleOf({ role: 10 }), 'admin');
  assert.equal(builtInRoleOf({ role: 1 }), null);
  assert.equal(builtInRoleOf({ roles: ['admin'] }), 'admin');
  assert.equal(builtInRoleOf({ roles: ['admin', 'root'] }), 'root');
  assert.equal(builtInRoleOf({ roleKey: 'superuser' }), 'root');
  assert.equal(builtInRoleOf(null), null);
  assert.equal(isRoot(root), true);
  assert.equal(isAdminUser(admin), true);
  assert.equal(isAdminUser(user), false);
});
await t('root holds every permission; admin gets DefaultRoles; users get nothing by default', () => {
  for (const p of ALL_PERMISSIONS) assert.equal(evaluatePermission({ builtIn: 'root' }, p), true, p);
  assert.equal(evaluatePermission({ builtIn: 'admin' }, 'channel:read'), true);
  assert.equal(evaluatePermission({ builtIn: 'admin' }, 'option:write'), false); // upstream: root-only default
  assert.equal(evaluatePermission({ builtIn: 'admin' }, 'channel:secret_view'), false);
  assert.equal(evaluatePermission({ builtIn: null }, 'log:read'), false);
});
await t('evaluation fails closed on unknown permissions and missing principals', () => {
  assert.equal(evaluatePermission({ builtIn: 'admin' }, 'bogus:read'), false);
  assert.equal(evaluatePermission({ builtIn: 'admin' }, null), false);
  assert.equal(evaluatePermission({ builtIn: null, customRoles: [{ bindings: ['*'] }] }, 'bogus:read'), false);
});
await t('custom roles grant bound permissions, * means every known permission', () => {
  const ops = { builtIn: null, customRoles: [{ key: 'ops', bindings: ['log:read', 'channel:read'] }] };
  assert.equal(evaluatePermission(ops, 'log:read'), true);
  assert.equal(evaluatePermission(ops, 'channel:read'), true);
  assert.equal(evaluatePermission(ops, 'channel:write'), false);
  const star = { builtIn: null, customRoles: [{ key: 'all', bindings: ['*'] }] };
  for (const p of ALL_PERMISSIONS) assert.equal(evaluatePermission(star, p), true, p);
  assert.equal(evaluatePermission(star, 'bogus:read'), false);
});
await t('explicit allow / deny overrides come before custom roles and the baseline', () => {
  const p = { builtIn: 'admin', customRoles: [{ bindings: ['user:read'] }], overrides: [{ permission: 'channel:write', effect: 'deny' }, { permission: 'audit:read', effect: 'allow' }] };
  assert.equal(evaluatePermission(p, 'channel:write'), false);
  assert.equal(evaluatePermission(p, 'audit:read'), true);
  assert.equal(evaluatePermission(p, 'user:read'), true);
  const starDeny = { builtIn: 'admin', overrides: [{ permission: '*', effect: 'deny' }] };
  assert.equal(evaluatePermission(starDeny, 'log:read'), false);
  // root bypasses overrides (superuser)
  assert.equal(evaluatePermission({ builtIn: 'root', overrides: [{ permission: '*', effect: 'deny' }] }, 'log:read'), true);
});
await t('canManageTarget mirrors upstream hierarchy', () => {
  assert.equal(canManageTarget(root, { role: 10 }), true);
  assert.equal(canManageTarget(root, { role: 1 }), true);
  assert.equal(canManageTarget(admin, { role: 1 }), true);
  assert.equal(canManageTarget(admin, { role: 10 }), false);
  assert.equal(canManageTarget(admin, { role: 100 }), false);
  assert.equal(canManageTarget(user, { role: 1 }), false);
  assert.equal(canManageTarget(null, { role: 1 }), false);
});
await t('validateRoleKey and suggestRoleKey', () => {
  assert.equal(validateRoleKey('ops').ok, true);
  assert.equal(validateRoleKey('admin').ok, false);
  assert.equal(validateRoleKey('root').ok, false);
  assert.equal(validateRoleKey('Ops').ok, false);
  assert.equal(validateRoleKey('a').ok, false);
  assert.match(suggestRoleKey('ops'), /^ops_[0-9a-f]{8}$/);
});

// ---------- DB-backed ----------
function freshEnv() {
  const DB = createFakeD1();
  const env = { DB };
  return env;
}
await t('schema auto-creates tables via authz schema and auth schema (idempotent)', async () => {
  const env = freshEnv();
  await ensureAuthzSchema(env);
  await ensureAuthzSchema(env);
  await applyAuthSchema(env);
  const names = env.DB.q("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
  for (const n of ['authz_roles', 'authz_bindings', 'authz_user_roles', 'auth_sessions', 'auth_passkeys']) assert.ok(names.includes(n), n);
});

await t('role CRUD: create, reject duplicates/bad input, update bindings, delete guard', async () => {
  const env = freshEnv();
  await ensureAuthzSchema(env);
  const r = await createRole(env, { key: 'support', name: 'Support', bindings: ['log:read', 'user:read'] });
  assert.equal(r.ok, true, r.error);
  assert.equal((await createRole(env, { key: 'support', name: 'Dup' })).ok, false);
  assert.equal((await createRole(env, { key: 'admin', name: 'x' })).ok, false);
  assert.equal((await createRole(env, { key: 'bad', name: '' })).ok, false);
  assert.match((await createRole(env, { key: 'bad2', name: 'x', bindings: ['no:such'] })).error, /no:such/);
  let roles = await loadRoles(env);
  assert.equal(roles.length, 1);
  assert.deepEqual(roles[0].bindings, ['log:read', 'user:read']);
  assert.equal((await updateRole(env, 'support', { bindings: ['channel:read'], name: 'L2' })).ok, true);
  roles = await loadRoles(env);
  assert.deepEqual(roles[0].bindings, ['channel:read']);
  assert.equal(roles[0].name, 'L2');
  assert.equal((await updateRole(env, 'missing', { name: 'x' })).status, 404);
  await assignRoles(env, 7, ['support']);
  assert.equal((await deleteRole(env, 'support')).status, 409);
  assert.equal((await assignRoles(env, 7, [])).ok, true);
  assert.equal((await deleteRole(env, 'support')).ok, true);
  assert.equal((await deleteRole(env, 'support')).status, 404);
});

await t('assignRoles validates keys / enabled state; can() reflects DB grants', async () => {
  const env = freshEnv();
  await ensureAuthzSchema(env);
  await createRole(env, { key: 'helpdesk', name: 'Helpdesk', bindings: ['log:read'] });
  assert.equal((await assignRoles(env, user.id, ['nope'])).status, 404);
  await updateRole(env, 'helpdesk', { enabled: false });
  assert.equal((await assignRoles(env, user.id, ['helpdesk'])).ok, false);
  await updateRole(env, 'helpdesk', { enabled: true });
  assert.equal((await assignRoles(env, user.id, ['helpdesk'])).ok, true);
  assert.equal(await can(env, user, 'log:read'), true);
  assert.equal(await can(env, user, 'log:cleanup'), false);
  assert.equal(await can(env, admin, 'channel:write'), true);
  assert.equal(await can(env, root, 'option:write'), true);
  assert.equal(await can(env, null, 'log:read'), false);
  const principal = await loadPrincipal(env, user);
  assert.deepEqual(permissionsFor(principal), ['log:read']);
});

await t('catalogForUser marks allowed actions per role and lists custom roles', async () => {
  const env = freshEnv();
  await ensureAuthzSchema(env);
  await createRole(env, { key: 'viewer', name: 'Viewer', bindings: ['channel:read'] });
  await assignRoles(env, user.id, ['viewer']);
  const out = await catalogForUser(env, user);
  const ch = out.resources.find((r) => r.resource === 'channel');
  assert.equal(ch.actions.find((a) => a.action === 'read').allowed, true);
  assert.equal(ch.actions.find((a) => a.action === 'write').allowed, false);
  assert.deepEqual(out.custom_roles, ['viewer']);
  assert.deepEqual(out.permissions, ['channel:read']);
  const anon = await catalogForUser(env, null);
  assert.equal(anon.permissions.length, 0);
  assert.equal(anon.resources.every((r) => r.actions.every((a) => !a.allowed)), true);
});

await t('AUTHZ_SCOPES excludes personal resources; restrictScopesToPrincipal enforces authz', async () => {
  assert.equal(AUTHZ_SCOPES.some((s) => s.startsWith('profile:')), false);
  assert.ok(AUTHZ_SCOPES.includes('channel:read'));
  const env = freshEnv();
  await ensureAuthzSchema(env);
  const principal = await loadPrincipal(env, admin);
  const kept = restrictScopesToPrincipal(principal, ['profile:read', 'channel:read', 'option:write', 'bogus:x']);
  assert.deepEqual(kept, ['profile:read', 'channel:read']);
});

await t('DB failures never turn into grants (missing table throws, can() propagates)', async () => {
  const env = { DB: createFakeD1() }; // no schema
  await assert.rejects(() => can(env, user, 'log:read'), /no such table/);
});

console.log(`\nauthz: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
