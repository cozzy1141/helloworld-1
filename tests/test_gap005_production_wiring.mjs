// GAP-005 · production wiring check (offline, no provider/D1 calls).
//   node tests/test_gap005_production_wiring.mjs
//
// The registry and per-vendor suites prove the adapters work in isolation.
// This file closes the audit's remaining question: does the Worker entry
// actually install GAP-005 and use it for adapter resolution / channel
// selection, together with (not instead of) the existing GAP-008 registry?
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { suite } from './helpers_gap005.mjs';
import worker, {
  adapterForChannelType, adapterForRelay, channelSelectPlan,
} from '../src/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const read = (rel) => readFileSync(join(here, '..', rel), 'utf8');
const { t, ta, done } = suite('GAP-005 · production entry wiring');

const indexCode = read('src/index.js');
const pkg = JSON.parse(read('package.json'));

t('index.js imports and calls installGap005() once at module load', () => {
  assert.match(indexCode, /import \{ installGap005 \} from '\.\/channel_registry_gap005\.js'/);
  const install = indexCode.indexOf('installGap005(');
  assert.ok(install > 0);
  const call = indexCode.indexOf('const gap005 = installGap005();');
  assert.ok(call > 0, 'the install call must run, not just be imported');
  // It must be a module-load call, before the worker object is declared.
  assert.ok(call < indexCode.indexOf('const worker ='), 'install must run at Worker load');
});

t('production resolvers delegate to the installed GAP-005 handle', () => {
  const wrappers = indexCode.slice(indexCode.indexOf('function adapterForChannelType('),
    indexCode.indexOf('export { adapterForChannelType,'));
  assert.match(wrappers, /gap005\.adapterForChannelType\(/);
  assert.match(wrappers, /gap005\.adapterForRelay\(/);
  assert.match(wrappers, /gap005\.channelSelectPlan\(/);
  assert.match(wrappers, /adapterForChannelTypeGap008\(/);
  assert.match(wrappers, /channelSelectPlanGap008\(/);
});

t('the wrappers are the ones used by the relay / health paths', () => {
  assert.match(indexCode, /selectOpts: channelSelectPlan\('openai'\)/);
  assert.match(indexCode, /adapterForRelay\(source, channelType\)/);
  assert.match(indexCode, /adapterForChannelType\(channel\.type, WIRE_OPENAI\)/);
});

t('Worker entry loads with GAP-005 installed', () => {
  assert.equal(typeof worker.fetch, 'function');
  assert.equal(typeof worker.scheduled, 'function');
});

t('production adapterForChannelType resolves 3/4/33/34, keeps base types', () => {
  for (const [type, id] of [[3, 'azure'], [4, 'ollama'], [33, 'bedrock'], [34, 'cohere']]) {
    const adapter = adapterForChannelType(type);
    assert.equal(adapter?.id, id, `type ${type}`);
    assert.equal(adapter.gap005, true, 'the row-settings facade, not a raw module');
  }
  assert.equal(adapterForChannelType(1).id, 'openai');
  assert.equal(adapterForChannelType(14).id, 'anthropic');
  assert.equal(adapterForChannelType(24).id, 'gemini');
  // GAP-006 now installs its own registry ahead of the GAP-005/base path.
  assert.equal(adapterForChannelType(41)?.id, 'vertex', 'Vertex is wired by GAP-006, not GAP-005');
  assert.equal(adapterForChannelType(58).channelType, 58, 'GAP-008 still reachable');
});

t('production adapterForRelay resolves registered types on the OpenAI wire only', () => {
  for (const [type, id] of [[3, 'azure'], [4, 'ollama'], [33, 'bedrock'], [34, 'cohere']]) {
    assert.equal(adapterForRelay('openai', type)?.id, id);
    assert.equal(adapterForRelay('anthropic', type), null);
    assert.equal(adapterForRelay('gemini', type), null);
  }
  assert.equal(adapterForRelay('openai', 58).channelType, 58, 'GAP-008 still reachable');
});

t('production channelSelectPlan carries both registered tiers', () => {
  const plan = channelSelectPlan('openai');
  // GAP-006 appends a Vertex tier after the GAP-005/GAP-008 tiers it does not own.
  assert.ok(plan.native.length >= 3);
  assert.equal(plan.native[0].excludeTypes.includes(3), true, 'base OpenAI options untouched');
  assert.deepEqual(plan.native[1].types, [3, 4, 33, 34]);
  assert.equal(plan.native[1].requireExplicitModel, true);
  const advancedCustom = plan.native.find((tier) => Array.isArray(tier?.types) && tier.types.includes(58));
  assert.ok(advancedCustom, 'GAP-008 tier preserved after GAP-005');
  assert.deepEqual(plan.fallback.map((f) => f.types[0]), [14, 24]);
  const rerank = channelSelectPlan('openai', { adapterKind: 'rerank' });
  assert.deepEqual(rerank.native[1].types, [34]);
  const anthropic = channelSelectPlan('anthropic');
  assert.equal(Array.isArray(anthropic.native), false, 'non-OpenAI protocols keep the original plan object');
  assert.deepEqual(anthropic.native.types, [14]);
});

t('test:unit registers every GAP-005 suite', () => {
  const script = pkg.scripts['test:unit'];
  for (const f of [
    'test_channel_azure.mjs', 'test_gap005_channel_azure.mjs',
    'test_channel_ollama.mjs', 'test_channel_bedrock.mjs', 'test_channel_cohere.mjs',
    'test_gap005_module_ollama.mjs', 'test_gap005_module_bedrock.mjs', 'test_gap005_module_cohere.mjs',
    'test_gap005_registry.mjs', 'test_gap005_loader_hook.mjs', 'test_gap005_production_wiring.mjs',
  ]) {
    assert.ok(script.includes(f), `${f} must run in test:unit`);
  }
});

await ta('registered adapters are usable through the production facade', async () => {
  const adapter = adapterForChannelType(3);
  const req = await adapter.prepareRequest({
    channel: { type: 3, key: 'k', base_url: 'https://r.openai.azure.com', other: '2024-06-01' },
    baseUrl: 'https://r.openai.azure.com', apiKey: 'k', model: 'gpt-4o',
    body: { messages: [{ role: 'user', content: 'hi' }] }, stream: false,
  });
  assert.equal(req.url, 'https://r.openai.azure.com/openai/deployments/gpt-4o/chat/completions?api-version=2024-06-01');
  assert.equal(req.headers['api-key'], 'k');
});

done();
