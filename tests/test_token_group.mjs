// Unit tests for iteration 21 token-level group (upstream tokens.group).
// Pure logic only; `node tests/test_token_group.mjs`.
import assert from 'node:assert/strict';
import {
  normalizeTokenGroup, validateTokenGroup, resolveRequestGroup,
  resolveUserGroupRatio, billingRatio,
} from '../src/groups.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}

const maps = {
  groupRatio: { default: 1, vip: 0.5, svip: 0.3, gold: 0.8 },
  groupGroupRatio: { vip: { vip: 0.2, gold: 0.7 } },
};

console.log('== normalizeTokenGroup ==');
t('empty / null / undefined mean inherit', () => {
  assert.deepEqual(normalizeTokenGroup(''), { ok: true, group: '' });
  assert.deepEqual(normalizeTokenGroup(null), { ok: true, group: '' });
  assert.deepEqual(normalizeTokenGroup(undefined), { ok: true, group: '' });
  assert.deepEqual(normalizeTokenGroup('   '), { ok: true, group: '' });
});
t('dashboard legacy "auto" degrades to inherit (no auto scheduling in CF)', () => {
  assert.deepEqual(normalizeTokenGroup('auto'), { ok: true, group: '' });
  assert.deepEqual(normalizeTokenGroup(' auto '), { ok: true, group: '' });
});
t('trims a real group name', () => {
  assert.deepEqual(normalizeTokenGroup(' vip '), { ok: true, group: 'vip' });
});
t('rejects non-string and overlong group names', () => {
  assert.equal(normalizeTokenGroup(123).ok, false);
  assert.equal(normalizeTokenGroup([]).ok, false);
  assert.equal(normalizeTokenGroup('g'.repeat(65)).ok, false);
  assert.equal(normalizeTokenGroup('g'.repeat(64)).ok, true);
});

console.log('== validateTokenGroup ==');
t('empty group is valid and means inherit', () => {
  assert.deepEqual(validateTokenGroup('', 'default', maps), { ok: true, group: '' });
});
t('configured groups are selectable', () => {
  assert.deepEqual(validateTokenGroup('vip', 'default', maps), { ok: true, group: 'vip' });
  assert.deepEqual(validateTokenGroup('gold', 'vip', maps), { ok: true, group: 'gold' });
});
t('built-in groups stay available even without an explicit ratio entry', () => {
  const onlyDefault = { groupRatio: { default: 1 }, groupGroupRatio: {} };
  assert.deepEqual(validateTokenGroup('svip', 'default', onlyDefault), { ok: true, group: 'svip' });
});
t('unknown / removed group is rejected', () => {
  const r = validateTokenGroup('removed-group', 'default', maps);
  assert.equal(r.ok, false);
  assert.match(r.error, /removed-group/);
});
t('auto is normalized before validation (inherit, never stored)', () => {
  assert.deepEqual(validateTokenGroup('auto', 'default', maps), { ok: true, group: '' });
});

console.log('== resolveRequestGroup ==');
t('empty token group inherits the owner group and its ratio', () => {
  const r = resolveRequestGroup({ group_name: 'default' }, { group_name: '' }, maps);
  assert.deepEqual(r, { ok: true, group: 'default', inherited: true, ratio: 1 });
});
t('token group overrides the owner group (upstream using_group)', () => {
  const r = resolveRequestGroup({ group_name: 'default' }, { group_name: 'vip' }, maps);
  assert.deepEqual(r, { ok: true, group: 'vip', inherited: false, ratio: 0.5 });
});
t('group_group_ratio applies to the token-selected group', () => {
  const r = resolveRequestGroup({ group_name: 'vip' }, { group_name: 'gold' }, maps);
  assert.deepEqual(r, { ok: true, group: 'gold', inherited: false, ratio: 0.7 });
});
t('missing owner group falls back to default', () => {
  const r = resolveRequestGroup({}, {}, maps);
  assert.deepEqual(r, { ok: true, group: 'default', inherited: true, ratio: 1 });
});
t('legacy auto row is treated as inherit, not rejected', () => {
  const r = resolveRequestGroup({ group_name: 'vip' }, { group_name: 'auto' }, maps);
  assert.deepEqual(r, { ok: true, group: 'vip', inherited: true, ratio: 0.2 });
});
t('request-time validation fails closed after a group is removed', () => {
  const r = resolveRequestGroup({ group_name: 'default' }, { group_name: 'gold' },
    { groupRatio: { default: 1, vip: 0.5, svip: 0.3 }, groupGroupRatio: {} });
  assert.equal(r.ok, false);
  assert.match(r.error, /gold/);
});
t('token group remains compatible with billingRatio', () => {
  const r = resolveRequestGroup({ group_name: 'default' }, { group_name: 'gold' }, maps);
  assert.equal(billingRatio({ group_name: 'default' }, r.group, maps), r.ratio);
  assert.equal(resolveUserGroupRatio('vip', 'gold', maps.groupRatio, maps.groupGroupRatio), 0.7);
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
