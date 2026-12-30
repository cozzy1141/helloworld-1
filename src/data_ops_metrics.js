// GAP-056 · lightweight operational metrics (sampled, async flush).
//
// Upstream reference: QuantumNous/new-api @185e1e5
//   pkg/perf_metrics/metrics.go    sampled relay buckets, hourly windows
//   controller/perf_metrics.go     /api/perf-metrics* JSON envelope
//   common/system_monitor.go       host-level monitor counters
//
// The hot path must not await a D1 write. `recordOpsSample` is a synchronous
// O(1) in-memory increment on a sampled subset of events; `flushOpsMetrics`
// upserts hourly buckets in one D1 batch from the minute cron (GAP-053) or on
// an explicit admin read. Response format follows the existing monitoring
// endpoints: {success:true, data:{...}} with success_rate/hit_rate as 0..1.

export const OPS_METRICS_FORMAT = 'g056-ops-metrics-v1';
export const LATENCY_BOUNDS_MS = Object.freeze([50, 100, 200, 500, 1000, 2000, 5000, 10000]);

export const OPS_METRICS_SCHEMA = Object.freeze([
  `CREATE TABLE IF NOT EXISTS data_ops_metrics (
     bucket_ts  INTEGER NOT NULL,
     metric     TEXT NOT NULL,
     dimension  TEXT NOT NULL DEFAULT '',
     samples    INTEGER NOT NULL DEFAULT 0,
     successes  INTEGER NOT NULL DEFAULT 0,
     sum_ms     REAL NOT NULL DEFAULT 0,
     max_ms     REAL NOT NULL DEFAULT 0,
     histogram  TEXT NOT NULL DEFAULT '[]',
     PRIMARY KEY (bucket_ts, metric, dimension)
   )`,
  'CREATE INDEX IF NOT EXISTS idx_data_ops_metrics_window ON data_ops_metrics(bucket_ts, metric)',
]);

const DEFAULT_RATES = Object.freeze({
  request_latency: 0.05,
  channel_success: 0.1,
  d1_query: 0.02,
  kv_hit: 0.25,
});

export function sampleRateFor(env, metric) {
  const overrides = {
    request_latency: env?.DATA_OPS_LATENCY_SAMPLE_RATE,
    channel_success: env?.DATA_OPS_CHANNEL_SAMPLE_RATE,
    d1_query: env?.DATA_OPS_D1_SAMPLE_RATE,
    kv_hit: env?.DATA_OPS_KV_SAMPLE_RATE,
  };
  const raw = overrides[metric] ?? env?.DATA_OPS_METRIC_SAMPLE_RATE;
  const n = Number(raw);
  if (raw === undefined || raw === null || raw === '' || !Number.isFinite(n)) {
    return DEFAULT_RATES[metric] ?? 0.05;
  }
  return Math.min(1, Math.max(0, n));
}

export function bucketStart(ts, size = 3600) {
  const n = Math.trunc(Number(ts));
  const safe = Number.isFinite(n) ? n : 0;
  return safe - (((safe % size) + size) % size);
}

export function emptyHistogram() {
  return new Array(LATENCY_BOUNDS_MS.length + 1).fill(0);
}

// Deterministic histogram increment; exposed so the unit tests can drive the
// same code without relying on Math.random.
export function addSample(state, { ms = 0, success = true } = {}) {
  const duration = Math.max(0, Number(ms) || 0);
  state.samples += 1;
  if (success) state.successes += 1;
  state.sum_ms += duration;
  if (duration > state.max_ms) state.max_ms = duration;
  const hist = Array.isArray(state.histogram) ? state.histogram : emptyHistogram();
  let placed = false;
  for (let i = 0; i < LATENCY_BOUNDS_MS.length; i += 1) {
    if (duration <= LATENCY_BOUNDS_MS[i]) { hist[i] += 1; placed = true; break; }
  }
  if (!placed) hist[LATENCY_BOUNDS_MS.length] += 1;
  state.histogram = hist;
  return state;
}

export function quantileFromHistogram(histogram, q, { max = Infinity } = {}) {
  const counts = Array.isArray(histogram) ? histogram : emptyHistogram();
  const total = counts.reduce((a, b) => a + Math.max(0, Number(b) || 0), 0);
  if (!total || !(q > 0) || q > 1) return 0;
  const target = q * total;
  let seen = 0;
  for (let i = 0; i < counts.length; i += 1) {
    const next = seen + Math.max(0, Number(counts[i]) || 0);
    if (next < target) { seen = next; continue; }
    const low = i === 0 ? 0 : LATENCY_BOUNDS_MS[i - 1];
    const bucketHigh = i < LATENCY_BOUNDS_MS.length
      ? LATENCY_BOUNDS_MS[i] : LATENCY_BOUNDS_MS[LATENCY_BOUNDS_MS.length - 1] * 2;
    // The bucket holding the observed maximum is capped at that maximum:
    // a single 4 ms query in the 0-50 ms bucket must not report p99 = 50 ms.
    const high = i === counts.length - 1 || bucketHigh >= max ? Math.min(bucketHigh, max) : bucketHigh;
    const within = Math.max(0, Math.min(1, (target - seen) / Math.max(1, next - seen)));
    return Math.round((low + (high - low) * within) * 100) / 100;
  }
  return 0;
}

// Per-isolate pending counters. There is no global state shared between
// Workers, which is fine: each invocation flushes its own sampled events.
const pending = new Map(); // key -> {bucket_ts, metric, dimension, samples, successes, sum_ms, max_ms, histogram}

function newState(metric, dimension, bucketTs) {
  return {
    bucket_ts: bucketTs, metric, dimension: String(dimension || ''),
    samples: 0, successes: 0, sum_ms: 0, max_ms: 0, histogram: emptyHistogram(),
  };
}

export function pendingSnapshot() {
  return [...pending.values()].map((s) => ({
    ...s, histogram: [...s.histogram],
  }));
}

export function resetOpsMetrics() {
  pending.clear();
}

export function recordOpsSample({
  env, metric, dimension = '', ms = 0, success = true,
  nowMs = Date.now(), rate,
} = {}) {
  const name = String(metric || '');
  if (!Object.hasOwn(DEFAULT_RATES, name)) return false;
  const probability = rate === undefined ? sampleRateFor(env, name) : Number(rate);
  if (!(probability > 0) || (probability < 1 && Math.random() >= probability)) return false;
  const key = `${name}\u0000${String(dimension || '')}\u0000${bucketStart(nowMs / 1000)}`;
  let state = pending.get(key);
  if (!state) { state = newState(name, dimension, bucketStart(nowMs / 1000)); pending.set(key, state); }
  addSample(state, { ms, success });
  return true;
}

const UPSERT_SQL = `INSERT INTO data_ops_metrics
  (bucket_ts, metric, dimension, samples, successes, sum_ms, max_ms, histogram)
 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
 ON CONFLICT(bucket_ts, metric, dimension) DO UPDATE SET
   samples = samples + excluded.samples,
   successes = successes + excluded.successes,
   sum_ms = sum_ms + excluded.sum_ms,
   max_ms = MAX(max_ms, excluded.max_ms),
   histogram = excluded.histogram`;

const schemaByDb = new WeakSet();

export async function ensureOpsMetricsSchema(DB) {
  if (!DB || typeof DB.prepare !== 'function') return;
  if (schemaByDb.has(DB)) return;
  for (const sql of OPS_METRICS_SCHEMA) await DB.prepare(sql).run();
  schemaByDb.add(DB);
}

// Merge a flushed bucket into an existing row before writing, so a second
// flush of the same isolate bucket does not replace (or double-count) it.
export async function flushOpsMetrics(DB) {
  const states = pendingSnapshot();
  if (!states.length) return 0;
  await ensureOpsMetricsSchema(DB);
  const merged = new Map();
  for (const state of states) {
    const key = `${state.bucket_ts}\u0000${state.metric}\u0000${state.dimension}`;
    const current = merged.get(key)
      || await DB.prepare(
        'SELECT samples, successes, sum_ms, max_ms, histogram FROM data_ops_metrics WHERE bucket_ts = ? AND metric = ? AND dimension = ?',
      ).bind(state.bucket_ts, state.metric, state.dimension).first();
    if (current) {
      const hist = Array.isArray(current.histogram) ? current.histogram
        : (() => { try { return JSON.parse(current.histogram); } catch { return emptyHistogram(); } })();
      const combined = newState(state.metric, state.dimension, state.bucket_ts);
      combined.samples = Number(current.samples) + state.samples;
      combined.successes = Number(current.successes) + state.successes;
      combined.sum_ms = Number(current.sum_ms) + state.sum_ms;
      combined.max_ms = Math.max(Number(current.max_ms) || 0, state.max_ms);
      combined.histogram = hist.map((n, i) => (Number(n) || 0) + (state.histogram[i] || 0));
      merged.set(key, combined);
    } else {
      merged.set(key, state);
    }
  }
  const rows = [...merged.values()];
  await DB.batch(rows.map((s) => DB.prepare(UPSERT_SQL).bind(
    s.bucket_ts, s.metric, s.dimension, s.samples, s.successes, s.sum_ms, s.max_ms,
    JSON.stringify(s.histogram),
  )));
  // Clear only what was acknowledged; samples recorded during the flush stay.
  for (const s of states) {
    const key = `${s.metric}\u0000${s.dimension}\u0000${s.bucket_ts}`;
    pending.delete(key);
  }
  return rows.length;
}

function combineHistograms(rows) {
  const hist = emptyHistogram();
  for (const row of rows) {
    let values = row.histogram;
    if (typeof values === 'string') { try { values = JSON.parse(values); } catch { values = []; } }
    if (!Array.isArray(values)) continue;
    for (let i = 0; i < hist.length; i += 1) hist[i] += Math.max(0, Number(values[i]) || 0);
  }
  return hist;
}

function latencySummary(rows) {
  const samples = rows.reduce((n, r) => n + Math.max(0, Number(r.samples) || 0), 0);
  if (!samples) return null;
  const hist = combineHistograms(rows);
  const sum = rows.reduce((n, r) => n + (Number(r.sum_ms) || 0), 0);
  const max = Math.max(0, ...rows.map((r) => Number(r.max_ms) || 0));
  return {
    samples,
    avg_ms: Math.round((sum / samples) * 100) / 100,
    max_ms: max,
    p50_ms: quantileFromHistogram(hist, 0.5, { max }),
    p90_ms: quantileFromHistogram(hist, 0.9, { max }),
    p95_ms: quantileFromHistogram(hist, 0.95, { max }),
    p99_ms: quantileFromHistogram(hist, 0.99, { max }),
  };
}

function rateOf(rows, key) {
  const samples = rows.reduce((n, r) => n + Math.max(0, Number(r.samples) || 0), 0);
  const hits = rows.reduce((n, r) => n + Math.max(0, Number(r[key]) || 0), 0);
  return samples ? Math.round((hits / samples) * 10000) / 10000 : 0;
}

export function buildOpsMetricsReport(rows, { start_ts = 0, end_ts = 0, env = {} } = {}) {
  const byMetric = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!byMetric.has(row.metric)) byMetric.set(row.metric, []);
    byMetric.get(row.metric).push(row);
  }
  const latencyRows = byMetric.get('request_latency') || [];
  const d1Rows = byMetric.get('d1_query') || [];
  const kvRows = byMetric.get('kv_hit') || [];
  const channelRows = byMetric.get('channel_success') || [];
  const channels = new Map();
  for (const row of channelRows) {
    const id = String(row.dimension || '0');
    if (!channels.has(id)) channels.set(id, []);
    channels.get(id).push(row);
  }
  const channelSuccess = [...channels.entries()]
    .map(([channel_id, list]) => ({
      channel_id: /^\d+$/.test(channel_id) ? Number(channel_id) : channel_id,
      samples: list.reduce((n, r) => n + Number(r.samples || 0), 0),
      success_rate: rateOf(list, 'successes'),
    }))
    .filter((c) => c.samples > 0)
    .sort((a, b) => (b.samples - a.samples) || String(a.channel_id).localeCompare(String(b.channel_id)));
  return {
    format: OPS_METRICS_FORMAT,
    window_start: start_ts,
    window_end: end_ts,
    sample_rates: {
      request_latency: sampleRateFor(env, 'request_latency'),
      channel_success: sampleRateFor(env, 'channel_success'),
      d1_query: sampleRateFor(env, 'd1_query'),
      kv_hit: sampleRateFor(env, 'kv_hit'),
    },
    request_latency_ms: latencySummary(latencyRows),
    d1_query_ms: latencySummary(d1Rows),
    kv_hit_rate: {
      hits: kvRows.reduce((n, r) => n + Number(r.successes || 0), 0),
      misses: kvRows.reduce((n, r) => n + Math.max(0, Number(r.samples) || 0) - Number(r.successes || 0), 0),
      hit_rate: rateOf(kvRows, 'successes'),
    },
    channel_success_rate: channelSuccess,
  };
}

export async function queryOpsMetrics(DB, {
  start_ts, end_ts, env = {}, nowSec = Math.floor(Date.now() / 1000),
} = {}) {
  await ensureOpsMetricsSchema(DB);
  const end = end_ts === undefined || end_ts === null || end_ts === ''
    ? Math.trunc(nowSec) : Math.trunc(Number(end_ts)) || Math.trunc(nowSec);
  const start = start_ts === undefined || start_ts === null || start_ts === ''
    ? end - 24 * 3600 : Math.trunc(Number(start_ts));
  const rows = await DB.prepare(
    'SELECT * FROM data_ops_metrics WHERE bucket_ts >= ? AND bucket_ts <= ?'
  ).bind(start, end).all();
  return buildOpsMetricsReport(rows.results || [], { start_ts: start, end_ts: end, env });
}
