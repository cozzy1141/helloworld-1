// GAP-040 · public model rankings.
//
// Upstream reference: QuantumNous/new-api@185e1e5
//   service/rankings.go        pure snapshot builder (5 min cache upstream)
//   model/usedata_rankings.go  quota_data totals + hourly buckets
//   controller/rankings.go     period validation + JSON envelope
//
// The CF edition has no quota_data table, so the same aggregates are computed
// directly from `logs` (type = 2, the consumption rows) with token_used =
// prompt_tokens + completion_tokens. Range/row shapes follow the dashboard
// convention in src/usage_data.js. Vendor names come from catalog VENDORS,
// joined through model pricing rows; unknown models are "Unknown".

import { VENDORS } from './catalog.js';

export const RANKING_CACHE_TTL_SECONDS = 300;
export const RANKING_LEADERBOARD_LIMIT = 20;
export const RANKING_HISTORY_LIMIT = 10;
export const RANKING_VENDOR_LIMIT = 5;
export const RANKING_MOVER_LIMIT = 6;
export const RANKING_OTHERS_LABEL = 'Others';
export const RANKING_UNKNOWN_VENDOR = 'Unknown';
export const RANKING_CATEGORY = 'all';

const HOUR = 3600;
const DAY = 86400;

export const RANKING_PERIODS = Object.freeze({
  week: Object.freeze({ id: 'week', duration: 7 * DAY, bucketSize: DAY, label: 'day', hasPrevious: true }),
  today: Object.freeze({ id: 'today', duration: DAY, bucketSize: HOUR, label: 'time', hasPrevious: true }),
  month: Object.freeze({ id: 'month', duration: 30 * DAY, bucketSize: DAY, label: 'day', hasPrevious: true }),
  year: Object.freeze({ id: 'year', duration: 365 * DAY, bucketSize: 7 * DAY, label: 'day', hasPrevious: true }),
});

// Empty and "week" both mean week, exactly like upstream rankingConfig.
export function rankingConfig(period) {
  const key = String(period ?? '') || 'week';
  return RANKING_PERIODS[key] || null;
}

export function rankingTimeRange(config, now) {
  const end = Math.trunc(now);
  if (!config || config.duration <= 0) return [0, end];
  return [end - config.duration, end];
}

export function previousRankingTimeRange(config, currentStart) {
  return [currentStart - config.duration, currentStart - 1];
}

function queryArgs(start, end, bucketSize) {
  return {
    totalsSql: `SELECT model_name, SUM(prompt_tokens + completion_tokens) AS total_tokens
                   FROM logs
                  WHERE type = 2 AND model_name <> '' AND created_at >= ? AND created_at <= ?
                  GROUP BY model_name
                 HAVING SUM(prompt_tokens + completion_tokens) > 0
                  ORDER BY total_tokens DESC`,
    bucketsSql: `SELECT model_name, (created_at / ?) * ? AS bucket,
                        SUM(prompt_tokens + completion_tokens) AS tokens
                   FROM logs
                  WHERE type = 2 AND model_name <> '' AND created_at >= ? AND created_at <= ?
                  GROUP BY model_name, bucket
                 HAVING SUM(prompt_tokens + completion_tokens) > 0
                  ORDER BY bucket ASC`,
    bucketSize,
    start,
    end,
  };
}

export async function loadRankingData(DB, { start, end, bucketSize, previousStart, previousEnd }) {
  const q = queryArgs(start, end, bucketSize);
  const totals = await DB.prepare(q.totalsSql).bind(start, end).all();
  const buckets = await DB.prepare(q.bucketsSql)
    .bind(bucketSize, bucketSize, start, end).all();
  let previous = { results: [] };
  if (previousStart !== undefined && previousEnd !== undefined) {
    previous = await DB.prepare(q.totalsSql).bind(previousStart, previousEnd).all();
  }
  return {
    totals: normalizeTotals(totals?.results),
    buckets: normalizeBuckets(buckets?.results),
    previousTotals: normalizeTotals(previous?.results),
  };
}

function normalizeTotals(rows) {
  return (Array.isArray(rows) ? rows : [])
    .map((r) => ({ model_name: String(r.model_name ?? ''), total_tokens: toCount(r.total_tokens) }))
    .filter((r) => r.model_name && r.total_tokens > 0);
}

function normalizeBuckets(rows) {
  return (Array.isArray(rows) ? rows : [])
    .map((r) => ({
      model_name: String(r.model_name ?? ''),
      bucket: Math.trunc(Number(r.bucket) || 0),
      tokens: toCount(r.tokens),
    }))
    .filter((r) => r.model_name && r.bucket > 0 && r.tokens > 0);
}

function toCount(value) {
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function buildRankingMeta(pricingRows, vendors = VENDORS) {
  const vendorByID = new Map((Array.isArray(vendors) ? vendors : [])
    .map((v) => [Number(v.id), { name: String(v.name || ''), icon: String(v.icon || '') }]));
  const meta = new Map();
  for (const row of Array.isArray(pricingRows) ? pricingRows : []) {
    const vendor = vendorByID.get(Number(row.vendor_id));
    meta.set(String(row.model_name), vendor
      ? { vendor: vendor.name || RANKING_UNKNOWN_VENDOR, vendorIcon: vendor.icon }
      : { vendor: RANKING_UNKNOWN_VENDOR, vendorIcon: '' });
  }
  return meta;
}

function metaFor(modelName, meta) {
  const hit = meta?.get?.(modelName);
  if (hit && hit.vendor) return hit;
  return { vendor: RANKING_UNKNOWN_VENDOR, vendorIcon: '' };
}

function round4(value) {
  return Math.round(value * 10000) / 10000;
}

function share(value, total) {
  if (total <= 0 || value <= 0) return 0;
  return round4(value / total);
}

function growthPct(current, previous) {
  if (previous <= 0) return current > 0 ? 100 : 0;
  return round4(((current - previous) / previous) * 100);
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function bucketTimestamp(bucket) {
  return new Date(bucket * 1000).toISOString().replace('.000Z', 'Z');
}

// Workers run in UTC; upstream uses the process-local zone. The dashboard only
// renders the label, so UTC keeps it deterministic across edge locations.
export function bucketLabel(bucket, config) {
  const d = new Date(bucket * 1000);
  if (config?.label === 'time') {
    return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
  }
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

function sortedBuckets(values) {
  return [...values].sort((a, b) => a - b);
}

export function buildRankedModels(totals, totalTokens, previousRanks, previousTokens, meta, showGrowth) {
  return totals.map((item, idx) => {
    const info = metaFor(item.model_name, meta);
    const previousRank = previousRanks.has(item.model_name) ? previousRanks.get(item.model_name) : undefined;
    return {
      rank: idx + 1,
      ...(previousRank !== undefined ? { previous_rank: previousRank } : {}),
      model_name: item.model_name,
      vendor: info.vendor,
      ...(info.vendorIcon ? { vendor_icon: info.vendorIcon } : {}),
      category: RANKING_CATEGORY,
      total_tokens: item.total_tokens,
      share: share(item.total_tokens, totalTokens),
      growth_pct: showGrowth ? growthPct(item.total_tokens, previousTokens.get(item.model_name) || 0) : 0,
    };
  });
}

export function buildRankedVendors(currentTotals, previousTotals, totalTokens, meta, showGrowth) {
  const aggregates = new Map();
  const ensure = (info) => {
    const name = info.vendor || RANKING_UNKNOWN_VENDOR;
    let agg = aggregates.get(name);
    if (!agg) {
      agg = { name, icon: info.vendorIcon || '', totalTokens: 0, previousTokens: 0, models: new Set(), topModel: '', topModelTokens: 0 };
      aggregates.set(name, agg);
    }
    if (!agg.icon && info.vendorIcon) agg.icon = info.vendorIcon;
    return agg;
  };
  for (const item of currentTotals) {
    const agg = ensure(metaFor(item.model_name, meta));
    agg.totalTokens += item.total_tokens;
    agg.models.add(item.model_name);
    if (item.total_tokens > agg.topModelTokens) {
      agg.topModel = item.model_name;
      agg.topModelTokens = item.total_tokens;
    }
  }
  for (const item of previousTotals) {
    ensure(metaFor(item.model_name, meta)).previousTokens += item.total_tokens;
  }
  const rows = [];
  for (const agg of aggregates.values()) {
    if (agg.totalTokens <= 0) continue;
    rows.push({
      vendor: agg.name,
      ...(agg.icon ? { vendor_icon: agg.icon } : {}),
      total_tokens: agg.totalTokens,
      share: share(agg.totalTokens, totalTokens),
      growth_pct: showGrowth ? growthPct(agg.totalTokens, agg.previousTokens) : 0,
      models_count: agg.models.size,
      top_model: agg.topModel,
    });
  }
  rows.sort((a, b) => (a.total_tokens === b.total_tokens
    ? (a.vendor < b.vendor ? -1 : a.vendor > b.vendor ? 1 : 0)
    : b.total_tokens - a.total_tokens));
  rows.forEach((row, idx) => { row.rank = idx + 1; });
  return rows;
}

export function buildModelHistory(buckets, totals, meta, config) {
  const topModels = new Set();
  const models = [];
  let otherTotal = 0;
  totals.forEach((item, idx) => {
    if (idx < RANKING_HISTORY_LIMIT) {
      topModels.add(item.model_name);
      models.push({ name: item.model_name, vendor: metaFor(item.model_name, meta).vendor, total: item.total_tokens });
    } else {
      otherTotal += item.total_tokens;
    }
  });
  if (otherTotal > 0) models.push({ name: RANKING_OTHERS_LABEL, vendor: 'Various', total: otherTotal });

  const bucketSet = new Set();
  const tokens = new Map();
  for (const item of buckets) {
    const name = topModels.has(item.model_name) ? item.model_name : RANKING_OTHERS_LABEL;
    bucketSet.add(item.bucket);
    if (!tokens.has(item.bucket)) tokens.set(item.bucket, new Map());
    const bucket = tokens.get(item.bucket);
    bucket.set(name, (bucket.get(name) || 0) + item.tokens);
  }

  const ordered = sortedBuckets(bucketSet);
  const points = [];
  for (const bucket of ordered) {
    for (const historyModel of models) {
      const value = tokens.get(bucket)?.get(historyModel.name) || 0;
      if (value <= 0) continue;
      points.push({
        ts: bucketTimestamp(bucket),
        label: bucketLabel(bucket, config),
        model: historyModel.name,
        vendor: historyModel.vendor,
        tokens: value,
      });
    }
  }
  return { points, models, buckets: ordered.length };
}

export function buildVendorShareHistory(buckets, vendors, totalTokens, meta, config) {
  const topVendors = new Set();
  const vendorRows = [];
  let otherTotal = 0;
  vendors.forEach((vendor, idx) => {
    if (idx < RANKING_VENDOR_LIMIT) {
      topVendors.add(vendor.vendor);
      vendorRows.push({ name: vendor.vendor, total: vendor.total_tokens, share: vendor.share });
    } else {
      otherTotal += vendor.total_tokens;
    }
  });
  if (otherTotal > 0) {
    vendorRows.push({ name: RANKING_OTHERS_LABEL, total: otherTotal, share: share(otherTotal, totalTokens) });
  }

  const bucketSet = new Set();
  const tokens = new Map();
  const totalsByBucket = new Map();
  for (const item of buckets) {
    const vendorName = metaFor(item.model_name, meta).vendor;
    const name = topVendors.has(vendorName) ? vendorName : RANKING_OTHERS_LABEL;
    bucketSet.add(item.bucket);
    if (!tokens.has(item.bucket)) tokens.set(item.bucket, new Map());
    const bucket = tokens.get(item.bucket);
    bucket.set(name, (bucket.get(name) || 0) + item.tokens);
    totalsByBucket.set(item.bucket, (totalsByBucket.get(item.bucket) || 0) + item.tokens);
  }

  const points = [];
  for (const bucket of sortedBuckets(bucketSet)) {
    for (const vendor of vendorRows) {
      const value = tokens.get(bucket)?.get(vendor.name) || 0;
      if (value <= 0) continue;
      points.push({
        ts: bucketTimestamp(bucket),
        label: bucketLabel(bucket, config),
        vendor: vendor.name,
        share: share(value, totalsByBucket.get(bucket) || 0),
        tokens: value,
      });
    }
  }
  return { points, vendors: vendorRows, buckets: bucketSet.size };
}

export function buildRankingMovers(models) {
  const movers = [];
  const droppers = [];
  for (const item of models) {
    if (item.previous_rank === undefined) continue;
    const delta = item.previous_rank - item.rank;
    if (delta === 0) continue;
    const row = {
      model_name: item.model_name,
      vendor: item.vendor,
      ...(item.vendor_icon ? { vendor_icon: item.vendor_icon } : {}),
      rank_delta: delta,
      current_rank: item.rank,
      growth_pct: item.growth_pct,
    };
    (delta > 0 ? movers : droppers).push(row);
  }
  movers.sort((a, b) => (a.rank_delta === b.rank_delta
    ? b.growth_pct - a.growth_pct : b.rank_delta - a.rank_delta));
  droppers.sort((a, b) => (a.rank_delta === b.rank_delta
    ? a.growth_pct - b.growth_pct : a.rank_delta - b.rank_delta));
  return [movers.slice(0, RANKING_MOVER_LIMIT), droppers.slice(0, RANKING_MOVER_LIMIT)];
}

// The full upstream snapshot. `meta` is a Map from buildRankingMeta.
export function buildRankingsSnapshot({ totals, buckets, previousTotals }, meta, config) {
  const totalTokens = totals.reduce((sum, item) => sum + item.total_tokens, 0);
  const previousRankByModel = new Map(previousTotals.map((item, idx) => [item.model_name, idx + 1]));
  const previousTokensByModel = new Map(previousTotals.map((item) => [item.model_name, item.total_tokens]));

  const rankedModels = buildRankedModels(
    totals, totalTokens, previousRankByModel, previousTokensByModel, meta, config.hasPrevious,
  );
  const vendors = buildRankedVendors(totals, previousTotals, totalTokens, meta, config.hasPrevious);
  const modelsHistory = buildModelHistory(buckets, totals, meta, config);
  const vendorShareHistory = buildVendorShareHistory(buckets, vendors, totalTokens, meta, config);
  const [topMovers, topDroppers] = buildRankingMovers(rankedModels);

  return {
    models: rankedModels.slice(0, RANKING_LEADERBOARD_LIMIT),
    vendors,
    top_movers: topMovers,
    top_droppers: topDroppers,
    models_history: modelsHistory,
    vendor_share_history: vendorShareHistory,
  };
}

// Isolate-local cache, like upstream's 5-minute rankingCache. Only successful
// snapshots are cached; tests can pass `cache: null` to bypass.
const cache = new Map();

export async function getRankingsSnapshot(DB, period, {
  now = Math.floor(Date.now() / 1000), meta, cacheImpl = cache,
} = {}) {
  const config = rankingConfig(period);
  if (!config) return { ok: false, error: `invalid ranking period: ${period}` };

  const key = config.id;
  const cached = cacheImpl?.get?.(key);
  if (cached && cached.expiresAt > now) return { ok: true, data: cached.data };

  const [start, end] = rankingTimeRange(config, now);
  const [previousStart, previousEnd] = previousRankingTimeRange(config, start);
  const raw = await loadRankingData(DB, {
    start, end, bucketSize: config.bucketSize, previousStart, previousEnd,
  });
  const data = buildRankingsSnapshot(raw, meta || new Map(), config);
  cacheImpl?.set?.(key, { expiresAt: now + RANKING_CACHE_TTL_SECONDS, data });
  return { ok: true, data };
}

export function clearRankingCache(cacheImpl = cache) {
  cacheImpl?.clear?.();
}