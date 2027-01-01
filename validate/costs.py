"""成本层：把 PineTS 出来的成交单，按「真实交易所成本」重放一遍。

为什么不能直接用 PineTS 的净利
------------------------------
PineTS 的 broker 只按脚本自己声明的 ``strategy(..., commission_type=..., commission_value=...)``
扣费。语料里大量脚本写的是 ``commission_value=0.05`` 甚至干脆不写（=0），
而 OKX/Binance 真实的吃单费是 0.05%~0.1% 每边，加滑点和永续资金费，
高频策略的净利会被吃掉一大块 —— 这是「回测好看、实盘亏损」的第一大来源。

本模块做三件事
--------------
1. **仓位归一化**：脚本里的 ``qty=1`` 在 1 万本金下等于 300 倍杠杆的荒谬仓位。
   统一按「每笔最大占用 ``capital × leverage``」缩放，并记录缩放倍数；
2. **逐笔重算**：``gross = (exit-entry) × size``，再减去双边手续费 + 滑点 + 资金费；
3. **四条成本曲线**：0 成本 / 万 5 / 万 10 / 万 10+资金费，直接看策略的**成本敏感度**
   —— 一个稳健策略应该在这四条线上都活着。
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np
import pandas as pd


@dataclass
class FeeModel:
    """一行交易所配置。默认值取 OKX 永续 taker（无 VIP）。"""
    name: str = "okx_swap_taker"
    taker_bps: float = 5.0          # 每边，1bp = 0.01%
    slippage_bps: float = 2.0       # 每边，市价单保守假设 2bp
    funding_bps_per_day: float = 3.0  # 永续资金费 0.01%/8h × 3 次/天 = 0.03%/天
    funding_factor: float = 1.0       # 资金费计入比例；1.0 = 全额当成本（保守）
    max_leverage: float = 1.0        # 归一化时允许的最大名义敞口 / 本金
    min_notional: float = 10.0       # 最小下单金额（不足则无法成交）

    @property
    def per_side_bps(self) -> float:
        return self.taker_bps + self.slippage_bps


MODELS: dict[str, FeeModel] = {
    "free": FeeModel("free", 0, 0, 0),
    "okx_spot_taker": FeeModel("okx_spot_taker", 8.0, 2.0, 0.0, 1.0),
    "okx_swap_taker": FeeModel("okx_swap_taker", 5.0, 2.0, 3.0, 1.0),
    "binance_spot_taker": FeeModel("binance_spot_taker", 10.0, 2.0, 0.0, 1.0),
    "binance_futures_taker": FeeModel("binance_futures_taker", 4.0, 2.0, 3.0, 3.0),
    "harsh": FeeModel("harsh", 10.0, 5.0, 6.0, 1.0),  # 悲观档
}


def _bar_ms(candles: pd.DataFrame) -> int:
    if len(candles) < 2:
        return 3_600_000
    return int(np.median(np.diff(candles["time"].to_numpy()[: min(len(candles), 500)])))


def normalize_size(size: float, price: float, capital: float, model: FeeModel) -> tuple[float, float]:
    """把脚本的仓位缩到「本金 × 杠杆」之内，返回 (新 size, 缩放倍数)。"""
    notional = abs(size) * price
    cap = capital * model.max_leverage
    if notional <= cap or notional <= 0:
        return size, 1.0
    scale = cap / notional
    return size * scale, scale


def replay(trades: list[dict], candles: pd.DataFrame, model: FeeModel,
           capital: float = 10_000.0) -> tuple[pd.DataFrame, dict]:
    """重放成交单，返回 (逐笔表, 汇总)。

    两条真实世界的约束（不这么做会得出 -279% 这种不可能的收益率）：
    * **复利式仓位**：第 i 笔的仓位按「当前权益 / 初始本金」等比缩放，
      再被 ``capital × max_leverage`` 截断 —— 亏到一半时仓位也减半；
    * **爆仓即停**：权益 ≤ 0 之后不再交易（真实交易所在那之前就强平了）。
    """
    bar = _bar_ms(candles) if not candles.empty else 3_600_000
    equity = capital
    rows = []
    ruin = False
    skipped = {"no_price": 0, "zero_size": 0, "min_notional": 0, "after_ruin": 0}
    for t in trades:
        ep, xp = t.get("entry_price"), t.get("exit_price")
        raw = t.get("size") or 0.0
        if ep is None or xp is None or not raw:
            skipped["no_price"] += 1
            continue
        if ruin:
            skipped["after_ruin"] += 1
            continue
        # 1) 复利缩放（相对当前权益）
        growth = max(equity, 0.0) / capital
        size, scale = normalize_size(raw * growth, ep, equity, model)
        if not size:
            skipped["zero_size"] += 1
            continue
        notional_entry = abs(size) * ep
        notional_exit = abs(size) * xp
        if max(notional_entry, notional_exit) < model.min_notional:
            skipped["min_notional"] += 1
            continue
        gross = (xp - ep) * size
        fee = (notional_entry + notional_exit) * model.taker_bps / 10_000.0
        slip = (notional_entry + notional_exit) * model.slippage_bps / 10_000.0
        bars = (t.get("exit_bar") or 0) - (t.get("entry_bar") or 0)
        days = max(bars, 1) * bar / 86_400_000.0
        # 全额计入（0.5 的魔法折扣是乐观偏差：资金费方向随机，成本层只该假设最坏）
        funding = (notional_entry * model.funding_bps_per_day / 10_000.0 * days
                   * model.funding_factor)
        net = gross - fee - slip - funding
        frac_used = abs(size) * ep / max(equity, 1e-9)
        equity += net
        rows.append({
            "entry_time": t.get("entry_time"), "exit_time": t.get("exit_time"),
            "entry_price": ep, "exit_price": xp,
            "size": size, "side": "long" if size > 0 else "short",
            "bars_held": bars, "notional": notional_entry, "frac": frac_used,
            "gross": gross, "fees": fee, "slippage": slip, "funding": funding,
            "net": net, "scale": scale, "equity": equity,
        })
        if equity <= 0:
            ruin = True
            break

    df = pd.DataFrame(rows)
    if df.empty:
        return df, {"trades": 0, "net_profit": 0.0, "return_pct": 0.0, "equity": capital,
                    "ruin": False, "turnover": 0.0, "cost_bps": 0.0,
                    "fees": 0.0, "slippage": 0.0, "funding": 0.0, "gross_profit": 0.0,
                    "scaled": False, "min_scale": 1.0, "model": model.name,
                    "skipped": skipped, "skipped_total": len(trades), "frac_median": 1.0}
    total_cost = float(df["fees"].sum() + df["slippage"].sum() + df["funding"].sum())
    turnover = float((df["notional"] * 2).sum())     # 双边
    summary = {
        "trades": int(len(df)),
        "net_profit": float(df["net"].sum()),
        "gross_profit": float(df["gross"].sum()),
        "fees": float(df["fees"].sum()),
        "slippage": float(df["slippage"].sum()),
        "funding": float(df["funding"].sum()),
        "total_cost": total_cost,
        "turnover": turnover,
        # 注意口径：这是「成本 / 双边换手」的 bp，**不是**每笔的 bp。
        # 每笔多少 bp 还要除以（笔数 × 平均每笔换手），报告里不该混着说。
        "cost_bps": round(total_cost / turnover * 10_000, 2) if turnover else 0.0,
        # 复利口径：收益率必须由权益算，不能把逐笔 net 直接加总（仓位是随权益缩放的）
        "return_pct": float(max(-100.0, (max(0.0, df["equity"].iloc[-1]) / capital - 1.0) * 100)),
        "equity": float(max(0.0, df["equity"].iloc[-1])),
        "frac_median": float(df["frac"].median()) if "frac" in df else 1.0,
        "ruin": ruin,
        "scaled": bool((df["scale"] < 0.999).any()),
        "min_scale": float(df["scale"].min()),
        "model": model.name,
        "skipped": skipped,
        "skipped_total": int(sum(skipped.values())),
        "skipped_pct": round(sum(skipped.values()) / max(len(trades), 1) * 100, 1),
    }
    return df, summary


def sensitivity(trades: list[dict], candles: pd.DataFrame, capital: float = 10_000.0,
                models: list[str] | None = None) -> dict[str, dict]:
    """多档成本下重放，用来判断策略是真 alpha 还是靠「零成本」活着。"""
    out = {}
    for name in (models or ["free", "okx_swap_taker", "binance_spot_taker", "harsh"]):
        _, s = replay(trades, candles, MODELS[name], capital)
        out[name] = s
    return out


def equity_series(trades_df: pd.DataFrame, candles: pd.DataFrame,
                  capital: float = 10_000.0) -> pd.Series:
    """把逐笔净利铺成 bar 级权益曲线（**已实现**口径：平仓那一根才进账）。

    两处坑（都踩过）：

    * **同一根 bar 上的多笔平仓必须求和**。以前这里做的是
      ``flow[~flow.index.duplicated(keep="last")]`` —— 一根 bar 上平掉两笔只记后一笔，
      实测「TradingView Alerts to MT4 MT5」1820 笔里有 914 个唯一 exit bar，
      汇总收益 -94.2% 却算成权益曲线 -45.9%、Sharpe 差了一大截。这是丢现金流，
      不是小数点问题；
    * **对齐不能靠 ``reindex``**：``exit_time`` 不在 bar 索引上时 reindex 会静默变 0。
      改成 ``searchsorted`` 找「≤ exit_time 的最后一根 bar」，落在窗口之前的直接报错。

    这是「已实现」曲线，持仓期间的浮亏不在里面 —— 逐 bar 盯市看 ``mtm_equity()``。
    """
    if trades_df.empty:
        return pd.Series(dtype="float64")
    times = np.asarray(candles["time"].to_numpy(), dtype="int64")
    if times.size == 0:
        return pd.Series(dtype="float64")
    net = trades_df["net"].to_numpy(dtype=float)
    exit_ms = trades_df["exit_time"].to_numpy(dtype="int64")
    flow = pd.Series(net, index=exit_ms).groupby(level=0).sum()
    pos = np.searchsorted(times, flow.index.to_numpy(dtype="int64"), side="right") - 1
    if (pos < 0).any():
        raise ValueError(
            f"{int((pos < 0).sum())} 笔平仓早于第一根 K 线（{int(times[0])}），"
            "成交单和 K 线窗口没对齐，别静默丢")
    pos = np.minimum(pos, times.size - 1)   # 晚于最后一根的并到最后一根，钱不能丢
    steps = np.bincount(pos, weights=flow.to_numpy(dtype=float), minlength=times.size)
    eq = pd.Series(capital + np.cumsum(steps),
                   index=pd.to_datetime(times, unit="ms", utc=True))
    return eq


def mtm_equity(trades_df: pd.DataFrame, candles: pd.DataFrame,
               capital: float = 10_000.0) -> pd.Series:
    """逐 bar 盯市权益：持仓期间按收盘价浮动，平仓那根补齐到 ``replay`` 的净额。

    为什么需要它：``equity_series`` 只在平仓时记账，持仓里的浮亏看不见 ——
    最大回撤是"已实现回撤"，Sharpe 是"平仓现金流 Sharpe"，做空/加仓策略
    盘中该被强平的也看不出来。

    口径：每笔在其持有区间内按 ``frac × (close_t / close_{t-1} - 1) × capital``
    累计浮动，**平仓那一根补差额**（手续费/滑点/资金费都在 ``net`` 里），
    所以曲线末值 == ``replay()`` 的最终权益（逐位相等，有测试盯着）。
    盯市价用收盘价：bar 内路径不可知，收盘价是最不容易骗人的一个。
    """
    if trades_df.empty:
        return pd.Series(dtype="float64")
    times = np.asarray(candles["time"].to_numpy(), dtype="int64")
    if times.size == 0:
        return pd.Series(dtype="float64")
    close = candles["close"].to_numpy(dtype=float)
    pos_of = lambda ms: np.searchsorted(times, np.asarray(ms, dtype="int64"), side="right") - 1
    steps = np.zeros(times.size)
    ent = pos_of(trades_df["entry_time"].to_numpy(dtype="int64"))
    ext = pos_of(trades_df["exit_time"].to_numpy(dtype="int64"))
    ent = np.clip(ent, 0, times.size - 1)
    ext = np.clip(ext, 0, times.size - 1)
    net = trades_df["net"].to_numpy(dtype=float)
    frac = trades_df["frac"].to_numpy(dtype=float) if "frac" in trades_df else \
        np.full(len(net), 1.0)
    size = trades_df["size"].to_numpy(dtype=float) if "size" in trades_df else \
        np.sign(net)
    for k in range(len(net)):
        i, j = int(ent[k]), int(ext[k])
        if j <= i:
            steps[max(j, 0)] += net[k]      # 同 bar 开平：整笔落在这一根
            continue
        side = 1.0 if size[k] >= 0 else -1.0
        acc = 0.0
        for t in range(i + 1, j + 1):
            pnl = frac[k] * side * (close[t] / close[t - 1] - 1.0) * capital
            steps[t] += pnl
            acc += pnl
        steps[j] += net[k] - acc           # 补齐到实际净额（含费用）
    eq = pd.Series(capital + np.cumsum(steps),
                   index=pd.to_datetime(times, unit="ms", utc=True))
    return eq
