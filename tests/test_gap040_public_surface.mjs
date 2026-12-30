// GAP-040: setup guard, public content, rankings and perf metrics unit suite.
// Run with: node tests/test_gap040_public_surface.mjs
import assert from 'node:assert/strict';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import * as setup from '../src/setup_security.js';
import * as publicInfo from '../src/public_info.js';
import * as rankings from '../src/rankings.js';
import * as perf from '../src/perf_metrics.js';

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (err) { failed++; console.error(`FAIL ${name}\n     ${err.stack || err.message}`); }
}

function freshDb() {
  const db = createFakeD1();
  db._exec(`CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    email TEXT NOT NULL DEFAULT '',
    role INTEGER NOT NULL DEFAULT 1,
    status INTEGER NOT NULL DEFAULT 1,
    group_name TEXT NOT NULL DEFAULT 'default',
    display_name TEXT NOT NULL DEFAULT '',
    quota INTEGER NOT NULL DEFAULT 0,
    aff_code TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0
  )`);
  db._exec("CREATE TABLE options (key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '')");
  db._exec(`CREATE TABLE logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type INTEGER NOT NULL DEFAULT 0,
    model_name TEXT NOT NULL DEFAULT '',
    prompt_tokens INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL DEFAULT 0
  )`);
  return db;
}

const hashPassword = async (password) => `stub$${password}`;

async function seedRoot(db, role = 100) {
  db._exec(`INSERT INTO users (username,password_hash,email,role,status,group_name,display_name,quota,aff_code)
            VALUES ('root', 'hash', '', ${role}, 1, 'default', 'Root User', 100000000, 'X')`);
}

// ---------------- setup ----------------

await test('setup: fresh database is uninitialized', async () => {
  const db = freshDb();
  await setup.ensureSetupSchema(db);
  const state = await setup.readSetupState(db);
  assert.equal(state.initialized, false);
  assert.deepEqual(setup.setupStatusPayload(state), {
    status: false, root_init: false, database_type: 'sqlite',
  });
});

await test('setup: happy path creates root, setup row and options', async () => {
  const db = freshDb();
  const out = await setup.initializeSystem(db, {
    username: 'admin', password: 'StrongPass123', confirmPassword: 'StrongPass123',
    SelfUseModeEnabled: true, DemoSiteEnabled: false,
  }, { hashPassword, now: 1234 });
  assert.equal(out.ok, true);
  assert.equal(out.message, setup.MESSAGES.success);
  const root = await db.prepare('SELECT * FROM users WHERE role = 100').first();
  assert.equal(root.username, 'admin');
  assert.equal(root.display_name, 'Root User');
  assert.equal(Number(root.quota), setup.ROOT_QUOTA);
  assert.equal(root.password_hash, 'stub$StrongPass123');
  const row = await setup.readSetupRow(db);
  assert.ok(row);
  assert.equal(row.version, setup.SETUP_VERSION);
  assert.equal(Number(row.initialized_at), 1234);
  const opts = (await db.prepare('SELECT key, value FROM options ORDER BY key').all()).results;
  assert.deepEqual(opts.map((r) => [r.key, r.value]), [
    ['DemoSiteEnabled', 'false'], ['SelfUseModeEnabled', 'true'],
  ]);
  assert.equal((await setup.readSetupState(db)).initialized, true);
});

await test('setup: refuses when a root user already exists (install hijack)', async () => {
  const db = freshDb();
  await seedRoot(db);
  const out = await setup.initializeSystem(db, {
    username: 'attacker', password: 'AttackerPass1', confirmPassword: 'AttackerPass1',
  }, { hashPassword });
  assert.equal(out.ok, false);
  assert.equal(out.status, 'already_initialized');
  assert.equal(out.message, setup.MESSAGES.alreadyInitialized);
  const users = (await db.prepare('SELECT username FROM users ORDER BY id').all()).results;
  assert.deepEqual(users.map((r) => r.username), ['root']);
  assert.equal(await setup.setupRowExists(db), false);
});

await test('setup: refuses to repeat after success and never writes a second root', async () => {
  const db = freshDb();
  const first = await setup.initializeSystem(db, {
    username: 'admin', password: 'StrongPass123', confirmPassword: 'StrongPass123',
  }, { hashPassword, now: 10 });
  assert.equal(first.ok, true);
  const second = await setup.initializeSystem(db, {
    username: 'second', password: 'StrongPass123', confirmPassword: 'StrongPass123',
  }, { hashPassword, now: 11 });
  assert.equal(second.ok, false);
  assert.equal(second.status, 'already_initialized');
  const roots = await db.prepare('SELECT COUNT(*) AS n FROM users WHERE role = 100').first();
  assert.equal(Number(roots.n), 1);
  const setups = await db.prepare('SELECT COUNT(*) AS n FROM setups').first();
  assert.equal(Number(setups.n), 1);
});

await test('setup: lost race (root appears after setup row check) is still refused', async () => {
  const db = freshDb();
  const first = await setup.initializeSystem(db, {
    username: 'admin', password: 'StrongPass123', confirmPassword: 'StrongPass123',
  }, { hashPassword, now: 10 });
  assert.equal(first.ok, true);
  db._exec('DELETE FROM setups');
  const second = await setup.initializeSystem(db, {
    username: 'racy', password: 'StrongPass123', confirmPassword: 'StrongPass123',
  }, { hashPassword, now: 11 });
  assert.equal(second.ok, false);
  assert.equal(second.status, 'already_initialized');
  const roots = await db.prepare('SELECT COUNT(*) AS n FROM users WHERE role = 100').first();
  assert.equal(Number(roots.n), 1);
  assert.equal(await setup.setupRowExists(db), false);
});

await test('setup: non-root accounts do not block initialization', async () => {
  const db = freshDb();
  await seedRoot(db, 10);
  const out = await setup.initializeSystem(db, {
    username: 'root2', password: 'StrongPass123', confirmPassword: 'StrongPass123',
  }, { hashPassword });
  assert.equal(out.ok, true);
  const roots = await db.prepare('SELECT COUNT(*) AS n FROM users WHERE role = 100').first();
  assert.equal(Number(roots.n), 1);
});

await test('setup: payload validation mirrors upstream messages', async () => {
  const db = freshDb();
  const short = await setup.initializeSystem(db, {
    username: 'a', password: 'short', confirmPassword: 'short',
  }, { hashPassword });
  assert.equal(short.message, setup.MESSAGES.passwordLength);
  const mismatch = await setup.initializeSystem(db, {
    username: 'a', password: 'StrongPass123', confirmPassword: 'OtherPass123',
  }, { hashPassword });
  assert.equal(mismatch.message, setup.MESSAGES.passwordMismatch);
  const longUser = await setup.initializeSystem(db, {
    username: 'abcdefghijklm', password: 'StrongPass123', confirmPassword: 'StrongPass123',
  }, { hashPassword });
  assert.equal(longUser.message, setup.MESSAGES.usernameTooLong);
  // Multi-byte names are measured in bytes, not runes.
  const bytes = await setup.validateSetupPayload({
    username: '一二三四五', password: 'StrongPass123', confirmPassword: 'StrongPass123',
  });
  assert.equal(bytes.ok, false);
  assert.equal(bytes.message, setup.MESSAGES.usernameTooLong);
  assert.equal(await setup.setupRowExists(db), false);
});

// ---------------- public content ----------------

await test('etag: weak comparison and stable content digest', async () => {
  const a = publicInfo.etagFor('notice', 'hello');
  const b = publicInfo.etagFor('notice', 'hello');
  const c = publicInfo.etagFor('notice', 'hello2');
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.match(a, /^W\/"[0-9a-f]{64}"$/);
  assert.equal(publicInfo.etagMatches(a, c), false);
  assert.equal(publicInfo.etagMatches(`"${a.slice(3, -1)}"`, a), true);
  assert.equal(publicInfo.etagMatches(`W/"x", ${a}`, a), true);
  assert.equal(publicInfo.etagMatches('*', a), true);
  assert.equal(publicInfo.etagMatches('', a), false);
});

await test('serveRevalidatedJson: headers, body and 304', async () => {
  const kind = '/api/notice';
  const content = '<p>maintenance</p>';
  const etag = publicInfo.etagFor(kind, content);
  const first = publicInfo.serveRevalidatedJson({ headers: { get: () => null } }, kind, content);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('etag'), etag);
  assert.equal(first.headers.get('cache-control'), 'no-cache');
  assert.equal(first.headers.get('vary'), 'Accept-Encoding');
  assert.deepEqual(await first.json(), { success: true, message: '', data: content });
  const second = publicInfo.serveRevalidatedJson({
    headers: { get: (name) => (name === 'if-none-match' ? etag : null) },
  }, kind, content);
  assert.equal(second.status, 304);
  assert.equal(await second.text(), '');
  assert.equal(second.headers.get('etag'), etag);
});

await test('header nav: fallback is enabled and public', async () => {
  assert.deepEqual(publicInfo.headerNavAccess('', 'rankings'), { enabled: true, requireAuth: false });
  assert.deepEqual(publicInfo.headerNavAccess('not json', 'rankings'), { enabled: true, requireAuth: false });
  assert.deepEqual(publicInfo.headerNavAccess('[]', 'rankings'), { enabled: true, requireAuth: false });
  assert.deepEqual(publicInfo.headerNavAccess('{"rankings":false}', 'rankings'), { enabled: false, requireAuth: false });
  assert.deepEqual(publicInfo.headerNavAccess('{"rankings":"0"}', 'rankings'), { enabled: false, requireAuth: false });
  assert.deepEqual(
    publicInfo.headerNavAccess('{"rankings":{"enabled":true,"requireAuth":true}}', 'rankings'),
    { enabled: true, requireAuth: true },
  );
  assert.deepEqual(
    publicInfo.headerNavAccess('{"rankings":{"enabled":"bogus","requireAuth":1}}', 'rankings'),
    { enabled: true, requireAuth: true },
  );
});

// ---------------- uptime ----------------

await test('uptime: option parsing rejects malformed values', async () => {
  assert.deepEqual(publicInfo.parseUptimeGroups(''), []);
  assert.deepEqual(publicInfo.parseUptimeGroups('{'), []);
  assert.deepEqual(publicInfo.parseUptimeGroups('{"url":"x"}'), []);
  assert.deepEqual(publicInfo.parseUptimeGroups(JSON.stringify([
    { url: 'https://kuma.example', slug: 's1', categoryName: 'Core' },
    { slug: 'missing-url' },
    'nope',
  ])), [
    { url: 'https://kuma.example', slug: 's1', categoryName: 'Core' },
    { url: '', slug: 'missing-url', categoryName: '' },
  ]);
});

await test('uptime: fetches monitors, uptime and latest heartbeat', async () => {
  const calls = [];
  const fakeFetch = async (url) => {
    calls.push(url);
    if (url.endsWith('/api/status-page/main')) {
      return {
        status: 200,
        async json() {
          return {
            publicGroupList: [
              { name: 'Core', monitorList: [{ id: 1, name: 'API' }, { id: 2, name: 'Web' }] },
              { name: 'Empty', monitorList: [] },
            ],
          };
        },
      };
    }
    return {
      status: 200,
      async json() {
        return {
          heartbeatList: { 1: [{ status: 1 }, { status: 0 }] },
          uptimeList: { '1_24': 99.95 },
        };
      },
    };
  };
  const result = await publicInfo.fetchUptimeGroup(
    { url: 'https://kuma.example/', slug: 'main', categoryName: 'Primary' },
    { fetchImpl: fakeFetch, AbortCtor: null },
  );
  assert.deepEqual(calls.sort(), [
    'https://kuma.example/api/status-page/heartbeat/main',
    'https://kuma.example/api/status-page/main',
  ]);
  assert.equal(result.categoryName, 'Primary');
  assert.deepEqual(result.monitors, [
    { name: 'API', uptime: 99.95, status: 1, group: 'Core' },
    { name: 'Web', uptime: 0, status: 0, group: 'Core' },
  ]);
});

await test('uptime: transport failures degrade to an empty monitor list', async () => {
  const result = await publicInfo.fetchUptimeGroup(
    { url: 'https://kuma.example', slug: 'main', categoryName: 'Primary' },
    { fetchImpl: async () => { throw new Error('down'); }, AbortCtor: null },
  );
  assert.deepEqual(result, { categoryName: 'Primary', monitors: [] });
  const missing = await publicInfo.fetchUptimeGroup({ url: '', slug: 'x' }, { fetchImpl: async () => ({}) });
  assert.deepEqual(missing, { categoryName: '', monitors: [] });
});

// ---------------- rankings ----------------

function snapInputs() {
  return {
    totals: [
      { model_name: 'alpha', total_tokens: 300 },
      { model_name: 'beta', total_tokens: 200 },
      { model_name: 'gamma', total_tokens: 100 },
    ],
    buckets: [
      { model_name: 'alpha', bucket: 86400, tokens: 100 },
      { model_name: 'alpha', bucket: 172800, tokens: 200 },
      { model_name: 'beta', bucket: 86400, tokens: 200 },
      { model_name: 'gamma', bucket: 172800, tokens: 100 },
    ],
    previousTotals: [
      { model_name: 'beta', total_tokens: 200 },
      { model_name: 'alpha', total_tokens: 100 },
    ],
  };
}

const rankingMeta = rankings.buildRankingMeta([
  { model_name: 'alpha', vendor_id: 1 },
  { model_name: 'beta', vendor_id: 2 },
], [
  { id: 1, name: 'VendorA', icon: 'a.svg' },
  { id: 2, name: 'VendorB', icon: '' },
]);

await test('rankings: snapshot math, vendor join and movers', async () => {
  const config = rankings.rankingConfig('week');
  const snapshot = rankings.buildRankingsSnapshot(snapInputs(), rankingMeta, config);
  assert.deepEqual(snapshot.models.map((m) => [m.rank, m.model_name, m.total_tokens, m.share, m.growth_pct]), [
    [1, 'alpha', 300, 0.5, 200],
    [2, 'beta', 200, 0.3333, 0],
    [3, 'gamma', 100, 0.1667, 100],
  ]);
  assert.equal(snapshot.models[0].vendor, 'VendorA');
  assert.equal(snapshot.models[0].vendor_icon, 'a.svg');
  assert.equal(snapshot.models[2].vendor, rankings.RANKING_UNKNOWN_VENDOR);
  assert.deepEqual(snapshot.vendors.map((v) => [v.rank, v.vendor, v.total_tokens, v.top_model]), [
    [1, 'VendorA', 300, 'alpha'],
    [2, 'VendorB', 200, 'beta'],
    [3, 'Unknown', 100, 'gamma'],
  ]);
  assert.equal(snapshot.models_history.buckets, 2);
  assert.ok(snapshot.models_history.points.length > 0);
  assert.equal(snapshot.vendor_share_history.buckets, 2);
  assert.deepEqual(snapshot.top_movers.map((m) => [m.model_name, m.rank_delta]), [['alpha', 1]]);
  assert.deepEqual(snapshot.top_droppers.map((m) => [m.model_name, m.rank_delta]), [['beta', -1]]);
});

await test('rankings: leaderboard caps and Others bucket', async () => {
  const totals = Array.from({ length: 25 }, (_, i) => ({
    model_name: `m${String(i).padStart(2, '0')}`, total_tokens: 1000 - i * 10,
  }));
  const buckets = totals.map((t, i) => ({ model_name: t.model_name, bucket: 86400, tokens: t.total_tokens }));
  const snapshot = rankings.buildRankingsSnapshot(
    { totals, buckets, previousTotals: [] }, new Map(), rankings.rankingConfig('week'),
  );
  assert.equal(snapshot.models.length, rankings.RANKING_LEADERBOARD_LIMIT);
  assert.equal(snapshot.models_history.models.length, rankings.RANKING_HISTORY_LIMIT + 1);
  assert.equal(snapshot.models_history.models.at(-1).name, rankings.RANKING_OTHERS_LABEL);
  assert.deepEqual(snapshot.models.map((m) => m.rank), Array.from({ length: 20 }, (_, i) => i + 1));
});

await test('rankings: period config and invalid period error', async () => {
  assert.equal(rankings.rankingConfig('').id, 'week');
  assert.equal(rankings.rankingConfig(undefined).id, 'week');
  assert.equal(rankings.rankingConfig('year').bucketSize, 7 * 86400);
  assert.equal(rankings.rankingConfig('decade'), null);
  const db = freshDb();
  const out = await rankings.getRankingsSnapshot(db, 'decade', { now: 1000, cacheImpl: null });
  assert.equal(out.ok, false);
  assert.match(out.error, /invalid ranking period/);
});

await test('rankings: reads only consumption logs and caches snapshots', async () => {
  const db = freshDb();
  const now = 1_000_000;
  const insert = (type, model, prompt, completion, ts) => db._exec(
    `INSERT INTO logs (type, model_name, prompt_tokens, completion_tokens, created_at)
     VALUES (${type}, '${model}', ${prompt}, ${completion}, ${ts})`,
  );
  insert(2, 'alpha', 100, 20, now - 100);
  insert(2, 'alpha', 50, 0, now - 200);
  insert(1, 'ignored', 999, 999, now - 100);
  insert(2, 'beta', 30, 10, now - 100);
  const cache = new Map();
  const first = await rankings.getRankingsSnapshot(db, 'week', { now, meta: new Map(), cacheImpl: cache });
  assert.equal(first.ok, true);
  assert.deepEqual(first.data.models.map((m) => [m.model_name, m.total_tokens]), [
    ['alpha', 170], ['beta', 40],
  ]);
  assert.equal(cache.size, 1);
  insert(2, 'alpha', 9999, 0, now - 50);
  const cached = await rankings.getRankingsSnapshot(db, 'week', { now: now + 10, meta: new Map(), cacheImpl: cache });
  assert.deepEqual(cached.data.models.map((m) => m.total_tokens), [170, 40]);
  const fresh = await rankings.getRankingsSnapshot(db, 'week', {
    now: now + rankings.RANKING_CACHE_TTL_SECONDS + 1, meta: new Map(), cacheImpl: cache,
  });
  assert.equal(fresh.data.models[0].total_tokens, 10169);
});

// ---------------- perf metrics ----------------

function insertPerf(db, {
  model = 'gpt-x', group = 'default', bucket,
  requests = 1, successes = 1, latency = 0, ttftSum = 0, ttftCount = 0,
  output = 0, generation = 0,
}) {
  db._exec(`INSERT INTO perf_metrics
    (model_name, "group", bucket_ts, request_count, success_count, total_latency_ms,
     ttft_sum_ms, ttft_count, output_tokens, generation_ms)
    VALUES ('${model}', '${group}', ${bucket}, ${requests}, ${successes}, ${latency},
            ${ttftSum}, ${ttftCount}, ${output}, ${generation})`);
}

await test('perf: schema is idempotent', async () => {
  const db = freshDb();
  await perf.ensurePerfSchema(db);
  await perf.ensurePerfSchema(db);
  const names = (await db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all())
    .results.map((r) => r.name);
  assert.ok(names.includes('perf_metrics'));
});

await test('perf: hours parsing and window', async () => {
  assert.equal(perf.parsePerfHours(null), 24);
  assert.equal(perf.parsePerfHours(''), 24);
  assert.equal(perf.parsePerfHours('6'), 6);
  assert.equal(perf.parsePerfHours('abc'), 24);
  assert.equal(perf.parsePerfHours('1.5'), 24);
  assert.deepEqual(perf.perfQueryWindow(10000, 2), [3600, 10000]);
  assert.deepEqual(perf.perfQueryWindow(10000, 0), [10000 - (10000 % 3600) - 23 * 3600, 10000]);
  assert.deepEqual(perf.perfQueryWindow(10000000, 9999),
    [10000000 - (10000000 % 3600) - (perf.MAX_PERF_HOURS - 1) * 3600, 10000000]);
});

await test('perf: single-model query merges buckets and filters groups', async () => {
  const db = freshDb();
  await perf.ensurePerfSchema(db);
  const now = 10_000_000;
  const hour = now - (now % 3600);
  insertPerf(db, { group: 'default', bucket: hour, requests: 2, successes: 2, latency: 100, output: 100, generation: 1000 });
  insertPerf(db, { group: 'vip', bucket: hour, requests: 1, successes: 0, latency: 50 });
  insertPerf(db, { group: 'secret', bucket: hour, requests: 9, successes: 9, latency: 900 });
  insertPerf(db, { group: 'default', bucket: hour - 3600, requests: 1, successes: 0, latency: 90 });
  const out = await perf.queryPerfMetrics(db, {
    model: 'gpt-x', hours: 2, allowedGroups: ['default', 'vip'], now,
  });
  assert.equal(out.model_name, 'gpt-x');
  assert.equal(out.series_schema, perf.PERF_SERIES_SCHEMA);
  assert.equal(out.window_start, hour - 3600);
  assert.equal(out.window_end, now);
  assert.deepEqual(out.groups.map((g) => g.group), ['default', 'vip']);
  assert.deepEqual(out.summary, { avg_latency_ms: 60, success_rate: 50, avg_tps: 100 });
  assert.equal(out.series.length, 2);
  const vip = out.groups.find((g) => g.group === 'vip');
  assert.equal(vip.summary, undefined);
  assert.equal(vip.success_rate, 0);
  assert.equal(vip.avg_latency_ms, 50);

  const onlyVip = await perf.queryPerfMetrics(db, {
    model: 'gpt-x', group: 'vip', hours: 2, allowedGroups: ['default', 'vip'], now,
  });
  assert.deepEqual(onlyVip.groups.map((g) => g.group), ['vip']);
  assert.equal(onlyVip.summary.avg_latency_ms, 50);

  const none = await perf.queryPerfMetrics(db, {
    model: 'gpt-x', hours: 2, allowedGroups: [], now,
  });
  assert.equal(none.summary, null);
  assert.deepEqual(none.groups, []);
});

await test('perf: summary aggregates models, recent series and limits', async () => {
  const db = freshDb();
  await perf.ensurePerfSchema(db);
  const now = 10_000_000;
  const hour = now - (now % 3600);
  insertPerf(db, { model: 'a', group: 'default', bucket: hour, requests: 2, successes: 1, latency: 100, output: 50, generation: 1000 });
  insertPerf(db, { model: 'b', group: 'vip', bucket: hour, requests: 1, successes: 1, latency: 50 });
  insertPerf(db, { model: 'b', group: 'secret', bucket: hour, requests: 100, successes: 100, latency: 10000 });
  insertPerf(db, { model: 'a', group: 'default', bucket: hour - 6 * 86400, requests: 1, successes: 0 });
  const out = await perf.queryPerfMetricsSummary(db, {
    hours: 24, groups: ['default', 'vip'], recentModels: ['a'], now,
  });
  assert.equal(out.ok, true);
  assert.deepEqual(out.data.summary, { avg_latency_ms: 37, success_rate: 50, avg_tps: 50 });
  assert.deepEqual(out.data.models.map((m) => m.model_name), ['a', 'b']);
  assert.equal(out.data.window_end, now);
  assert.equal(out.data.window_start, hour - 23 * 3600);
  assert.ok(Array.isArray(out.data.recent_success_series.a));
  assert.ok(out.data.recent_success_series.a.length >= 2);

  const many = Array.from({ length: perf.MAX_RECENT_MODELS + 1 }, (_, i) => `m${i}`);
  const invalid = await perf.queryPerfMetricsSummary(db, {
    hours: 24, groups: [], recentModels: many, now,
  });
  assert.deepEqual(invalid, { ok: false, error: 'Invalid parameters' });

  const allFiltered = await perf.queryPerfMetricsSummary(db, {
    hours: 24, groups: [], recentModels: [], now,
  });
  assert.equal(allFiltered.ok, true);
  assert.equal(allFiltered.data.summary, null);
  assert.deepEqual(allFiltered.data.models, []);
});

await test('perf: normalizeRecentModels keeps first occurrence', async () => {
  assert.deepEqual(perf.normalizeRecentModels(['a', '', 'a', 'b', null]), ['a', 'b']);
  assert.deepEqual(perf.normalizeRecentModels(null), []);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);