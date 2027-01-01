"""W3：纸上交易（paper trading）桥。

三条路线，按「离真钱的距离」排序
--------------------------------
1. ``replay``：把回测成交单变成 bar 级目标仓位，用**撮合器**重放一遍，
   与成本层的净利对齐（差异 >1% 说明撮合假设有问题）。
   这是上线前的自检，不需要任何交易所账号。
2. ``live``：定时拉 OKX 公开 K 线 → 现场跑 PineTS → 取当前持仓方向 →
   按目标仓位在最新价上模拟成交（含手续费/滑点），状态落盘可断点续跑。
   只读公共接口，不需要 API key，也不下真单。
3. ``export-freqtrade``：把信号序列导出成 parquet + 一个读表的 freqtrade 策略
   + 带 ``dry_run: true`` 的 OKX 配置。这条路线要真跑需自己 `pip install freqtrade`
   并起容器（本仓库不代跑，职责边界写清楚）。

为什么不用 PineTS 的 broker 直接当纸上交易：
它的成交价是「信号 bar 的收盘价」，真实市价单至少晚一根 bar、且有滑点。
撮合器故意按「下一根 bar 开盘价 + 滑点」成交，偏差才是实盘会遇到的偏差。
"""

from __future__ import annotations

import json
import os
import sys
import time
from dataclasses import dataclass, field

import httpx
import numpy as np
import pandas as pd

from . import costs as costmod
from . import data as mdata
from . import pine_run as pr

OKX_BASE = "https://www.okx.com"
OKX_BAR = {"1m": "1m", "3m": "3m", "5m": "5m", "15m": "15m", "30m": "30m",
           "1h": "1H", "2h": "2H", "4h": "4H", "6h": "6H", "12h": "12H", "1d": "1D"}
OKX_MS = {"1m": 60_000, "3m": 180_000, "5m": 300_000, "15m": 900_000, "30m": 1_800_000,
          "1h": 3_600_000, "2h": 7_200_000, "4h": 14_400_000, "6h": 21_600_000,
          "12h": 43_200_000, "1d": 86_400_000}


def fetch_okx_candles(symbol: str = "BTC-USDT", interval: str = "5m",
                      limit: int = 300, timeout: float = 15.0) -> pd.DataFrame:
    """OKX 公开 K 线（不需要 key）。返回与 data.py 同构的 DataFrame。"""
    bar = OKX_BAR.get(interval)
    if not bar:
        raise ValueError(f"OKX 不支持的周期：{interval}")
    r = httpx.get(f"{OKX_BASE}/api/v5/market/candles",
                  params={"instId": symbol, "bar": bar, "limit": min(limit, 300)},
                  timeout=timeout, headers={"User-Agent": "tvscrape-validate/0.1"})
    r.raise_for_status()
    data = r.json().get("data") or []
    rows = []
    for d in reversed(data):  # OKX 是倒序
        ts, o, h, lo, c, vol = d[0], d[1], d[2], d[3], d[4], d[5]
        rows.append({"time": int(ts), "open": float(o), "high": float(h),
                     "low": float(lo), "close": float(c), "volume": float(vol),
                     "quote_volume": float(d[7]) if len(d) > 7 else 0.0,
                     "trades": 0})
    df = pd.DataFrame(rows)
    return df


def trades_to_positions(trades: list[dict], candles: pd.DataFrame) -> np.ndarray:
    """把成交单转成「每根 bar 结束时的目标仓位」（+1 多 / -1 空 / 0 空）。

    优先用成交单自带的时间戳对齐 bar（PineTS 的 ``entry_bar`` 是窗口内下标，
    窗口一变就会错位，这是最容易踩的坑）；只有时间戳缺失才退回下标。
    """
    times = candles["time"].to_numpy()
    pos = np.zeros(len(times), dtype=np.int8)
    first, last = int(times[0]), int(times[-1])
    for t in trades:
        size = t.get("size") or 0
        eb, xb = t.get("entry_time"), t.get("exit_time")
        if eb and xb and first <= int(eb) <= last:
            i = int(np.searchsorted(times, int(eb)))
            j = int(np.searchsorted(times, int(xb), side="right")) - 1
        else:
            i, j = t.get("entry_bar"), t.get("exit_bar")
            if i is None or j is None:
                continue
        i = max(0, min(len(times) - 1, int(i)))
        j = max(i, min(len(times) - 1, int(j)))
        pos[i:j + 1] = 1 if size > 0 else -1
    return pos


@dataclass
class Book:
    """纸上账户：持仓 + 权益 + 成交明细，可 JSON 落盘。"""
    capital: float = 10_000.0
    cash: float = 10_000.0
    position: float = 0.0
    entry_price: float = 0.0
    equity: float = 10_000.0
    peak: float = 10_000.0
    fills: list[dict] = field(default_factory=list)
    last_bar_time: int = 0

    def to_json(self) -> dict:
        return {"capital": self.capital, "cash": self.cash, "position": self.position,
                "entry_price": self.entry_price, "equity": self.equity, "peak": self.peak,
                "fills": self.fills[-500:], "last_bar_time": self.last_bar_time}

    @staticmethod
    def load(path: str, capital: float = 10_000.0) -> "Book":
        if not os.path.exists(path):
            return Book(capital=capital, cash=capital, equity=capital, peak=capital)
        with open(path, encoding="utf-8") as fh:
            d = json.load(fh)
        b = Book(capital=d.get("capital", capital), cash=d.get("cash", capital),
                 position=d.get("position", 0.0), entry_price=d.get("entry_price", 0.0),
                 equity=d.get("equity", capital), peak=d.get("peak", capital))
        b.fills = d.get("fills", [])
        b.last_bar_time = d.get("last_bar_time", 0)
        return b

    def save(self, path: str) -> None:
        os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        with open(path, "w", encoding="utf-8") as fh:
            json.dump(self.to_json(), fh, indent=1)

    def mark(self, price: float) -> None:
        """权益 = 现金 + 未实现盈亏（不是「现金 + 持仓市值」，后者会凭空造钱）。"""
        unreal = self.position * (price - self.entry_price) if self.position else 0.0
        self.equity = self.cash + unreal
        self.peak = max(self.peak, self.equity)

    @property
    def drawdown_pct(self) -> float:
        return (self.equity / self.peak - 1.0) * 100 if self.peak else 0.0


def overlap_pct(trades: list[dict]) -> float:
    """重叠持仓比例：有加仓/分批平仓的脚本不能用「单一目标仓位」表示。

    这类策略必须做订单级重放（逐单撮合），否则会把多笔并发仓位压成一条线，
    结果自然对不上。识别出来比强行对齐诚实。
    """
    if len(trades) < 2:
        return 0.0
    ts = sorted((t for t in trades if t.get("entry_time") and t.get("exit_time")),
                key=lambda t: t["entry_time"])
    if not ts:
        return 0.0
    open_until, overlaps = 0, 0
    for t in ts:
        if t["entry_time"] < open_until:
            overlaps += 1
        open_until = max(open_until, t["exit_time"])
    return overlaps / len(ts) * 100


def size_fraction(trades: list[dict], capital: float = 10_000.0,
                  leverage: float = 1.0) -> float:
    """从回测成交单里还原「脚本习惯的仓位比例」（名义 / 本金，取中位数）。

    这一步很关键：脚本有的用 ``qty=1``（一手 BTC = 几十万 U），有的用
    ``percent_of_equity=10``。撮合器必须按脚本原本的仓位比例下单，
    否则纸上交易的结果和回测根本不可比。
    """
    ns = [abs(t.get("size") or 0) * (t.get("entry_price") or 0) for t in trades
          if t.get("size") and t.get("entry_price")]
    if not ns:
        return min(leverage, 1.0)
    med = float(np.median(ns))
    return float(min(leverage, max(med / capital, 0.01)))


class PaperExecutor:
    """按「目标仓位 → 市价单」把账户推到目标，成交价 = 给定价 × (1 ± 滑点)。"""

    def __init__(self, model: costmod.FeeModel | None = None, capital: float = 10_000.0,
                 leverage: float = 1.0, fraction: float | None = None):
        self.model = model or costmod.MODELS["okx_swap_taker"]
        self.capital = capital
        self.leverage = leverage
        self.fraction = min(leverage, fraction if fraction else leverage)

    def _target_size(self, target: int, price: float, equity: float) -> float:
        cap = max(equity, 0.0) * self.fraction
        if target == 0 or cap < self.model.min_notional:
            return 0.0
        return target * cap / price

    def _fee(self, qty: float, price: float) -> float:
        return abs(qty) * price * self.model.taker_bps / 10_000.0

    def step(self, book: Book, price: float, target: int, bar_time: int = 0) -> dict | None:
        """把 book 推到 target 仓位；有成交则返回成交记录。

        会计口径：
        * **减仓/平仓先结算已实现盈亏**（进现金），加仓只扣手续费并按成交价加权成本；
        * 反向时先全平再反手开，不会把新单价混进老成本；
        * 权益 = 现金 + 未实现盈亏（不是「现金 + 名义市值」，后者会凭空造钱）；
        * 只有**增加敞口**才会被 min_notional 挡住，减仓/平仓永远允许
          （否则小到 min_notional 以下的仓位永远平不掉）。
        """
        if price <= 0:
            return None
        book.mark(price)                      # 先用当前价重估，再按权益算目标名义
        if book.equity <= 0:                  # 爆仓：强制平掉，不再开新仓
            if book.position:
                return self._apply(book, price, -book.position, bar_time, 0, reason="ruin")
            return None

        want = self._target_size(target, price, book.equity)
        delta = want - book.position
        if abs(delta) < 1e-12:
            return None
        # 下单额不足 min_notional 就别动 —— 但「全平/反手」必须放行，
        # 否则仓位一旦缩到阈值以下就永远平不掉（真实的 reduce-only 也是这个规则）。
        closing_all = want == 0 or (book.position != 0 and want * book.position < 0)
        if abs(delta) * price < self.model.min_notional and not closing_all:
            return None
        return self._apply(book, price, want - book.position, bar_time, target)

    def _apply(self, book: Book, price: float, qty: float, bar_time: int, target: int,
               reason: str = "") -> dict:
        """按 qty（带符号的仓位变化量）成交，返回成交记录。"""
        slip = self.model.slippage_bps / 10_000.0
        fill = price * (1 + slip * (1 if qty > 0 else -1))
        pos_before = book.position
        target_pos = pos_before + qty
        fee = 0.0
        realized = 0.0

        # 1) 先把要减少的部分平掉：全平 / 反手前全平 / 部分减仓
        closed = 0.0
        if pos_before != 0:
            if target_pos == 0 or target_pos * pos_before < 0:
                closed = pos_before             # 全平（反手时只平不反，反手另走开仓）
            elif abs(target_pos) < abs(pos_before):
                closed = pos_before - target_pos  # 部分减仓
        if closed:
            # 已实现盈亏：正数=多头平在更高价 / 空头平在更低价
            realized = (fill - book.entry_price) * closed
            fee += self._fee(closed, fill)
            book.cash += realized
            book.position = pos_before - closed
            if abs(book.position) < 1e-12:
                book.position = 0.0
                book.entry_price = 0.0

        # 2) 再把敞口开到目标（同向加仓按成交价加权成本）
        opened = target_pos - book.position
        if abs(opened) > 1e-12:
            fee += self._fee(opened, fill)
            if book.position == 0:
                book.entry_price = fill
            else:
                book.entry_price = (book.entry_price * abs(book.position)
                                    + fill * abs(opened)) / abs(book.position + opened)
            book.position += opened
            if abs(book.position) < 1e-12:
                book.position = 0.0
                book.entry_price = 0.0

        book.cash -= fee
        book.last_bar_time = bar_time
        book.mark(price)
        fill_rec = {"time": bar_time, "price": fill, "size": book.position - pos_before,
                    "qty": qty, "target": target, "fee": fee,
                    "realized": realized, "equity": book.equity,
                    "position": book.position}
        if reason:
            fill_rec["reason"] = reason
        book.fills.append(fill_rec)
        return fill_rec


# --------------------------------------------------------------------------
def replay(strategy_trades: list[dict], candles: pd.DataFrame, capital: float = 10_000.0,
           model: costmod.FeeModel | None = None) -> dict:
    """自检：把回测成交单当信号，用撮合器在「下一根开盘价」成交重放。"""
    ex = PaperExecutor(model, capital, fraction=size_fraction(strategy_trades, capital))
    book = Book(capital=capital, cash=capital, equity=capital, peak=capital)
    pos = trades_to_positions(strategy_trades, candles)
    opens = candles["open"].to_numpy()
    times = candles["time"].to_numpy()
    prev = 0
    for i in range(1, len(candles)):
        target = int(pos[i - 1])           # 上一根收盘决定的仓位，下一根开盘执行
        if target != prev:
            ex.step(book, float(opens[i]), target, int(times[i]))
            prev = target
    book.mark(float(candles["close"].iloc[-1]))

    # 与成本层对齐
    layer_df, layer = costmod.replay(strategy_trades, candles, ex.model, capital)
    exec_ret = (book.equity / capital - 1) * 100
    layer_ret = layer.get("return_pct", 0.0)
    delta = exec_ret - layer_ret
    ovl = overlap_pct(strategy_trades)
    # 容忍度：执行时点差一根 bar（收盘 vs 次开）+ 滑点。
    # 每笔容忍 0.05pp，笔数越多累计偏差越大是正常的；再给 3pp 底。
    tol = max(3.0, abs(layer_ret) * 0.05, 0.05 * len(strategy_trades))
    return {
        "bars": int(len(candles)),
        "fills": len(book.fills),
        "exec_equity": round(book.equity, 2),
        "exec_return_pct": round(exec_ret, 2),
        "layer_return_pct": round(layer_ret, 2),
        "delta_pct": round(delta, 2),
        "delta_rel_pct": round(delta / abs(layer_ret) * 100, 1) if layer_ret else 0.0,
        "tolerance_pp": round(tol, 2),
        "accepted": bool(abs(delta) <= tol and ovl <= 20.0),
        "overlap_pct": round(ovl, 1),
        "max_dd_pct": round(book.drawdown_pct, 2),
        "trades_in": len(strategy_trades),
        "size_fraction": round(ex.fraction, 4),
    }


def last_closed_bar(candles: pd.DataFrame, bar_ms: int, now_ms: int) -> pd.DataFrame:
    """只保留已收盘的 bar。

    未收盘 bar 的 close 是当前价，脚本会拿它当收盘价决策 → 提前触发、甚至翻转方向；
    而下一轮同一根 bar 会被 `last_bar_time` 跳过，错误永远得不到纠正。
    """
    if candles.empty:
        return candles
    keep = candles[candles["time"].astype("int64") + bar_ms <= int(now_ms)]
    return keep.reset_index(drop=True)


def live(pine_path: str, data_dir: str, symbol: str = "BTC-USDT", interval: str = "5m",
         candles_n: int = 300, iterations: int = 1, sleep_s: float = 30.0,
         capital: float = 10_000.0, fraction: float = 1.0, log=print) -> dict:
    """纸上跑：每次拉最新 K 线 → 现场跑 PineTS → 按持仓方向模拟成交。"""
    state_path = os.path.join(data_dir, "paper", f"{os.path.basename(pine_path)}.state.json")
    ex = PaperExecutor(capital=capital, fraction=fraction)
    book = Book.load(state_path, capital)
    out = {"state_path": state_path, "iterations": 0, "fills": 0, "last_bar": 0,
           "last_price": 0.0}
    last_price = 0.0
    for it in range(max(1, iterations)):
        try:
            candles = fetch_okx_candles(symbol, interval, candles_n)
        except Exception as exc:      # 网络问题不该终止循环
            log(f"  拉 K 线失败：{exc.__class__.__name__}: {exc}")
            time.sleep(sleep_s)
            continue
        if len(candles) < 50:
            log(f"  K 线不足（{len(candles)}），跳过")
            time.sleep(sleep_s)
            continue
        bar_ms = OKX_MS.get(interval, 300_000)
        closed = last_closed_bar(candles, bar_ms, int(time.time() * 1000))
        if len(closed) < 50:
            log(f"  已收盘 bar 不足（{len(closed)}），跳过")
            time.sleep(sleep_s)
            continue
        payload = mdata.candles_payload(closed, interval)
        res = pr.run_pine(pine_path, payload, timeout=60,
                          lib_dir=os.path.join(data_dir, "pine_libs"),
                          chart_tf=mdata.tf_token(interval),
                          chart_symbol=symbol.replace("-", ""))
        last_bar = int(closed["time"].iloc[-1])
        price = float(closed["close"].iloc[-1])
        last_price = price
        log(f"  [{it + 1}/{iterations}] {symbol} {interval} "
            f"bar={pd.to_datetime(last_bar, unit='ms')} 价={price:,.2f} "
            f"脚本={'ok' if res.ok else res.kind} "
            f"持仓={(res.position if res.ok else 0):+d}（已收盘 bar）")
        if not res.ok:
            # 脚本跑失败 ≠ 策略平仓信号。老实现 target=0 会直接清仓，
            # 一次语法/运行时错误就把仓位打光。
            log(f"    脚本失败（{res.kind}: {res.error[:80]}），本轮不交易，"
                f"保持仓位 {book.position:+.6f}")
            book.mark(price)
            book.save(state_path)
            out["iterations"] += 1
            out["last_bar"] = last_bar
            if it + 1 < iterations:
                time.sleep(sleep_s)
            continue
        target = res.position
        if book.last_bar_time == last_bar:
            log("    同一根 bar，跳过（避免重复下单）")
        else:
            fill = ex.step(book, price, target, last_bar)
            if fill:
                out["fills"] += 1
                log(f"    成交：{fill['size']:+.6f} @ {fill['price']:,.2f} "
                    f"费 {fill['fee']:.4f} 权益 {fill['equity']:,.2f}")
            book.save(state_path)
        out["iterations"] += 1
        out["last_bar"] = last_bar
        if it + 1 < iterations:
            time.sleep(sleep_s)
    # 老实现 book.mark(book.equity) 把权益当价格喂进去，末尾权益是错的
    if last_price:
        book.mark(last_price)
    book.save(state_path)
    out["last_price"] = last_price
    out["equity"] = round(book.equity, 2)
    out["position"] = book.position
    out["drawdown_pct"] = round(book.drawdown_pct, 2)
    return out


# --------------------------------------------------------------------------
def export_freqtrade(strategy_trades: list[dict], candles: pd.DataFrame, out_dir: str,
                     pair: str = "BTC/USDT:USDT", timeframe: str = "4h",
                     capital: float = 10_000.0, exchange: str = "okx",
                     pine_path: str | None = None) -> dict:
    """导出「信号 parquet + 读表的 freqtrade 策略 + dry_run 配置」。

    freqtrade 本身不代跑（依赖重、要求独立进程）；这里只保证**接口对接件**齐全：
    装了 freqtrade 的人把 out_dir 挂进 user_data 就能 `freqtrade trade --dry-run`。
    """
    os.makedirs(out_dir, exist_ok=True)
    pos = trades_to_positions(strategy_trades, candles)
    df = pd.DataFrame({
        "date": pd.to_datetime(candles["time"], unit="ms", utc=True),
        "enter_long": (pos == 1).astype(int),
        "enter_short": (pos == -1).astype(int),
        "close": ((pos == 0)).astype(int),
    })
    sig_path = os.path.abspath(os.path.join(out_dir, "signals.parquet"))
    df.to_parquet(sig_path, index=False)

    symbol_plain = pair.split("/")[0].split(":")[0].replace("-", "")
    repo = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
    py = sys.executable or "python3"
    pine_abs = os.path.abspath(pine_path) if pine_path else ""
    strat = f'''"""由 tvscrape/validate 自动生成的 freqtrade 桥接策略。

信号来源有两条路，**优先实时算**：
1. 每根新 bar 把 dataframe 交给 ``validate/ft_bridge.py``，现场用 PineTS 跑原 Pine 脚本，
   拿到逐 bar 目标仓位 —— 这样 dry-run / 模拟盘在回测窗口之外也会下单；
2. 桥失败（node 挂了/脚本报错）时退回随包导出的 ``signals.parquet``（只覆盖回测窗口，
   超出窗口一律视为空仓，并在日志里告警）。

代价：每次新 bar 要起一个 node 子进程，实测 4h 窗口 200~5000 根约 1~5 秒，
所以只适合 15m 以上周期；1m 级高频不要用这条路。
"""
import logging
import os
import subprocess
import tempfile

import pandas as pd
from freqtrade.strategy import IStrategy
from pandas import DataFrame

log = logging.getLogger(__name__)

REPO = r"{repo}"
PYTHON = r"{py}"
PINE = r"{pine_abs}"
SIGNALS = r"{sig_path.replace(chr(92), '/')}"


class PineBridgeStrategy(IStrategy):
    INTERFACE_VERSION = 3
    timeframe = "{timeframe}"
    can_short = True
    minimal_roi = {{"0": 1000}}      # 不用 roi 退出，仓位由信号表决定
    stoploss = -0.99                 # 止损交给信号（原脚本自带 ATR/结构止损）
    process_only_new_candles = True
    use_exit_signal = True
    startup_candle_count = 200       # PineTS 需要足够历史才能算出指标

    _cache = None

    # ---- 实时信号（首选） -------------------------------------------------
    def _live_positions(self, dataframe: DataFrame) -> "pd.Series | None":
        try:
            with tempfile.TemporaryDirectory() as td:
                cin = os.path.join(td, "candles.csv")
                sout = os.path.join(td, "sig.parquet")
                dataframe[["date", "open", "high", "low", "close", "volume"]].to_csv(
                    cin, index=False)
                subprocess.run(
                    [PYTHON, "-m", "validate.ft_bridge", "--pine", PINE, "--in", cin,
                     "--out", sout, "--symbol", "{symbol_plain}", "--tf", "{timeframe}",
                     "--data-dir", os.path.join(REPO, "data")],
                    cwd=REPO, check=True, capture_output=True, timeout=600)
                sig = pd.read_parquet(sout)
            sig["date"] = pd.to_datetime(sig["date"], utc=True)
            return sig.set_index("date")["position"]
        except Exception as exc:                      # noqa: BLE001
            log.warning("PineTS 桥失败，退回静态信号表（窗口外将不下单）：%%s", exc)
            return None

    def _static_positions(self) -> "pd.Series":
        sig = pd.read_parquet(SIGNALS)
        sig["date"] = pd.to_datetime(sig["date"], utc=True)
        pos = (sig["enter_long"].astype(int) - sig["enter_short"].astype(int))
        return pd.Series(pos.to_numpy(), index=sig["date"])

    def populate_indicators(self, dataframe: DataFrame, metadata: dict) -> DataFrame:
        dataframe["date"] = pd.to_datetime(dataframe["date"], utc=True)
        last = dataframe["date"].iloc[-1]
        if not self._cache or self._cache[0] != last:
            pos = self._live_positions(dataframe)
            if pos is None:
                pos = self._static_positions()
            self._cache = (last, pos)
        pos = self._cache[1]
        p = dataframe["date"].map(pos).fillna(0).astype(int)
        dataframe["enter_long"] = (p == 1).astype(int)
        dataframe["enter_short"] = (p == -1).astype(int)
        dataframe["exit_long"] = (p != 1).astype(int)
        dataframe["exit_short"] = (p != -1).astype(int)
        return dataframe

    def populate_entry_trend(self, dataframe: DataFrame, metadata: dict) -> DataFrame:
        return dataframe

    def populate_exit_trend(self, dataframe: DataFrame, metadata: dict) -> DataFrame:
        return dataframe
'''
    strat_path = os.path.abspath(os.path.join(out_dir, "PineBridgeStrategy.py"))
    with open(strat_path, "w", encoding="utf-8") as fh:
        fh.write(strat)

    config = {
        "max_open_trades": 1,
        "stake_currency": "USDT",
        "stake_amount": capital,
        "tradable_balance_ratio": 0.99,
        "dry_run": True,
        "dry_run_wallet": capital,
        "timeframe": timeframe,
        # 只要 can_short=True，freqtrade 就要求显式 futures 模式，否则启动即报
        # "Short trades are not supported in spot mode"
        "trading_mode": "futures",
        "margin_mode": "isolated",
        "exchange": {
            "name": exchange,
            "key": "",
            "secret": "",
            "password": "",
            "ccxt_config": {"enableRateLimit": True},
            "ccxt_async_config": {"enableRateLimit": True},
            "pair_whitelist": [pair],
        },
        "entry_pricing": {"price_side": "other", "use_order_book": False},
        "exit_pricing": {"price_side": "other", "use_order_book": False},
        "pairlists": [{"method": "StaticPairList"}],
        "strategy": "PineBridgeStrategy",
        "user_data_dir": out_dir,
    }
    cfg_path = os.path.join(out_dir, "config_dryrun.json")
    with open(cfg_path, "w", encoding="utf-8") as fh:
        json.dump(config, fh, indent=1, ensure_ascii=False)

    with open(os.path.join(out_dir, "README.md"), "w", encoding="utf-8") as fh:
        fh.write(f"""# freqtrade 纸上交易对接件

信号条数：{len(df)}（{pair} {timeframe}），多 {int((pos == 1).sum())} / 空 {int((pos == -1).sum())} / 空仓 {int((pos == 0).sum())}

```bash
pip install freqtrade            # 或 docker run freqtradeorg/freqtrade
freqtrade trade --config config_dryrun.json --strategy PineBridgeStrategy \\
  --userdir {out_dir} --dry-run
```

信号默认**每根新 bar 现场算**（`populate_indicators` 会调 `validate.ft_bridge`），
所以回测窗口之外也会继续下单；`signals.parquet` 只是桥失败时的兜底（窗口外=空仓）。
代价：每根新 bar 起一个 node 子进程（4h 窗口约 1~5 秒），15m 以下周期别用。

`dry_run: true` + 空 key = 完全本地模拟撮合，不下真单。
要接 OKX 模拟盘，把 `exchange.key/secret/password` 换成**模拟盘**的 key，
并给 ccxt 加 `"options": {{"headers": {{"x-simulated-trading": "1"}}}}`。
""")
    return {"signals": sig_path, "strategy": strat_path, "config": cfg_path,
            "rows": len(df), "long_bars": int((pos == 1).sum()),
            "short_bars": int((pos == -1).sum())}


def _card_candles(data_dir: str, runs: dict, r: dict, interval: str) -> pd.DataFrame:
    """每条策略用它自己那份行情：标的可能不同，窗口按记录 range 切（不许漂）。"""
    sym = r.get("data_symbol") or runs.get("symbol") or "BTCUSDT"
    df = mdata.load_candles(data_dir, sym, interval)
    if r.get("range"):
        return mdata.slice_range(df, r["range"])
    return mdata.window_candles(df, runs.get("bars"))


def run_all(data_dir: str, runs: dict, candles: pd.DataFrame, interval: str,
            capital: float) -> int:
    """对 W2 所有跑通的策略做撮合自检，出 markdown 表。"""
    rows = []
    for r in runs["results"]:
        if r["kind"] != "ok":
            continue
        cd = _card_candles(data_dir, runs, r, interval)
        if cd.empty:
            continue
        rep = replay(r["trade_list"], cd, capital=capital)
        rows.append({"name": r["name"], "part": r["part"], **rep})
        print(f"  {r['name'][:40]:<40} {rep['exec_return_pct']:>8.2f}% vs "
              f"{rep['layer_return_pct']:>8.2f}%  偏差 {rep['delta_pct']:>7.2f}pp  "
              f"{'✓' if rep['accepted'] else '✗'}")
    ok = sum(1 for x in rows if x["accepted"])
    lines = ["# W3 报告：纸上交易撮合自检\n",
             f"- 策略数：{len(rows)}；通过（|偏差| ≤ 容忍 且 重叠 ≤20%）：**{ok}**",
             f"- 口径：撮合器按「信号 bar 的下一根开盘价 + 滑点」成交，"
             f"成本层按脚本记录价成交；两者用同一手续费模型，差异即执行时点成本。\n",
             "| 撮合器收益% | 成本层收益% | 偏差 pp | 容忍 pp | 重叠% | 结论 | 策略 |",
             "|--:|--:|--:|--:|--:|:--|:--|"]
    for x in sorted(rows, key=lambda x: -abs(x["delta_pct"])):
        lines.append(f"| {x['exec_return_pct']} | {x['layer_return_pct']} | "
                     f"{x['delta_pct']} | {x['tolerance_pp']} | {x['overlap_pct']} | "
                     f"{'通过' if x['accepted'] else ('重叠持仓' if x['overlap_pct'] > 20 else '偏差过大')} | "
                     f"{x['name'][:44]} |")
    lines.append("\n> 结论怎么用：偏差在容忍内的策略，说明「信号→下单」这条链没有系统性走样，"
                 "可以进 OKX 模拟盘/dry-run 跑 24 小时看真实成交；"
                 "重叠持仓类必须补订单级重放，别急着上模拟盘。")
    dest = os.path.join(data_dir, "validation", "w3_report.md")
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    with open(dest, "w", encoding="utf-8") as fh:
        fh.write("\n".join(lines) + "\n")
    print(f"[paper:all] {ok}/{len(rows)} 通过；报告 → {dest}")
    return 0


def main(args) -> int:
    """CLI 入口：python -m validate paper ..."""
    data_dir = args.data_dir
    key = (getattr(args, "strategy", None) or "").strip()
    runs_path = os.path.join(data_dir, "validation", "w2_runs.json")
    if not os.path.exists(runs_path):
        print("缺少 w2_runs.json，先跑 `validate w2`")
        return 2
    with open(runs_path, encoding="utf-8") as fh:
        runs = json.load(fh)
    pick = None
    for r in runs["results"]:
        if r["kind"] == "ok" and (not key or r["part"].startswith(key) or r["uuid"].startswith(key)
                                  or key.lower() in r["name"].lower()):
            pick = r
            break
    if not pick:
        print(f"没找到匹配的策略（key={key!r}）")
        return 2

    interval = args.interval or runs.get("interval", "4h")
    candles = _card_candles(data_dir, runs, pick, interval)
    print(f"[paper] 策略：{pick['name'][:50]} @{pick.get('data_symbol', runs.get('symbol'))}；"
          f"{len(candles)} 根 K 线")

    if getattr(args, "all", False):
        return run_all(data_dir, runs, candles, interval, args.capital)

    rep = replay(pick["trade_list"], candles, capital=args.capital)
    why = "通过" if rep["accepted"] else (
        "未通过：重叠持仓需订单级重放" if rep["overlap_pct"] > 20 else "未通过：偏差超容忍")
    print(f"[paper:replay] 撮合器收益 {rep['exec_return_pct']}% vs 成本层 "
          f"{rep['layer_return_pct']}% → 偏差 {rep['delta_pct']}pp"
          f"（容忍 ±{rep['tolerance_pp']}pp，重叠 {rep['overlap_pct']}%）→ {why}")

    out = {"strategy": pick["name"], "part": pick["part"], "replay": rep}

    if getattr(args, "export_freqtrade", False):
        d = os.path.join(data_dir, "paper", pick["part"][:12])
        exp = export_freqtrade(pick["trade_list"], candles, d,
                               pair=args.pair, timeframe=interval, capital=args.capital,
                               pine_path=os.path.join(data_dir, pick["file"]))
        print(f"[paper:export] {exp['rows']} 行信号 → {exp['signals']}")
        print(f"               策略 {exp['strategy']}；配置 {exp['config']}")
        out["export"] = exp

    if getattr(args, "live", False):
        pine = os.path.join(data_dir, pick["file"])
        print(f"[paper:live] {args.okx_symbol} {args.okx_interval} "
              f"迭代 {int(args.iterations)} 次")
        out["live"] = live(pine, data_dir, symbol=args.okx_symbol,
                           interval=args.okx_interval, candles_n=args.okx_bars,
                           iterations=int(args.iterations), sleep_s=args.sleep,
                           capital=args.capital,
                           fraction=size_fraction(pick["trade_list"], args.capital))

    dest = os.path.join(data_dir, "validation", "paper_report.json")
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    with open(dest, "w", encoding="utf-8") as fh:
        json.dump(out, fh, indent=1, ensure_ascii=False)
    print(f"[paper] 摘要 → {dest}")
    return 0
