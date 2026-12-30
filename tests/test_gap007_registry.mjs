// GAP-007 · registry coverage (offline, no Worker entry import).
// Audited vendors: the ten native chat adapters plus every video/task vendor
// listed in reports/upstream-gap-queue.md (Kling, Jimeng, Vidu, Doubao, Sora,
// Replicate).
//   node tests/test_gap007_registry.mjs
import assert from 'node:assert/strict';
import { suite } from './helpers_gap005.mjs';
import {
  GAP007_CHANNEL_TYPES, GAP007_SELECT_TYPES, GAP007_VIDEO_TASK_TYPES, GAP007_VIDEO_TASK_CHANNEL_TYPES,
  REGISTRY, adapterForRegisteredType, isGap007Type, isGap007VideoTaskChannelType,
  gap007VideoTaskTypeForChannel, installGap007, gap007SelectPlan,
} from '../src/channels/gap007_registry.js';

const { t, ta, done } = suite('GAP-007 · registry coverage');

const VENDORS = [15, 17, 18, 23, 37, 39, 44, 46, 47, 49];
const TASK_TYPES = [50, 51, 52, 54, 55, 56];

t('every audited native vendor type is registered', () => {
  assert.deepEqual([...GAP007_CHANNEL_TYPES], VENDORS);
  assert.deepEqual(Object.keys(REGISTRY).map(Number).sort((a, b) => a - b), VENDORS);
  for (const type of VENDORS) {
    assert.equal(adapterForRegisteredType(type)?.id, REGISTRY[type].id, `type ${type}`);
    assert.equal(isGap007Type(type), true, `type ${type}`);
    assert.equal(isGap007Type(String(type)), true, `type "${type}"`);
  }
  assert.equal(adapterForRegisteredType(1), null, 'OpenAI is not a GAP-007 vendor');
  assert.equal(adapterForRegisteredType(24), null, 'Gemini is not a GAP-007 vendor');
  assert.equal(isGap007Type(58), false);
});

t('every video/task vendor is covered and never routed as chat', () => {
  assert.deepEqual([...GAP007_VIDEO_TASK_CHANNEL_TYPES], TASK_TYPES);
  assert.deepEqual(GAP007_VIDEO_TASK_TYPES, {
    kling: 50, jimeng: 51, vidu: 52, doubaoVideo: 54, sora: 55, replicate: 56,
  });
  for (const type of TASK_TYPES) {
    assert.equal(isGap007VideoTaskChannelType(type), true, `type ${type}`);
    assert.equal(isGap007Type(type), true, `type ${type} is recognized as a GAP-007 vendor`);
    // Recognized for plugin routes only: no chat adapter, no select tier.
    assert.equal(adapterForRegisteredType(type), null, `type ${type} has no chat adaptor`);
  }
  assert.equal(gap007VideoTaskTypeForChannel({ type: 50 }), 'kling');
  assert.equal(gap007VideoTaskTypeForChannel({ type: 56 }), 'replicate');
  assert.equal(gap007VideoTaskTypeForChannel({ type: 17 }), null);
});

t('installed handle exposes the complete audited set', () => {
  const handle = installGap007();
  assert.deepEqual([...handle.REGISTERED_CHANNEL_TYPES], VENDORS);
  assert.deepEqual([...handle.VIDEO_TASK_CHANNEL_TYPES], TASK_TYPES);
  assert.equal(handle.isRegisteredType(49), true);
  assert.equal([...handle.VIDEO_TASK_CHANNEL_TYPES].includes(56), true);
  for (const type of VENDORS) assert.equal(handle.adapterForChannelType(type)?.id, REGISTRY[type].id);
  for (const type of TASK_TYPES) assert.equal(handle.adapterForChannelType(type), null);
});

await ta('select plan lists only chat vendors (video/task types excluded)', async () => {
  const plan = gap007SelectPlan('openai');
  const listed = plan.native.flatMap((tier) => tier.types || []);
  assert.deepEqual(listed, [...GAP007_SELECT_TYPES]);
  for (const type of TASK_TYPES) assert.equal(listed.includes(type), false, `type ${type}`);
});

done();
