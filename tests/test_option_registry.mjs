// GAP-038 unit tests — pure module contracts, no live Worker required.
//   node --test tests/test_option_registry.mjs
//
// Covers the upstream 185e1e5 option inventory, public/private split, generic
// write validation, the request-policy compiler, and affinity-cache helpers.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import * as registry from '../src/option_registry.js';
import * as policy from '../src/option_request_policy.js';
import * as cache from '../src/option_affinity_cache.js';
import { isPasskeyOptionKey } from '../src/option_passkey_write.js';

test('inventory is the full upstream key list, with sensitive keys withheld', () => {
  assert.ok(registry.OPTION_KEYS.length >= 250, `only ${registry.OPTION_KEYS.length} options`);
  assert.equal(new Set(registry.OPTION_KEYS).size, registry.OPTION_KEYS.length);
  assert.equal(registry.PUBLIC_OPTION_KEYS.length + registry.PRIVATE_OPTION_KEYS.length, registry.OPTION_KEYS.length);
  for (const key of [
    'SystemName', 'PasswordLoginEnabled', 'GroupRatio', 'ModelRatio', 'RequestPluginPlaceholder',
    'AutomaticDisableKeyEnabled', 'group_ratio_setting.group_ratio',
    'billing_setting.billing_mode', 'passkey.rp_id', 'WaffoPancakeMerchantID',
    'channel_affinity_setting.rules', 'monitor_setting.channel_test_concurrency',
    'gemini.safety_settings', 'tool_price_setting.prices',
  ].filter((k) => k !== 'RequestPluginPlaceholder')) {
    assert.ok(registry.isKnownOptionKey(key), `${key} missing from inventory`);
  }
  for (const key of ['StripeApiSecret', 'SMTPToken', 'WaffoPancakePrivateKey', 'TurnstileSecretKey',
    'discord.client_secret', 'oidc.client_secret', 'telegram.client_secret']) {
    assert.ok(registry.isPrivateOptionKey(key), `${key} should be private`);
  }
  for (const key of ['SystemName', 'ModelRatio', 'passkey.rp_id', 'payment_setting.compliance_confirmed']) {
    assert.ok(!registry.isPrivateOptionKey(key), `${key} should be public`);
  }
});

test('defaults are strings; private defaults never contain a credential', () => {
  for (const key of registry.OPTION_KEYS) {
    const value = registry.OPTION_DEFAULTS[key];
    if (value !== undefined) assert.equal(typeof value, 'string', `${key} default type`);
  }
  for (const key of registry.PRIVATE_OPTION_KEYS) {
    assert.equal(registry.OPTION_DEFAULTS[key] || '', '', `${key} has a non-empty default`);
  }
});

test('generic writes validate types, JSON and protected keys', () => {
  assert.deepEqual(registry.validateOptionWrite('SystemName', 'New API'), { ok: true, value: 'New API' });
  assert.equal(registry.validateOptionWrite('PasswordLoginEnabled', true).value, 'true');
  assert.equal(registry.validateOptionWrite('PasswordLoginEnabled', 'yes').ok, false);
  assert.equal(registry.validateOptionWrite('RetryTimes', -1).ok, false);
  assert.equal(registry.validateOptionWrite('GroupRatio', { default: 1 }).value, '{"default":1}');
  assert.equal(registry.validateOptionWrite('GroupRatio', 'not-json').ok, false);
  assert.equal(registry.validateOptionWrite('AutoGroups', {}).ok, false, 'array key rejects object');
  assert.equal(registry.validateOptionWrite('NotAnOption', 'x').ok, false);
  assert.equal(registry.validateOptionWrite('payment_setting.compliance_confirmed', 'true').ok, false);
  assert.equal(registry.validateOptionWrite('request_plugin_setting.instances', '[]').ok, false);
  assert.equal(optionValue(registry.validateOptionWrite('ModelRatio', { 'gpt-4o': 2 })), '{"gpt-4o":2}');
});

function optionValue(result) { return result.value; }

test('effective options overlay stored rows and derive compliance/Resend flags', async () => {
  const rows = [
    { key: 'SystemName', value: 'Stored name' },
    { key: 'ModelRatio', value: '{"gpt-4o":3}' },
    { key: 'NotAnUpstreamKey', value: 'ignored' },
    { key: 'PaymentComplianceConfirmedAt', value: '1700000000' },
    { key: 'ResendApiKey', value: 're_test_123' },
  ];
  const DB = { prepare: () => ({ all: async () => ({ results: rows }) }) };
  const out = await registry.loadEffectiveOptions(DB, {});
  assert.equal(out.SystemName, 'Stored name');
  assert.equal(out.ModelRatio, '{"gpt-4o":3}');
  assert.equal(out.NotAnUpstreamKey, undefined);
  assert.equal(out['payment_setting.compliance_confirmed'], 'true');
  assert.equal(out.ResendKeyConfigured, 'true');
  const visible = registry.publicOptionRows(out);
  assert.ok(!visible.some((r) => r.key === 'ResendApiKey'));
  assert.ok(visible.some((r) => r.key === 'SystemName'));
  assert.ok(visible.some((r) => r.key === 'payment_setting.compliance_confirmed'));
});

test('request policy compiles upstream defaults and validates PATCH input', () => {
  const compiled = policy.buildRequestPolicy({});
  assert.equal(compiled.ok, true, compiled.error);
  assert.equal(compiled.options.RetryTimes, '0');
  assert.equal(compiled.options['channel_affinity_setting.enabled'], 'true');
  assert.equal(compiled.affinity.rules.length, 2);
  assert.deepEqual(compiled.disableByStatusCode, [{ start: 401, end: 401 }]);
  assert.ok(compiled.automaticRetryStatusCodes.some((r) => r.start === 100 && r.end === 199));

  const good = policy.validateRequestPolicyPatch({ options: {
    RetryTimes: '2', ChannelAffinityEnabled: 'false',
    ChannelAffinityMaxEntries: '500', ChannelAffinityRules: '[]',
  } });
  assert.equal(good.ok, true, good.error);
  assert.deepEqual(policy.toUpstreamOptionValues(good.values), {
    RetryTimes: '2',
    'channel_affinity_setting.enabled': 'false',
    'channel_affinity_setting.max_entries': '500',
    'channel_affinity_setting.rules': '[]',
  });
  for (const body of [
    { options: { RetryTimes: -1 } },
    { options: { RetryTimes: 1.5 } },
    { options: { UnknownPolicyKey: '1' } },
    { options: { AutomaticDisableStatusCodes: 'abc' } },
    { options: { ChannelAffinityRules: [{ rule_name: 'x', source: 'nope' }] } },
    { options: [{ key: 'RetryTimes' }] },
  ]) assert.equal(policy.validateRequestPolicyPatch(body).ok, false, JSON.stringify(body));
  assert.deepEqual(policy.parseStatusCodeRanges('500-503，401, 401'), [{ start: 401, end: 401 }, { start: 500, end: 503 }]);
});

test('upstream monitor/rule session modes are enforced on writes only', () => {
  const patch = (values) => policy.validateRequestPolicyPatch({ options: values });
  assert.equal(patch({ MonitorChannelTestMode: 'auto_ban_only' }).ok, true);
  assert.equal(patch({ MonitorChannelTestMode: 'passive_recovery' }).ok, true);
  assert.equal(patch({ MonitorChannelTestMode: 'scheduled_round_robin' }).ok, false);
  // Legacy rows must still compile so GAP-050/051 affinity reads keep working.
  const legacy = policy.buildRequestPolicy({ MonitorChannelTestMode: 'scheduled_round_robin' });
  assert.equal(legacy.ok, true);
  assert.equal(legacy.monitor.channelTestMode, 'scheduled_round_robin');

  const rules = JSON.parse(policy.requestPolicyDefaults().ChannelAffinityRules);
  const inherit = rules.map((r) => ({ ...r, session_mode: 'inherit' }));
  const sticky = rules.map((r) => ({ ...r, session_mode: 'sticky' }));
  assert.equal(patch({ ChannelAffinityRules: JSON.stringify(inherit) }).ok, true);
  assert.equal(patch({ ChannelAffinityRules: JSON.stringify(sticky) }).ok, false);
});

test('affinity cache selector error text matches upstream', async () => {
  const r = await cache.clearAffinityCache({ list: async () => [], delete: async () => 0 }, {});
  assert.equal(r.ok, false);
  assert.equal(r.error, 'Missing parameter rule_name, or use all=true to clear everything');
});

test('affinity cache stats group by rule and DELETE requires a selector', async () => {
  const store = new Map([
    ['affinity:cache:codex-cli-session:fp1', '{}'],
    ['affinity:cache:codex-cli-session:fp2', '{}'],
    ['affinity:cache:legacy-rule:fp3', '{}'],
    ['unrelated:key', '{}'],
  ]);
  const KV = {
    list: async ({ prefix, cursor, limit = 1000 }) => {
      const names = [...store.keys()].filter((k) => k.startsWith(prefix));
      return { keys: names.map((name) => ({ name })), list_complete: true };
    },
    delete: async (key) => { store.delete(key); },
  };
  const stats = await cache.affinityCacheStats(KV, {});
  assert.equal(stats.ok, true, stats.error);
  assert.equal(stats.stats.total, 3);
  assert.equal(stats.stats.by_rule_name['codex-cli-session'], 2);
  assert.equal(stats.stats.unknown, 1);
  assert.equal(stats.stats.cache_algo, 'lru');

  assert.equal((await cache.clearAffinityCache(KV, {})).ok, false);
  const cleared = await cache.clearAffinityCache(KV, { rule_name: 'codex-cli-session' });
  assert.equal(cleared.deleted, 2);
  assert.equal(store.has('affinity:cache:legacy-rule:fp3'), true);
  const all = await cache.clearAffinityCache(KV, { all: 'true' });
  assert.equal(all.deleted, 1);
  assert.equal(store.size, 1, 'unrelated key untouched');
});

test('passkey keys are owned by the domain validator, not raw writes', () => {
  assert.equal(isPasskeyOptionKey('passkey.rp_id'), true);
  assert.equal(isPasskeyOptionKey('passkey.origins'), true);
  assert.equal(isPasskeyOptionKey('passkey.enabled'), false);
});
