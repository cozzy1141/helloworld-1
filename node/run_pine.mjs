/**
 * PineTS 执行桥：读一个 job JSON，跑一份 Pine 源码，把结果写成 JSON。
 *
 *   node run_pine.mjs /tmp/job.json
 *
 * job = { code, candles, out, symbol?, timeframe?, max_loops?, timeout_ms?, with_plots? }
 *   code     .pine 文件路径
 *   candles  OHLCV JSON 数组路径：[{openTime, open, high, low, close, volume}, ...]
 *   out      结果输出路径
 *   symbol   tickerid（如 BINANCE:BTCUSDT）。**必须传**：不传时 PineTS 的
 *            `timeframe`/`syminfo.tickerid` 都是 undefined，request.security 一律报
 *            "Invalid value of the 'timeframe' argument ('undefined')"
 *   timeframe 图表周期（如 "240"），同上，缺失会让每个多周期脚本失败
 *
 * 退出码恒为 0（错误写进 out.error），让 Python 侧统一处理。
 */
import { PineTS, ChainImportResolver, FunctionImportResolver } from 'pinets';
import fs from 'node:fs';
import { makeProvider } from './mdata_provider.mjs';

const NUM = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : null);

function cleanTrade(t, barTime) {
  return {
    id: t.id,
    entry_id: t.entry_id,
    entry_time: t.entry_time ?? null,
    exit_time: t.exit_time ?? null,
    entry_bar: t.entry_bar_index ?? null,
    exit_bar: t.exit_bar_index ?? null,
    entry_price: NUM(t.entry_price),
    exit_price: NUM(t.exit_price),
    size: NUM(t.size),          // 带符号：正=多，负=空
    profit: NUM(t.profit),      // 已扣脚本自带佣金
    commission: NUM(t.commission),
    max_runup: NUM(t.max_runup),
    max_drawdown: NUM(t.max_drawdown),
    entry_comment: t.entry_comment ?? null,
    exit_id: t.exit_id ?? null,
  };
}

const jobPath = process.argv[2];
const job = JSON.parse(fs.readFileSync(jobPath, 'utf8'));
const result = {
  ok: false,
  script: job.code,
  bars: 0,
  trade_count: 0,
  trades: [],
  pine: {},
  error: '',
  error_kind: '',
  elapsed_ms: 0,
};

const t0 = Date.now();
try {
  const code = fs.readFileSync(job.code, 'utf8');
  const candles = JSON.parse(fs.readFileSync(job.candles, 'utf8'));
  result.bars = candles.length;

  // 更低周期（`request.security(sym, "5", ...)`）：调用方可以按周期喂细粒度 K 线，
  // 例如 {"5": "/path/c5m.json"}。不喂就显式报错（宁失败不要错值）。
  const ltf = {};
  for (const [tf, path] of Object.entries(job.ltf || {})) {
    try {
      ltf[tf] = JSON.parse(fs.readFileSync(path, 'utf8'));
      result.ltf_used = { ...(result.ltf_used || {}), [tf]: ltf[tf].length };
    } catch (e) {
      result.ltf_error = [...(result.ltf_error || []), `${tf}: ${String(e?.message ?? e).slice(0, 80)}`];
    }
  }

  // PineTS(source, tickerId, timeframe, ...)：后两个不传 → request.security 全废。
  // source 用 provider 而不是裸数组：数组没有重采样能力，`request.security(..,"D",..)`
  // 会退化成「图表序列平移几根」，多周期脚本的回测结果全是错的。
  const source = (job.symbol && job.timeframe)
    ? makeProvider(candles, job.symbol, job.timeframe, ltf)
    : candles;
  const pine = new PineTS(source, job.symbol || undefined, job.timeframe || undefined);
  if (job.lib_dir && fs.existsSync(job.lib_dir)) {
    // 社区库 import <user>/<name>/<version> → <lib_dir>/<user>/<name>/<version>.pine
    // 自己解析路径而不用 FileImportResolver：后者的 dir 模板语义在 0.13.x 里不稳定。
    const libFetch = async (path) => {
      const m = /^([A-Za-z0-9_]+)\/([A-Za-z0-9_]+)\/(\d+)$/.exec(String(path || '').trim());
      if (!m) return null;
      if (m[1] === 'TradingView') return null; // 官方库不在这里
      const p = [job.lib_dir, m[1], m[2], m[3] + '.pine'].join('/');
      try {
        return await fs.promises.readFile(p, 'utf8');
      } catch {
        return null;
      }
    };
    try {
      pine.setImportResolver(
        new ChainImportResolver({
          resolvers: [new FunctionImportResolver(libFetch), new FunctionImportResolver((p) => libFetch(p))],
        })
      );
      result.lib_dir = job.lib_dir;
    } catch (e) {
      result.lib_warning = String(e?.message ?? e).slice(0, 200);
    }
  }
  if (job.max_loops && typeof pine.setMaxLoops === 'function') pine.setMaxLoops(job.max_loops);
  // 注意：setExecutionTimeout 只在 main 分支/更新的版本里存在，0.13.x 没有，做特性探测
  if (job.timeout_ms && typeof pine.setExecutionTimeout === 'function') {
    pine.setExecutionTimeout(job.timeout_ms);
  }

  const ctx = await pine.run(code);
  const st = ctx?.strategy ?? {};

  const closed = Array.isArray(st.closedtrades) ? st.closedtrades : [];
  const open = Array.isArray(st.opentrades) ? st.opentrades : [];
  result.trades = closed.map((t) => cleanTrade(t));
  result.trade_count = result.trades.length;
  result.open_trades = open.map((t) => cleanTrade(t));
  result.pine = {
    netprofit: NUM(st.netprofit),
    grossprofit: NUM(st.grossprofit),
    grossloss: NUM(st.grossloss),
    equity: NUM(st.equity),
    equity_peak: NUM(st.equity_peak),
    max_drawdown: NUM(st.max_drawdown),
    max_drawdown_percent: NUM(st.max_drawdown_percent_value),
    sharpe_ratio: NUM(st.sharpe_ratio),
    sortino_ratio: NUM(st.sortino_ratio),
    cagr: NUM(st.cagr),
    buy_and_hold_pnl: NUM(st.buy_and_hold_pnl),
    wintrades: st.wintrades ?? null,
    losstrades: st.losstrades ?? null,
    evenrades: st.eventrades ?? null,
    initial_capital: NUM(st.initial_capital),
    position_size: NUM(st.position_size),
    config: st.config ? {
      initial_capital: NUM(st.config.initial_capital),
      commission_type: st.config.commission_type ?? null,
      commission_value: NUM(st.config.commission_value),
      slippage: NUM(st.config.slippage),
      process_orders_on_close: st.config.process_orders_on_close ?? null,
      default_qty_type: st.config.default_qty_type ?? null,
      default_qty_value: NUM(st.config.default_qty_value),
      pyramiding: st.config.pyramiding ?? null,
    } : null,
  };
  if (job.with_plots) {
    const plots = {};
    for (const [name, p] of Object.entries(ctx?.plots ?? {})) {
      const data = p?.data ?? [];
      plots[name] = data.map((d) => (typeof d === 'object' && d !== null ? NUM(d.value) : NUM(d)));
    }
    result.plots = plots;
  }
  result.ok = true;
} catch (err) {
  result.error = String(err?.message ?? err).slice(0, 800);
  result.error_kind = err?.constructor?.name ?? 'Error';
}
result.elapsed_ms = Date.now() - t0;
fs.writeFileSync(job.out, JSON.stringify(result));
process.exit(0);
