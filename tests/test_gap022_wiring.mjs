// newapi · GAP-022 remediation · routing/config/audit wiring checks.
// Run: node tests/test_gap022_wiring.mjs
//
// The monolithic Worker entry point cannot be imported without a live Worker
// environment, so its Passkey dispatch is checked against the source text;
// the option-backed config snapshot is exercised functionally with a D1
// test double (no network, no extra dependencies).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import { passkeyConfigForRequest } from '../src/auth/passkey_http.js';

let pass = 0; let fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log('  PASS ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + ' :: ' + (e && e.message)); }
}

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const indexSource = read('src/index.js');
const httpSource = read('src/auth/passkey_http.js');
const req = () => new Request('http://newapi.example.com/api/user/passkey', {
  method: 'GET', headers: { 'content-type': 'application/json' },
});

await t('the 2FA Passkey login route is dispatched before the discoverable-login adapter', () => {
  const loginRoute = indexSource.indexOf('isLoginPasskeyRoute(request.method, path)');
  const genericRoute = indexSource.indexOf('isPasskeyRoute(request.method, path)', loginRoute);
  assert.ok(loginRoute > 0, 'login passkey route must be wired');
  assert.ok(genericRoute > loginRoute, 'login passkey route must come first');
  assert.match(indexSource, /handleLoginPasskeyRoutes\(request, env, url/);
  assert.match(indexSource, /startLoginVerification\(env, user,/);
  assert.match(indexSource, /consumeLoginVerification\(env, String\(token\)\)/);
});

await t('the option-backed PasskeySettings switch reaches both ceremony adapters', () => {
  assert.match(indexSource, /passkeyConfigForRequest\(env, request\)/);
  assert.match(httpSource, /explicitPasskeyEnabled\(loaded\.values \|\| \{\}, env\)/);
  assert.match(httpSource, /passkeyConfig: cfg/);
});

await t('all four upstream Passkey audit events are emitted by the HTTP adapter', () => {
  for (const event of ['recordPasskeyRegister', 'recordPasskeyDelete', 'recordPasskeyVerify', 'recordAdminPasskeyReset']) {
    assert.match(httpSource, new RegExp(`${event}\\(`), `${event} must be wired`);
  }
});

await t('PasskeyEnabled is read from D1 and an explicit false disables the ceremonies', async () => {
  const env = { DB: createFakeD1(), JWT_SECRET: 'wiring-secret' };
  env.DB._exec('CREATE TABLE options (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  env.DB._exec("INSERT INTO options (key, value) VALUES ('passkey.enabled', 'false'), ('passkey.rp_id', 'newapi.example.com')");
  const cfg = await passkeyConfigForRequest(env, req());
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.rpId, 'newapi.example.com');
  // Environment remains the deliberate override.
  assert.equal((await passkeyConfigForRequest({ ...env, PASSKEY_ENABLED: 'true' }, req())).enabled, true);
  // No switch configured: keep the Worker's historical default.
  const bare = { DB: createFakeD1(), JWT_SECRET: 'wiring-secret' };
  bare.DB._exec('CREATE TABLE options (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  assert.equal((await passkeyConfigForRequest(bare, req())).enabled, true);
});

console.log(`\ngap022_wiring: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
