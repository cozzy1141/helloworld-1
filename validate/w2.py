"""W2 批量跑：长窗口重跑 → 成本敏感度 → 统计门 → 报告。

产物
----
``data/validation/w2_runs.json``    每条策略的长窗口成交单（可复用，不必重跑）
``data/validation/w2.json``         全部指标
``data/validation/w2_report.md``    排名表 + 每策略报告卡
"""

from __future__ import annotations

import json
import os
import time
from concurrent.futures import ThreadPoolExecutor, as_completed

import numpy as np
import pandas as pd

from . import costs as costmod
from . import data as mdata
from . import fingerprint as fpmod
from . import instruments as ins
from . import pine_run as pr
from . import stats as st
from . import libs as libmod


def _load_g1(data_dir: str) -> dict:
    p = os.path.join(data_dir, "validation", "g1.json")
    if not os.path.exists(p):
        raise FileNotFoundError(f"{p} 不存在，先跑 g1 census")
    with open(p, encoding="utf-8") as fh:
        return json.load(fh)


def rerun_long(data_dir: str, symbol: str, interval: str, bars: int,
               jobs: int = 6, timeout: float = 150.0, min_trades: int = 5,
               use_cache: bool = True, log=print) -> list[dict]:
    """把 G1 里跑通的策略放到长窗口上重跑一遍（成交太少就没有统计意义）。

    ``use_cache=True``（默认）时按指纹复用 ``w2_runs.json`` 里输入未变的条目；
    成员变化按 G1 的 keep 驱动：新进 keep 的补跑，已不在 keep 里的丢弃。
    ``--no-cache`` 强制全量。
    """
    g1 = _load_g1(data_dir)
    keep = [r for r in g1["results"] if r["kind"] in ("ok", "zero_trades")]
    log(f"W2: 长窗口重跑 {len(keep)} 条（窗口 {bars} 根，标的按脚本声明分配）")

    # 每条策略跑在**它自己的标的**上：作者发布在 ETHUSDT 的脚本不可能在 BTC 上复现。
    # 手上没有对应行情的（AAPL/TSLA/NIFTY/NQ1! …）直接不跑，记账，不许假装跑过。
    from .store_bridge import open_scripts_db

    conn = open_scripts_db(data_dir)
    decl = {row[0]: (row[1], row[2]) for row in conn.execute(
        "SELECT uuid, symbol, exchange FROM scripts")}
    plans: dict[str, dict] = {}
    for r in keep:
        sym, exch = decl.get(r["uuid"], (None, None))
        plans[r["uuid"]] = ins.plan(sym, exch, data_dir, interval)
    runnable = [r for r in keep if plans[r["uuid"]]["data_symbol"]]
    skipped = [dict(name=r["name"], uuid=r["uuid"], **plans[r["uuid"]])
               for r in keep if not plans[r["uuid"]]["data_symbol"]]
    log(f"  标的可复现 {len(runnable)} 条；无行情 {len(skipped)} 条（"
        + ", ".join(sorted({s['decl_symbol'] for s in skipped}))[:120] + "）")

    lib_dir = libmod.lib_root(data_dir)
    frames: dict[str, pd.DataFrame] = {}
    candles_by_sym: dict[str, list[dict]] = {}

    def frame(sym: str) -> pd.DataFrame:
        """每标的的窗口（最后 N 根）；指纹只需 DataFrame，不必先生成 candles。"""
        if sym not in frames:
            frames[sym] = mdata.window_candles(
                mdata.load_candles(data_dir, sym, interval), bars)
        return frames[sym]

    def window(sym: str):
        d = frame(sym)
        if sym not in candles_by_sym:
            candles_by_sym[sym] = mdata.candles_payload(d, interval)
        return d, candles_by_sym[sym]

    # ---- 指纹缓存（与 G1 同构，见 validate/fingerprint.py） ----
    # W2 的输入除了源码/窗口/参数，还包含 G1 结果的摘要（kind + 笔数 + 首末成交时间）：
    # G1 的 trade_list 变了，W2 的结论就建立在旧输入上，必须重跑。
    g1_by_uuid = {r["uuid"]: r for r in keep}
    runnable_paths = [os.path.join(data_dir, r["file"]) for r in runnable]
    libs_of = fpmod.libs_by_script(runnable_paths, libmod.collect_imports(runnable_paths))
    cache_params = {"timeout": float(timeout), "min_trades": int(min_trades)}
    prev = (fpmod.load_results(os.path.join(data_dir, "validation", "w2_runs.json"))
            if use_cache else {})

    out: list[dict] = []
    todo: list[dict] = []
    fp_by_uuid: dict[str, str] = {}
    for row in runnable:
        p = plans[row["uuid"]]
        d = frame(p["data_symbol"])
        path = os.path.join(data_dir, row["file"])
        window_sig = (p["data_symbol"], interval, int(d["time"].iloc[0]),
                      int(d["time"].iloc[-1]), len(d))
        fp_by_uuid[row["uuid"]] = fpmod.w2_fingerprint(
            data_dir, path=path, window=window_sig,
            chart_tf=mdata.tf_token(interval), chart_symbol=p["data_symbol"],
            libs=libs_of.get(path, ()), params=cache_params,
            g1=fpmod.trade_signature(g1_by_uuid.get(row["uuid"])))
        rec = prev.get(row["uuid"])
        if (rec is not None and rec.get("fp") == fp_by_uuid[row["uuid"]]
                and fpmod.cacheable(rec, "w2") and os.path.exists(path)):
            rec = dict(rec)
            # 标的/可复现性来自数据库，不属于「运行结果」，每次按当前值刷新
            rec.update({"data_symbol": p["data_symbol"], "symbol_kind": p["kind"],
                        "decl_symbol": p["decl_symbol"],
                        "decl_exchange": p["decl_exchange"]})
            out.append(rec)
        else:
            todo.append(row)
    hits = len(out)
    if not use_cache:
        log("W2: --no-cache，全量重跑（不复用任何已有结果）")
    elif prev:
        log(f"W2 缓存: 命中 {hits} 条，待重跑 {len(todo)} 条"
            f"（指纹 v{fpmod.FINGERPRINT_VERSION}）")

    def work(row):
        p = plans[row["uuid"]]
        _, candles = window(p["data_symbol"])
        path = os.path.join(data_dir, row["file"])
        res = pr.run_pine(path, candles, timeout=timeout, lib_dir=lib_dir,
                          chart_tf=mdata.tf_token(interval), chart_symbol=p["data_symbol"])
        return row, res

    t0 = time.time()
    with ThreadPoolExecutor(max_workers=max(1, jobs), thread_name_prefix="w2") as ex:
        futs = [ex.submit(work, r) for r in todo]
        for i, fut in enumerate(as_completed(futs), 1):
            row, res = fut.result()
            p = plans[row["uuid"]]
            df_used, _ = window(p["data_symbol"])
            out.append({
                "fp": fp_by_uuid[row["uuid"]],
                "part": row["part"], "uuid": row["uuid"], "name": row["name"],
                "file": row["file"], "pine_version": row["pine_version"],
                "data_symbol": p["data_symbol"], "symbol_kind": p["kind"],
                "decl_symbol": p["decl_symbol"], "decl_exchange": p["decl_exchange"],
                "range": [mdata._fmt(int(df_used["time"].iloc[0])),
                          mdata._fmt(int(df_used["time"].iloc[-1]))],
                "bars": len(df_used),
                "kind": "ok" if res.trade_count >= min_trades else
                        ("too_few_trades" if res.kind == "ok" else res.kind),
                "trades": res.trade_count, "elapsed_ms": res.elapsed_ms,
                "error": res.error[:200], "shims": res.shims,
                "pine": res.pine, "trade_list": res.trades,
            })
            log(f"  [{i}/{len(todo)}] {row['name'][:36]} @{p['data_symbol']} → "
                f"{res.trade_count} 笔 {res.elapsed_ms}ms")
    log(f"  重跑耗时 {time.time() - t0:.0f}s（命中 {hits} 条，重跑 {len(todo)} 条）")
    path = os.path.join(data_dir, "validation", "w2_runs.json")
    with open(path, "w", encoding="utf-8") as fh:
        json.dump({"symbol": symbol, "interval": interval, "bars": bars,
                   "symbols": sorted(frames), "skipped": skipped,
                   "cache": {"enabled": bool(use_cache), "hits": hits,
                             "missed": len(todo),
                             "fingerprint_version": fpmod.FINGERPRINT_VERSION},
                   "results": out}, fh, ensure_ascii=False)
    return out


def analyze(data_dir: str, symbol: str, interval: str, capital: float = 10_000.0,
            n_sims: int = 1000, n_trials: int | None = None, log=print) -> dict:
    """成本 + 统计门。输入是 rerun_long 的结果（或已有的 w2_runs.json）。"""
    path = os.path.join(data_dir, "validation", "w2_runs.json")
    with open(path, encoding="utf-8") as fh:
        runs = json.load(fh)
    if runs.get("interval") and runs["interval"] != interval:
        raise ValueError(f"w2_runs.json 是 {runs['interval']} 跑的，现在传的是 {interval}")
    # 每条策略跑在**自己的**标的上，窗口也用当时记录的 range 精确切 —— 不能拿
    # 「当前数据的最后 N 根」，行情一更新窗口就平移，成交单和权益曲线错位。
    frames: dict[str, pd.DataFrame] = {}

    def frame_for(sym: str) -> pd.DataFrame:
        if sym not in frames:
            frames[sym] = mdata.load_candles(data_dir, sym, interval)
        return frames[sym]

    usable = [r for r in runs["results"] if r["kind"] == "ok"]
    log(f"W2: {len(usable)} 条有足够成交，进入成本层 + 统计门")
    n_trials = n_trials or len(runs["results"])

    cards: list[dict] = []
    for r in usable:
        sym = r.get("data_symbol") or runs.get("symbol") or symbol
        full = frame_for(sym)
        if r.get("range"):
            df = mdata.slice_range(full, r["range"])
            if df.empty:
                log(f"  跳过 {r['name'][:30]}：记录的窗口 {r['range']} 在 {sym} 上没有 K 线")
                continue
        else:
            df = mdata.window_candles(full, runs.get("bars"))
        bar_ms = int(pd.Series(np.diff(df["time"].to_numpy()[:500])).median()) \
            if len(df) > 2 else 14_400_000
        trades_df, summary = costmod.replay(r["trade_list"], df, costmod.MODELS["okx_swap_taker"],
                                            capital)
        if trades_df.empty:
            continue
        eq = costmod.equity_series(trades_df, df, capital)
        m = st.metrics(eq, trades_df, bar_ms, capital)
        # 逐 bar 盯市：持仓期浮亏进回撤，末值与已实现曲线逐位相等（有测试盯着）
        eq_mtm = costmod.mtm_equity(trades_df, df, capital)
        m_mtm = st.metrics(eq_mtm, trades_df, bar_ms, capital)
        boot = st.trade_bootstrap_p(trades_df["net"].to_numpy())
        sens = costmod.sensitivity(r["trade_list"], df, capital)
        # 与策略同口径：同样的仓位比例、持仓时长分布、复利
        frac = float(summary.get("frac_median") or 1.0)
        rnd = st.random_entry_benchmark(
            df, int(m.get("trades", 0)), float(m.get("avg_bars_held", 1) or 1),
            costmod.MODELS["okx_swap_taker"].per_side_bps * 2,
            n_sims=n_sims, fraction=frac,
            holds=trades_df["bars_held"].to_numpy() if "bars_held" in trades_df else None)
        pct = st.percentile_rank(summary["return_pct"], rnd.get("totals"))
        rets = eq.pct_change().fillna(0).to_numpy()
        rho = st.lag1_autocorr(rets)
        n_eff = st.effective_n(len(rets), rho)
        bpy = 365.0 * 86_400_000.0 / max(bar_ms, 1)
        # 口径必须写进字段名，否则下游（报告/CSV/别人）分不清哪个是组合风险
        ruin_mtm = bool(len(eq_mtm) and float(eq_mtm.min()) <= 0.0)
        cards.append({
            "part": r["part"], "uuid": r["uuid"], "name": r["name"],
            "pine_version": r["pine_version"], "metrics": m, "metrics_mtm": m_mtm,
            "sharpe_realized": m.get("sharpe"), "max_dd_pct_realized": m.get("max_dd_pct"),
            "sharpe_mtm": m_mtm.get("sharpe"), "max_dd_pct_mtm": m_mtm.get("max_dd_pct"),
            "ruin_mtm": ruin_mtm,
            "data_symbol": sym, "symbol_kind": r.get("symbol_kind", "same"),
            "decl_symbol": r.get("decl_symbol", ""), "decl_exchange": r.get("decl_exchange", ""),
            "range": r.get("range"),
            "bootstrap": boot,
            "costs": {k: {"net_profit": v["net_profit"], "return_pct": v["return_pct"],
                          "trades": v["trades"], "ruin": v.get("ruin"),
                          "cost_bps": v.get("cost_bps")} for k, v in sens.items()},
            "cost_bps": summary["cost_bps"],
            "turnover": summary["turnover"],
            "ruin": summary["ruin"],
            "scaled": summary["scaled"], "min_scale": summary["min_scale"],
            "random": {k: v for k, v in rnd.items() if k != "totals"},
            "random_percentile": pct,
            "skew": float(pd.Series(rets).skew()),
            "kurt": float(pd.Series(rets).kurt() + 3.0),
            "n_obs": len(rets), "n_eff": round(n_eff, 1),
            "autocorr": round(rho, 4), "bpy": round(bpy, 1),
            "trades": r["trades"],
        })

    if cards:
        srs = np.array([c["metrics"].get("sharpe", 0.0) for c in cards])
        # 用稳健标准差（MAD）而不是普通 sd：一条坏策略（比如 1820 笔全亏的脚本）
        # 能把 σ 抬到 2.7，进而把 E[max Sharpe] 算成 5.8，门就失去意义了。
        if len(srs) > 2:
            mad = float(np.median(np.abs(srs - np.median(srs))))
            sr_std = 1.4826 * mad if mad > 0 else float(srs.std(ddof=1))
        else:
            sr_std = 1.0
        sr_std = max(sr_std, 0.05)
        # p 值用「有效样本量」（AR(1) 折减），DSR 也用同一个 n_eff —— 以前 p 用 n_eff、
        # DSR 用 n_obs，两个门的分母不一致，看起来像两个独立证据，其实是同一件事。
        pvals = [st.sharpe_pvalue(c["metrics"].get("sharpe", 0.0), c["n_obs"],
                                  c["bpy"], c["autocorr"]) for c in cards]
        passed, thresh = st.bh_fdr(pvals)
        for c, p, ok in zip(cards, pvals, passed):
            c["p_value"] = round(p, 4)
            c["bh_pass"] = bool(ok)
            c["p_trades"] = round(float(c["bootstrap"]["p"]), 4)
            c["dsr"] = round(st.deflated_sharpe(
                c["metrics"].get("sharpe", 0.0), max(c["n_eff"], 3), n_trials, sr_std,
                c["skew"], c["kurt"], periods_per_year=c["bpy"]), 3)
        native = [c for c in cards if c["symbol_kind"] == "same"]
        proxy = [c for c in cards if c["symbol_kind"] == "proxy"]
        meta = {
            "symbol": symbol, "interval": interval, "capital": capital,
            "n_trials": n_trials, "n_tests": len(cards), "sr_std": round(sr_std, 3),
            "expected_max_sharpe": round(st.expected_max_sharpe(n_trials, sr_std), 2),
            "sharpe_median": round(float(np.median(srs)), 2),
            "bh_threshold": None if thresh is None else round(thresh, 4),
            "min_p": round(float(min(pvals)), 4),
            "n_sims": n_sims,
            "bars": runs.get("bars"), "symbols": runs.get("symbols"),
            "skipped_symbol": runs.get("skipped") or [],
            # 同标的子集才是「这些策略在它自己的标的上行不行」的答案
            "native": {
                "n": len(native),
                "sharpe_pos": sum(1 for c in native if c["metrics"].get("sharpe", 0) > 0),
                "bh_pass": sum(1 for c in native if c["bh_pass"]),
                "proxy": len(proxy),
                "names": [c["name"] for c in native],
            },
        }
    else:
        meta = {"symbol": symbol, "interval": interval, "n_trials": n_trials}

    out = {"meta": meta, "cards": cards}
    with open(os.path.join(data_dir, "validation", "w2.json"), "w", encoding="utf-8") as fh:
        json.dump(out, fh, ensure_ascii=False)
    log(f"  → data/validation/w2.json（{len(cards)} 张报告卡）")
    return out


def render(out: dict) -> str:
    from .report import render_w2

    return render_w2(out)
