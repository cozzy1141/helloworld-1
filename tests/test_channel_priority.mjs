// Unit tests for iteration 41 channel priority reordering.
// Pure logic only (no Worker, no D1); `node tests/test_channel_priority.mjs`.
//
// Upstream references:
//   model/channel_priority.go  — planChannelPriorityMove / revision / Reorder
//   model/channel_priority_test.go — TestChannelPriorityPlan vectors
//
// These vectors are lifted verbatim from upstream so the JS planner is proven
// behaviourally identical to the Go implementation.
import assert from 'node:assert/strict';
import {
  MAX_SORTABLE_PRIORITY,
  ERR_CONFLICT, ERR_INVALID, ERR_RANGE,
  priorityValue, normalizeItems, channelPriorityRevision, buildPriorityOrder,
  parseMove, planMove, applyMove,
} from '../src/channel_priority.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}
async function ta(name, fn) {
  try { await fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}
function items(values) {
  return values.map((v, i) => ({ id: i + 1, priority: v }));
}
function changeMap(changes) {
  const m = new Map();
  for (const c of changes) m.set(c.id, c.priority);
  return m;
}
function plan(values, id, target, position, extra = {}) {
  return planMove(items(values), { id, targetId: target, position, preview: true, restore: [], ...extra });
}

console.log('== upstream TestChannelPriorityPlan vectors ==');
const vectors = [
  ['midpoint', [100, 80, 0], 3, 2, 'before', { 3: 90 }],
  ['top preserves peers', [0, 0, 0], 3, 1, 'before', { 3: 10 }],
  ['bottom', [0, 0, 0], 1, 3, 'after', { 1: -10 }],
  ['same tier', [100, 80, 0], 3, 2, 'same', { 3: 80 }],
  ['same slot', [100, 80, 0], 2, 1, 'after', {}],
  ['same tier no op', [0, 0], 1, 2, 'same', {}],
  ['shift smaller upper tier', [100, 99, 99, 0], 4, 2, 'before', { 1: 101, 4: 100 }],
  ['shift smaller lower tier', [100, 100, 99, 0], 4, 3, 'before', { 3: 98, 4: 99 }],
  ['shift complete adjacent tiers', [102, 101, 100, 99, 0], 5, 3, 'after', { 4: 98, 5: 99 }],
  ['upper safe bound', [MAX_SORTABLE_PRIORITY, 0], 2, 1, 'before', { 1: MAX_SORTABLE_PRIORITY - 1, 2: MAX_SORTABLE_PRIORITY }],
  ['lower safe bound', [-MAX_SORTABLE_PRIORITY, 0], 2, 1, 'after', { 1: -MAX_SORTABLE_PRIORITY + 1, 2: -MAX_SORTABLE_PRIORITY }],
];
for (const [name, values, id, target, position, want] of vectors) {
  t(name, () => {
    const { changes, error } = plan(values, id, target, position);
    assert.equal(error, undefined, 'unexpected error ' + error);
    assert.deepEqual(changeMap(changes), new Map(Object.entries(want).map(([k, v]) => [Number(k), v])));
  });
}
t('invalid position -> ERR_INVALID', () => {
  assert.equal(plan([0, 0], 1, 2, 'invalid').error, ERR_INVALID);
});
t('self target -> ERR_INVALID', () => {
  assert.equal(plan([0, 0], 1, 1, 'before').error, ERR_INVALID);
});
t('unknown id/target -> ERR_INVALID', () => {
  assert.equal(plan([0, 0], 99, 1, 'before').error, ERR_INVALID);
  assert.equal(plan([0, 0], 1, 99, 'before').error, ERR_INVALID);
});

console.log('== priorityValue & normalizeItems ==');
t('null/undefined priority is zero', () => {
  assert.equal(priorityValue({ priority: null }), 0);
  assert.equal(priorityValue({ priority: undefined }), 0);
  assert.equal(priorityValue({}), 0);
  assert.equal(priorityValue(null), 0);
});
t('normalizeItems sorts by id ascending and preserves null', () => {
  const n = normalizeItems([{ id: 3, priority: 5 }, { id: 1, priority: null }, { id: 2, priority: 0 }]);
  assert.deepEqual(n, [{ id: 1, priority: null }, { id: 2, priority: 0 }, { id: 3, priority: 5 }]);
});
t('range guard rejects out-of-sortable priority', () => {
  const r = planMove([{ id: 1, priority: MAX_SORTABLE_PRIORITY + 1 }, { id: 2, priority: 0 }],
    { id: 1, targetId: 2, position: 'before', restore: [] });
  assert.equal(r.error, ERR_RANGE);
});

console.log('== restore / undo path ==');
t('restore applies previous->priority and is idempotent no-op when equal', () => {
  const r = planMove(items([100, 90, 0]), {
    id: 0, targetId: 0, position: '', restore: [
      { id: 3, previous: 0, priority: 90 },
      { id: 2, previous: 90, priority: 90 }, // equal -> skipped
    ],
  });
  assert.equal(r.error, undefined);
  assert.deepEqual(changeMap(r.changes), new Map([[3, 90]]));
});
t('restore with stale previous -> ERR_CONFLICT', () => {
  const r = planMove(items([100, 90, 0]), {
    id: 0, targetId: 0, position: '', restore: [{ id: 3, previous: 999, priority: 0 }],
  });
  assert.equal(r.error, ERR_CONFLICT);
});
t('restore with move fields set -> ERR_INVALID', () => {
  const r = planMove(items([100, 90, 0]), {
    id: 1, targetId: 2, position: 'before', restore: [{ id: 3, previous: 0, priority: 1 }],
  });
  assert.equal(r.error, ERR_INVALID);
});
t('restore duplicate id -> ERR_INVALID', () => {
  const r = planMove(items([100, 90, 0]), {
    id: 0, targetId: 0, position: '', restore: [
      { id: 3, previous: 0, priority: 1 }, { id: 3, previous: 0, priority: 2 },
    ],
  });
  assert.equal(r.error, ERR_INVALID);
});

console.log('== parseMove ==');
t('valid move parses', () => {
  const { move, error } = parseMove({ revision: 'abc', id: 1, target_id: 2, position: 'after', preview: true });
  assert.equal(error, undefined);
  assert.equal(move.id, 1);
  assert.equal(move.targetId, 2);
  assert.equal(move.position, 'after');
  assert.equal(move.preview, true);
});
t('missing/blank revision -> ERR_CONFLICT', () => {
  assert.equal(parseMove({}).error, ERR_CONFLICT);
  assert.equal(parseMove({ revision: '' }).error, ERR_CONFLICT);
});
t('bad restore payload -> ERR_INVALID', () => {
  assert.equal(parseMove({ revision: 'abc', restore: 'nope' }).error, ERR_INVALID);
  assert.equal(parseMove({ revision: 'abc', restore: [{ id: 0, previous: 1, priority: 2 }] }).error, ERR_INVALID);
});

console.log('== revision / buildPriorityOrder / applyMove (async) ==');
await ta('revision is a stable 64-hex digest', async () => {
  const a = await channelPriorityRevision(items([100, 80, 0]));
  const b = await channelPriorityRevision(items([100, 80, 0]));
  assert.equal(a, b);
  assert.match(a, /^[0-9a-f]{64}$/);
});
await ta('revision changes when priorities change', async () => {
  const a = await channelPriorityRevision(items([100, 80, 0]));
  const b = await channelPriorityRevision(items([100, 80, 1]));
  assert.notEqual(a, b);
});
await ta('buildPriorityOrder returns order + empty changes', async () => {
  const order = await buildPriorityOrder(items([100, 80, 0]));
  assert.equal(order.items.length, 3);
  assert.deepEqual(order.changes, []);
  assert.match(order.revision, /^[0-9a-f]{64}$/);
});
await ta('preview does not mutate input and recomputes revision', async () => {
  const src = items([100, 80, 0]);
  const rev = await channelPriorityRevision(src);
  const { move } = parseMove({ revision: rev, id: 3, target_id: 2, position: 'before', preview: true });
  const result = await applyMove(src, move);
  assert.equal(result.error, undefined);
  assert.equal(changeMap(result.changes).get(3), 90);
  assert.deepEqual(src, items([100, 80, 0]), 'input untouched');
  assert.notEqual(result.revision, rev);
});
await ta('stale revision -> ERR_CONFLICT', async () => {
  const src = items([100, 80, 0]);
  const { move } = parseMove({ revision: 'deadbeef', id: 3, target_id: 2, position: 'before' });
  const result = await applyMove(src, move);
  assert.equal(result.error, ERR_CONFLICT);
});
await ta('full commit then undo restores original revision', async () => {
  const src = items([100, 99, 99, 0]);
  const rev = await channelPriorityRevision(src);
  const { move } = parseMove({ revision: rev, id: 4, target_id: 2, position: 'before' });
  const applied = await applyMove(src, move);
  assert.equal(applied.error, undefined);
  assert.equal(changeMap(applied.changes).get(4), 100);
  // Undo: previous/applied swap.
  const undo = { revision: applied.revision, id: 0, targetId: 0, position: '', preview: false,
    restore: applied.changes.map((c) => ({ id: c.id, previous: c.priority, priority: c.previous })) };
  const restored = await applyMove(applied.items, undo);
  assert.equal(restored.error, undefined);
  assert.equal(restored.revision, rev, 'undo returns to original revision');
});

console.log('');
console.log(`channel_priority: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
