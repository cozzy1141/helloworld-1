// Unit tests for src/log_query.js (iteration 17 log audit / retention guards).
// Pure logic only — no Worker runtime, no D1, no network.
// `node tests/test_log_query.mjs`.
import assert from 'node:assert/strict';
import {
  DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE, DEFAULT_MAX_RANGE_DAYS, MAX_CLEANUP_BATCH,
  normalizePaging, parseTimestamp, limitTimeRange, textFilter,
  resolveCleanupTarget, normalizeBatchSize,
} from '../src/log_query.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}

const DAY = 86400;
const NOW = 1_800_000_000;

console.log('== normalizePaging (upstream common.GetPageQuery) ==');
t('empty -> defaults', () => assert.deepEqual(normalizePaging(), { page: 1, page_size: DEFAULT_PAGE_SIZE }));
t('valid values kept', () => assert.deepEqual(normalizePaging({ page: '2', page_size: '50' }), { page: 2, page_size: 50 }));
t('page 0 -> 1', () => assert.equal(normalizePaging({ page: 0 }).page, 1));
t('negative page -> 1', () => assert.equal(normalizePaging({ page: -5 }).page, 1));
t('non-numeric page -> 1', () => assert.equal(normalizePaging({ page: 'abc' }).page, 1));
t('fractional page truncated', () => assert.equal(normalizePaging({ page: 3.9 }).page, 3));
t('page_size 0 -> default', () => assert.equal(normalizePaging({ page_size: 0 }).page_size, DEFAULT_PAGE_SIZE));
t('page_size capped at MAX_PAGE_SIZE', () =>
  assert.equal(normalizePaging({ page_size: 9999 }).page_size, MAX_PAGE_SIZE));
t('page_size negative -> default', () =>
  assert.equal(normalizePaging({ page_size: -1 }).page_size, DEFAULT_PAGE_SIZE));

console.log('== parseTimestamp ==');
t('numeric string', () => assert.equal(parseTimestamp('1700000000'), 1700000000));
t('empty -> 0', () => assert.equal(parseTimestamp(''), 0));
t('undefined -> 0', () => assert.equal(parseTimestamp(undefined), 0));
t('garbage -> 0', () => assert.equal(parseTimestamp('yesterday'), 0));
t('negative -> 0', () => assert.equal(parseTimestamp(-1), 0));
t('fraction truncated', () => assert.equal(parseTimestamp(1700000000.9), 1700000000));

console.log('== limitTimeRange (upstream limitLogTimeRange) ==');
t('admin (enforce=false) keeps the raw bounds', () =>
  assert.deepEqual(limitTimeRange({ start: '1', end: '0', now: NOW, enforce: false }), { start: 1, end: 0 }));
t('missing start defaults to last 365 days', () =>
  assert.deepEqual(limitTimeRange({ now: NOW }), { start: NOW - DEFAULT_MAX_RANGE_DAYS * DAY, end: 0 }));
t('missing start + end anchors on end', () =>
  assert.deepEqual(limitTimeRange({ end: NOW - 1000, now: NOW }), { start: NOW - 1000 - DEFAULT_MAX_RANGE_DAYS * DAY, end: NOW - 1000 }));
t('explicit start inside the window is kept', () =>
  assert.deepEqual(limitTimeRange({ start: NOW - 10 * DAY, end: NOW, now: NOW }), { start: NOW - 10 * DAY, end: NOW }));
t('explicit range > 365d is rejected', () => {
  const r = limitTimeRange({ start: 1, end: NOW, now: NOW });
  assert.ok(r.error && r.error.includes('365'), JSON.stringify(r));
});
t('exactly 365d is allowed', () => {
  const r = limitTimeRange({ start: NOW - DEFAULT_MAX_RANGE_DAYS * DAY, end: NOW, now: NOW });
  assert.equal(r.error, undefined);
});
t('future start stays (empty result, no error)', () => {
  const r = limitTimeRange({ start: NOW + 3600, now: NOW });
  assert.equal(r.error, undefined);
  assert.equal(r.start, NOW + 3600);
});
t('custom maxRangeDays', () => {
  const r = limitTimeRange({ start: NOW - 2 * DAY, end: NOW, now: NOW, maxRangeDays: 1 });
  assert.ok(r.error && r.error.includes('1 天'), JSON.stringify(r));
});
t('zero/invalid maxRangeDays falls back to default', () => {
  const r = limitTimeRange({ start: NOW - DEFAULT_MAX_RANGE_DAYS * DAY, end: NOW, now: NOW, maxRangeDays: 0 });
  assert.equal(r.error, undefined);
});

console.log('== textFilter (upstream applyExplicitLogTextFilter) ==');
t('empty value -> no clause', () => {
  const args = [];
  assert.equal(textFilter('model_name', '', args), '');
  assert.deepEqual(args, []);
});
t('exact match', () => {
  const args = [];
  assert.equal(textFilter('model_name', 'gpt-4o', args), ' AND model_name = ?');
  assert.deepEqual(args, ['gpt-4o']);
});
t('% value -> LIKE', () => {
  const args = [];
  assert.equal(textFilter('model_name', 'gpt-4o%', args), ' AND model_name LIKE ?');
  assert.deepEqual(args, ['gpt-4o%']);
});
t('value truncated to 200 chars', () => {
  const args = [];
  textFilter('token_name', 'x'.repeat(300), args);
  assert.equal(args[0].length, 200);
});
t('underscore stays exact (no accidental wildcard)', () => {
  const args = [];
  assert.equal(textFilter('token_name', 'a_b', args), ' AND token_name = ?');
});

console.log('== resolveCleanupTarget (upstream log cleanup system task) ==');
t('retention_days -> now - N days', () =>
  assert.deepEqual(resolveCleanupTarget({ retention_days: 30, now: NOW }), { target: NOW - 30 * DAY, retention_days: 30 }));
t('retention_days wins over target_timestamp', () =>
  assert.equal(resolveCleanupTarget({ retention_days: 7, target_timestamp: 5, now: NOW }).target, NOW - 7 * DAY));
t('retention_days 0 rejected', () => {
  const r = resolveCleanupTarget({ retention_days: 0, now: NOW });
  assert.ok(r.error && r.error.includes('正整数'), JSON.stringify(r));
});
t('retention_days non-numeric rejected', () => {
  const r = resolveCleanupTarget({ retention_days: 'abc', now: NOW });
  assert.ok(r.error, JSON.stringify(r));
});
t('retention_days above 3650 rejected', () => {
  const r = resolveCleanupTarget({ retention_days: 4000, now: NOW });
  assert.ok(r.error && r.error.includes('3650'), JSON.stringify(r));
});
t('explicit past target accepted', () =>
  assert.deepEqual(resolveCleanupTarget({ target_timestamp: NOW - 100, now: NOW }), { target: NOW - 100 }));
t('target equal to now accepted', () =>
  assert.equal(resolveCleanupTarget({ target_timestamp: NOW, now: NOW }).target, NOW));
t('future target rejected', () => {
  const r = resolveCleanupTarget({ target_timestamp: NOW + 60, now: NOW });
  assert.ok(r.error && r.error.includes('不能晚于'), JSON.stringify(r));
});
t('missing / zero target rejected', () => {
  assert.ok(resolveCleanupTarget({ now: NOW }).error);
  assert.ok(resolveCleanupTarget({ target_timestamp: 0, now: NOW }).error);
  assert.ok(resolveCleanupTarget({ target_timestamp: 'abc', now: NOW }).error);
});

console.log('== normalizeBatchSize ==');
t('default 500', () => assert.equal(normalizeBatchSize(undefined), 500));
t('valid value kept', () => assert.equal(normalizeBatchSize('250'), 250));
t('capped at MAX_CLEANUP_BATCH', () => assert.equal(normalizeBatchSize(1e9), MAX_CLEANUP_BATCH));
t('negative -> default', () => assert.equal(normalizeBatchSize(-3), 500));

console.log(`\n== RESULT: ${pass} passed, ${fail} failed ==`);
process.exit(fail ? 1 : 0);
