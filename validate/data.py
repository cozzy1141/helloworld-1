"""市场数据层：Binance 归档 → 本地 parquet（增量、可离线复用）。

为什么用 Binance 而不是 OKX 拉历史：
* ``data.binance.vision`` 提供月度 zip（2017-08 起），一次请求拿一个月，几十行代码拿全历史；
* OKX 的 ``history-candles`` 每页只有 100 根，拉两年 4H 要几百次请求，还得自己控速。

价格用 Binance 现货没问题（BTC/ETH/SOL 的 USDT 现货深度最好，也是策略最常标的）；
真正交易时的费率和资金费按 OKX/Binance 各自配置在 ``validate/costs.py`` 里体现。

缓存布局::

    data/market/BTCUSDT-4h.parquet     # time,open,high,low,close,volume(quote 另存)
    data/market/BTCUSDT-4h.meta.json   # 已覆盖的月份清单，用于增量
"""

from __future__ import annotations

import io
import json
import os
import time
import zipfile
from datetime import datetime, timezone

import httpx
import pandas as pd

ARCHIVE = "https://data.binance.vision/data/spot/monthly/klines"
KLINES = "https://api.binance.com/api/v3/klines"

# 不同周期的 bar 宽度（毫秒），用于 binance 归档文件名与补尾逻辑
TF_TOKEN = {"1m": "1", "3m": "3", "5m": "5", "15m": "15", "30m": "30", "1h": "60",
            "2h": "120", "4h": "240", "6h": "360", "8h": "480", "12h": "720",
            "1d": "D", "3d": "3D", "1w": "W", "1M": "M"}

BAR_MS = {
    "1m": 60_000,
    "3m": 180_000,
    "5m": 300_000,
    "15m": 900_000,
    "30m": 1_800_000,
    "1h": 3_600_000,
    "2h": 7_200_000,
    "4h": 14_400_000,
    "6h": 21_600_000,
    "8h": 28_800_000,
    "12h": 43_200_000,
    "1d": 86_400_000,
    "3d": 259_200_000,
    "1w": 604_800_000,
    "1M": 2_592_000_000,
}

COLS = ["time", "open", "high", "low", "close", "volume", "quote_volume", "trades"]
COLS_ZIP = ["time", "open", "high", "low", "close", "volume", "close_time", "quote_volume",
            "trades", "taker_base", "taker_quote", "ignore"]


def market_dir(data_dir: str = "data") -> str:
    d = os.path.join(data_dir, "market")
    os.makedirs(d, exist_ok=True)
    return d


def parquet_path(data_dir: str, symbol: str, interval: str) -> str:
    return os.path.join(market_dir(data_dir), f"{symbol}-{interval}.parquet")


def _meta_path(data_dir: str, symbol: str, interval: str) -> str:
    return parquet_path(data_dir, symbol, interval).replace(".parquet", ".meta.json")


def _load_meta(data_dir: str, symbol: str, interval: str) -> dict:
    p = _meta_path(data_dir, symbol, interval)
    if os.path.exists(p):
        with open(p) as fh:
            return json.load(fh)
    return {"months": [], "symbol": symbol, "interval": interval}


def _save_meta(data_dir: str, symbol: str, interval: str, meta: dict) -> None:
    with open(_meta_path(data_dir, symbol, interval), "w") as fh:
        json.dump(meta, fh, indent=1)


def _months_between(start: datetime, end: datetime) -> list[tuple[int, int]]:
    out, y, m = [], start.year, start.month
    while (y, m) <= (end.year, end.month):
        out.append((y, m))
        m += 1
        if m == 13:
            y, m = y + 1, 1
    return out


def _read_month_zip(blob: bytes) -> pd.DataFrame:
    with zipfile.ZipFile(io.BytesIO(blob)) as zf:
        name = zf.namelist()[0]
        raw = zf.read(name).decode("utf-8", "replace").splitlines()
    rows = [ln.split(",") for ln in raw if ln and ln[0] and not ln[0].startswith("open_time")]
    df = pd.DataFrame(rows)
    if df.empty:
        return pd.DataFrame(columns=COLS)
    df.columns = COLS_ZIP[: df.shape[1]]
    for c in ("time", "open", "high", "low", "close", "volume", "quote_volume", "trades"):
        df[c] = pd.to_numeric(df[c], errors="coerce")
    # 归档里 time 是毫秒；极早期文件可能是微秒，统一到毫秒
    df["time"] = df["time"].astype("int64")
    if df["time"].iloc[0] > 10**14:
        df["time"] = df["time"] // 1000
    return df[COLS].dropna(subset=["open", "high", "low", "close"])


def _fetch_month(client: httpx.Client, symbol: str, interval: str, y: int, m: int,
                 retries: int = 3) -> pd.DataFrame | None:
    url = f"{ARCHIVE}/{symbol}/{interval}/{symbol}-{interval}-{y}-{m:02d}.zip"
    for attempt in range(retries):
        try:
            r = client.get(url)
            if r.status_code == 404:
                return None          # 该月还没出（当月/未来）
            r.raise_for_status()
            return _read_month_zip(r.content)
        except Exception:
            if attempt == retries - 1:
                return None
            time.sleep(1.5 * (attempt + 1))
    return None


def _fetch_tail(client: httpx.Client, symbol: str, interval: str,
                start_ms: int) -> pd.DataFrame:
    """归档只到上个月，用 REST 把当月补上（每页 1000 根）。"""
    rows: list[list] = []
    cursor = start_ms
    while True:
        r = client.get(KLINES, params={"symbol": symbol, "interval": interval,
                                       "startTime": cursor, "limit": 1000})
        r.raise_for_status()
        batch = r.json()
        if not batch:
            break
        rows += batch
        if len(batch) < 1000:
            break
        cursor = batch[-1][0] + BAR_MS[interval]
    if not rows:
        return pd.DataFrame(columns=COLS)
    df = pd.DataFrame(rows, columns=COLS_ZIP)
    for c in COLS:
        df[c] = pd.to_numeric(df[c], errors="coerce")
    return df[COLS].dropna(subset=["open", "high", "low", "close"])


def load_candles(data_dir: str, symbol: str, interval: str,
                 start: str | None = None, end: str | None = None,
                 flatten_last: bool = True) -> pd.DataFrame:
    """读本地 parquet（不存在就报错提示先 download），可选按时间切片。"""
    p = parquet_path(data_dir, symbol, interval)
    if not os.path.exists(p):
        raise FileNotFoundError(f"{p} 不存在；先跑 `validate download --symbol {symbol} --interval {interval}`")
    df = pd.read_parquet(p)
    if start:
        df = df[df["time"] >= _to_ms(start)]
    if end:
        df = df[df["time"] <= _to_ms(end)]
    return df.reset_index(drop=True)


def _to_ms(s: str) -> int:
    """``"2025-01-01 00:00"`` → epoch ms。

    无时区的字符串按 **UTC** 解释（``_fmt`` 输出的是 UTC，两头必须一致）：
    以前用 ``fromisoformat().timestamp()``，naive 时间按本机时区（UTC+8）算，
    窗口整体偏 8 小时，成交单和权益曲线就对不上了。
    """
    dt = datetime.fromisoformat(str(s).replace("Z", "+00:00"))
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return int(dt.timestamp() * 1000)


def download(data_dir: str, symbol: str, interval: str,
             start: str = "2017-08-01", max_months: int | None = None,
             with_tail: bool = True, verbose: bool = True) -> pd.DataFrame:
    """增量下载：只补 meta 里没记录的月份，然后合并写回 parquet。"""
    if interval not in BAR_MS:
        raise ValueError(f"interval 必须是 {sorted(BAR_MS)}")
    meta = _load_meta(data_dir, symbol, interval)
    have = {(y, m) for y, m in meta.get("months", [])}
    now = datetime.now(timezone.utc)
    start_dt = datetime.fromisoformat(start).replace(tzinfo=timezone.utc)
    wanted = _months_between(start_dt, now)
    if max_months:
        wanted = wanted[-max_months:]

    p = parquet_path(data_dir, symbol, interval)
    parts: list[pd.DataFrame] = []
    if os.path.exists(p) and have:
        parts.append(pd.read_parquet(p))

    with httpx.Client(timeout=90.0, follow_redirects=True,
                      headers={"User-Agent": "tvscrape-validate/0.1"}) as client:
        for y, m in wanted:
            if (y, m) in have:
                continue
            df = _fetch_month(client, symbol, interval, y, m)
            if df is None or df.empty:
                if verbose:
                    print(f"  {symbol}-{interval} {y}-{m:02d}: 无归档，跳过")
                continue
            parts.append(df)
            have.add((y, m))
            if verbose:
                print(f"  {symbol}-{interval} {y}-{m:02d}: {len(df)} 根")
        if with_tail:
            last_have = max(have) if have else None
            # 补最后一个月之后的数据（含当月）
            if last_have:
                y, m = last_have
                tail_start = int(datetime(y, m, 1, tzinfo=timezone.utc).timestamp() * 1000)
                # 该月已整月在 parts 里，从下个月开始补
                nxt = datetime(y + (m == 12), (m % 12) + 1, 1, tzinfo=timezone.utc)
                tail_start = int(nxt.timestamp() * 1000)
            else:
                tail_start = int(start_dt.timestamp() * 1000)
            if tail_start < now.timestamp() * 1000:
                tail = _fetch_tail(client, symbol, interval, tail_start)
                if not tail.empty:
                    parts.append(tail)
                    if verbose:
                        print(f"  {symbol}-{interval} tail(api): {len(tail)} 根")

    if not parts:
        raise RuntimeError(f"{symbol}-{interval}: 一根数据都没拿到，检查 symbol/interval 或网络")

    out = pd.concat(parts, ignore_index=True)
    out = out.drop_duplicates(subset="time").sort_values("time").reset_index(drop=True)
    out[["open", "high", "low", "close", "volume", "quote_volume", "trades"]] = out[
        ["open", "high", "low", "close", "volume", "quote_volume", "trades"]
    ].astype("float64")
    out["time"] = out["time"].astype("int64")
    out.to_parquet(p, index=False)
    meta.update({"months": sorted(list(m) for m in have),
                 "rows": len(out),
                 "first": int(out["time"].iloc[0]),
                 "last": int(out["time"].iloc[-1]),
                 "updated_at": datetime.now(timezone.utc).isoformat(timespec="seconds")})
    _save_meta(data_dir, symbol, interval, meta)
    if verbose:
        print(f"  → {p}  {len(out)} 根  "
              f"{_fmt(out['time'].iloc[0])} ~ {_fmt(out['time'].iloc[-1])}")
    return out


def window_candles(df: pd.DataFrame, bars: int | None) -> pd.DataFrame:
    """按「最后 N 根」切窗口 —— 成交单是在这个窗口里跑出来的，重放必须用同一个。

    这是本仓库最容易出错的一处：PineTS 的成交单只带窗口内下标，
    拿全量 K 线去铺权益曲线会让 Sharpe 被稀释、CAGR 分母翻几倍。
    """
    n = int(bars or 0)
    if n <= 0 or len(df) <= n:
        return df.reset_index(drop=True)
    return df.iloc[-n:].reset_index(drop=True)


def ltf_payload(data_dir: str, symbol: str, interval: str,
                chart_df: pd.DataFrame, pad_bars: int = 0) -> dict[str, list[dict]]:
    """给 `request.security(sym, 更低周期, x)` 备数据。

    返回 ``{"5": [candles...]}`` 这种「周期串 → K 线」的 dict，时间范围按图表窗口
    ``[chart_df.time.min(), chart_df.time.max()]`` 切。文件不存在就返回空 dict，
    provider 会显式报 `无法提供更低周期`（→ `needs_ltf`），不会静默拿图表序列冒充。
    """
    if not interval:
        return {}
    path = parquet_path(data_dir, symbol, interval)
    if not os.path.exists(path):
        return {}
    fine = load_candles(data_dir, symbol, interval)
    if chart_df is None or chart_df.empty or fine.empty:
        return {}
    t0 = int(chart_df["time"].min())
    t1 = int(chart_df["time"].max())
    sub = fine[(fine["time"] >= t0) & (fine["time"] <= t1)].reset_index(drop=True)
    if pad_bars > 0 and not sub.empty:
        i0 = int(fine.index[fine["time"] == sub["time"].iloc[0]][0])
        sub = fine.iloc[max(0, i0 - pad_bars):i0 + len(sub)].reset_index(drop=True)
    if sub.empty:
        return {}
    return {str(tf_token(interval) or interval): candles_payload(sub, interval)}


def slice_range(df: pd.DataFrame, range_: list[str] | None) -> pd.DataFrame:
    """按 ``["YYYY-mm-dd HH:MM", "..."]`` 切窗口。

    复现性要求：成交单是**那一次**在某个窗口上跑出来的。用「当前数据的最后 N 根」
    重新切，行情一旦更新窗口就整体平移，成交单和权益曲线错位 —— 所以 w2_runs.json
    存下实际窗口，analyze() 必须按存的窗口切。
    """
    if not range_ or len(range_) < 2:
        return df.reset_index(drop=True)
    t0, t1 = int(_to_ms(range_[0])), int(_to_ms(range_[1]))
    out = df[(df["time"] >= t0) & (df["time"] <= t1)]
    return out.reset_index(drop=True)


def tf_token(interval: str) -> str | None:
    """把 "4h" 这类间隔换成 Pine 的 timeframe 字面量（"240"）。"""
    return TF_TOKEN.get((interval or "").strip())


def _fmt(ms: int) -> str:
    return datetime.fromtimestamp(ms / 1000, timezone.utc).strftime("%Y-%m-%d %H:%M")


def candles_payload(df: pd.DataFrame, interval: str | None = None) -> list[dict]:
    """转成 PineTS 期望的 OHLCV 数组（JSON 友好）。

    **必须带 closeTime**：PineTS 用 openTime/closeTime 判断一根 bar 是否收完，
    只有 openTime 时它会把 HTF（`request.security`）的对齐算错一根。
    closeTime 取「下一根 openTime − 1ms」；最后一根没有下一根，用 interval 推。
    """
    times = [int(t) for t in df["time"]]
    step = BAR_MS.get((interval or "").strip())
    if not step and len(times) >= 2:
        step = times[-1] - times[-2]
    if not step:
        step = 0
    n = len(times)
    out = []
    for i, (t, o, h, lo, c, v) in enumerate(zip(times, df["open"], df["high"], df["low"],
                                                df["close"], df["volume"])):
        nxt = times[i + 1] if i + 1 < n else t + step
        out.append({
            "openTime": t,
            "closeTime": int(nxt) - 1,      # −1ms：否则与下一根 openTime 相等 → 1 根前视
            "open": float(o),
            "high": float(h),
            "low": float(lo),
            "close": float(c),
            "volume": float(v),
        })
    return out
