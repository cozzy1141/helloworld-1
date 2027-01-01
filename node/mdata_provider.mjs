/**
 * 自建 market data provider：让 `request.security()` 真的能拿到「别的周期」的数据。
 *
 * 为什么需要它：给 PineTS 直接喂一个 K 线**数组**时，它没办法把数组重采样，
 * 于是 `request.security(syminfo.tickerid, "D", close)` 会返回**图表周期上平移
 * 若干根的值**（实测 4h 图上 `time("D")` = 图表时间 − 5 根 = −20h，"W" 平移
 * 42 根）。也就是说所有多周期策略拿到的 HTF 值都是错的，回测结果无意义。
 *
 * 传一个实现了 `IProvider.getMarketData()` 的对象就正常了：PineTS 会按
 * (tickerId, timeframe) 问我们要数据，我们在这里用图表 K 线**聚合**出目标周期。
 *
 * 语义约定（与 TradingView 一致）：
 * - 目标周期比图表周期**高** → 按 UTC 日历边界聚合（D/W/M 用日历，其余用毫秒整除）
 * - 相同周期 → 原样返回（不做任何数值改动）
 * - 目标周期比图表周期**低** → 只在调用方喂了更细的 K 线（`ltf`）时可用，
 *   否则抛错（宁可显式失败，不要静默错值）。PineTS 对低周期的对齐我们实测过：
 *   `request.security(sym, "5", close)` 与图表 close 在 400 根真实数据上**逐根相等**
 *   （取桶内最后一根的值，没有「少一根」的错位），所以低周期只要是**真实**的
 *   细粒度数据就能用。
 * - 不是图表标的（多标的脚本）→ 抛错，由 Python 侧归到 `missing_symbol` 桶
 */

const MIN = 60_000;

/** TradingView 周期串 → { ms, kind }；kind 是 'ms' | 'day' | 'week' | 'month'。 */
export function tfToSpec(tf) {
  const s = String(tf ?? '').trim().toUpperCase();
  if (!s) return null;
  const m = /^(\d*)\s*([SDWM])$/.exec(s);
  if (m) {
    const kind = { S: 'sec', D: 'day', W: 'week', M: 'month' }[m[2]];
    const n = m[1] ? Number(m[1]) : 1;
    if (kind === 'sec') return { ms: n * 1000, kind: 'ms' };
    if (kind === 'day') return { ms: n * 86_400_000, kind: 'ms' };
    return { ms: n * 2_592_000_000, kind, mult: n };
  }
  const n = Number(s);
  if (Number.isFinite(n) && n > 0) return { ms: n * MIN, kind: 'ms' };
  return null;
}

/** 把 openTime 落到所属桶的起点（UTC 日历）。 */
function bucketStart(ms, spec) {
  const d = new Date(ms);
  if (spec.kind === 'week') {
    // TradingView 的周线从周日开始（其 `W` 周期按周日 00:00 分桶，与 UTC 一致）
    const day = d.getUTCDay();
    const startOfDay = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    return startOfDay - day * 86_400_000;
  }
  if (spec.kind === 'month') {
    const mo = Math.floor(d.getUTCMonth() / (spec.mult || 1)) * (spec.mult || 1);
    return Date.UTC(d.getUTCFullYear(), mo, 1);
  }
  return Math.floor(ms / spec.ms) * spec.ms;
}

/** 下一桶起点（用于 closeTime）。 */
function nextBucket(ms, spec) {
  if (spec.kind === 'week') return ms + 7 * 86_400_000;
  if (spec.kind === 'month') {
    const d = new Date(ms);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + (spec.mult || 1), 1);
  }
  return ms + spec.ms;
}

/**
 * 把图表周期的 K 线聚合成目标周期。
 * @param {Array} candles 图表 K 线（按 openTime 升序）
 * @param {{ms:number,kind:string}} spec 目标周期
 */
export function resample(candles, spec) {
  const out = [];
  let cur = null;
  for (const c of candles) {
    const t = bucketStart(c.openTime, spec);
    if (!cur || cur.openTime !== t) {
      if (cur) {
        cur.closeTime = t; // 下一桶起点就是上一桶的收盘时间
        out.push(cur);
      }
      cur = {
        openTime: t,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: c.volume ?? 0,
        quoteAssetVolume: c.quoteAssetVolume ?? 0,
        numberOfTrades: c.numberOfTrades ?? 0,
        takerBuyBaseAssetVolume: 0,
        takerBuyQuoteAssetVolume: 0,
        ignore: 0,
      };
    } else {
      cur.high = Math.max(cur.high, c.high);
      cur.low = Math.min(cur.low, c.low);
      cur.close = c.close;
      cur.volume += c.volume ?? 0;
    }
  }
  if (cur) {
    cur.closeTime = nextBucket(cur.openTime, spec);
    out.push(cur);
  }
  return out;
}

function normSymbol(sym) {
  let s = String(sym ?? '').trim();
  if (!s) return '';
  s = s.split(';')[0];             // 去掉 `;standard` / `;futures` 之类修饰
  const i = s.indexOf(':');
  return (i >= 0 ? s.slice(i + 1) : s).toUpperCase();
}

/**
 * @param {Array} candles 图表 K 线
 * @param {string} chartSymbol 图表标的（tickerid 或裸 symbol）
 * @param {string} chartTf 图表周期串（"240"）
 * @param {Record<string, Array>} ltf 更低周期的 K 线，键是周期串（"5"）
 */
export function makeProvider(candles, chartSymbol, chartTf, ltf = {}) {
  const sym = normSymbol(chartSymbol);
  const base = tfToSpec(chartTf);
  const cache = new Map();
  // 更细的数据源：{"5": rows} → 按时间跨度升序，最小的在前（聚合链的起点）
  const fine = Object.entries(ltf || {})
    .map(([tf, rows]) => ({ tf, spec: tfToSpec(tf), rows }))
    .filter((x) => x.spec && x.rows && x.rows.length)
    .sort((a, b) => a.spec.ms - b.spec.ms);

  return {
    configure() {},
    async getSymbolInfo(tickerId) {
      const s = normSymbol(tickerId);
      if (s !== sym) {
        throw new Error(`无标的元信息: ${tickerId}（只有 ${chartSymbol}）`);
      }
      // mintick/pointvalue 等让 `syminfo.*` 与经纪商撮合有基本可用的值
      return {
        tickerid: String(chartSymbol),
        ticker: s,
        prefix: String(chartSymbol).includes(':') ? String(chartSymbol).split(':')[0] : '',
        root: s,
        description: s,
        type: 'crypto',
        currency: 'USDT',
        basecurrency: s.replace(/USDT$/, ''),
        timezone: 'Etc/UTC',
        session: '24x7',
        mintick: 0.01,
        pricescale: 100,
        minmove: 1,
        pointvalue: 1,
        mincontract: 0.0001,
        volumetype: 'base',
        current_contract: s,
        main_tickerid: String(chartSymbol),
      };
    },
    async getMarketData(tickerId, timeframe, limit, sDate, eDate) {
      const s = normSymbol(tickerId);
      if (s !== sym) {
        throw new Error(`无行情数据: ${tickerId}（只喂了 ${chartSymbol}）`);
      }
      const spec = tfToSpec(timeframe) || base;
      if (!spec) return candles;
      let rows;
      if (base && spec.ms === base.ms && spec.kind === base.kind) {
        rows = candles;                                  // 同周期：原样
      } else if (base && spec.ms < base.ms) {
        // 更低周期：从**最细的**已喂数据聚合上来；同周期就是它本身
        const src = fine.find((f) => f.spec.ms === spec.ms)
          || fine.find((f) => f.spec.ms < spec.ms);
        if (!src) {
          throw new Error(
            `无法提供更低周期 ${timeframe}：只喂了 ${chartTf} 的 K 线`
          );
        }
        const key = `${timeframe}`;
        if (!cache.has(key)) {
          cache.set(key, src.spec.ms === spec.ms ? src.rows : resample(src.rows, spec));
        }
        rows = cache.get(key);
      } else {
        const key = `${timeframe}`;
        if (!cache.has(key)) cache.set(key, resample(candles, spec));
        rows = cache.get(key);
      }
      let out = rows;
      if (typeof sDate === 'number') out = out.filter((r) => r.openTime >= sDate);
      if (typeof eDate === 'number') out = out.filter((r) => r.openTime <= eDate);
      if (typeof limit === 'number' && limit > 0 && out.length > limit) {
        out = out.slice(-limit);
      }
      return out.map((r) => ({ ...r }));
    },
  };
}
