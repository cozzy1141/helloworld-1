// Q5 · anonymous /api/user/groups (upstream controller/group.go:GetUserGroups)
//
//   node tests/test_q5_groups_anon.mjs
//
// Three faces of the same route:
//   A. groups.js public catalogue (pure logic) — built-ins/whitelist intersected
//      with the configured GroupRatio, anonymous ratio never applies a
//      group_group_ratio override.
//   B. anonymous HTTP — GET /api/user/groups answers 200 with the *public*
//      subset only; internal groups never leak; a UserUsableGroups option row
//      narrows (never widens) the set; credential junk degrades to public.
//   C. authenticated HTTP — the payload is exactly the pre-Q5
//      usableGroups(user.group_name, maps) view (full catalogue, user
//      overrides applied), i.e. the Q5 change did not touch the signed-in path.
//   D. gate regression — no other /api/user/* endpoint became anonymous.
//
// Upstream mounts `userRoute.GET("/groups", controller.GetUserGroups)` without
// UserAuth (router/api-router.go:91) and serves
// service.GetUserUsableGroups("") for the anonymous caller, so only the
// administrator-managed public whitelist reaches a logged-out dashboard.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFakeD1 as createNodeD1 } from './fake_d1_node_sqlite.mjs';
import worker from '../src/index.js';
import * as dbApi from '../src/db.js';
import { applyAuthSchema } from '../src/auth/schema.js';
import { createSession } from '../src/auth/session.js';
import { hashPassword } from '../src/lib.js';
import {
  publicGroups, publicGroupNames, parseUserUsableGroups,
  usableGroups, OPTION_USER_USABLE_GROUPS, USER_SELECTABLE_GROUPS,
} from '../src/groups.js';

const here = dirname(fileURLToPath(import.meta.url));
const src = (rel) => readFileSync(join(here, '..', rel), 'utf8');
// test:unit 段数基线（Q5 合入时 151 段，20261206 重审计时 154 段）。
// 这里钉的是**下界**而不是精确值：新套件允许追加，旧套件不允许静默掉出链。
const CHAIN_SEGMENTS_FLOOR = 154;

let pass = 0; let fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log('  PASS ' + name); }
  catch (e) { fail++; console.error('  FAIL ' + name + ' :: ' + (e && e.message)); }
}

// ---------------------------------------------------------------------------
// Face A · public catalogue (pure logic)
// ---------------------------------------------------------------------------

// Operator-configured catalogue: three public built-ins plus two internal
// groups that must never be served anonymously.
const MAPS = {
  groupRatio: { default: 1, vip: 0.5, svip: 0.3, 'internal-x': 2, team: 1.5 },
  groupGroupRatio: { vip: { vip: 0.2, team: 1.1 } },
};

await t('A1 parseUserUsableGroups tolerates empty/bad JSON and clamps names', () => {
  assert.deepEqual(parseUserUsableGroups(null), {});
  assert.deepEqual(parseUserUsableGroups(''), {});
  assert.deepEqual(parseUserUsableGroups('{broken'), {});
  assert.deepEqual(parseUserUsableGroups('[1,2]'), {});
  assert.deepEqual(parseUserUsableGroups('{"vip":"公开VIP","": "empty"}'), { vip: '公开VIP' });
  const long = parseUserUsableGroups(JSON.stringify({ ['g'.repeat(80)]: 'x'.repeat(200) }));
  assert.equal(Object.keys(long)[0].length, 64);
  assert.equal(long[Object.keys(long)[0]].length, 128);
});

await t('A2 built-in public subset ∩ configured catalogue, shape {ratio,desc}', () => {
  const out = publicGroups(MAPS, null);
  assert.deepEqual(Object.keys(out), ['default', 'svip', 'vip']);
  assert.deepEqual(Object.keys(out), [...USER_SELECTABLE_GROUPS].sort());
  assert.deepEqual(out.default, { ratio: 1, desc: 'default' });
  assert.deepEqual(out.vip, { ratio: 0.5, desc: 'user group' });
  assert.deepEqual(out.svip, { ratio: 0.3, desc: 'user group' });
});

await t('A3 anonymous catalogue never leaks an internal group', () => {
  const names = publicGroupNames(MAPS.groupRatio, null);
  assert.equal(names.includes('internal-x'), false);
  assert.equal(names.includes('team'), false);
  // ...while the same catalogue is fully visible to a signed-in user (face C).
  const authed = Object.keys(usableGroups('default', MAPS));
  assert.ok(authed.includes('internal-x') && authed.includes('team'));
});

await t('A4 UserUsableGroups whitens only configured names (never widens)', () => {
  const declared = JSON.stringify({ default: '公开默认', vip: '公开VIP', ghost: 'not configured', 'internal-x': 'must be configured but not public' });
  const names = publicGroupNames(MAPS.groupRatio, declared);
  // declared ∩ configured, so `ghost` is dropped; `internal-x` is configured so
  // it *is* public here — that is the admin's explicit choice.
  assert.deepEqual(names, ['default', 'internal-x', 'vip']);
  const out = publicGroups(MAPS, JSON.stringify({ default: '公开默认', vip: '公开VIP', ghost: '' }));
  assert.deepEqual(Object.keys(out), ['default', 'vip']);
});

await t('A5 anonymous ratio ignores group_group_ratio overrides', () => {
  // vip is 0.5 base, 0.2 for a vip user (override) — anonymous must see 0.5.
  assert.equal(publicGroups(MAPS, null).vip.ratio, 0.5);
  assert.equal(usableGroups('vip', MAPS).vip.ratio, 0.2);
  assert.equal(publicGroups(MAPS, null).team, undefined);
});

// ---------------------------------------------------------------------------
// Faces B/C/D · real router + in-process D1 (no :8787 needed)
// ---------------------------------------------------------------------------
const SCHEMA_SQL = src('schema.sql');
const WORKER_SECRET = 'q5-anon-test-only-secret';
const WCTX = { waitUntil() {}, passThroughOnException() {} };

async function fixture({ groupRatio = null, usable = null } = {}) {
  const DB = createNodeD1();
  // One in-memory SQLite connection: serialise lazy batch() schema setup.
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
  await DB.prepare('CREATE TABLE IF NOT EXISTS options (key TEXT PRIMARY KEY, value TEXT)').run();
  // Warm the router's lazily created schemas (no auth needed, returns 401).
  await worker.fetch(new Request('http://gw.test/api/user/2fa/status'), env, WCTX);

  const setOpt = async (k, v) => {
    await DB.prepare('INSERT INTO options (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .bind(k, v).run();
  };
  if (groupRatio !== null) await setOpt('group_ratio', JSON.stringify(groupRatio));
  if (usable !== null) await setOpt(OPTION_USER_USABLE_GROUPS, typeof usable === 'string' ? usable : JSON.stringify(usable));

  const PW_HASH = await hashPassword('Q5Pass123!');
  const users = {};
  for (const [name, group] of [['alice', 'default'], ['bob', 'vip']]) {
    users[name] = await dbApi.createUser(DB, {
      username: name, password_hash: PW_HASH, role: 1, aff_code: name.toUpperCase(), quota: 1000000,
    });
    if (group !== 'default') {
      await DB.prepare('UPDATE users SET group_name = ? WHERE id = ?').bind(group, users[name].id).run();
    }
  }
  const session = await createSession(env, users.alice.id, new Request('http://gw.test/'));
  const vipSession = await createSession(env, users.bob.id, new Request('http://gw.test/'));
  return {
    env, DB, users,
    cookie: session.cookie.split(';')[0],
    vipCookie: vipSession.cookie.split(';')[0],
  };
}

async function call(env, method, path, { cookie, auth, body } = {}) {
  const headers = { 'cf-connecting-ip': '198.51.100.77' };
  if (cookie) headers.cookie = cookie;
  if (auth) headers.authorization = auth;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await worker.fetch(new Request(`http://gw.test${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  }), env, WCTX);
  let data = null;
  try { data = await res.json(); } catch { /* non-JSON */ }
  return { status: res.status, data };
}

await t('B1 anonymous GET /api/user/groups → 200 with the public subset only', async () => {
  const { env } = await fixture({ groupRatio: MAPS.groupRatio });
  const r = await call(env, 'GET', '/api/user/groups');
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.success, true);
  assert.deepEqual(Object.keys(r.data.data), ['default', 'svip', 'vip']);
  assert.equal(r.data.data.vip.ratio, 0.5);
  assert.equal(r.data.success && Object.prototype.hasOwnProperty.call(r.data.data, 'internal-x'), false);
});

await t('B2 UserUsableGroups option row narrows the anonymous catalogue', async () => {
  const { env } = await fixture({
    groupRatio: MAPS.groupRatio,
    usable: { default: '公开默认', vip: '公开VIP', ghost: '未配置' },
  });
  const r = await call(env, 'GET', '/api/user/groups');
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(Object.keys(r.data.data), ['default', 'vip']);
  assert.equal(r.data.data.default.desc, 'default');
});

await t('B3 junk credentials degrade to the public subset (never full/401)', async () => {
  const { env } = await fixture({ groupRatio: MAPS.groupRatio });
  for (const headers of [{ cookie: 'session=deadbeefdeadbeef' }, { auth: 'Bearer not-a-token' }]) {
    const r = await call(env, 'GET', '/api/user/groups', headers);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual(Object.keys(r.data.data), ['default', 'svip', 'vip']);
  }
});

await t('C1 authenticated payload == pre-Q5 usableGroups (full catalogue)', async () => {
  const { env, users, cookie } = await fixture({ groupRatio: MAPS.groupRatio });
  const s = { cookie };  // alice's session on this fixture
  const authed = await call(env, 'GET', '/api/user/groups', { cookie: s.cookie.split(';')[0] });
  assert.equal(authed.status, 200, JSON.stringify(authed.data));
  // The exact expression the route used before Q5:
  const preQ5 = usableGroups(users.alice.group_name || 'default', {
    groupRatio: MAPS.groupRatio,
    groupGroupRatio: MAPS.groupGroupRatio,
  });
  assert.deepEqual(authed.data.data, preQ5);
  assert.deepEqual(Object.keys(authed.data.data), ['default', 'internal-x', 'svip', 'team', 'vip']);
});

await t('C2 authenticated user overrides still apply (group_group_ratio)', async () => {
  const { env, users } = await fixture({ groupRatio: MAPS.groupRatio });
  await env.DB.prepare('INSERT INTO options (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .bind('group_group_ratio', JSON.stringify(MAPS.groupGroupRatio)).run();
  const s = await createSession(env, users.bob.id, new Request('http://gw.test/'));
  const r = await call(env, 'GET', '/api/user/groups', { cookie: s.cookie.split(';')[0] });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.data.vip.ratio, 0.2, 'vip user sees the override');
  assert.equal(r.data.data.team.ratio, 1.1);
  // ...and the anonymous view stays on the base ratio.
  const anon = await call(env, 'GET', '/api/user/groups');
  assert.equal(anon.data.data.vip.ratio, 0.5);
});

await t('D1 no other /api/user/* endpoint became anonymous', async () => {
  const { env } = await fixture({ groupRatio: MAPS.groupRatio });
  const probes = [
    ['GET', '/api/user/self'],
    ['GET', '/api/user/aff'],
    ['GET', '/api/user/self/groups'],
    ['GET', '/api/user/2fa/status'],
    ['GET', '/api/user/checkin'],
    ['GET', '/api/user/fields'],
    ['GET', '/api/user/models'],
    ['PUT', '/api/user/setting'],
    ['PUT', '/api/user/self'],
    ['POST', '/api/user/groups'],   // only the GET verb was opened
    ['POST', '/api/user/topup'],
    ['POST', '/api/user/aff_transfer'],
  ];
  for (const [method, path] of probes) {
    const r = await call(env, method, path, method === 'GET' ? {} : { body: {} });
    assert.equal(r.status, 401, `${method} ${path} → ${r.status} ${JSON.stringify(r.data)}`);
  }
});

await t('D2 wiring: dispatch sits before the auth gate; exports and chain registered', () => {
  const code = src('src/index.js');
  const gate = code.indexOf("if (!user) return fail('unauthorized', 401);");
  const sub = code.indexOf("if (sub === 'groups' && method === 'GET')");
  assert.ok(sub > 0 && gate > 0 && sub < gate, 'groups dispatch must precede the auth gate');
  assert.match(code, /groups\.publicGroups\(maps, rawPublic\)/);
  assert.match(code, /groups\.usableGroups\(user\.group_name \|\| 'default', maps\)/);
  const gj = src('src/groups.js');
  assert.match(gj, /export function publicGroups/);
  assert.match(gj, /export const OPTION_USER_USABLE_GROUPS = 'UserUsableGroups'/);
  const chain = JSON.parse(src('package.json')).scripts['test:unit'];
  const segments = chain.split('&&').map((s) => s.trim()).filter(Boolean);
  assert.ok(segments.includes('node tests/test_q5_groups_anon.mjs'), 'registered in test:unit');
  assert.ok(
    segments.length >= CHAIN_SEGMENTS_FLOOR,
    `chain must keep at least ${CHAIN_SEGMENTS_FLOOR} segments, got ${segments.length}`,
  );
  assert.equal(new Set(segments).size, segments.length, 'test:unit must not repeat a segment');
  const missing = segments
    .map((s) => (s.match(/tests\/[\w./-]+\.(?:mjs|py)/) || [])[0])
    .filter((p) => p && !existsSync(join(here, '..', p)));
  assert.deepEqual(missing, [], 'test:unit references test files missing from the tree');
});

console.log(`\ntest_q5_groups_anon: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 && pass === 12 ? 0 : 1);