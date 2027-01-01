"""把「脚本是给哪个标的写的」对上我们手上真有的行情。

为什么要有这一层
----------------
W2 最初把**所有**策略都跑在 BTCUSDT 4h 上，然后报「0/15 过门」。可这 15 条里只有
4 条是 BTC 原生：ETH 4 条、黄金/欧元代理 2 条、美股/印度/纳指期货 5 条。
拿 XAUUSD 策略跑 BTC 得出的「0 成交/负收益」是**我们的问题**，不是策略的问题 ——
G1 报告里自己都写过这句，W2 又犯了一遍。

所以这里按 TradingView 页面上作者的发布标的（``scripts.symbol`` / ``exchange``）
算一个「能不能复现」的判定：

* ``same``    同标的（BTCUSDT / BTCUSD / BTCUSDT.P → BTCUSDT），结论可以直接用；
* ``proxy``   用代理标的（XAUUSD → PAXGUSDT 这种），结论要标注代理；
* ``missing`` 手上没有对应行情（AAPL/TSLA/NIFTY/NQ1! …），**不许假装跑过**，
             从统计门里剔除并在报告里点名。

一个标的都没有的策略（页面没记 symbol）按 ``same`` 处理但标记 ``declared=False``。
"""

from __future__ import annotations

import os

from . import data as mdata

#: 同一资产的不同写法 → 我们数据目录里的名字（只放真有 parquet 的）
SAME = {
    "BTCUSDT": ["BTCUSDT", "BTCUSD", "BTCUSDT.P", "BTCUSDC", "XBTUSD"],
    "ETHUSDT": ["ETHUSDT", "ETHUSD", "ETHUSDT.P", "ETHPERP"],
}
#: 能拿到的「代理标的」：跟原标的不是同一个东西，但同属一个资产
PROXY = {
    "PAXGUSDT": ["XAUUSD", "GOLD", "GC1!", "XAUUSD.P"],       # 黄金代币代理
    "EURUSDT": ["EURUSD", "EURUSD.P"],                        # 欧元/美元（Binance 现货）
}

_ASSET = {alias: canon for canon, al in {**SAME, **PROXY}.items() for alias in al}


def normalize(symbol: str | None) -> str:
    """``"BINANCE:BTCUSDT.P"`` → ``"BTCUSDT.P"`` → ``"BTCUSDT"``（去交易所/永续后缀）。"""
    s = str(symbol or "").strip().upper()
    if ":" in s:
        s = s.split(":", 1)[1]
    for suf in (".P", "PERP", "-PERP"):
        if s.endswith(suf):
            s = s[: -len(suf)]
    return s


def _have(data_dir: str, symbol: str, interval: str) -> bool:
    return os.path.exists(mdata.parquet_path(data_dir, symbol, interval))


def plan(symbol: str | None, exchange: str | None, data_dir: str = "data",
         interval: str = "4h") -> dict:
    """返回 ``{data_symbol, kind, declared}``；``data_symbol=None`` 表示没行情。"""
    raw = normalize(symbol)
    if not raw:
        return {"data_symbol": None, "kind": "missing", "declared": False,
                "decl_symbol": "", "decl_exchange": exchange or ""}
    target = _ASSET.get(raw)
    if target and _have(data_dir, target, interval):
        kind = "same" if raw in SAME.get(target, []) else "proxy"
        return {"data_symbol": target, "kind": kind, "declared": True,
                "decl_symbol": raw, "decl_exchange": exchange or ""}
    return {"data_symbol": None, "kind": "missing", "declared": True,
            "decl_symbol": raw, "decl_exchange": exchange or ""}


def summary(rows: list[dict]) -> dict:
    """按复现等级计数，报告头部用。"""
    out = {"same": 0, "proxy": 0, "missing": 0}
    for r in rows:
        out[r.get("symbol_kind", "missing")] = out.get(r.get("symbol_kind", "missing"), 0) + 1
    return out
