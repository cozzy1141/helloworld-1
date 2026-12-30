// GAP-005 · registry + channel selection + GAP-025 setting columns.
//
//   node tests/test_gap005_registry.mjs
//
// Covers src/channel_registry_gap005.js (REGISTRY, adapterForChannelTypeEx,
// adapterForRelayEx, channelSelectPlanFor, installGap005, probe) and
// src/channel_setting.js (columns, parsing, aliases, validation, API view).
// Selection is exercised against a fake DB through db.selectChannel(), so the
// real requireExplicitModel / types rules are the ones under test.
import assert from 'node:assert/strict';
import {
  REGISTRY, REGISTERED_CHANNEL_TYPES, adapterForChannelTypeEx, adapterForRelayEx,
  channelSelectPlanFor, installGap005, rowAdapterForType, probeRegisteredChannel,
  namespacePatchingSupported,
} from '../src/channel_registry_gap005.js';
import * as channelAdapter from '../src/channel_adapter.js';
import { channelSelectPlan as typesPlan } from '../src/channel_types.js';
const { adapterForChannelType, adapterForRelay } = channelAdapter;
import { selectChannel } from '../src/db.js';
import { makeSelectAvailable } from '../src/channel_failover.js';
import {
  CHANNEL_SETTING_COLUMNS, CHANNEL_SETTING_UPDATABLE, parseChannelSettingColumn, channelOptions,
  optionsForAdapter, validateChannelSettings, serialiseChannelSettingColumn,
  normalizeChannelSettingColumns, channelSettingView, applyChannelSettingPatch, parseProxyURL,
} from '../src/channel_setting.js';
import { suite, mockUpstream } from './helpers_gap005.mjs';

const { t, ta, done } = suite('GAP-005 · registry / selection / GAP-025 settings');

// ---- registry ---------------------------------------------------------------

t('REGISTRY = {3, 4, 33, 34} → the four native adapters; protocols agree', () => {
  assert.deepEqual(Object.keys(REGISTRY).map(Number), [3, 4, 33, 34]);
  assert.deepEqual(Object.keys(REGISTRY).map(Number), [...REGISTERED_CHANNEL_TYPES]);
  assert.equal(REGISTRY[3].id, 'azure');
  assert.equal(REGISTRY[4].id, 'ollama');
  assert.equal(REGISTRY[33].id, 'bedrock');
  assert.equal(REGISTRY[34].id, 'cohere');
  for (const t0 of [3, 4, 33, 34]) {
    assert.equal(adapterForChannelTypeEx(t0).protocol, 'openai');
    assert.equal(Object.isFrozen(adapterForChannelTypeEx(t0)), true);
  }
  // Vertex (41) is GAP-006 and stays out of this registry.
  assert.equal(adapterForChannelTypeEx(41), null);
});

t('unregistered types keep the existing behaviour of channel_adapter.js', () => {
  assert.equal(adapterForChannelTypeEx(1).id, 'openai');
  assert.equal(adapterForChannelTypeEx(14).id, 'anthropic');
  assert.equal(adapterForChannelTypeEx(24).id, 'gemini');
  assert.equal(adapterForChannelTypeEx(2), null);
  assert.equal(adapterForChannelTypeEx(1), adapterForChannelType(1));
});

t('adapterForRelayEx: OpenAI wire is identity, other wires fail closed without a converter', () => {
  assert.equal(adapterForRelayEx('openai', 3).id, 'azure');
  assert.equal(adapterForRelayEx('openai', 33).id, 'bedrock');
  assert.equal(adapterForRelayEx('anthropic', 3), null);
  assert.equal(adapterForRelayEx('gemini', 34), null);
  // unchanged for non-registered types
  assert.equal(adapterForRelayEx('gemini', 24).id, 'gemini');
});

// ---- selection plan ---------------------------------------------------------

t('openai plan: registered tier sits between native OpenAI-compatible and conversions', () => {
  const plan = channelSelectPlanFor('openai');
  assert.equal(plan.native.length, 2);
  assert.deepEqual(plan.native[0], typesPlan('openai').native, 'base native options unchanged');
  assert.equal(plan.native[0].excludeTypes.includes(3), true, 'type 3 still not in the OpenAI-compatible set');
  assert.deepEqual(plan.native[1].types, [3, 4, 33, 34]);
  assert.equal(plan.native[1].requireExplicitModel, true);
  assert.deepEqual(plan.fallback.map((f) => f.types[0]), [14, 24], 'conversion fallbacks preserved');
  // 'responses' follows the same shape
  assert.equal(channelSelectPlanFor('responses').native[1].types.length, 4);
});

t('non-openai protocols are untouched (registered types stay incompatible)', () => {
  for (const p of ['anthropic', 'gemini', 'engines', 'rerank', 'completions']) {
    assert.deepEqual(channelSelectPlanFor(p), typesPlan(p), p);
  }
});

t('kind-aware tier: embeddings excludes... nothing, rerank only Cohere, completions only Azure', () => {
  assert.deepEqual(channelSelectPlanFor('openai', { adapterKind: 'embeddings' }).native[1].types, [3, 4, 33, 34]);
  assert.deepEqual(channelSelectPlanFor('openai', { adapterKind: 'rerank' }).native[1].types, [34]);
  assert.deepEqual(channelSelectPlanFor('openai', { adapterKind: 'completions' }).native[1].types, [3]);
});

// ---- selection against db.selectChannel ------------------------------------

function fakeDB(rows) {
  const calls = [];
  return {
    calls,
    prepare(sql) {
      return {
        bind() { return this; },
        async all() { calls.push(sql); return { results: rows }; },
      };
    },
  };
}

const ROWS = [
  { id: 1, name: 'oa', type: 1, key: 'k', base_url: 'https://oa', models: '', priority: 0, weight: 0, group_name: 'default' },
  { id: 3, name: 'az-catchall', type: 3, key: 'k', base_url: 'https://r.openai.azure.com', models: '', priority: 0, weight: 0, group_name: 'default' },
  { id: 4, name: 'ollama', type: 4, key: '', base_url: 'http://h:11434', models: 'llama3.2', priority: 0, weight: 0, group_name: 'default' },
  { id: 33, name: 'bedrock', type: 33, key: 'a|b|us-east-1', base_url: '', models: 'claude-3-haiku-20240307', priority: 0, weight: 0, group_name: 'default' },
  { id: 34, name: 'cohere', type: 34, key: 'c', base_url: '', models: 'command-a-03-2025,rerank-v3.5', priority: 0, weight: 0, group_name: 'default' },
  { id: 14, name: 'claude', type: 14, key: 'k', base_url: 'https://anthropic', models: 'claude-3-haiku-20240307', priority: 0, weight: 0, group_name: 'default' },
];

async function selectWith(plan, model) {
  const picked = [];
  for (const opts of [...plan.native, ...(plan.fallback || [])]) {
    const ch = await selectChannel(fakeDB(ROWS), model, 'default', null, opts);
    if (ch) picked.push({ tier: opts.types ? opts.types.join('/') : 'exclude', id: ch.id });
  }
  return picked;
}

await ta('db.selectChannel honours the plan: explicit-model native channels win, catch-all does not', async () => {
  const chat = await selectWith(channelSelectPlanFor('openai'), 'command-a-03-2025');
  // tier 0 (OpenAI-compatible) has only the catch-all type-1 row
  assert.deepEqual(chat[0], { tier: 'exclude', id: 1 });
  // tier 1 only returns rows that explicitly list the model; the Azure catch-all (id 3) never does
  assert.equal(chat.some((p) => p.id === 3), false);
  assert.equal(chat.some((p) => p.id === 34), true);

  const other = await selectWith(channelSelectPlanFor('openai'), 'llama3.2');
  assert.equal(other.some((p) => p.id === 4), true);

  const gems = await selectWith(channelSelectPlanFor('openai'), 'gemini-2.5-flash');
  // no registered channel lists it → falls through to conversion fallbacks only
  assert.equal(gems.some((p) => [3, 4, 33, 34].includes(p.id)), false);
});

await ta('makeSelectAvailable walks native tiers before fallbacks (plan shape accepted)', async () => {
  const rows = ROWS.filter((r) => r.id === 33);
  const env = { UPSTREAM_BASE_URL: '' };
  const sel = makeSelectAvailable({ DB: fakeDB(rows), KV: null, env, model: 'claude-3-haiku-20240307', group: 'default', selectOpts: channelSelectPlanFor('openai') });
  const ch = await sel(new Set());
  assert.equal(ch.id, 33);
  const selMiss = makeSelectAvailable({ DB: fakeDB(rows), KV: null, env, model: 'gpt-4o', group: 'default', selectOpts: channelSelectPlanFor('openai') });
  assert.equal(await selMiss(new Set()), null);
});

// ---- install --------------------------------------------------------------
//
// channel_adapter.js now statically delegates to this registry, so direct
// resolution works without the install()/loader-hook path. Node still freezes
// module namespace objects, so installGap005() honestly reports installed:false
// and leaves the exported channel_types.js plan untouched.

t('installGap005 reports honestly: frozen namespace → installed:false, nothing patched', () => {
  assert.equal(adapterForChannelType(3)?.id, 'azure', 'channel_adapter.js resolves type 3 statically');
  assert.equal(typesPlan('openai').native[1], undefined, 'channel_types.js plan unchanged');
  const g = installGap005();
  assert.equal(g.installed, false);
  assert.equal(g.via, 'none');
  assert.ok(g.error instanceof Error);
  assert.equal(adapterForChannelType(3)?.id, 'azure', 'nothing half-patched');
  assert.equal(typesPlan('openai').native[1], undefined);
  // The handle still exposes the full API for callers that import it directly.
  assert.equal(g.adapterForChannelType(3).id, 'azure');
  assert.equal(g.channelSelectPlan('openai').native[1].types.length, 4);
  assert.equal(g.resolution.channelSelectPlan, channelSelectPlanFor);
});

// ---- probe ----------------------------------------------------------------

await ta('probe: per-channel health uses the prepared request (URL/headers as production)', async () => {
  const up = mockUpstream(() => ({ json: { object: 'chat.completion', choices: [] } }));
  const ok = await probeRegisteredChannel({ type: 3, key: 'k', base_url: 'https://r.openai.azure.com', other: '2024-06-01' }, {
    model: 'gpt-4o', fetch: up.fetchImpl,
  });
  assert.equal(ok.ok, true);
  assert.equal(up.last().url, 'https://r.openai.azure.com/openai/deployments/gpt-4o/chat/completions?api-version=2024-06-01');
  assert.equal(up.last().headers['api-key'], 'k');

  const bad = await probeRegisteredChannel({ type: 33, key: 'nokey' }, { model: 'claude-3-haiku-20240307', fetch: up.fetchImpl });
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'channel_config_invalid');

  const denied = await probeRegisteredChannel({ type: 34, key: 'k' }, {
    model: 'command-r', fetch: async () => new Response('{"message":"bad"}', { status: 401 }),
  });
  assert.deepEqual([denied.ok, denied.status], [false, 401]);

  assert.equal((await probeRegisteredChannel({ type: 1 }, { model: 'm' })).skip, true);
  assert.equal((await probeRegisteredChannel({ type: 4, base_url: 'http://h' }, {})).reason, 'probe_model_missing');
});

// ---- GAP-025 setting columns ----------------------------------------------

t('columns: three TEXT columns + DDL + updatable names', () => {
  assert.deepEqual(Object.keys(CHANNEL_SETTING_COLUMNS), ['other', 'setting', 'settings']);
  assert.deepEqual([...CHANNEL_SETTING_UPDATABLE], ['other', 'setting', 'settings']);
  assert.match(CHANNEL_SETTING_COLUMNS.setting.ddl, /ALTER TABLE channels ADD COLUMN setting TEXT NOT NULL DEFAULT '\{\}'/);
});

t('parseChannelSettingColumn: JSON object, bare `other` string, garbage reported', () => {
  assert.deepEqual(parseChannelSettingColumn('{"a":1}', 'setting').value, { a: 1 });
  assert.deepEqual(parseChannelSettingColumn('2024-06-01', 'other'), { value: { value: '2024-06-01' }, valid: true, error: null });
  assert.equal(parseChannelSettingColumn('2024-06-01', 'setting').valid, false);
  assert.equal(parseChannelSettingColumn('{bad json', 'settings').valid, false);
  assert.equal(parseChannelSettingColumn('[1]', 'setting').valid, false);
  assert.equal(parseChannelSettingColumn('', 'setting').valid, true);
});

t('channelOptions: precedence settings < setting < other-json, aliases canonicalised', () => {
  // File order: settings is the widest layer, then setting, then other's JSON.
  const o = channelOptions({
    type: 3,
    settings: JSON.stringify({ api_version: 'low', region: 'us-east-1' }),
    setting: JSON.stringify({ api_version: 'mid', azureResponsesVersion: 'preview' }),
    other: JSON.stringify({ api_version: 'high' }),
  });
  // channel.other is read last; a bare string puts the value under `value`.
  assert.equal(o.api_version, 'high');
  assert.equal(o.region, 'us-east-1');
  assert.equal(o.azure_responses_version, 'preview');
  // per-module projection: Bedrock keeps region, never Azure's api_version
  assert.deepEqual(optionsForAdapter({ api_version: 'x', region: 'us-east-1' }, 'bedrock'), { region: 'us-east-1' });
  assert.deepEqual(optionsForAdapter({ api_version: 'x', region: 'us-east-1' }, 'azure'), { api_version: 'x' });
  assert.deepEqual(optionsForAdapter({ unknown_thing: 1 }, 'azure'), { unknown_thing: 1 }, 'unknown keys pass through');
});

t('validation: proxy / enum / region / api-version', () => {
  assert.equal(parseProxyURL('socks5h://u:p@proxy:1080').valid, true);
  assert.equal(parseProxyURL('ftp://x').valid, false);
  assert.equal(validateChannelSettings({ setting: { proxy: 'https://u:p@proxy:8080' }, type: 1 }).valid, true);
  assert.equal(validateChannelSettings({ setting: { http_protocol: 'http3' }, type: 1 }).valid, false);
  assert.equal(validateChannelSettings({ settings: { aws_key_type: 'iam' }, type: 33 }).valid, false);
  const bad = validateChannelSettings({ type: 3, other: 'not a version!' });
  assert.equal(bad.valid, false);
  assert.match(bad.errors.join(), /api_version/);
});

t('serialise / normalise / view / patch', () => {
  assert.equal(serialiseChannelSettingColumn({ a: 1 }), '{"a":1}');
  assert.equal(serialiseChannelSettingColumn('2024-06-01', 'other'), '2024-06-01');
  assert.throws(() => serialiseChannelSettingColumn('nope', 'setting'), TypeError);
  const row = normalizeChannelSettingColumns({ id: 1, other: '2024-06-01', setting: '{bad', settings: '{"x":1}' });
  assert.deepEqual(row.other, { value: '2024-06-01' });
  assert.match(row.setting_error, /setting/);
  const view = channelSettingView({ setting: '{"proxy":"http://user:pass@h:1","force_format":true}' });
  assert.match(view.setting.proxy, /^http:\/\/\*\*\*:\*\*\*@h:1\/?$/);
  assert.doesNotMatch(view.setting.proxy, /pass/);

  const merged = applyChannelSettingPatch({ type: 3, setting: '{"force_format":true}', other: '2024-06-01' },
    { setting: { thinking_to_content: true } }, { merge: true });
  assert.equal(merged.valid, true);
  assert.deepEqual(JSON.parse(merged.writes.setting), { force_format: true, thinking_to_content: true });
  assert.equal(merged.writes.other, undefined);
  const rejected = applyChannelSettingPatch({ type: 1 }, { setting: { proxy: 'ftp://x' } });
  assert.equal(rejected.valid, false);
  assert.match(rejected.errors.join(), /proxy/);
});

done();
