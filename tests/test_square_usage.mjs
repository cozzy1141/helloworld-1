// GAP-058 · `GET /api/models/square_usage` (upstream QuantumNous/new-api@c27abf3626).
// Pure node (node:sqlite fake D1), no network, no Worker.
//   node tests/test_square_usage.mjs
//
// Three states: happy path (200 rows), boundary (days default / allowed set /
// empty windows / usage-less models), error bodies (400 invalid days, 404 other
// methods, 401 unauthenticated).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import { handleModelAdmin } from '../src/model_admin_route.js';
import * as square from '../src/model_square_usage.js';
import * as pricing from '../src/model_pricing.js';
import { ROUTE_RULES } from '../src/auth/access_token.js';

const SCHEMA = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
const DAY = 86400;
const NOW = 1_796_000_000;

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`  ok  - ${name}`); }
  catch (e) { failed++; console.log(`  NOT OK - ${name} :: ${e.message}`); }
}

function freshDB() {
  const DB = createFakeD1();
  DB._exec(SCHEMA);
  return DB;
}

async function addQuotaRow(DB, over = {}) {
  const row = {
    day: Math.trunc(NOW / DAY), created_at: NOW - 60, user_id: 1, username: 'admin',
    channel_id: 0, channel_name: '', model_name: 'gpt-4o', token_id: 0, token_name: '',
    group_name: '', node_name: '', count: 1, quota: 10, token_used: 100,
    cache_read_tokens: 0, cache_creation_tokens: 0, ...over,
  };
  const cols = Object.keys(row);
  await DB.prepare(
    `INSERT INTO quota_data (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`
  ).bind(...cols.map((c) => row[c])).run();
}

async function addLog(DB, over = {}) {
  const row = {
    user_id: 1, token_id: 0, token_name: '', model_name: 'gpt-4o', type: 2,
    prompt_tokens: 40, completion_tokens: 60, quota: 10, created_at: NOW - 30, ...over,
  };
  const cols = Object.keys(row);
  await DB.prepare(
    `INSERT INTO logs (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`
  ).bind(...cols.map((c) => row[c])).run();
}

// ---------- 1. days parsing (upstream ValidateModelSquareOption) ----------
await t('days: absent defaults to 7', () => {
  assert.deepEqual(square.parseSquareUsageDays(null), { ok: true, days: 7 });
  assert.deepEqual(square.parseSquareUsageDays(undefined), { ok: true, days: 7 });
});
await t('days: allowed set is 1/7/30', () => {
  for (const [raw, days] of [['1', 1], ['7', 7], ['30', 30]]) {
    assert.deepEqual(square.parseSquareUsageDays(raw), { ok: true, days });
  }
});
await t('days: anything else is rejected (incl. empty, 07, 0, 2, text, padded)', () => {
  for (const raw of ['', '0', '2', '07', ' 7', '7 ', '30d', 'abc', '-7', '1.0']) {
    assert.deepEqual(square.parseSquareUsageDays(raw), { ok: false }, `raw=${JSON.stringify(raw)}`);
  }
});

// ---------- 2. row building (upstream pricing × usage join) ----------
await t('rows: every pricing model, usage-less ones zeroed, pricing order kept', () => {
  const pricingRows = [
    { model_name: 'gpt-4o', vendor_id: 2, icon: 'openai.png' },
    { model_name: 'claude-3', vendor_id: 3, icon: '' },
    { model_name: 'unused-model', vendor_id: 2, icon: 'x.png' },
  ];
  const vendors = [{ id: 2, name: 'OpenAI', icon: 'v-openai.png' }, { id: 3, name: 'Anthropic', icon: '' }];
  const totals = new Map([['gpt-4o', { requests: 3, tokens: 900 }], ['claude-3', { requests: 1, tokens: 5 }]]);
  const rows = square.buildSquareUsageRows(pricingRows, vendors, totals);
  assert.deepEqual(rows.map((r) => r.model_name), ['gpt-4o', 'claude-3', 'unused-model']);
  assert.deepEqual(rows[0], {
    model_name: 'gpt-4o', icon: 'openai.png', vendor_name: 'OpenAI',
    vendor_icon: 'v-openai.png', requests: 3, tokens: 900,
  });
  assert.deepEqual(rows[2], {
    model_name: 'unused-model', icon: 'x.png', vendor_name: 'OpenAI',
    vendor_icon: 'v-openai.png', requests: 0, tokens: 0,
  });
  assert.equal(rows[1].vendor_name, 'Anthropic');
});
await t('rows: omitempty keys absent (icon/vendor_name/vendor_icon empty)', () => {
  const rows = square.buildSquareUsageRows([{ model_name: 'm', vendor_id: 99, icon: '' }], [], new Map());
  assert.deepEqual(rows, [{ model_name: 'm', requests: 0, tokens: 0 }]);
  assert.equal(Object.prototype.hasOwnProperty.call(rows[0], 'icon'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(rows[0], 'vendor_name'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(rows[0], 'vendor_icon'), false);
  // key order follows the upstream struct: model_name, icon, vendor_name, vendor_icon, requests, tokens
  const ordered = square.buildSquareUsageRows(
    [{ model_name: 'm', vendor_id: 1, icon: 'i' }],
    [{ id: 1, name: 'V', icon: 'vi' }],
    new Map([['m', { requests: 1, tokens: 2 }]]),
  )[0];
  assert.deepEqual(Object.keys(ordered), ['model_name', 'icon', 'vendor_name', 'vendor_icon', 'requests', 'tokens']);
});
await t('rows: empty pricing list -> empty array (not null)', () => {
  assert.deepEqual(square.buildSquareUsageRows([], [], new Map()), []);
  assert.deepEqual(square.buildSquareUsageRows(undefined, undefined, undefined), []);
});

// ---------- 3. usage aggregate ----------
await t('totals: summed per model inside the window only', async () => {
  const DB = freshDB();
  await addQuotaRow(DB, { model_name: 'a', count: 2, token_used: 200, created_at: NOW - 120 });
  await addQuotaRow(DB, { model_name: 'a', count: 3, token_used: 300 });
  await addQuotaRow(DB, { model_name: 'b', count: 1, token_used: 7 });
  await addQuotaRow(DB, { model_name: 'old', count: 9, token_used: 900, created_at: NOW - 8 * DAY });
  await addQuotaRow(DB, { model_name: '', count: 5, token_used: 50 });
  const totals = await square.loadModelUsageTotals(DB, { days: 7, now: NOW });
  assert.deepEqual(Object.fromEntries(totals), {
    a: { requests: 5, tokens: 500 },
    b: { requests: 1, tokens: 7 },
  });
  assert.equal(totals.has('old'), false, 'row outside the window must be excluded');
  assert.equal(totals.has(''), false, 'model_name = "" must be excluded');
});
await t('totals: days=1 narrows the window (boundary)', async () => {
  const DB = freshDB();
  await addQuotaRow(DB, { model_name: 'recent', count: 1, token_used: 10 });
  await addQuotaRow(DB, { model_name: 'earlier', count: 1, token_used: 10, created_at: NOW - 2 * DAY });
  const oneDay = await square.loadModelUsageTotals(DB, { days: 1, now: NOW });
  assert.deepEqual([...oneDay.keys()], ['recent']);
  const thirtyDays = await square.loadModelUsageTotals(DB, { days: 30, now: NOW });
  assert.deepEqual([...thirtyDays.keys()].sort(), ['earlier', 'recent']);
});
await t('totals: empty window -> empty map, no throw', async () => {
  const DB = freshDB();
  const totals = await square.loadModelUsageTotals(DB, { days: 7, now: NOW });
  assert.equal(totals.size, 0);
});
await t('totals: falls back to logs when the quota_data window is empty', async () => {
  const DB = freshDB();
  await addLog(DB, { model_name: 'fb', prompt_tokens: 11, completion_tokens: 22 });
  await addLog(DB, { model_name: 'fb', prompt_tokens: 1, completion_tokens: 2 });
  await addLog(DB, { model_name: 'ignored', type: 3, prompt_tokens: 999 });
  const totals = await square.loadModelUsageTotals(DB, { days: 7, now: NOW });
  assert.deepEqual(Object.fromEntries(totals), { fb: { requests: 2, tokens: 36 } });
});
await t('totals: quota_data wins over logs when both have rows', async () => {
  const DB = freshDB();
  await addQuotaRow(DB, { model_name: 'both', count: 1, token_used: 5 });
  await addLog(DB, { model_name: 'both', prompt_tokens: 500, completion_tokens: 500 });
  const totals = await square.loadModelUsageTotals(DB, { days: 7, now: NOW });
  assert.deepEqual(Object.fromEntries(totals), { both: { requests: 1, tokens: 5 } });
});

// ---------- 4. route wiring: 200 / 400 / 404 / 401 ----------
function routeEnv(DB) {
  return { DB, KV: undefined };
}
const DEPS = {
  currentUser: async () => ({ id: 1, username: 'admin', role: 100 }),
  requireAdmin: () => null,
  requireRoot: () => null,
  allChannels: async () => [],
  fetchImpl: () => { throw new Error('no network in unit tests'); },
};
const DENIED_DEPS = { ...DEPS, currentUser: async () => null };

async function call(path, { method = 'GET', deps = DEPS } = {}) {
  const url = new URL(`https://x.test${path}`);
  const res = await handleModelAdmin(new Request(url, { method }), routeEnv(currentDb), url.pathname, url, deps);
  assert.ok(res, 'route must be claimed');
  return { status: res.status, body: await res.json() };
}
let currentDb = null;

// The route aggregates on real wall-clock time (nowSec()), while the pure
// unit sections above seed at fixed NOW and pass now=NOW explicitly. Seeding
// route rows at NOW made this file time-brittle: once NOW slid out of the
// 7-day window (2026-12-07) the route returned 0/0. Route seeds therefore
// use real now.
const REAL_NOW = Math.floor(Date.now() / 1000);

await t('route: GET 200 with {success,data:[{model_name,requests,tokens}]}', async () => {
  currentDb = freshDB();
  await addQuotaRow(currentDb, { model_name: 'gpt-4o', count: 4, token_used: 400, created_at: REAL_NOW - 60, day: Math.trunc(REAL_NOW / DAY) });
  const { status, body } = await call('/api/models/square_usage?days=7');
  assert.equal(status, 200);
  assert.equal(body.success, true);
  assert.ok(Array.isArray(body.data) && body.data.length > 0);
  const row = body.data.find((r) => r.model_name === 'gpt-4o');
  assert.deepEqual({ requests: row.requests, tokens: row.tokens }, { requests: 4, tokens: 400 });
  // every pricing model present, usage-less ones zeroed
  const cfg = await pricing.loadModelPricing(currentDb, undefined);
  const expected = pricing.pricingList(cfg).map((p) => p.model_name);
  assert.deepEqual([...body.data].map((r) => r.model_name).sort(), [...expected].sort());
  for (const r of body.data) {
    assert.ok(Object.prototype.hasOwnProperty.call(r, 'requests'));
    assert.ok(Object.prototype.hasOwnProperty.call(r, 'tokens'));
    assert.ok(Number.isInteger(r.requests) && Number.isInteger(r.tokens));
  }
});
await t('route: days absent == days=7 (boundary equivalence)', async () => {
  currentDb = freshDB();
  await addQuotaRow(currentDb, { model_name: 'gpt-4o', count: 2, token_used: 20, created_at: REAL_NOW - 3 * DAY, day: Math.trunc((REAL_NOW - 3 * DAY) / DAY) });
  const a = await call('/api/models/square_usage');
  const b = await call('/api/models/square_usage?days=7');
  assert.equal(a.status, 200);
  assert.deepEqual(a.body, b.body);
});
await t('route: 400 error body for illegal days (upstream message verbatim)', async () => {
  currentDb = freshDB();
  for (const raw of ['', '0', '2', '14', 'abc']) {
    const { status, body } = await call(`/api/models/square_usage?days=${encodeURIComponent(raw)}`);
    assert.equal(status, 400, `days=${raw}`);
    assert.deepEqual(body, { success: false, message: 'Invalid model square order setting' }, `days=${raw}`);
  }
});
await t('route: non-GET methods -> 404 not found (endpoint is read-only)', async () => {
  currentDb = freshDB();
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
    const { status, body } = await call('/api/models/square_usage', { method });
    assert.equal(status, 404, method);
    assert.equal(body.success, false);
  }
});
await t('route: unauthenticated -> 401 (admin auth runs before dispatch)', async () => {
  currentDb = freshDB();
  const { status, body } = await call('/api/models/square_usage', { deps: DENIED_DEPS });
  assert.equal(status, 401);
  assert.equal(body.success, false);
});
await t('route: does not shadow neighbouring /api/models paths', async () => {
  currentDb = freshDB();
  // /api/models/square_usage_extra is not the endpoint: unclaimed -> null (index.js 404s)
  const url = new URL('https://x.test/api/models/square_usage_extra');
  const extra = await handleModelAdmin(new Request(url), routeEnv(currentDb), url.pathname, url, DEPS);
  assert.equal(extra, null);
  // a numeric id still routes to the id branch (unseeded row -> not found)
  const byId = await call('/api/models/1');
  assert.equal(byId.status, 200);
  assert.equal(byId.body.success, false);
  assert.equal(byId.body.message, 'record not found');
});

// ---------- 5. access-token scope parity ----------
await t('access_token: GET /api/models/square_usage -> log:read', () => {
  assert.deepEqual(ROUTE_RULES['GET /api/models/square_usage'], { kind: 'scope', scope: 'log:read' });
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
