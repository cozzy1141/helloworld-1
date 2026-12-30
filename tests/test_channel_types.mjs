import assert from 'node:assert/strict';
import {
  CHANNEL_TYPE_OPENAI, CHANNEL_TYPE_ANTHROPIC, CHANNEL_TYPE_GEMINI,
  OPENAI_INCOMPATIBLE_CHANNEL_TYPES, isOpenAICompatibleChannelType,
  channelSelectOptions,
} from '../src/channel_types.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}

t('upstream channel ids', () => {
  assert.equal(CHANNEL_TYPE_OPENAI, 1);
  assert.equal(CHANNEL_TYPE_ANTHROPIC, 14);
  assert.equal(CHANNEL_TYPE_GEMINI, 24);
});
t('OpenAI-compatible providers stay eligible', () => {
  for (const type of [1, 16, 17, 25, 26, 27, 31, 35, 40, 42, 43, 44, 45, 48, 53, 59, 60, 62, 63]) {
    assert.equal(isOpenAICompatibleChannelType(type), true, `type ${type}`);
  }
});
t('native providers are not eligible', () => {
  for (const type of [3, 4, 14, 24, 33, 34, 41, 58, 61]) {
    assert.equal(isOpenAICompatibleChannelType(type), false, `type ${type}`);
  }
});
t('anthropic and gemini are excluded from OpenAI selection', () => {
  assert.ok(OPENAI_INCOMPATIBLE_CHANNEL_TYPES.includes(14));
  assert.ok(OPENAI_INCOMPATIBLE_CHANNEL_TYPES.includes(24));
});
t('non-integer / negative / null types are rejected', () => {
  assert.equal(isOpenAICompatibleChannelType('1'), true);
  assert.equal(isOpenAICompatibleChannelType(1.5), false);
  assert.equal(isOpenAICompatibleChannelType(-1), false);
  assert.equal(isOpenAICompatibleChannelType(null), false);
});
t('openai excludes every incompatible type', () => {
  const opts = channelSelectOptions('openai');
  assert.deepEqual(opts.excludeTypes, [...OPENAI_INCOMPATIBLE_CHANNEL_TYPES]);
});
t('anthropic only selects type 14', () => assert.deepEqual(channelSelectOptions('anthropic'), { types: [14] }));
t('gemini only selects type 24', () => assert.deepEqual(channelSelectOptions('gemini'), { types: [24] }));
t('engines allows Gemini and OpenAI-compatible', () => {
  const opts = channelSelectOptions('engines');
  assert.ok(!opts.excludeTypes.includes(24));
  assert.ok(!opts.excludeTypes.includes(1));
  assert.ok(opts.excludeTypes.includes(14));
});
t('rerank excludes Gemini only', () => assert.deepEqual(channelSelectOptions('rerank'), { excludeTypes: [24] }));
t('unknown protocol keeps legacy defaults', () => assert.deepEqual(channelSelectOptions('x'), {}));
t('options are fresh arrays', () => {
  const a = channelSelectOptions('openai');
  const b = channelSelectOptions('openai');
  assert.notEqual(a.excludeTypes, b.excludeTypes);
});

console.log(`\n== RESULT: ${pass} passed, ${fail} failed ==`);
process.exit(fail ? 1 : 0);
