// GAP-007 remediation · production entry + registry wiring (offline).
// The per-vendor suites prove the adapters; this file proves the Worker entry
// actually installs them, resolves them, keeps the video/task types on their
// plugin routes, and leaves the GAP-005/GAP-008 plan tiers intact.
//   node tests/test_gap007_remediation_wiring.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { suite } from './helpers_gap005.mjs';
import worker, {
  adapterForChannelType, adapterForRelay, channelSelectPlan,
} from '../src/index.js';
import {
  installGap007, isGap007Type, isGap007VideoTaskChannelType,
  gap007VideoTaskTypeForChannel, adapterForGap007Type,
} from '../src/channels/gap007_registry.js';

const here = dirname(fileURLToPath(import.meta.url));
const read = (rel) => readFileSync(join(here, '..', rel), 'utf8');
const { t, ta, done } = suite('GAP-007 · remediation production wiring');

const indexCode = read('src/index.js');
const CHANNEL = { type: 17, key: 'sk-ali', base_url: 'https://dashscope.example.test' };

t('registry covers every vendor + video/task type audited as missing', () => {
  const handle = installGap007();
  assert.deepEqual([...handle.REGISTERED_CHANNEL_TYPES], [15, 17, 18, 23, 37, 39, 44, 46, 47, 49]);
  assert.deepEqual([...handle.VIDEO_TASK_CHANNEL_TYPES], [50, 51, 52, 54, 55, 56]);
  for (const t of [15, 17, 18, 23, 37, 39, 44, 46, 47, 49]) {
    assert.equal(adapterForGap007Type(t)?.id, handle.REGISTRY[t].id);
    assert.equal(isGap007Type(t), true);
  }
  assert.equal(adapterForGap007Type(24), null, 'Gemini stays with the base adapter');
  assert.equal(isGap007Type(50), true, 'video types are recognized');
  assert.equal(isGap007VideoTaskChannelType(55), true);
  assert.equal(isGap007VideoTaskChannelType(56), true, 'Replicate is covered');
  assert.equal(gap007VideoTaskTypeForChannel({ type: 56 }), 'replicate');
  assert.equal(gap007VideoTaskTypeForChannel({ type: 51 }), 'jimeng');
  assert.equal(gap007VideoTaskTypeForChannel({ type: 1 }), null);
  assert.equal(adapterForGap007Type(50), null, 'video types have no chat adaptor');
});

t('index.js installs GAP-007 and delegates from the production resolvers', () => {
  assert.match(indexCode, /import \{ installGap007 \} from '\.\/channels\/gap007_registry\.js'/);
  assert.ok(indexCode.indexOf('const gap007 = installGap007();') > 0);
  assert.ok(indexCode.indexOf('const gap007 = installGap007();') < indexCode.indexOf('const worker ='));
  const wrappers = indexCode.slice(indexCode.indexOf('function adapterForChannelType('),
    indexCode.indexOf('export { adapterForChannelType,'));
  assert.match(wrappers, /gap007\.adapterForChannelType\(/);
  assert.match(wrappers, /gap007\.adapterForRelay\(/);
  assert.match(wrappers, /gap007\.SELECT_TYPES/);
  assert.match(wrappers, /adapterForChannelTypeGap008\(/);
  assert.equal(typeof worker.fetch, 'function');
  assert.equal(typeof worker.scheduled, 'function');
});

t('production adapterForChannelType resolves all ten registered types', () => {
  const expected = {
    15: 'baidu', 17: 'ali', 18: 'xunfei', 23: 'tencent', 37: 'dify',
    39: 'cloudflare', 44: 'mokaai', 46: 'baidu_v2', 47: 'xinference', 49: 'coze',
  };
  for (const [type, id] of Object.entries(expected)) {
    assert.equal(adapterForChannelType(Number(type))?.id, id, `type ${type}`);
  }
  assert.equal(adapterForChannelType(1).id, 'openai');
  assert.equal(adapterForChannelType(14).id, 'anthropic');
  assert.equal(adapterForChannelType(24).id, 'gemini');
  assert.equal(adapterForChannelType(58).channelType, 58, 'GAP-008 untouched');
  assert.equal(adapterForChannelType(50), null, 'video/task types never enter the chat relay');
});

t('production adapterForRelay is identity on OpenAI wire only', () => {
  for (const type of [15, 17, 18, 23, 37, 39, 44, 46, 47, 49]) {
    assert.ok(adapterForRelay('openai', type)?.id, `type ${type}`);
    assert.equal(adapterForRelay('anthropic', type), null);
    assert.equal(adapterForRelay('gemini', type), null);
  }
});

t('selection plan keeps three tiers and simply un-excludes native GAP-007 types', () => {
  const plan = channelSelectPlan('openai');
  // GAP-006 appends a Vertex tier after the GAP-005/GAP-008 tiers it does not own.
  assert.ok(plan.native.length >= 3);
  assert.deepEqual(plan.native[1].types, [3, 4, 33, 34], 'GAP-005 tier unchanged');
  const advancedCustom = plan.native.find((tier) => Array.isArray(tier?.types) && tier.types.includes(58));
  assert.ok(advancedCustom, 'GAP-008 tier unchanged');
  for (const type of [15, 18, 23, 37, 39, 46, 49]) {
    assert.equal(plan.native[0].excludeTypes.includes(type), false);
  }
  assert.deepEqual(plan.fallback.map((f) => f.types[0]), [14, 24]);
  const anthropic = channelSelectPlan('anthropic');
  assert.equal(Array.isArray(anthropic.native), false, 'non-OpenAI plans untouched');
  assert.deepEqual(anthropic.native.types, [14]);
});

t('test:unit registers the four vendor suites and the wiring suite', () => {
  const script = JSON.parse(read('package.json')).scripts['test:unit'];
  for (const f of [
    'test_channel_ali.mjs', 'test_channel_xunfei.mjs',
    'test_channel_mokaai.mjs', 'test_channel_xinference.mjs',
    'test_gap007_remediation_wiring.mjs',
  ]) assert.ok(script.includes(f), `${f} must run in test:unit`);
});

await ta('installed handle is reusable by channel/test tooling', async () => {
  const adapter = adapterForChannelType(17);
  const req = await adapter.prepareRequest({
    channel: CHANNEL, baseUrl: 'https://dashscope.example.test', apiKey: 'sk-ali',
    model: 'qwen-plus', body: { messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(req.url, 'https://dashscope.example.test/compatible-mode/v1/chat/completions');
  assert.equal(req.headers.authorization, 'Bearer sk-ali');
});

done();
