// Unit tests for src/usage_data.js (iteration 25 dashboard aggregation).
// Pure logic only — no Worker runtime, no D1, no network.
// `node tests/test_usage_data.mjs`.
import assert from 'node:assert/strict';
import {
  HOUR_SECONDS, DAY_SECONDS,
  DEFAULT_DATA_RANGE_DAYS, MAX_DATA_RANGE_DAYS, HARD_MAX_DATA_RANGE_DAYS,
  MAX_QUOTA_ROWS, MAX_FLOW_ROWS,
  toTimestamp, normalizeMaxRangeDays, resolveDataRange, bucketHour,
  normalizeQuotaRow, normalizeFlowRow, normalizeQuotaRows, normalizeFlowRows,
  sortQuotaRows, sortFlowRows, groupQuotaRowsByDay, summarizeQuotaRows,
} from '../src/usage_data.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}

const NOW = 1_800_000_000;
const HOUR = HOUR_SECONDS;
const DAY = DAY_SECONDS;

console.log('== guards / constants ==');
t('default window matches upstream dashboard (1 day)', () => assert.equal(DEFAULT_DATA_RANGE_DAYS, 1));
t('default cap is 31 days, hard cap 365', () => {
  assert.equal(MAX_DATA_RANGE_DAYS, 31);
  assert.equal(HARD_MAX_DATA_RANGE_DAYS, 365);
});
t('row caps are finite and positive', () => {
  assert.ok(MAX_QUOTA_ROWS > 0 && Number.isFinite(MAX_QUOTA_ROWS));
  assert.ok(MAX_FLOW_ROWS > 0 && Number.isFinite(MAX_FLOW_ROWS));
});
t('normalizeMaxRangeDays falls back on garbage', () => {
  assert.equal(normalizeMaxRangeDays(undefined), MAX_DATA_RANGE_DAYS);
  assert.equal(normalizeMaxRangeDays('abc'), MAX_DATA_RANGE_DAYS);
  assert.equal(normalizeMaxRangeDays(0), MAX_DATA_RANGE_DAYS);
  assert.equal(normalizeMaxRangeDays(-9), MAX_DATA_RANGE_DAYS);
});
t('normalizeMaxRangeDays honours a valid override within the hard cap', () => {
  assert.equal(normalizeMaxRangeDays('90'), 90);
  assert.equal(normalizeMaxRangeDays(90.9), 90);
  assert.equal(normalizeMaxRangeDays(100000), HARD_MAX_DATA_RANGE_DAYS);
});

console.log('== toTimestamp ==');
t('numeric strings pass through', () => assert.equal(toTimestamp('1700000000'), 1700000000));
t('empty / undefined / garbage -> 0', () => {
  assert.equal(toTimestamp(''), 0);
  assert.equal(toTimestamp(undefined), 0);
  assert.equal(toTimestamp(null), 0);
  assert.equal(toTimestamp('yesterday'), 0);
});
t('non-positive -> 0', () => {
  assert.equal(toTimestamp(0), 0);
  assert.equal(toTimestamp(-5), 0);
});
t('fractional truncated', () => assert.equal(toTimestamp(1700000000.9), 1700000000));

console.log('== resolveDataRange (upstream usedata.go + CF guard rails) ==');
t('missing bounds -> last 1 day ending now', () =>
  assert.deepEqual(resolveDataRange({ now: NOW }), { start: NOW - DAY, end: NOW }));
t('only end -> anchored on end', () =>
  assert.deepEqual(resolveDataRange({ end_timestamp: NOW - 5000, now: NOW }),
    { start: NOW - 5000 - DAY, end: NOW - 5000 }));
t('only start -> end is now', () =>
  assert.deepEqual(resolveDataRange({ start_timestamp: NOW - HOUR, now: NOW }),
    { start: NOW - HOUR, end: NOW }));
t('future end is clamped to now', () => {
  const r = resolveDataRange({ start_timestamp: NOW - HOUR, end_timestamp: NOW + 999, now: NOW });
  assert.equal(r.end, NOW);
});
t('inverted explicit range rejected', () => {
  const r = resolveDataRange({ start_timestamp: NOW, end_timestamp: NOW - 10, now: NOW });
  assert.ok(r.error && r.error.includes('无效'), JSON.stringify(r));
});
t('explicit range wider than the cap rejected', () => {
  const r = resolveDataRange({ start_timestamp: 1, end_timestamp: NOW, now: NOW });
  assert.ok(r.error && r.error.includes(String(MAX_DATA_RANGE_DAYS)), JSON.stringify(r));
});
t('exactly the cap is allowed', () => {
  const r = resolveDataRange({
    start_timestamp: NOW - MAX_DATA_RANGE_DAYS * DAY, end_timestamp: NOW, now: NOW,
  });
  assert.equal(r.error, undefined);
  assert.equal(r.start, NOW - MAX_DATA_RANGE_DAYS * DAY);
});
t('override raises the allowed window', () => {
  const r = resolveDataRange({
    start_timestamp: NOW - 60 * DAY, end_timestamp: NOW, now: NOW, max_range_days: 90,
  });
  assert.equal(r.error, undefined);
});
t('garbage bounds behave as unset (upstream ParseInt semantics)', () => {
  const r = resolveDataRange({ start_timestamp: 'abc', end_timestamp: 'xyz', now: NOW });
  assert.deepEqual(r, { start: NOW - DAY, end: NOW });
});
t('custom default window', () => {
  const r = resolveDataRange({ now: NOW, default_range_days: 7 });
  assert.equal(r.start, NOW - 7 * DAY);
});
t('default window never exceeds the cap', () => {
  const r = resolveDataRange({ now: NOW, default_range_days: 999 });
  assert.equal(r.start, NOW - MAX_DATA_RANGE_DAYS * DAY);
});
t('start clamps at the epoch', () => {
  const r = resolveDataRange({ start_timestamp: 0, end_timestamp: 100, now: 100 });
  assert.equal(r.start, 0);
});

console.log('== bucketHour ==');
t('already-aligned timestamps stay', () => assert.equal(bucketHour(NOW - (NOW % HOUR)), NOW - (NOW % HOUR)));
t('mid-hour timestamps round down', () => {
  const base = 1_700_000_000 - (1_700_000_000 % HOUR);
  assert.equal(bucketHour(base + 1), base);
  assert.equal(bucketHour(base + HOUR - 1), base);
});
t('non-numeric -> 0', () => {
  assert.equal(bucketHour(undefined), 0);
  assert.equal(bucketHour('abc'), 0);
});
t('negative timestamps stay aligned', () => {
  assert.equal(bucketHour(-1), -HOUR);
  assert.equal(bucketHour(-HOUR), -HOUR);
});

console.log('== normalizeQuotaRow ==');
t('full row keeps upstream field names and numeric types', () => {
  const row = normalizeQuotaRow({
    model_name: 'gpt-4o', created_at: '1800000000', count: '3', quota: '1500',
    token_used: '90', cache_read_tokens: '40', cache_creation_tokens: '5',
    user_id: '2', username: 'demo',
  });
  assert.deepEqual(row, {
    model_name: 'gpt-4o', created_at: 1800000000, count: 3, quota: 1500,
    token_used: 90, cache_read_tokens: 40, cache_creation_tokens: 5,
    user_id: 2, username: 'demo',
  });
});
t('missing / null cells become 0 / empty strings', () => {
  const row = normalizeQuotaRow({});
  assert.deepEqual(row, {
    model_name: '', created_at: 0, count: 0, quota: 0,
    token_used: 0, cache_read_tokens: 0, cache_creation_tokens: 0,
  });
  assert.ok(!('user_id' in row));
});
t('negative counts are clamped, negative quota is preserved (refunds)', () => {
  const row = normalizeQuotaRow({ count: -3, token_used: -1, cache_read_tokens: -2, quota: -50 });
  assert.equal(row.count, 0);
  assert.equal(row.token_used, 0);
  assert.equal(row.cache_read_tokens, 0);
  assert.equal(row.quota, -50);
});
t('array helper handles undefined', () => {
  assert.deepEqual(normalizeQuotaRows(undefined), []);
  assert.equal(normalizeQuotaRows([{}]).length, 1);
});

console.log('== normalizeFlowRow ==');
t('flow row is fully populated', () => {
  assert.deepEqual(normalizeFlowRow({
    user_id: '1', username: 'admin', token_id: '7', token_name: 'prod',
    use_group: 'vip', channel_id: '3', channel_name: 'openai', model_name: 'gpt-4o',
    token_used: '120', count: '2', quota: '900',
  }), {
    user_id: 1, username: 'admin', token_id: 7, token_name: 'prod',
    use_group: 'vip', channel_id: 3, channel_name: 'openai', model_name: 'gpt-4o',
    token_used: 120, count: 2, quota: 900,
  });
});
t('deleted token/channel resolve to empty names, ids keep 0', () => {
  const row = normalizeFlowRow({ token_id: null, channel_id: null });
  assert.equal(row.token_id, 0);
  assert.equal(row.channel_id, 0);
  assert.equal(row.token_name, '');
  assert.equal(row.channel_name, '');
});
t('flow array helper handles undefined', () => assert.deepEqual(normalizeFlowRows(undefined), []));

console.log('== sorting is deterministic ==');
t('quota rows: hour asc, quota desc, model asc', () => {
  const rows = [
    { model_name: 'b', created_at: 200, quota: 5 },
    { model_name: 'a', created_at: 100, quota: 1 },
    { model_name: 'c', created_at: 100, quota: 9 },
    { model_name: 'a', created_at: 200, quota: 5 },
  ];
  assert.deepEqual(sortQuotaRows(rows).map((r) => `${r.created_at}-${r.model_name}`),
    ['100-c', '100-a', '200-a', '200-b']);
});
t('quota rows: username breaks the last tie', () => {
  const rows = [
    { model_name: 'a', created_at: 1, quota: 1, username: 'zoe' },
    { model_name: 'a', created_at: 1, quota: 1, username: 'amy' },
  ];
  assert.deepEqual(sortQuotaRows(rows).map((r) => r.username), ['amy', 'zoe']);
});
t('quota sorting does not mutate the input', () => {
  const rows = [{ model_name: 'b', created_at: 2, quota: 0 }, { model_name: 'a', created_at: 1, quota: 0 }];
  sortQuotaRows(rows);
  assert.equal(rows[0].model_name, 'b');
});
t('flow rows: quota desc then model/user/channel/token', () => {
  const rows = [
    { quota: 1, model_name: 'a', username: 'u', channel_id: 2, token_id: 9 },
    { quota: 9, model_name: 'b', username: 'u', channel_id: 1, token_id: 1 },
    { quota: 1, model_name: 'a', username: 'u', channel_id: 1, token_id: 5 },
    { quota: 1, model_name: 'a', username: 'u', channel_id: 2, token_id: 3 },
  ];
  assert.deepEqual(sortFlowRows(rows).map((r) => `${r.quota}-${r.model_name}-${r.channel_id}-${r.token_id}`),
    ['9-b-1-1', '1-a-1-5', '1-a-2-3', '1-a-2-9']);
});

console.log('== groupQuotaRowsByDay ==');
t('UTC buckets merge same-model rows of one day', () => {
  const dayStart = 1_700_000_000 - (1_700_000_000 % DAY);
  const out = groupQuotaRowsByDay([
    { model_name: 'gpt-4o', created_at: dayStart, count: 1, quota: 10, token_used: 5 },
    { model_name: 'gpt-4o', created_at: dayStart + 23 * HOUR, count: 2, quota: 20, token_used: 7 },
    { model_name: 'gpt-4o', created_at: dayStart + DAY, count: 1, quota: 30, token_used: 1 },
  ]);
  assert.equal(out.length, 2);
  assert.equal(out[0].created_at, dayStart);
  assert.equal(out[0].count, 3);
  assert.equal(out[0].quota, 30);
  assert.equal(out[0].token_used, 12);
  assert.equal(out[1].created_at, dayStart + DAY);
});
t('different models stay separate inside one day', () => {
  const dayStart = 1_700_003_600 - (1_700_003_600 % DAY);
  const out = groupQuotaRowsByDay([
    { model_name: 'a', created_at: dayStart, count: 1, quota: 1 },
    { model_name: 'b', created_at: dayStart + HOUR, count: 1, quota: 2 },
  ]);
  assert.deepEqual(out.map((r) => r.model_name), ['b', 'a']);
});
t('timezone offset shifts day boundaries (UTC+8)', () => {
  // 2023-11-14 17:00 UTC == 2023-11-15 01:00 local (UTC+8)
  const ts = 1_700_000_000;
  const utc = groupQuotaRowsByDay([{ model_name: 'm', created_at: ts, count: 1, quota: 1 }]);
  const cst = groupQuotaRowsByDay([{ model_name: 'm', created_at: ts, count: 1, quota: 1 }], 8 * HOUR);
  assert.equal(utc[0].created_at, ts - (ts % DAY));
  assert.equal(cst[0].created_at, (ts + 8 * HOUR) - ((ts + 8 * HOUR) % DAY) - 8 * HOUR);
  assert.notEqual(utc[0].created_at, cst[0].created_at);
});
t('cache tokens accumulate across hourly buckets', () => {
  const dayStart = 1_700_000_000 - (1_700_000_000 % DAY);
  const out = groupQuotaRowsByDay([
    { model_name: 'm', created_at: dayStart, cache_read_tokens: 10, cache_creation_tokens: 2 },
    { model_name: 'm', created_at: dayStart + HOUR, cache_read_tokens: 5, cache_creation_tokens: 1 },
  ]);
  assert.equal(out[0].cache_read_tokens, 15);
  assert.equal(out[0].cache_creation_tokens, 3);
});
t('empty input yields an empty list', () => {
  assert.deepEqual(groupQuotaRowsByDay(undefined), []);
  assert.deepEqual(groupQuotaRowsByDay([]), []);
});

console.log('== summarizeQuotaRows ==');
t('totals and distinct model count', () => {
  const s = summarizeQuotaRows([
    { model_name: 'a', count: 2, quota: 10, token_used: 8, cache_read_tokens: 3, cache_creation_tokens: 1 },
    { model_name: 'a', count: 1, quota: 5, token_used: 2 },
    { model_name: 'b', count: 3, quota: 7, token_used: 1 },
  ]);
  assert.deepEqual(s, {
    count: 6, quota: 22, token_used: 11, cache_read_tokens: 3, cache_creation_tokens: 1, models: 2,
  });
});
t('empty input yields zero totals', () => {
  assert.deepEqual(summarizeQuotaRows([]), {
    count: 0, quota: 0, token_used: 0, cache_read_tokens: 0, cache_creation_tokens: 0, models: 0,
  });
});

console.log(`\n== RESULT: ${pass} passed, ${fail} failed ==`);
process.exit(fail ? 1 : 0);
