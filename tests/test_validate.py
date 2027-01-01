"""validate 子包的离线自测：全部用合成数据，不碰网络、不跑 node。"""

import os
import sys

import numpy as np
import pandas as pd
import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from validate import costs as costmod  # noqa: E402
from validate import g0 as g0mod  # noqa: E402
from validate import paper as papermod  # noqa: E402
from validate import pine_run as pr  # noqa: E402
from validate import stats as st  # noqa: E402


def make_candles(n=100, start=0, step=14_400_000, price=100.0, drift=0.0):
    times = [start + i * step for i in range(n)]
    close = np.array([price * (1 + drift * i) for i in range(n)])
    return pd.DataFrame({
        "time": times, "open": close, "high": close * 1.001,
        "low": close * 0.999, "close": close, "volume": 1.0,
        "quote_volume": 1.0, "trades": 1,
    })


def test_pine_version_and_decl_type():
    assert pr.pine_version("//@version=5\nstrategy('x')\n") == 5
    assert pr.pine_version("no header") == 0
    assert pr.decl_type("//@version=5\nstrategy('x')") == "strategy"
    assert pr.decl_type("//@version=5\nindicator('x')") == "indicator"


def test_preprocess_timeframe_shim():
    code = 'htf = input.timeframe("D", "HTF")\nx = request.security(syminfo.tickerid, htf, close)'
    out, shims = pr.preprocess(code)
    assert "input.timeframe(" not in out and '"D"' in out
    assert shims and "input.timeframe" in shims[0]


def test_run_pine_reuses_candles_file_and_passes_tf(tmp_path, monkeypatch):
    """回归：K 线文件可复用（批量跑别重复序列化），且 symbol/timeframe 一定进 job。"""
    candles = [{"time": i * 14_400_000, "open": 1.0, "high": 1.0, "low": 1.0,
                "close": 1.0, "volume": 1.0} for i in range(3)]
    cfile = pr.dump_candles(candles, str(tmp_path / "c.json"))
    assert os.path.exists(cfile)
    pine = tmp_path / "a.pine"
    pine.write_text("//@version=6\nstrategy('x')\n", encoding="utf-8")

    seen: dict = {}

    def fake_run(cmd, **kw):
        import json as _json
        with open(cmd[-1], encoding="utf-8") as fh:
            job = _json.load(fh)
        seen.update(job)
        with open(job["out"], "w", encoding="utf-8") as fh:
            _json.dump({"ok": True, "bars": 3, "trades": [], "pine": {}}, fh)
        return type("P", (), {"returncode": 0, "stdout": b"", "stderr": b""})()

    monkeypatch.setattr(pr.subprocess, "run", fake_run)
    res = pr.run_pine(str(pine), candles, candles_file=cfile,
                      chart_tf="240", chart_symbol="BTC-USDT")
    assert seen["candles"] == cfile                       # 复用，不另写
    assert seen["symbol"] == "BINANCE:BTCUSDT" and seen["timeframe"] == "240"
    assert res.kind == "zero_trades" and res.bars == 3

    # 不传 candles_file 时自己写进临时目录，跑完必须清掉
    pr.run_pine(str(pine), candles, chart_tf="240", chart_symbol="BTCUSDT")
    assert seen["candles"] != cfile and not os.path.exists(seen["candles"])


def test_preprocess_rewrites_whole_call():
    """回归：老正则会留下 `"D", "HTF")` 这种残句，把合法脚本改成语法错误。"""
    out, shims = pr.preprocess('htf = input.timeframe("D", "HTF")')
    assert out == 'htf = "D"', out
    assert out.count("(") == out.count(")")
    # 命名参数形式（老实现根本改写不了）
    out, _ = pr.preprocess('tf = input.timeframe(defval="240", title="HTF")')
    assert out == 'tf = "240"'
    # defval='' 跟随图表 → 必须换成具体周期，否则 request.security 报错
    out, _ = pr.preprocess("mtf = input.timeframe('', 'Res', group='x')", chart_tf="240")
    assert out == 'mtf = "240"'
    # 多个调用 / 嵌套括号
    out, shims = pr.preprocess('a = input.timeframe(f_g("D"), "x")\nb = input.timeframe("60")',
                               chart_tf="240")
    assert out.count("(") == out.count(")") and "60" in out
    assert shims and "×2" in shims[0]


def test_classify_error_buckets():
    assert pr.classify_error('The script imports "a/b/1" but no import resolver is configured',
                             "pine_error") == "needs_lib"
    assert pr.classify_error("Failed to transpile Pine Script version 5", "pine_error") == "transpile"
    assert pr.classify_error('Invalid value of the "timeframe" argument', "pine_error") == "htf"
    assert pr.classify_error("超过 45s 未结束", "timeout") == "timeout"


def test_costs_replay_pnl_and_ruin():
    candles = make_candles(10)
    trades = [{"entry_price": 100.0, "exit_price": 110.0, "size": 10.0,
               "entry_time": candles["time"][0], "exit_time": candles["time"][5],
               "entry_bar": 0, "exit_bar": 5}]
    df, summ = costmod.replay(trades, candles, costmod.MODELS["free"], 10_000)
    assert summ["trades"] == 1
    assert summ["net_profit"] == pytest.approx(100.0)      # (110-100)*10
    assert summ["return_pct"] == pytest.approx(1.0)

    _, paid = costmod.replay(trades, candles, costmod.MODELS["okx_swap_taker"], 10_000)
    assert paid["net_profit"] < summ["net_profit"]          # 有成本一定更低
    assert paid["cost_bps"] > 0


def test_costs_replay_ruins_and_stops():
    candles = make_candles(10)
    # 做空且价格翻 3 倍：亏损 = 200% 名义 → 本金必须被打穿（等比仓位下做多永远不会）
    trades = [{"entry_price": 100.0, "exit_price": 300.0, "size": -100.0,
               "entry_time": candles["time"][0], "exit_time": candles["time"][1],
               "entry_bar": 0, "exit_bar": 1}] * 5
    _, summ = costmod.replay(trades, candles, costmod.MODELS["okx_swap_taker"], 10_000)
    assert summ["ruin"] is True
    assert summ["return_pct"] >= -100.0


def test_costs_position_normalization():
    candles = make_candles(5)
    trades = [{"entry_price": 60_000.0, "exit_price": 61_000.0, "size": 1.0,
               "entry_time": candles["time"][0], "exit_time": candles["time"][2],
               "entry_bar": 0, "exit_bar": 2}]
    df, summ = costmod.replay(trades, candles, costmod.MODELS["okx_swap_taker"], 10_000)
    assert summ["scaled"] is True
    assert df["notional"].iloc[0] <= 10_000 * 1.0001


def test_window_candles_matches_trade_window():
    """回归：权益曲线必须只覆盖成交单所在的窗口。

    历史上 analyze() 拿全量 K 线铺曲线，而成交单来自最后 N 根，
    导致 Sharpe 被稀释、CAGR 分母错几倍。
    """
    from validate import data as mdata

    full = make_candles(100)
    win = mdata.window_candles(full, 40)
    assert len(win) == 40 and int(win["time"].iloc[-1]) == int(full["time"].iloc[-1])
    assert int(win["time"].iloc[0]) == int(full["time"].iloc[-40])
    assert mdata.window_candles(full, 0) is not None and len(mdata.window_candles(full, 0)) == 100
    assert len(mdata.window_candles(full, 500)) == 100

    # 同一批成交单，用全量曲线算出来的 Sharpe 一定被稀释
    from validate import costs, stats as st

    trades = [{"entry_price": 100.0, "exit_price": 101.0, "size": 10.0,
               "entry_time": full["time"][80], "exit_time": full["time"][85],
               "entry_bar": 80, "exit_bar": 85}]
    td, _ = costs.replay(trades, win, costs.MODELS["okx_swap_taker"], 10_000)
    eq_full = costs.equity_series(td, full, 10_000)
    eq_win = costs.equity_series(td, win, 10_000)
    bar = 14_400_000
    assert st.metrics(eq_full, td, bar)["years"] > st.metrics(eq_win, td, bar)["years"]


def test_equity_series_sums_same_bar_exits():
    """回归：同一根 bar 上的多笔平仓必须求和，不能只留最后一笔。

    实测「TradingView Alerts to MT4 MT5」1820 笔 / 914 个唯一 exit bar，
    去重后汇总 -94.2% 被算成曲线 -45.9%。
    """
    from validate import costs

    candles = make_candles(10)
    t_exit = int(candles["time"][4])
    td = pd.DataFrame({
        "net": [100.0, -40.0, 10.0],
        "exit_time": [t_exit, t_exit, int(candles["time"][7])],
        "entry_time": [int(candles["time"][1])] * 2 + [int(candles["time"][5])],
        "size": [1.0, 1.0, 1.0], "frac": [1.0, 1.0, 1.0],
    })
    eq = costs.equity_series(td, candles, 10_000.0)
    assert eq.iloc[-1] == pytest.approx(10_000 + 100 - 40 + 10)
    assert eq.iloc[3] == pytest.approx(10_000.0)
    assert eq.iloc[4] == pytest.approx(10_060.0)      # 同 bar 两笔求和


def test_equity_series_aligns_by_searchsorted_not_reindex():
    """平仓时间不在 bar 索引上（比如与 bar 起点差 1ms）也不能静默丢。"""
    from validate import costs

    candles = make_candles(6)
    td = pd.DataFrame({
        "net": [50.0],
        "exit_time": [int(candles["time"][3]) + 1],   # 差 1ms：reindex 会当成不存在
        "entry_time": [int(candles["time"][1])], "size": [1.0], "frac": [1.0],
    })
    eq = costs.equity_series(td, candles, 1_000.0)
    assert eq.iloc[-1] == pytest.approx(1_050.0)

    bad = pd.DataFrame({
        "net": [50.0], "exit_time": [int(candles["time"][0]) - 1],
        "entry_time": [int(candles["time"][0])], "size": [1.0], "frac": [1.0],
    })
    with pytest.raises(ValueError, match="早于第一根"):
        costs.equity_series(bad, candles, 1_000.0)


def test_mtm_equity_final_matches_replay_and_sees_unrealized():
    """逐 bar 盯市：末值 == replay 终值，且持仓期间的浮亏看得见。"""
    from validate import costs

    candles = make_candles(20, step=3_600_000, price=100.0)
    # 先跌后回：持仓期间收盘价先掉 10%，浮动亏损必须体现在 max_dd 上
    closes = candles["close"].to_numpy().copy()
    closes[4:12] = 90.0
    candles = candles.assign(close=closes)
    trades = [{"entry_price": 100.0, "exit_price": 100.0, "size": 100.0,
               "entry_time": int(candles["time"][2]), "exit_time": int(candles["time"][16]),
               "entry_bar": 2, "exit_bar": 16}]
    td, summ = costs.replay(trades, candles, costs.MODELS["okx_swap_taker"], 10_000.0)
    eq_mtm = costs.mtm_equity(td, candles, 10_000.0)
    eq_real = costs.equity_series(td, candles, 10_000.0)
    assert eq_mtm.iloc[-1] == pytest.approx(eq_real.iloc[-1], rel=1e-9, abs=1e-6)
    assert eq_mtm.min() < eq_real.min() - 50.0      # 浮亏只出现在盯市曲线里


def test_paper_live_offline_guards(tmp_path, monkeypatch):
    """离线回归 paper.live() 的三个坑：只用已收盘 bar、脚本报错不清仓、权益不崩。"""
    from validate import paper as pp

    candles = make_candles(120, step=300_000, price=100.0)
    # 让「现在」落在最后一根 bar 的区间内 → 那根算未收盘
    last_ms = int(candles["time"].iloc[-1])
    monkeypatch.setattr(pp.time, "time", lambda: (last_ms + 300_000 - 1_000) / 1000)
    monkeypatch.setattr(pp, "fetch_okx_candles", lambda *a, **kw: candles.copy())

    seen: dict = {}
    state = {"mode": "error"}

    def fake_run(pine_path, payload, **kw):
        seen["last_bar"] = payload[-1]["openTime"]
        res = pp.pr.RunResult(script=pine_path)
        if state["mode"] == "error":
            res.kind, res.error = "pine_error", "boom"
            return res
        res.ok, res.kind = True, "ok"
        res.open_trades = [{"size": 1.0}]
        return res

    monkeypatch.setattr(pp.pr, "run_pine", fake_run)
    pine = tmp_path / "a.pine"
    pine.write_text("//@version=6\nstrategy('x')\n", encoding="utf-8")

    state["mode"] = "ok"
    out1 = pp.live(str(pine), str(tmp_path), iterations=1, sleep_s=0)
    # 未收盘的那根 bar 不该进 PineTS
    assert seen["last_bar"] == int(candles["time"].iloc[-2])
    assert out1["position"] > 0
    assert 0.9 < out1["equity"] / 10_000 < 1.1        # 不是把权益当价格 mark 的结果

    state["mode"] = "error"
    out2 = pp.live(str(pine), str(tmp_path), iterations=1, sleep_s=0)
    assert out2["position"] == out1["position"]        # 脚本挂了也不清仓
    assert 0.9 < out2["equity"] / 10_000 < 1.1


def test_cli_accepts_data_dir_before_and_after_subcommand():
    """回归：--data-dir 以前只能写在子命令前面。"""
    from validate.cli import build_parser

    p = build_parser()
    assert p.parse_args(["g0"]).data_dir == "data"
    assert p.parse_args(["--data-dir", "/a", "g0"]).data_dir == "/a"
    assert p.parse_args(["g0", "--data-dir", "/b"]).data_dir == "/b"
    assert p.parse_args(["--data-dir", "/a", "g0", "--data-dir", "/b"]).data_dir == "/b"


def test_costs_return_pct_is_compounded_and_counts_skips():
    """回归：return_pct 必须由权益算（复利），且被丢弃的成交要计数。"""
    candles = make_candles(200)
    model = costmod.MODELS["okx_swap_taker"]
    # 三笔：一笔正常、一笔名义额低于 min_notional、一笔价格缺失
    trades = [
        {"entry_price": 100.0, "exit_price": 110.0, "size": 20.0,
         "entry_bar": 10, "exit_bar": 30, "entry_time": candles["time"][10],
         "exit_time": candles["time"][30]},
        {"entry_price": 100.0, "exit_price": 110.0, "size": 0.01,
         "entry_bar": 40, "exit_bar": 50},
        {"entry_price": None, "exit_price": 110.0, "size": 1.0, "entry_bar": 60, "exit_bar": 70},
    ]
    td, s = costmod.replay(trades, candles, model, 10_000)
    assert s["trades"] == 1
    assert s["skipped"]["min_notional"] == 1 and s["skipped"]["no_price"] == 1
    assert s["skipped_total"] == 2 and s["model"] == "okx_swap_taker"
    # 权益口径：return_pct == equity/capital - 1
    assert s["return_pct"] == pytest.approx((s["equity"] / 10_000 - 1) * 100, rel=1e-9)
    # 资金费不再打五折：持仓 20 根 4h ≈ 3.33 天 × 3bp/天
    assert s["funding"] == pytest.approx(td["notional"].iloc[0] * 3.0 / 10_000
                                         * (20 * 14_400_000 / 86_400_000), rel=1e-6)


def test_stats_metrics_and_drawdown():
    eq = pd.Series([100.0, 110.0, 99.0, 121.0])
    mdd, _ = st.drawdown(eq)
    assert mdd == pytest.approx(-10.0)
    assert st.sharpe(np.array([0.01, 0.01, -0.005, 0.02]), 365) > 0
    assert st.sharpe(np.array([0.0, 0.0, 0.0]), 365) == 0.0


def test_metrics_exposure_is_time_in_market():
    """回归：exposure 是「持仓 bar 占比」，不是「权益变化 bar 占比」。"""
    candles = make_candles(100)
    # 80 根持仓，但价格全程不动 → 权益只在开/平仓那两根有变化
    eq = pd.Series([10_000.0] * 100)
    eq.iloc[10:] = 10_000.0
    eq.iloc[90:] = 10_050.0
    trades = pd.DataFrame([{"bars_held": 80, "profit": 50.0, "net": 50.0, "side": "long"}])
    m = st.metrics(eq, trades, 14_400_000, 10_000)
    assert m["exposure_pct"] == pytest.approx(80.0)
    assert m["active_bar_pct"] < 10          # 只有少数 bar 权益变了
    # 没有成交单时退回旧口径
    m2 = st.metrics(eq, pd.DataFrame(), 14_400_000, 10_000)
    assert m2["exposure_pct"] == m2["active_bar_pct"]


def test_stats_multiple_testing():
    assert st.expected_max_sharpe(1, 1.0) == 0.0
    assert st.expected_max_sharpe(100, 1.0) > 2.0
    passed, _ = st.bh_fdr([0.001, 0.2, 0.9])
    assert passed == [True, False, False]
    assert 0.0 <= st.deflated_sharpe(1.5, 500, 50, 0.5) <= 1.0
    # 同样的 Sharpe，测试次数越多越不显著
    assert st.deflated_sharpe(1.5, 500, 500, 0.5) <= st.deflated_sharpe(1.5, 500, 5, 0.5)


def test_bh_fdr_uses_rank_order():
    """回归：单调化必须按排序位次，不能按原始下标。"""
    passed, thr = st.bh_fdr([0.90, 0.001, 0.5])
    assert passed == [False, True, False]          # 老实现给 [True, True, False]
    assert thr is not None
    passed, thresh = st.bh_fdr([0.001, 0.002, 0.9])
    assert passed == [True, True, False] and thresh == pytest.approx(0.05 * 2 / 3)
    # 全不通过时阈值是 None（不是 0.0 哨兵）：报告要写「无通过（最小 p=…）」
    assert st.bh_fdr([]) == ([], None)
    all_fail, thr2 = st.bh_fdr([0.4, 0.6])
    assert all_fail == [False, False] and thr2 is None


def test_pvalue_uses_effective_sample_size():
    """回归：bar 数不能当独立样本，否则 p 恒为 0。"""
    import math

    bpy = 365 * 6.0                       # 4h
    p_iid = st.sharpe_pvalue(1.0, 5000, bpy, autocorr=0.0)
    p_dep = st.sharpe_pvalue(1.0, 5000, bpy, autocorr=0.99)
    assert p_dep > p_iid
    assert st.effective_n(5000, 0.99) < 30
    assert st.effective_n(5000, 0.0) == pytest.approx(5000)
    assert st.effective_n(5000, -0.5) == pytest.approx(5000)   # 负自相关不放大样本
    # 单位自洽：年化 SR=1 在 4h 上等价于 per-bar SR=1/√bpy
    assert p_iid == pytest.approx(st.sharpe_pvalue(1 / math.sqrt(bpy), 5000, 1.0, 0.0), rel=1e-6)


def test_deflated_sharpe_unit_consistency():
    """回归：DSR 的 SR 必须折成 per-bar，否则多乘 √bpy。"""
    import math

    bpy = 2190.0
    ann = st.deflated_sharpe(1.2, 5000, 100, 0.964, periods_per_year=bpy)
    per = st.deflated_sharpe(1.2 / math.sqrt(bpy), 5000, 100, 0.964 / math.sqrt(bpy),
                             periods_per_year=1.0)
    assert ann == pytest.approx(per, rel=1e-9)
    # 高 Sharpe 但测试次数多 → DSR 必须下降
    assert st.deflated_sharpe(0.9, 5000, 5, 0.9, periods_per_year=bpy) > \
           st.deflated_sharpe(0.9, 5000, 5000, 0.9, periods_per_year=bpy)


def test_random_benchmark_matches_strategy_sizing():
    """回归：随机基准必须与策略同仓位比例、同复利口径，且单位是收益率%。"""
    candles = make_candles(600, drift=0.0006)
    # capital 已从签名里删掉：基准是收益率%口径，不需要本金
    kwargs = dict(n_trades=40, avg_bars_held=8, fee_bps_round_trip=2,
                  n_sims=400, seed=11)
    full = st.random_entry_benchmark(candles, fraction=1.0, **kwargs)
    tenth = st.random_entry_benchmark(candles, fraction=0.1, **kwargs)
    assert full["unit"] == "return_pct" and tenth["fraction"] == 0.1
    # 仓位 1/10 → 平均收益约为 1/10（复利带来的凸性允许 10% 偏离）
    assert abs(tenth["mean"] * 10 - full["mean"]) < abs(full["mean"]) * 0.1
    assert 0 <= full["share_negative"] <= 100
    assert full["p05"] <= full["p50"] <= full["p95"] <= full["p99"]
    # 仓位放大 → 分布整体放大（同号等比，取绝对值比）
    assert abs(tenth["p95"]) < abs(full["p95"])


def test_g0_prescreen(tmp_path):
    from tvscrape import store

    conn = store.open_db(str(tmp_path / "tv.db"))
    rows = [
        ("p1", "u1", "好策略", "strategy", 5, 10,
         '{"strategy.entry": 1, "request.security": 0}', "scripts/strategy/a.pine"),
        ("p2", "u2", "v4 老脚本", "strategy", 4, 10, '{"strategy.entry": 3}', "scripts/strategy/b.pine"),
        ("p3", "u3", "画图工具", "indicator", 5, 10, '{"plot": 5}', "scripts/indicator/c.pine"),
        ("p4", "u4", "没下单", "strategy", 5, 10, '{"plot": 2}', "scripts/strategy/d.pine"),
    ]
    for part, uuid, name, dt, ver, inp, stats, fp in rows:
        conn.execute(
            "INSERT INTO scripts (part, uuid, name, decl_type, pine_version, inputs, stats_json,"
            " file_path, source_len, likes) VALUES (?,?,?,?,?,?,?,?,?,'0')",
            (part, uuid, name, dt, ver, inp, stats, fp, 100))
    conn.commit()
    out = {r.name: r.verdict for r in g0mod.prescreen(conn)}
    assert out["好策略"] == "keep"
    assert out["v4 老脚本"] == "skip_ver"
    assert out["画图工具"] == "skip_not_strategy"
    assert out["没下单"] == "skip_no_orders"


def test_paper_positions_use_timestamps():
    candles = make_candles(10)
    trades = [{"entry_price": 100, "exit_price": 101, "size": 1,
               "entry_time": candles["time"][2], "exit_time": candles["time"][5],
               "entry_bar": 0, "exit_bar": 1}]   # bar 下标故意错的
    pos = papermod.trades_to_positions(trades, candles)
    assert pos[2] == 1 and pos[5] == 1 and pos[1] == 0 and pos[6] == 0


def test_paper_size_fraction_and_executor():
    trades = [{"size": 0.05, "entry_price": 60_000.0}]   # 3000 U 名义，占 1 万本金的 30%
    assert papermod.size_fraction(trades, 10_000) == pytest.approx(0.3)
    ex = papermod.PaperExecutor(costmod.MODELS["okx_swap_taker"], 10_000, fraction=0.3)
    book = papermod.Book(capital=10_000, cash=10_000, equity=10_000, peak=10_000)
    fill = ex.step(book, 60_000.0, 1, bar_time=1)
    assert fill and book.position > 0
    assert abs(book.position * 60_000) <= 10_000 * 0.3 * 1.001
    assert ex.step(book, 60_000.0, 1, bar_time=1) is None     # 已在目标仓位，不再下单


def test_paper_partial_reduce_realizes_pnl():
    """回归：同向减仓必须结算已实现盈亏，且不能把开仓价拉爆。

    老实现把减仓并进「加权平均开仓」分支：
    pos=1.0 @100 → 目标 0.5，开仓价变成 (100*1+110*0.5)/0.5 = 310，
    未实现盈亏 0.5*(110-310) = -100，权益当场崩。
    """
    ex = papermod.PaperExecutor(costmod.MODELS["free"], 1000, fraction=1.0)
    book = papermod.Book(capital=1000, cash=900, position=1.0, entry_price=100.0,
                         equity=1000.0, peak=1000.0)
    fill = ex._apply(book, 110.0, -0.5, 1, target=1)
    assert fill["realized"] == pytest.approx(5.0)          # (110-100)*0.5
    assert book.position == pytest.approx(0.5)
    assert book.entry_price == pytest.approx(100.0)        # 成本价不动
    assert book.cash == pytest.approx(905.0)
    assert book.equity == pytest.approx(905.0 + 0.5 * 10)  # 现金 + 未实现

    # 反手：先全平（结算 0.5 多单），再在成交价开空，成本价必须换成新价
    ex._apply(book, 120.0, -1.0, 2, target=-1)
    assert book.position == pytest.approx(-0.5)
    assert book.entry_price == pytest.approx(120.0)
    assert book.cash == pytest.approx(915.0)

    # 平空（价格下跌 → 空头盈利）
    ex._apply(book, 110.0, 0.5, 3, target=0)
    assert book.position == 0.0 and book.entry_price == 0.0
    assert book.cash == pytest.approx(920.0)
    assert book.equity == pytest.approx(920.0)

    # step() 走同一条路径：按权益缩仓不得改写成本价
    book2 = papermod.Book(capital=1000, cash=900, position=1.0, entry_price=100.0,
                          equity=1000.0, peak=1000.0)
    ex2 = papermod.PaperExecutor(costmod.MODELS["free"], 1000, fraction=0.05)
    f2 = ex2.step(book2, 110.0, 1, bar_time=5)
    assert f2 and book2.position < 1.0
    assert book2.entry_price == pytest.approx(100.0)
    assert book2.equity > 900.0


def test_paper_live_only_uses_closed_bars():
    """回归：未收盘 bar 的 close 是当前价，不能拿来决策。"""
    bar_ms = 300_000
    candles = make_candles(10, step=bar_ms, start=0)
    now = candles["time"].iloc[-1] + 1              # 最后一根还没收盘
    closed = papermod.last_closed_bar(candles, bar_ms, now)
    assert len(closed) == 9 and int(closed["time"].iloc[-1]) == int(candles["time"].iloc[8])
    # 恰好收盘的那一刻就要算进来
    now = int(candles["time"].iloc[-1]) + bar_ms
    assert len(papermod.last_closed_bar(candles, bar_ms, now)) == 10
    assert papermod.last_closed_bar(candles.iloc[0:0], bar_ms, now).empty


def test_export_freqtrade_is_runnable(tmp_path):
    """回归：导出的 freqtrade 对接件必须能起来，且窗口外也会下单。

    老实现两个致命问题：
    * can_short=True 但配置里没有 trading_mode/margin_mode → freqtrade 启动即报错；
    * 只导出回测窗口的信号，新 bar merge 成 0 → dry-run 永远不下单。
    """
    import json as _json

    candles = make_candles(300)
    trades = [{"entry_price": 100.0, "exit_price": 101.0, "size": 1.0,
               "entry_time": candles["time"][100], "exit_time": candles["time"][150],
               "entry_bar": 100, "exit_bar": 150}]
    exp = papermod.export_freqtrade(trades, candles, str(tmp_path), pair="BTC/USDT:USDT",
                                    timeframe="4h", pine_path="data/scripts/x.pine")
    cfg = _json.loads(open(exp["config"], encoding="utf-8").read())
    assert cfg["trading_mode"] == "futures" and cfg["margin_mode"] == "isolated"
    assert cfg["dry_run"] is True
    src = open(exp["strategy"], encoding="utf-8").read()
    assert "validate.ft_bridge" in src                  # 实时信号，不是只读静态表
    assert f'SIGNALS = r"{exp["signals"]}"' in src       # 兜底路径必须是绝对路径
    assert os.path.isabs(exp["signals"])
    assert (tmp_path / "signals.parquet").exists()


def test_ft_bridge_load_frame_uses_milliseconds(tmp_path):
    """回归：pandas 3 的 datetime 分辨率不是纳秒，换毫秒必须用 Timedelta 除法。"""
    from validate import ft_bridge as fb

    csv = tmp_path / "c.csv"
    csv.write_text("date,open,high,low,close,volume\n"
                   "2024-01-01T00:00:00Z,1,2,0.5,1.5,10\n"
                   "2024-01-01T04:00:00Z,1,2,0.5,1.6,11\n", encoding="utf-8")
    df = fb.load_frame(str(csv))
    assert int(df["time"].iloc[0]) == 1_704_067_200_000
    assert int(df["time"].iloc[1]) - int(df["time"].iloc[0]) == 14_400_000


def test_paper_replay_matches_cost_layer_when_flat():
    candles = make_candles(50)
    res = papermod.replay([], candles, capital=10_000)
    assert res["fills"] == 0
    assert res["exec_return_pct"] == pytest.approx(0.0)
    assert res["accepted"] is True
