"""`request.security` 的多周期口径：必须靠 provider 真重采样，不能拿裸数组糊过去。

背景（这是本仓库代价最大的一次 bug）：给 PineTS 直接喂 K 线**数组**时它不会重采样，
`request.security(syminfo.tickerid, "D", close)` 退化成「图表序列平移几根」的值——
4h 图上 `time("D")` 实测等于图表时间 −20h，"W" 平移 42 根。所有多周期策略的
回测结论因此全错。接 `makeProvider()` 之后才有正确的日/周/月聚合。
"""

import os
import sys

import numpy as np
import pandas as pd
import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from validate import data as mdata          # noqa: E402
from validate import pine_run as pr         # noqa: E402

DATA = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data")
SRC = "//@version=6\nstrategy('t')\nplot(request.security(syminfo.tickerid, {tf}, {expr}), 'v')\n"


def _df(interval="4h", bars=240):
    path = mdata.parquet_path(DATA, "BTCUSDT", interval)
    if not os.path.exists(path):
        pytest.skip(f"缺数据 {path}")
    return mdata.load_candles(DATA, "BTCUSDT", interval).iloc[-bars:].reset_index(drop=True)


def _run(tmp_path, tf, expr, df, chart_tf="240", ltf=None):
    src = tmp_path / "s.pine"
    src.write_text(SRC.format(tf=tf, expr=expr))
    res = pr.run_pine(str(src), mdata.candles_payload(df, "4h"), timeout=180,
                      with_plots=True, chart_tf=chart_tf, chart_symbol="BTCUSDT",
                      ltf=ltf)
    assert res.kind in ("ok", "zero_trades"), res.error
    return np.array([np.nan if x is None else x for x in res.plots["v"]], dtype=float)


@pytest.mark.skipif(not pr.node_available(), reason="需要 node + pinets")
def test_htf_daily_is_last_completed_daily_close(tmp_path):
    """4h 图上的 `request.security(.., "D", close)` = 上一根**已收完**的日线收盘。

    TradingView 默认 `lookahead_off`：日线在 00:00 收完，同刻收盘的 20:00 那根 4h
    看到的还是前一天的收盘 —— 少一根前视，宁可保守。
    """
    df = _df()
    got = _run(tmp_path, '"D"', "close", df)
    idx = pd.DatetimeIndex(pd.to_datetime(df["time"], unit="ms", utc=True))
    daily = pd.Series(df["close"].to_numpy(), index=idx).resample("1D").last().dropna()
    ends = daily.index + pd.Timedelta(days=1)          # 每根日线的收盘时刻
    exp = []
    for c in idx + pd.Timedelta(hours=4):
        m = ends < c
        exp.append(float(daily.to_numpy()[np.where(m)[0][-1]]) if m.any() else np.nan)
    exp = np.array(exp)
    nan_both = np.isnan(got) & np.isnan(exp)
    same = nan_both | np.isclose(got, exp, rtol=0, atol=1e-9)
    assert same.all(), [
        (str(idx[i]), got[i], exp[i]) for i in np.where(~same)[0][:5]
    ]


@pytest.mark.skipif(not pr.node_available(), reason="需要 node + pinets")
def test_htf_daily_is_not_chart_shift(tmp_path):
    """反面证据：修好之后的值**不能**等于图表序列平移（那正是裸数组的退化结果）。"""
    df = _df()
    got = _run(tmp_path, '"D"', "close", df)
    close = df["close"].to_numpy(dtype=float)
    for shift in range(1, 60):
        if shift >= len(close):
            break
        same = np.isclose(got[shift:], close[:-shift], rtol=0, atol=1e-9)
        assert not same.mean() > 0.9, f"日线值等于图表序列平移 {shift} 根 → provider 没生效"


@pytest.mark.skipif(not pr.node_available(), reason="需要 node + pinets")
def test_ltf_security_uses_finest_series_not_chart(tmp_path):
    """更低周期：从喂进来的细粒度数据取，语义是「桶内最后一根的表达式值」。

    造一份合成 1h（每根 4h 拆成 4 根），断言：
    - `request.security(sym, "60", close)` == 图表 close（最后一根 1h 的收盘）
    - `request.security(sym, "60", high)` == 该桶最后一根 1h 的 high（**不是**桶内最高价）
    """
    df = _df(bars=120)
    rows = []
    for r in df.itertuples(index=False):
        base = int(r.time)
        step = 3_600_000
        px = [r.open, (r.open + r.high) / 2, (r.low + r.high) / 2, r.close]
        hi = [r.high, r.high * 0.999, r.high * 0.998, r.high * 0.997]
        lo = [r.low, r.low * 1.001, r.low * 1.002, r.low * 1.003]
        for k in range(4):
            t = base + k * step
            rows.append({"openTime": t, "closeTime": t + step - 1, "open": px[k],
                         "high": hi[k], "low": lo[k], "close": px[k], "volume": 1.0})
    got_c = _run(tmp_path, '"60"', "close", df, ltf={"60": rows})
    got_h = _run(tmp_path, '"60"', "high", df, ltf={"60": rows})
    close = df["close"].to_numpy(dtype=float)
    # 前几根可能没有完整的细粒度桶（窗口从 4h 边界开始，这里恰好对齐）
    ok = np.isclose(got_c, close, rtol=0, atol=1e-9)
    assert ok.mean() > 0.95, f"低周期 close 与图表 close 不一致: {ok.mean():.2f}"
    last_hi = df["high"].to_numpy(dtype=float) * 0.997
    assert np.nanmax(got_h) < np.nanmax(df["high"].to_numpy(dtype=float))
    assert np.isclose(got_h[~np.isnan(got_h)][-1], last_hi[-1], rtol=1e-6)


@pytest.mark.skipif(not pr.node_available(), reason="需要 node + pinets")
def test_ltf_without_data_fails_loudly(tmp_path):
    """没有细粒度数据时必须显式报 `needs_ltf`，不能静默拿图表序列冒充。"""
    df = _df(bars=60)
    src = tmp_path / "s.pine"
    src.write_text(SRC.format(tf='"5"', expr="close"))
    res = pr.run_pine(str(src), mdata.candles_payload(df, "4h"), timeout=120,
                      with_plots=True, chart_tf="240", chart_symbol="BTCUSDT")
    assert res.kind == "pine_error"
    assert pr.classify_error(res.error, res.kind) == "needs_ltf"
    assert "无法提供更低周期" in res.error


@pytest.mark.skipif(not pr.node_available(), reason="需要 node + pinets")
def test_other_symbol_fails_loudly(tmp_path):
    """多标的脚本（要 SPY 这种）在只有单标的行情时必须归 `missing_symbol`。"""
    df = _df(bars=60)
    src = tmp_path / "s.pine"
    src.write_text(SRC.format(tf='"D"', expr="close").replace(
        "syminfo.tickerid", '"AMEX:SPY"'))
    res = pr.run_pine(str(src), mdata.candles_payload(df, "4h"), timeout=120,
                      with_plots=True, chart_tf="240", chart_symbol="BTCUSDT")
    assert res.kind == "pine_error"
    assert pr.classify_error(res.error, res.kind) == "missing_symbol"
