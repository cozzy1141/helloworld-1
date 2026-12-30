// GAP-005 · installGap005() through an ESM loader hook.
//
//   node --test tests/test_gap005_loader_hook.mjs      (needs Node >= 22.15)
//
// The plain unit tests show installGap005() cannot patch module exports in
// place (Node freezes the namespace object). This file registers
// gap005LoaderHook, which serves *binding* modules for the two files
// (x-gap005:/channel_adapter.js, x-gap005:/channel_types.js): every original
// export plus adapterForChannelType / adapterForRelay / channelSelectPlan
// forwarded to the GAP-005 implementations. The assertions check that a
// consumer importing the rewritten URLs sees registered types end to end:
//
//   adapterForChannelType(3)       → the Azure facade
//   adapterForRelay('openai', 34)  → Cohere, identity
//   channelSelectPlan('openai')    → { native: [compat, registered], fallback }
//   channelSelectPlan('anthropic') → the untouched original plan
//
// `node --test` gives this file its own process, so the hook never affects the
// other tests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import {
  gap005LoaderHook, rewrittenExports, setHookResolution, installGap005, rewriteFromUrl,
  adapterForChannelTypeEx, channelSelectPlanFor, REGISTERED_CHANNEL_TYPES,
} from '../src/channel_registry_gap005.js';

registerHooks({ load: gap005LoaderHook });

const ADAPTER_URL = rewriteFromUrl(new URL('../src/channel_adapter.js', import.meta.url).href);
const TYPES_URL = rewriteFromUrl(new URL('../src/channel_types.js', import.meta.url).href);

test('rewriteFromUrl maps the real modules to x-gap005 URLs', () => {
  assert.equal(ADAPTER_URL, 'x-gap005:/channel_adapter.js');
  assert.equal(TYPES_URL, 'x-gap005:/channel_types.js');
  assert.throws(() => rewriteFromUrl('file:///x/index.js'), /not a rewritable module/);
});

test('with the hook: adapterForChannelType / adapterForRelay resolve registered types', async () => {
  const resolution = await rewrittenExports();
  assert.ok(resolution, 'the loader hook served both binding modules');
  setHookResolution(resolution);
  const g = installGap005({ force: true });
  assert.equal(g.installed, true);
  assert.equal(g.via, 'loader-hook');

  const adapter = await import(ADAPTER_URL);
  assert.equal(adapter.adapterForChannelType(3).id, 'azure');
  assert.equal(adapter.adapterForChannelType(4).id, 'ollama');
  assert.equal(adapter.adapterForChannelType(33).id, 'bedrock');
  assert.equal(adapter.adapterForChannelType(34).id, 'cohere');
  assert.equal(adapter.adapterForChannelType(1).id, 'openai', 'unchanged types still work');
  assert.equal(adapter.adapterForChannelType(14).id, 'anthropic');
  assert.equal(adapter.adapterForChannelType(41), null, 'Vertex is GAP-006');
  assert.equal(adapter.adapterForRelay('openai', 33).id, 'bedrock');
  assert.equal(adapter.adapterForRelay('anthropic', 3), null, 'fail closed without a converter');
  // `export *` kept every other export of the original module.
  assert.equal(typeof adapter.adapterForProtocol, 'function');
  assert.equal(adapter.WIRE_OPENAI, 'openai');
});

test('with the hook: channelSelectPlan returns the GAP-005 plan', async () => {
  const types = await import(TYPES_URL);
  const plan = types.channelSelectPlan('openai');
  assert.equal(plan.native.length, 2);
  assert.deepEqual(plan.native[1].types, [...REGISTERED_CHANNEL_TYPES]);
  assert.equal(plan.native[1].requireExplicitModel, true);
  assert.deepEqual(plan.fallback.map((f) => f.types[0]), [14, 24]);
  assert.deepEqual(types.channelSelectPlan('openai', { adapterKind: 'rerank' }).native[1].types, [34]);
  // Other protocols keep the original plan object.
  assert.deepEqual(types.channelSelectPlan('anthropic'), channelSelectPlanFor('anthropic'));
  assert.equal(types.isOpenAICompatibleChannelType(3), false);
});

test('uninstall makes the bindings report the uninstalled state again', async () => {
  const g = installGap005({ force: true });
  g.uninstall();
  const g2 = installGap005();
  assert.equal(g2.installed, true);
  assert.equal(g2.via, 'loader-hook');
});
