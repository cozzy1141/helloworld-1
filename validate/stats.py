"""统计门：把一条权益曲线变成「能拿去决策的数字」，并给出「这有多可能是运气」。

三个必须回答的问题
------------------
1. **绩效**：年化收益、Sharpe、Sortino、最大回撤、胜率、盈亏比、暴露时间；
2. **择时能力**：同样的成交笔数、同样的持仓时长，**随机入场 1000 次**能拿到多少？
   真实结果要显著好于随机分布（≥95% 分位）才算有择时 alpha，否则只是「碰上了行情」；
3. **多重检验**：从 N 个策略里挑最好的，Sharpe 天然虚高
   （``E[max SR] ≈ σ_SR·√(2 ln N)``）。用 Deflated Sharpe Ratio 折算，再看 BH-FDR 通过率。

所有函数都只依赖 numpy/pandas，输入统一是「bar 级权益曲线 + 逐笔表」。
"""

from __future__ import annotations

import math

import numpy as np
import pandas as pd

BARS_PER_YEAR = {
    1: 365, 60: 365 * 1440, 180: 365 * 480, 300: 365 * 288,
    900: 365 * 96, 1800: 365 * 48, 3600: 365 * 24,
    7200: 365 * 12, 14400: 365 * 6, 21600: 365 * 4,
    28800: 365 * 3, 43200: 365 * 2, 86400: 365,
}


def _bars_per_year(bar_ms: int) -> float:
    secs = bar_ms / 1000.0
    return BARS_PER_YEAR.get(int(secs), 365 * 24 * 3600 / secs)


def drawdown(equity: pd.Series) -> tuple[float, int]:
    """返回 (最大回撤%，持续 bar 数)。"""
    if equity.empty:
        return 0.0, 0
    peak = equity.cummax()
    dd = (equity / peak - 1.0) * 100
    mdd = float(dd.min())
    # 回撤持续：从最深处往回找最近的高点
    trough = int(dd.values.argmin())
    peak_idx = int(equity.values[: trough + 1].argmax()) if trough > 0 else 0
    return mdd, trough - peak_idx


def sharpe(returns: np.ndarray, periods_per_year: float) -> float:
    if len(returns) < 3:
        return 0.0
    sd = returns.std(ddof=1)
    if sd == 0:
        return 0.0
    return float(returns.mean() / sd * math.sqrt(periods_per_year))


def sortino(returns: np.ndarray, periods_per_year: float) -> float:
    if len(returns) < 3:
        return 0.0
    downside = returns[returns < 0]
    dstd = downside.std(ddof=1) if len(downside) > 1 else 0.0
    if not dstd:
        return 0.0
    return float(returns.mean() / dstd * math.sqrt(periods_per_year))


def trade_stats(trades: pd.DataFrame) -> dict:
    if trades.empty:
        return {"trades": 0}
    net = trades["net"].to_numpy()
    wins, losses = net[net > 0], net[net < 0]
    gross_win = float(wins.sum()) if len(wins) else 0.0
    gross_loss = float(-losses.sum()) if len(losses) else 0.0
    return {
        "trades": int(len(net)),
        "win_rate": float(len(wins) / len(net) * 100),
        "avg_trade": float(net.mean()),
        "avg_win": float(wins.mean()) if len(wins) else 0.0,
        "avg_loss": float(losses.mean()) if len(losses) else 0.0,
        "profit_factor": float(gross_win / gross_loss) if gross_loss else float("inf"),
        "expectancy": float(net.mean()),
        "avg_bars_held": float(trades["bars_held"].mean()),
        "long_share": float((trades["side"] == "long").mean() * 100),
    }


def metrics(equity: pd.Series, trades: pd.DataFrame, bar_ms: int,
            capital: float = 10_000.0) -> dict:
    """主指标集。``equity`` 是 bar 级权益曲线。

    **传什么曲线就得到什么口径**：``costs.equity_series()``（已实现）→ 已实现回撤/
    已实现 Sharpe；``costs.mtm_equity()``（逐 bar 盯市）→ 含持仓浮亏的回撤。
    报告里两个都出，别把已实现口径当组合风险。
    """
    if equity.empty or len(equity) < 3:
        return {"trades": 0}
    bpy = _bars_per_year(bar_ms)
    ret = equity.pct_change().fillna(0.0).to_numpy()
    dd_pct, dd_bars = drawdown(equity)
    total_ret = float(equity.iloc[-1] / equity.iloc[0] - 1.0)
    years = len(equity) / bpy
    cagr = (1 + total_ret) ** (1 / years) - 1 if years > 0 and total_ret > -1 else -1.0
    sr = sharpe(ret, bpy)
    out = {
        "bars": int(len(equity)),
        "years": round(float(years), 2),
        "total_return_pct": round(total_ret * 100, 2),
        "cagr_pct": round(cagr * 100, 2),
        "sharpe": round(sr, 2),
        "sortino": round(sortino(ret, bpy), 2),
        "max_dd_pct": round(dd_pct, 2),
        # 最长「净值低于前高」的连续根数 —— 不是回撤恢复到前高所需时间
        "max_dd_bars": int(dd_bars),
        "calmar": round(cagr * 100 / abs(dd_pct), 2) if dd_pct else 0.0,
        "final_equity": round(float(equity.iloc[-1]), 2),
        # 活跃 bar 占比（权益发生变化的 bar）—— 不等于持仓时间
        "active_bar_pct": round(float((ret != 0).mean() * 100), 1),
    }
    # 真实持仓暴露 = 持仓 bar 数 / 总 bar 数（老实现用的是「权益变化 bar 占比」，
    # 行情不动但持仓的 bar 会被算成空仓，费用 bar 又被算成持仓）
    if trades is not None and len(trades) and "bars_held" in trades:
        held = float(trades["bars_held"].fillna(0).clip(lower=0).sum())
        out["exposure_pct"] = round(min(100.0, held / max(len(equity), 1) * 100), 1)
    else:
        out["exposure_pct"] = out["active_bar_pct"]
    out.update(trade_stats(trades))
    if out.get("trades", 0) and years > 0:
        out["trades_per_year"] = round(out["trades"] / years, 1)
    return out


# --------------------------------------------------------------------------
# 随机入场基准：同样的笔数/持仓时长，随便进能赚多少
# --------------------------------------------------------------------------
def random_entry_benchmark(candles: pd.DataFrame, n_trades: int, avg_bars_held: float,
                           fee_bps_round_trip: float,
                           n_sims: int = 1000, seed: int = 7,
                           fraction: float = 1.0,
                           holds: "np.ndarray | None" = None) -> dict:
    """随机入场基准：同样的笔数 / 仓位比例 / 持仓时长分布 / 成本，随机方向入场。

    两个必须对齐的口径（老实现都没对齐，导致分位数不可比）：
    * **仓位比例**：策略是按 ``fraction``（成交名义/权益）下的，随机基准也必须是，
      而不是固定 100% 名义。否则小仓位策略会白拿高分位。
    * **复利**：策略侧走的是复利权益曲线，随机基准也按 ``equity *= 1+f·r`` 逐笔复利，
      爆仓（equity<=0）即截断。固定名义 vs 复利在 100+ 笔上能差一个数量级。

    返回的 ``totals`` 是**收益率%**（与 ``costs.replay`` 的 ``return_pct`` 同口径），
    不再混用美元净利 —— 所以这里**不需要** ``capital``（老实现留了个没用上的参数，
    容易让人以为基准是美元口径）。
    """
    rng = np.random.default_rng(seed)
    close = np.asarray(candles["close"].to_numpy(), dtype=float)
    n = len(close)
    hold_default = max(1, int(round(avg_bars_held or 1)))
    if n < hold_default + 2 or n_trades < 1:
        return {"n_sims": 0}
    cost = fee_bps_round_trip / 10_000.0
    f = float(min(max(fraction, 0.0), 1.0)) or 1.0

    hold = (np.asarray(holds, dtype=int) if holds is not None and len(holds)
            else np.full(n_trades, hold_default, dtype=int))
    hold = np.clip(hold, 1, max(1, n - 2))
    max_hold = int(hold.max())

    entries = rng.integers(0, max(1, n - max_hold - 1), size=(n_sims, n_trades))
    offs = rng.choice(hold, size=(n_sims, n_trades))          # 每笔的持仓时长
    exits = np.minimum(entries + offs, n - 1)
    sides = rng.choice(np.array([-1.0, 1.0]), size=(n_sims, n_trades))
    gross = (close[exits] / close[entries] - 1.0) * sides
    step = 1.0 + f * (gross - cost)                            # 逐笔复利
    eq = np.cumprod(step, axis=1)
    ruined = (eq <= 0).any(axis=1)
    eq = np.where(eq > 0, eq, 0.0)
    totals = (eq[:, -1] - 1.0) * 100.0
    return {
        "n_sims": n_sims,
        "hold_bars": hold_default,
        "fraction": round(f, 4),
        "mean": float(totals.mean()),
        "p05": float(np.percentile(totals, 5)),
        "p50": float(np.percentile(totals, 50)),
        "p95": float(np.percentile(totals, 95)),
        "p99": float(np.percentile(totals, 99)),
        "share_negative": float((totals < 0).mean() * 100),   # 随机基准亏损的比例
        "share_ruin": float(ruined.mean() * 100),
        "unit": "return_pct",
        "totals": totals,
    }


def percentile_rank(value: float, totals: np.ndarray) -> float:
    if totals is None or len(totals) == 0:
        return float("nan")
    return float((totals < value).mean() * 100)


# --------------------------------------------------------------------------
# 多重检验
# --------------------------------------------------------------------------
def expected_max_sharpe(n_trials: int, sr_std: float) -> float:
    """N 个独立策略中最大 Sharpe 的期望（Euler-Mascheroni 近似）。"""
    if n_trials < 2 or sr_std <= 0:
        return 0.0
    euler = 0.5772156649
    return float(sr_std * ((1 - euler) * _norm_ppf(1 - 1.0 / n_trials) +
                           euler * _norm_ppf(1 - 1.0 / (n_trials * math.e))))


def _norm_cdf(x: float) -> float:
    return 0.5 * (1.0 + math.erf(x / math.sqrt(2.0)))


def _norm_ppf(p: float) -> float:
    # Acklam 近似，够用
    if p <= 0 or p >= 1:
        return float("nan")
    a = [-3.969683028665376e+01, 2.209460984245205e+02, -2.759285104469687e+02,
         1.383577518672690e+02, -3.066479806614716e+01, 2.506628277459239e+00]
    b = [-5.447609879822406e+01, 1.615858368580409e+02, -1.556989798598866e+02,
         6.680131188771972e+01, -1.328068155288572e+01]
    c = [-7.784894002430293e-03, -3.223964580411365e-01, -2.400758277161838e+00,
         -2.549732539343734e+00, 4.374664141464968e+00, 2.938163982698783e+00]
    d = [7.784695709041462e-03, 3.224671290700398e-01, 2.445134137142996e+00,
         3.754408661907416e+00]
    plow, phigh = 0.02425, 1 - 0.02425
    if p < plow:
        q = math.sqrt(-2 * math.log(p))
        return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / \
               ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
    if p > phigh:
        q = math.sqrt(-2 * math.log(1 - p))
        return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / \
                ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
    q = p - 0.5
    r = q * q
    return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / \
           (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1)


def bh_fdr(pvals: list[float], alpha: float = 0.05) -> tuple[list[bool], float | None]:
    """Benjamini-Hochberg：返回 (每条是否通过, 通过的 p 阈值)。

    单调性必须做在**排序后的位次**上：找到最大的通过位次 k，位次 ≤ k 的全部通过。
    老实现按原始下标 `range(k+1)` 补标记，[0.9, 0.001] 会把 p=0.9 也判成显著。
    """
    n = len(pvals)
    if n == 0:
        return [], None
    order = np.argsort(pvals)
    k_max, thresh = 0, 0.0
    for rank, idx in enumerate(order, start=1):
        t = alpha * rank / n
        if pvals[idx] <= t:
            k_max, thresh = rank, t
    passed = [False] * n
    for rank, idx in enumerate(order, start=1):
        if rank <= k_max:
            passed[idx] = True
    # 一条都没过时返回 None，**不要**返回 0.0 —— 0.0 是个哨兵值，报告里会被
    # 印成「阈值 p ≤ 0.0」，看着像极严格的门，其实是「没有阈值」。
    return passed, (thresh if k_max else None)


def effective_n(n_obs: int, autocorr: float) -> float:
    """把「bar 数」折成「独立样本数」。

    按 AR(1) 近似：n_eff = n·(1-ρ)/(1+ρ)，ρ 取 lag-1 自相关并截到 [0, 0.999)。

    **注意别把它当成"信息量上限"**：实测这批策略 ρ≈0（收益集中在平仓那几根，
    但这些根分散在 5000 根里，自相关并不高），折减几乎不生效，n_eff 仍是 5000。
    真正的样本量其实受**成交笔数**限制（19~1820 笔），所以 2026-11 起同时报
    ``trade_bootstrap_p()``：按笔 bootstrap，不假装有 5000 个独立观测。
    """
    rho = min(max(float(autocorr), 0.0), 0.999)
    if n_obs <= 0:
        return 0.0
    return float(n_obs * (1.0 - rho) / (1.0 + rho))


def lag1_autocorr(x: np.ndarray) -> float:
    if x.size < 3:
        return 0.0
    a, b = x[:-1], x[1:]
    sa, sb = a.std(), b.std()
    if sa == 0 or sb == 0:
        return 0.0
    return float(((a - a.mean()) * (b - b.mean())).mean() / (sa * sb))


def sharpe_pvalue(sr: float, n_obs: int, periods_per_year: float | None = None,
                  autocorr: float = 0.0) -> float:
    """单边检验 H0: SR<=0。``sr`` 是年化 Sharpe，先折成逐 bar 再乘 √n_eff。

    老实现用 ``t ≈ sr·√n_obs``（年化 SR × bar 数）→ t 虚高到几十、p 恒为 0，
    多重检验形同虚设。现在：sr_bar = sr/√bpy，n 用 AR(1) 折减后的有效样本量。
    """
    if n_obs < 3:
        return 1.0
    bpy = float(periods_per_year or 1.0)
    t = sr / math.sqrt(bpy) * math.sqrt(max(1.0, effective_n(n_obs, autocorr)))
    return float(1.0 - _norm_cdf(t))


def deflated_sharpe(sr: float, n_obs: int, n_trials: int, sr_std: float,
                    skew: float = 0.0, kurt: float = 3.0,
                    periods_per_year: float | None = None) -> float:
    """Deflated Sharpe Ratio (Bailey & López de Prado)，返回 0~1 的概率。

    DSR 的定义式里 SR 必须是**逐观测值**的（per-bar），而门里用的是年化 SR。
    老实现直接拿年化 SR 乘 √n_obs，等于多乘了 √bpy（4h 上 ≈46 倍），
    DSR 退化成「Sharpe > E[max]」的硬阈值。这里统一先除以 √bpy。

    传 ``periods_per_year=None`` 表示入参已经是 per-observation 口径。
    """
    if n_obs < 3 or sr == 0:
        return 0.0
    scale = math.sqrt(float(periods_per_year or 1.0))
    s = sr / scale
    sr0 = expected_max_sharpe(n_trials, sr_std) / scale
    denom = math.sqrt(max(1e-9, 1 - skew * s + (kurt - 1) / 4.0 * s ** 2))
    z = (s - sr0) * math.sqrt(n_obs - 1) / denom
    return float(_norm_cdf(z))


def trade_bootstrap_p(nets, n_sims: int = 2000, seed: int = 0) -> dict:
    """按**成交笔**做 bootstrap：p = P(重采样后的均值 ≤ 0)。

    为什么需要它：bar 级 Sharpe 的 p 值是用 5000 根 bar 算的，但独立信息量其实是
    「成交笔数」。19 笔策略的 bar 级 p=0.094 看着"接近显著"，按笔 bootstrap 常常
    直接到 0.3+。两个数一起报，读者自己判断，而不是挑一个好看的。
    """
    if nets is None:
        nets = []
    x = np.asarray(list(nets), dtype=float)          # 也可能是 ndarray，别用 `or []`
    x = x[~np.isnan(x)]
    if x.size < 3:
        return {"p": 1.0, "n_trades": int(x.size), "mean": float(x.mean()) if x.size else 0.0,
                "ci_low": float("nan"), "ci_high": float("nan")}
    rng = np.random.default_rng(seed)
    idx = rng.integers(0, x.size, size=(n_sims, x.size))
    means = x[idx].mean(axis=1)
    return {
        "p": float((means <= 0).mean()),
        "n_trades": int(x.size),
        "mean": float(x.mean()),
        "ci_low": float(np.percentile(means, 2.5)),
        "ci_high": float(np.percentile(means, 97.5)),
    }
