"""freqtrade 桥：把一段 OHLCV 交给 PineTS，换回逐 bar 目标仓位。

为什么要这个模块：导出的 `signals.parquet` 只覆盖**回测窗口**。freqtrade 启动后
新 bar 是 merge 不上的（NaN→0），dry-run 会永远不下单 —— 也就是「跑 24 小时」在
老实现里根本不会产生任何成交。

用法（由生成的 PineBridgeStrategy 在每根新 bar 上调）：

    python -m validate.ft_bridge --pine a.pine --in candles.csv --out sig.parquet \
        --symbol BTCUSDT --tf 4h --data-dir data
"""
from __future__ import annotations

import json
import os
import sys

import pandas as pd

from . import data as mdata
from . import pine_run as pr
from . import paper


def targets(pine_path: str, candles: pd.DataFrame, data_dir: str = "data",
            symbol: str = "BTCUSDT", interval: str = "4h",
            timeout: int = 180, log=print) -> pd.Series:
    """跑一遍 Pine 脚本，返回与 ``candles`` 等长的目标仓位序列（-1/0/+1）。"""
    if candles is None or len(candles) < 20:
        return pd.Series(dtype="int64")
    c = candles.reset_index(drop=True).copy()
    c["time"] = c["time"].astype("int64")
    payload = mdata.candles_payload(c, interval)
    res = pr.run_pine(pine_path, payload, timeout=timeout,
                      lib_dir=os.path.join(data_dir, "pine_libs"),
                      chart_tf=mdata.tf_token(interval), chart_symbol=symbol)
    if not res.ok:
        log(f"[ft_bridge] 脚本失败（{res.kind}）：{res.error[:200]}")
        return pd.Series([0] * len(c), index=c.index, dtype="int64")
    if not res.trades:
        return pd.Series([0] * len(c), index=c.index, dtype="int64")
    pos = paper.trades_to_positions(res.trades, c)
    return pd.Series(list(pos), index=c.index, dtype="int64")


def load_frame(path: str) -> pd.DataFrame:
    """读 freqtrade 导出的 OHLCV（csv 或 parquet，要求有 date/open/high/low/close/volume）。"""
    if path.endswith(".parquet"):
        df = pd.read_parquet(path)
    else:
        df = pd.read_csv(path)
    df["date"] = pd.to_datetime(df["date"], utc=True)
    # 注意：pandas 3 的 tz-aware datetime 分辨率可能是 us/s，`.astype("int64")` 不再是纳秒。
    # 用 Timedelta 除法显式换毫秒，避免整条时间轴被砍掉 1000 倍。
    epoch = pd.Timestamp("1970-01-01", tz="UTC")
    out = pd.DataFrame({
        "time": (df["date"] - epoch) // pd.Timedelta(milliseconds=1),
        "open": df["open"].astype(float), "high": df["high"].astype(float),
        "low": df["low"].astype(float), "close": df["close"].astype(float),
        "volume": df.get("volume", pd.Series(0.0, index=df.index)).astype(float),
    })
    return out


def main(argv: list[str] | None = None) -> int:
    import argparse

    ap = argparse.ArgumentParser(description="PineTS → 逐 bar 目标仓位（freqtrade 用）")
    ap.add_argument("--pine", required=True)
    ap.add_argument("--in", dest="inp", required=True, help="candles.csv / candles.parquet")
    ap.add_argument("--out", required=True, help="输出的 parquet（date, position）")
    ap.add_argument("--symbol", default="BTCUSDT")
    ap.add_argument("--tf", default="4h")
    ap.add_argument("--data-dir", default="data")
    ap.add_argument("--timeout", type=int, default=180)
    a = ap.parse_args(argv)

    candles = load_frame(a.inp)
    pos = targets(a.pine, candles, data_dir=a.data_dir, symbol=a.symbol,
                  interval=a.tf, timeout=a.timeout,
                  log=lambda m: print(m, file=sys.stderr))
    out = pd.DataFrame({"date": pd.to_datetime(candles["time"], unit="ms", utc=True),
                        "position": pos.to_numpy()})
    out.to_parquet(a.out, index=False)
    print(json.dumps({"rows": len(out), "long": int((pos == 1).sum()),
                      "short": int((pos == -1).sum())}), file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
