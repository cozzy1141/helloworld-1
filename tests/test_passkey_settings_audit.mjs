// newapi · iteration 022 · Passkey option settings + security audit tests.
// Run: node tests/test_passkey_settings_audit.mjs
import assert from 'node:assert/strict';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import {
  defaultPasskeySettings, settingsFromValues, validatePasskeySettings, resolvePasskeySettings,
  passkeyRouteConfig, loadPasskeySettings, isPasskeyEnabled, explicitPasskeyEnabled, SETTINGS_INVALID,
} from '../src/auth/passkey_settings.js';
import {
  PASSKEY_AUDIT_ACTIONS, recordPasskeyAudit, recordPasskeyRegister, recordPasskeyDelete,
  recordPasskeyVerify, recordAdminPasskeyReset, listPasskeyAudit, auditDetail,
} from '../src/auth/passkey_audit.js';

let pass = 0; let fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log('  PASS ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + ' :: ' + (e && e.message)); }
}

// ---- settings ---------------------------------------------------------------
await t('defaults mirror upstream: disabled, preferred UV, no origins', () => {
  const d = defaultPasskeySettings();
  assert.equal(d.enabled, false);
  assert.equal(d.userVerification, 'preferred');
  assert.equal(d.attachmentPreference, '');
  assert.equal(d.allowInsecureOrigin, false);
  const r = resolvePasskeySettings({}, {});
  assert.equal(r.ok, true);
  assert.equal(r.value.enabled, false);
});

await t('env overrides win over option values', () => {
  const r = resolvePasskeySettings({ 'passkey.enabled': 'false', 'passkey.rp_display_name': 'Opt' },
    { PASSKEY_ENABLED: 'true', APP_NAME: 'EnvName' });
  assert.equal(r.ok, true);
  assert.equal(r.value.enabled, true);
  assert.equal(r.value.rpDisplayName, 'EnvName');
});

await t('the upstream "passkey" JSON blob is understood, individual keys win', () => {
  const blob = JSON.stringify({
    enabled: true, rp_display_name: 'Blob', rp_id: 'NewAPI.Example.COM',
    origins: 'https://newapi.example.com', user_verification: 'required',
  });
  let r = resolvePasskeySettings({ passkey: blob }, {});
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.value.enabled, true);
  assert.equal(r.value.rpId, 'newapi.example.com');
  assert.equal(r.value.userVerification, 'required');
  // Individual key overrides the blob.
  r = resolvePasskeySettings({ passkey: blob, 'passkey.rp_display_name': 'Key', 'passkey.enabled': 'false' }, {});
  assert.equal(r.value.rpDisplayName, 'Key');
  assert.equal(r.value.enabled, false);
  // A corrupt blob is ignored, not fatal.
  assert.equal(resolvePasskeySettings({ passkey: '{nope' }, {}).ok, true);
});

await t('explicit RP IDs are normalised and invalid ones rejected', () => {
  const good = resolvePasskeySettings({ 'passkey.rp_id': ' NewAPI.Example.COM ' }, {});
  assert.equal(good.ok, true, JSON.stringify(good));
  assert.equal(good.value.rpId, 'newapi.example.com');
  for (const bad of ['https://example.com', 'example.com:8443', '1.2.3.4', 'com', '*.example.com']) {
    const r = resolvePasskeySettings({ 'passkey.rp_id': bad, 'passkey.origins': 'https://example.com' }, {});
    assert.equal(r.ok, false, `expected reject ${bad}`);
    assert.equal(r.code, 'PASSKEY_RP_ID_INVALID');
  }
});

await t('origins are canonicalised, deduped and must be https', () => {
  const r = resolvePasskeySettings({ 'passkey.origins': 'https://A.example.com/, https://a.example.com,https://b.example.com:8443' }, {});
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.value.origins, 'https://a.example.com,https://b.example.com:8443');
  const bad = resolvePasskeySettings({ 'passkey.origins': 'http://example.com' }, {});
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'PASSKEY_ORIGIN_INVALID');
});

await t('legacy RP IDs keep their historical case but are validated', () => {
  const r = resolvePasskeySettings({
    'passkey.rp_id': 'new.example.com',
    'passkey.legacy_rp_ids': 'WWW.old.example.com,old.example.com,old.example.com',
  }, {});
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.value.legacyRpIds, 'WWW.old.example.com,old.example.com');
});

await t('user_verification / attachment_preference are constrained', () => {
  let r = resolvePasskeySettings({ 'passkey.user_verification': 'sometimes' }, {});
  assert.equal(r.ok, false);
  assert.equal(r.code, SETTINGS_INVALID);
  r = resolvePasskeySettings({ 'passkey.attachment_preference': 'usb' }, {});
  assert.equal(r.ok, false);
  assert.equal(r.code, SETTINGS_INVALID);
  r = resolvePasskeySettings({ 'passkey.attachment_preference': 'platform' }, {});
  assert.equal(r.ok, true);
});

await t('route config derives RP IDs and origins from ServerAddress and legacy entries', () => {
  const r = resolvePasskeySettings({
    'passkey.enabled': 'true',
    'passkey.rp_id': 'new.example.com',
    'passkey.legacy_rp_ids': 'old.example.com',
    'passkey.origins': 'https://new.example.com',
  }, {});
  const cfg = passkeyRouteConfig(r.value, { host: 'new.example.com' });
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.rpId, 'new.example.com');
  assert.deepEqual(cfg.rpIds, ['new.example.com', 'old.example.com']);
  assert.deepEqual(cfg.origins, ['https://new.example.com']);
  assert.equal(cfg.rpName, 'NewAPI');
  // A host not covered by the configured IDs is not silently trusted.
  assert.equal(passkeyRouteConfig(r.value, { host: 'evil.example.org' }).rpId, 'new.example.com');
  // ServerAddress alone provides defaults during initial setup.
  const fromAddress = resolvePasskeySettings({ ServerAddress: 'https://setup.example.com' }, {});
  const cfg2 = passkeyRouteConfig(fromAddress.value, {});
  assert.equal(cfg2.rpId, 'setup.example.com');
  assert.deepEqual(cfg2.origins, ['https://setup.example.com']);
  // Domains alone do not enable the feature (upstream default is disabled).
  assert.equal(cfg2.enabled, false);
});

await t('loadPasskeySettings reads the options table and reports enablement', async () => {
  const env = { DB: createFakeD1() };
  env.DB._exec('CREATE TABLE options (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  env.DB._exec("INSERT INTO options (key, value) VALUES ('passkey.enabled', 'true'), ('passkey.rp_id', 'NewAPI.example.com'), ('passkey.origins', 'https://newapi.example.com'), ('ServerAddress', 'https://newapi.example.com')");
  const r = await loadPasskeySettings(env);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.value.enabled, true);
  assert.equal(r.value.rpId, 'newapi.example.com');
  assert.equal(r.values['passkey.enabled'], 'true');
  assert.equal(explicitPasskeyEnabled(r.values, {}), true);
  assert.equal(await isPasskeyEnabled(env), true);
  // A store can be injected (reuses an already-loaded option map).
  const store = { async get(k) { return k === 'passkey.enabled' ? 'false' : null; } };
  assert.equal(await isPasskeyEnabled(env, store), false);
  const missing = await loadPasskeySettings({});
  assert.equal(missing.ok, false);
});

await t('explicitPasskeyEnabled distinguishes unset from a real switch', () => {
  assert.equal(explicitPasskeyEnabled({}, {}), null);
  assert.equal(explicitPasskeyEnabled({ 'passkey.enabled': 'false' }, {}), false);
  assert.equal(explicitPasskeyEnabled({ passkey: JSON.stringify({ enabled: false }) }, {}), false);
  // Environment remains the explicit override.
  assert.equal(explicitPasskeyEnabled({ 'passkey.enabled': 'true' }, { PASSKEY_ENABLED: 'false' }), false);
});

// ---- audit ------------------------------------------------------------------
const env = { DB: createFakeD1() };
env.DB._exec(`CREATE TABLE admin_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT, operator_id INTEGER NOT NULL, operator_role INTEGER NOT NULL,
  action TEXT NOT NULL, target_id INTEGER, detail TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL)`);

await t('detail is primitive-only and bounded', () => {
  const d = auditDetail({ method: 'passkey', id: 3, ok: true, nested: { secret: 'x' }, long: 'a'.repeat(400) });
  const parsed = JSON.parse(d);
  assert.equal(parsed.method, 'passkey');
  assert.equal(parsed.id, 3);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.nested, undefined);
  assert.equal(parsed.long.length, 200);
  assert.ok(d.length <= 2000);
});

await t('self-service events are recorded with the user as operator', async () => {
  const r1 = await recordPasskeyRegister(env, 42, { rp_id: 'example.com', method: 'passkey' });
  assert.equal(r1.ok, true, JSON.stringify(r1));
  await recordPasskeyDelete(env, 42);
  await recordPasskeyVerify(env, 42, { scope: 'passkey:delete' });
  const rows = await listPasskeyAudit(env, { userId: 42 });
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((r) => r.action).sort(), [
    PASSKEY_AUDIT_ACTIONS.delete, PASSKEY_AUDIT_ACTIONS.register, PASSKEY_AUDIT_ACTIONS.securityVerify,
  ]);
  for (const row of rows) {
    assert.equal(Number(row.operator_id), 42);
    assert.equal(Number(row.target_id), 42);
  }
  assert.equal(rows.find((r) => r.action === PASSKEY_AUDIT_ACTIONS.register).detail.includes('example.com'), true);
});

await t('the admin reset records the operator and the target', async () => {
  await recordAdminPasskeyReset(env, { id: 100, role: 100 }, 7, { username: 'bob' });
  const rows = await listPasskeyAudit(env, { userId: 7, action: PASSKEY_AUDIT_ACTIONS.reset });
  assert.equal(rows.length, 1);
  assert.equal(Number(rows[0].operator_id), 100);
  assert.equal(Number(rows[0].operator_role), 100);
  assert.equal(Number(rows[0].target_id), 7);
  assert.equal(JSON.parse(rows[0].detail).username, 'bob');
});

await t('unknown actions, invalid users and a missing DB are refused, never thrown', async () => {
  assert.equal((await recordPasskeyAudit(env, { userId: 1, action: 'user.hack' })).code, 'AUDIT_ACTION_INVALID');
  assert.equal((await recordPasskeyAudit(env, { userId: 0, action: PASSKEY_AUDIT_ACTIONS.register })).code, 'AUDIT_USER_REQUIRED');
  const noDb = await recordPasskeyAudit({}, { userId: 1, action: PASSKEY_AUDIT_ACTIONS.register });
  assert.equal(noDb.ok, false);
});

await t('a missing admin_audit table does not make the ceremony fail', async () => {
  const bare = { DB: createFakeD1() };
  const r = await recordPasskeyRegister(bare, 1);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'AUDIT_WRITE_FAILED');
});

console.log(`\npasskey_settings_audit: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
