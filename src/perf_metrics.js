// GAP-040 · perf metrics read APIs.
//
// Upstream reference: QuantumNous/new-api@185e1e5
//   controller/perf_metrics.go        /api/perf-metrics, /summary,
//                                     /api/data/perf-metrics/summary
//   pkg/perf_metrics/metrics.go       aggregation + response shapes
//   model/perf_metric.go              perf_metrics upserts / queries
//   setting/perf_metrics_setting/*    bucket size + retention
//
// Recording happens on the relay hot path (GAP-056 scope); these endpoints are
// complete readers over the `perf_metrics` table and return the upstream
// "no data" shapes when nothing has been recorded yet. The aggregation code is
// identical to upstream so future recording only needs the write side.

export const PERF_SERIES_SCHEMA = 'dbcd0a3c01b55203';
export const MAX_RECENT_MODELS = 50;
export const RECENT_SUCCESS_SAMPLE_LIMIT = 24;
export const RECENT_SUCCESS_HISTORY_HOURS = 7 * 24;
export const DEFAULT_PERF_HOURS = 24;
export const MAX_PERF_HOURS = 24 * 30;

export const PERF_SCHEMA = Object.freeze([
  `CREATE TABLE IF NOT EXISTS perf_metrics (
     id               INTEGER PRIMARY KEY AUTOINCREMENT,
     model_name       TEXT NOT NULL DEFAULT '',
     "group"          TEXT NOT NULL DEFAULT '',
     bucket_ts        INTEGER NOT NULL DEFAULT 0,
     request_count    INTEGER NOT NULL DEFAULT 0,
     success_count    INTEGER NOT NULL DEFAULT 0,
     total_latency_ms INTEGER NOT NULL DEFAULT 0,
     ttft_sum_ms      INTEGER NOT NULL DEFAULT 0,
     ttft_count       INTEGER NOT NULL DEFAULT 0,
     output_tokens    INTEGER NOT NULL DEFAULT 0,
     generation_ms    INTEGER NOT NULL DEFAULT 0
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_perf_model_group_bucket
     ON perf_metrics(model_name, "group", bucket_ts)`,
  `CREATE INDEX IF NOT EXISTS idx_perf_bucket_ts ON perf_metrics(bucket_ts)`,
]);

const schemaByDb = new WeakMap();

export function ensurePerfSchema(DB) {
  let pending = schemaByDb.get(DB);
  if (!pending) {
    pending = (async () => {
      for (const sql of PERF_SCHEMA) await DB.prepare(sql).run();
    })().catch((e) => {
      schemaByDb.delete(DB);
      throw e;
    });
    schemaByDb.set(DB, pending);
  }
  return pending;
}

function toInt(value) {
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) ? n : 0;
}
function toCount(value) {
  const n = toInt(value);
  return n > 0 ? n : 0;
}

function emptyCounters() {
  return {
    requestCount: 0, successCount: 0, totalLatencyMs: 0,
    ttftSumMs: 0, ttftCount: 0, outputTokens: 0, generationMs: 0,
  };
}

function addCounters(target, value) {
  target.requestCount += value.requestCount;
  target.successCount += value.successCount;
  target.totalLatencyMs += value.totalLatencyMs;
  target.ttftSumMs += value.ttftSumMs;
  target.ttftCount += value.ttftCount;
  target.outputTokens += value.outputTokens;
  target.generationMs += value.generationMs;
  return target;
}

function mergeInto(map, key, value) {
  if (value.requestCount === 0) return;
  const current = map.get(key) || emptyCounters();
  addCounters(current, value);
  map.set(key, current);
}

export function perfQueryWindow(now, hours) {
  let h = Math.trunc(Number(hours));
  if (!Number.isFinite(h) || h <= 0) h = DEFAULT_PERF_HOURS;
  h = Math.min(h, MAX_PERF_HOURS);
  const end = Math.trunc(now);
  return [end - (end % 3600) - (h - 1) * 3600, end];
}

export function parsePerfHours(raw) {
  if (raw === null || raw === undefined || raw === '') return DEFAULT_PERF_HOURS;
  if (!/^-?\d+$/.test(String(raw).trim())) return DEFAULT_PERF_HOURS;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : DEFAULT_PERF_HOURS;
}

function groupFilter(groups) {
  if (groups === null || groups === undefined) return { clause: '', args: [] };
  const list = Array.isArray(groups) ? groups : [];
  if (!list.length) return { clause: ' AND 0', args: [] };
  return { clause: ` AND "group" IN (${list.map(() => '?').join(',')})`, args: list };
}

function rowCounters(row) {
  return {
    requestCount: toCount(row.request_count),
    successCount: toCount(row.success_count),
    totalLatencyMs: toCount(row.total_latency_ms),
    ttftSumMs: toCount(row.ttft_sum_ms),
    ttftCount: toCount(row.ttft_count),
    outputTokens: toCount(row.output_tokens),
    generationMs: toCount(row.generation_ms),
  };
}

export async function getPerfMetricRows(DB, modelName, group, startTs, endTs) {
  await ensurePerfSchema(DB);
  let sql = `SELECT * FROM perf_metrics
              WHERE model_name = ? AND bucket_ts >= ? AND bucket_ts <= ?`;
  const args = [modelName, startTs, endTs];
  if (group) { sql += ' AND "group" = ?'; args.push(String(group)); }
  sql += ' ORDER BY bucket_ts ASC';
  const out = await DB.prepare(sql).bind(...args).all();
  return (out?.results || []).map((row) => ({
    model_name: String(row.model_name ?? ''),
    group: String(row.group ?? ''),
    bucket_ts: toInt(row.bucket_ts),
    ...rowCounters(row),
  }));
}

export async function getSummaryBucketsAll(DB, startTs, endTs, groups) {
  await ensurePerfSchema(DB);
  const filter = groupFilter(groups);
  const rows = await DB.prepare(
    `SELECT model_name, bucket_ts,
            SUM(request_count) AS request_count, SUM(success_count) AS success_count,
            SUM(total_latency_ms) AS total_latency_ms,
            SUM(output_tokens) AS output_tokens, SUM(generation_ms) AS generation_ms
       FROM perf_metrics
      WHERE bucket_ts >= ? AND bucket_ts <= ?${filter.clause}
      GROUP BY model_name, bucket_ts
     HAVING SUM(request_count) > 0
      ORDER BY bucket_ts ASC`
  ).bind(startTs, endTs, ...filter.args).all();
  return (rows?.results || []).map((row) => ({
    model_name: String(row.model_name ?? ''),
    bucket_ts: toInt(row.bucket_ts),
    requestCount: toCount(row.request_count),
    successCount: toCount(row.success_count),
    totalLatencyMs: toCount(row.total_latency_ms),
    outputTokens: toCount(row.output_tokens),
    generationMs: toCount(row.generation_ms),
    ttftSumMs: 0, ttftCount: 0,
  }));
}

// Latest nonempty hourly buckets for the recent-success strip (7-day history,
// independent of the summary window).
export async function getRecentSuccessBuckets(DB, modelName, startTs, endTs, groups, limit) {
  await ensurePerfSchema(DB);
  const filter = groupFilter(groups);
  const rows = await DB.prepare(
    `SELECT model_name, (bucket_ts - (bucket_ts % 3600)) AS hour_ts,
            SUM(request_count) AS request_count, SUM(success_count) AS success_count
       FROM perf_metrics
      WHERE model_name = ? AND bucket_ts >= ? AND bucket_ts <= ? AND request_count > 0${filter.clause}
      GROUP BY model_name, hour_ts
      ORDER BY hour_ts DESC
      LIMIT ?`
  ).bind(modelName, startTs, endTs, ...filter.args, Math.max(1, toInt(limit))).all();
  return (rows?.results || []).map((row) => ({
    bucketTs: toInt(row.hour_ts),
    requestCount: toCount(row.request_count),
    successCount: toCount(row.success_count),
  }));
}

function avg(sum, count) {
  return count > 0 ? Math.trunc(sum / count) : 0;
}
function successRate(value) {
  return value.requestCount > 0 ? (value.successCount / value.requestCount) * 100 : 0;
}
function avgTps(value) {
  return value.outputTokens > 0 && value.generationMs > 0
    ? value.outputTokens / (value.generationMs / 1000) : 0;
}
function round2(value) {
  return Math.round(value * 100) / 100;
}

export function summarize(total) {
  if (total.requestCount <= 0) return null;
  return {
    avg_latency_ms: avg(total.totalLatencyMs, total.requestCount),
    success_rate: round2(successRate(total)),
    avg_tps: round2(avgTps(total)),
  };
}

function bucketPoint(ts, value) {
  return {
    ts,
    avg_ttft_ms: avg(value.ttftSumMs, value.ttftCount),
    avg_latency_ms: avg(value.totalLatencyMs, value.requestCount),
    success_rate: successRate(value),
    avg_tps: avgTps(value),
  };
}

export function recentSuccessSeries(buckets) {
  if (!buckets || !buckets.size) return null;
  const hourly = new Map();
  for (const [ts, value] of buckets) {
    const hour = ts - (ts % 3600);
    mergeInto(hourly, hour, value);
  }
  const timestamps = [...hourly.entries()]
    .filter(([, value]) => value.requestCount > 0)
    .map(([ts]) => ts)
    .sort((a, b) => a - b);
  if (!timestamps.length) return null;
  return timestamps.map((ts) => ({
    ts,
    success_rate: round2(successRate(hourly.get(ts))),
  }));
}

export function buildQueryResult(modelName, merged) {
  const groupBuckets = new Map();
  const modelBuckets = new Map();
  for (const [key, value] of merged) {
    if (value.requestCount === 0) continue;
    if (!groupBuckets.has(key.group)) groupBuckets.set(key.group, new Map());
    groupBuckets.get(key.group).set(key.bucketTs, value);
    mergeInto(modelBuckets, key.bucketTs, value);
  }

  const groups = [...groupBuckets.keys()].sort();
  const all = emptyCounters();
  const results = [];
  for (const group of groups) {
    const buckets = groupBuckets.get(group);
    const timestamps = [...buckets.keys()].sort((a, b) => a - b);
    const total = emptyCounters();
    const series = [];
    for (const ts of timestamps) {
      const value = buckets.get(ts);
      addCounters(total, value);
      series.push(bucketPoint(ts, value));
    }
    all.requestCount += total.requestCount;
    all.successCount += total.successCount;
    all.totalLatencyMs += total.totalLatencyMs;
    all.outputTokens += total.outputTokens;
    all.generationMs += total.generationMs;
    results.push({
      group,
      avg_ttft_ms: avg(total.ttftSumMs, total.ttftCount),
      avg_latency_ms: avg(total.totalLatencyMs, total.requestCount),
      success_rate: successRate(total),
      avg_tps: avgTps(total),
      series,
    });
  }

  const modelSeries = [...modelBuckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([ts, value]) => bucketPoint(ts, value));

  return {
    model_name: modelName,
    series_schema: PERF_SERIES_SCHEMA,
    summary: summarize(all),
    series: modelSeries,
    window_start: 0,
    window_end: 0,
    groups: results,
  };
}

// Single-model query. allowedGroups: null = all, [] = none.
export async function queryPerfMetrics(DB, {
  model, group = '', hours = DEFAULT_PERF_HOURS, allowedGroups = null,
  now = Math.floor(Date.now() / 1000),
} = {}) {
  const [startTs, endTs] = perfQueryWindow(now, hours);
  const allowed = allowedGroups === null || allowedGroups === undefined
    ? null : new Set(allowedGroups);
  const rows = await getPerfMetricRows(DB, model, group, startTs, endTs);
  const merged = new Map();
  for (const row of rows) {
    if (allowed && !allowed.has(row.group)) continue;
    mergeInto(merged, { model: row.model_name, group: row.group, bucketTs: row.bucket_ts }, row);
  }
  const result = buildQueryResult(model, merged);
  result.window_start = startTs;
  result.window_end = endTs;
  return result;
}

export function normalizeRecentModels(rawList) {
  const list = Array.isArray(rawList) ? rawList : [];
  const out = [];
  const seen = new Set();
  for (const name of list) {
    const text = String(name ?? '');
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}

// Summary across models (dashboard variant passes all groups, the public one
// passes the caller's usable groups).
export async function queryPerfMetricsSummary(DB, {
  hours = DEFAULT_PERF_HOURS, groups = null, recentModels = [],
  now = Math.floor(Date.now() / 1000),
} = {}) {
  const recent = normalizeRecentModels(recentModels);
  if (recent.length > MAX_RECENT_MODELS) {
    return { ok: false, error: 'Invalid parameters' };
  }
  const [startTs, endTs] = perfQueryWindow(now, hours);
  const [recentStartTs] = perfQueryWindow(now, RECENT_SUCCESS_HISTORY_HOURS);
  const queryStartTs = Math.min(startTs, ...(recent.length ? [recentStartTs] : [startTs]));

  const recentBuckets = new Map();
  for (const name of recent) {
    recentBuckets.set(name, new Map());
    const buckets = await getRecentSuccessBuckets(
      DB, name, recentStartTs, endTs, groups, RECENT_SUCCESS_SAMPLE_LIMIT,
    );
    for (const bucket of buckets) {
      mergeInto(recentBuckets.get(name), bucket.bucketTs, {
        ...emptyCounters(),
        requestCount: bucket.requestCount,
        successCount: bucket.successCount,
      });
    }
  }

  const rows = await getSummaryBucketsAll(DB, queryStartTs, endTs, groups);
  const modelBuckets = new Map();
  for (const row of rows) {
    if (!modelBuckets.has(row.model_name)) modelBuckets.set(row.model_name, new Map());
    mergeInto(modelBuckets.get(row.model_name), row.bucket_ts, row);
  }

  const recentSeries = new Map();
  for (const [name, buckets] of recentBuckets) {
    const points = recentSuccessSeries(buckets);
    if (points && points.length) {
      recentSeries.set(name, points.slice(Math.max(0, points.length - RECENT_SUCCESS_SAMPLE_LIMIT)));
    }
  }

  const totals = new Map();
  for (const [name, buckets] of modelBuckets) {
    let fromTs = startTs;
    if (recentSeries.has(name)) {
      const points = recentSeries.get(name);
      fromTs = points[0].ts;
    }
    for (const [ts, value] of [...buckets.entries()]) {
      if (ts < fromTs) { buckets.delete(ts); continue; }
      mergeInto(totals, name, value);
    }
  }

  const all = emptyCounters();
  const models = [];
  for (const [name, total] of totals) {
    if (total.requestCount === 0) continue;
    all.requestCount += total.requestCount;
    all.successCount += total.successCount;
    all.totalLatencyMs += total.totalLatencyMs;
    all.outputTokens += total.outputTokens;
    all.generationMs += total.generationMs;
    models.push({
      model_name: name,
      avg_latency_ms: avg(total.totalLatencyMs, total.requestCount),
      success_rate: round2(successRate(total)),
      avg_tps: round2(avgTps(total)),
      ...(recentSuccessSeries(modelBuckets.get(name))
        ? { recent_success_series: recentSuccessSeries(modelBuckets.get(name)) }
        : {}),
      _requestCount: total.requestCount,
    });
  }
  models.sort((a, b) => (b._requestCount - a._requestCount)
    || (a.model_name < b.model_name ? -1 : a.model_name > b.model_name ? 1 : 0));
  for (const model of models) delete model._requestCount;

  const recentObj = {};
  for (const [name, points] of recentSeries) recentObj[name] = points;

  return {
    ok: true,
    data: {
      summary: summarize(all),
      window_start: startTs,
      window_end: endTs,
      models,
      ...(Object.keys(recentObj).length ? { recent_success_series: recentObj } : {}),
    },
  };
}