// Unit tests for src/usage.js (iteration 16 token-usage API).
// Pure logic only — no Worker runtime, no network. `node tests/test_usage.mjs`.
import assert from 'node:assert/strict';
import { parseBearer, modelLimitsMap, buildTokenUsage } from '../src/usage.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}

console.log('== parseBearer ==');
t('valid Bearer', () => assert.equal(parseBearer('Bearer sk-abc'), 'sk-abc'));
t('lowercase bearer', () => assert.equal(parseBearer('bearer sk-abc'), 'sk-abc'));
t('extra space is malformed', () => assert.equal(parseBearer('Bearer  sk-abc'), null));
t('missing scheme -> null', () => assert.equal(parseBearer('sk-abc'), null));
t('wrong scheme -> null', () => assert.equal(parseBearer('Basic sk-abc'), null));
t('empty key -> null', () => assert.equal(parseBearer('Bearer '), null));
t('non-string -> null', () => assert.equal(parseBearer(null), null));
t('trailing whitespace -> null (upstream split requires 2 parts)', () =>
  assert.equal(parseBearer('Bearer sk-abc  '), null));

console.log('== modelLimitsMap ==');
t('empty -> {}', () => assert.deepEqual(modelLimitsMap(''), {}));
t('null -> {}', () => assert.deepEqual(modelLimitsMap(null), {}));
t('single model', () => assert.deepEqual(modelLimitsMap('gpt-4o'), { 'gpt-4o': true }));
t('comma list', () => assert.deepEqual(modelLimitsMap('gpt-4o,claude'), { 'gpt-4o': true, claude: true }));
t('trims + drops blanks', () => assert.deepEqual(modelLimitsMap(' a , ,b '), { a: true, b: true }));

console.log('== buildTokenUsage ==');
const base = {
  name: 'bt-token', remain_quota: 1000, used_quota: 250,
  unlimited_quota: 0, model_limits: 'gpt-4o,gpt-4o-mini',
  expired_time: -1, allow_user_quota_query: 1,
};
t('object marker', () => assert.equal(buildTokenUsage(base).object, 'token_usage'));
t('name echoed', () => assert.equal(buildTokenUsage(base).name, 'bt-token'));
t('total_granted = remain+used (oracle)', () => assert.equal(buildTokenUsage(base).total_granted, 1250));
t('total_used', () => assert.equal(buildTokenUsage(base).total_used, 250));
t('total_available', () => assert.equal(buildTokenUsage(base).total_available, 1000));
t('unlimited_quota bool', () => assert.equal(buildTokenUsage(base).unlimited_quota, false));
t('model_limits map', () => assert.deepEqual(buildTokenUsage(base).model_limits, { 'gpt-4o': true, 'gpt-4o-mini': true }));
t('model_limits_enabled true', () => assert.equal(buildTokenUsage(base).model_limits_enabled, true));
t('model_limits_enabled false when empty', () =>
  assert.equal(buildTokenUsage({ ...base, model_limits: '' }).model_limits_enabled, false));
t('expires_at -1 -> 0', () => assert.equal(buildTokenUsage(base).expires_at, 0));
t('expires_at absolute preserved', () =>
  assert.equal(buildTokenUsage({ ...base, expired_time: 1790000000 }).expires_at, 1790000000));
t('user_quota included when allowed', () => {
  const d = buildTokenUsage(base, { quota: 50000, used_quota: 9000 });
  assert.deepEqual(d.user_quota, { total_available: 50000, total_used: 9000 });
});
t('user_quota omitted when flag=0 (even if user given)', () => {
  const d = buildTokenUsage({ ...base, allow_user_quota_query: 0 }, { quota: 50000, used_quota: 9000 });
  assert.equal('user_quota' in d, false);
});
t('user_quota omitted when no user object', () => {
  const d = buildTokenUsage(base, null);
  assert.equal('user_quota' in d, false);
});
t('unlimited token total math', () => {
  const d = buildTokenUsage({ ...base, unlimited_quota: 1, remain_quota: -1, used_quota: 42 });
  assert.equal(d.unlimited_quota, true);
  assert.equal(d.total_granted, 41);
  assert.equal(d.total_available, -1);
});
t('numeric strings coerced', () => {
  const d = buildTokenUsage({ ...base, remain_quota: '100', used_quota: '5' });
  assert.equal(d.total_granted, 105);
});

console.log(`\n== RESULT: ${pass} passed, ${fail} failed ==`);
process.exit(fail ? 1 : 0);
