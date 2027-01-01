"""窗口稳定性与前视（lookahead）检测。

两个问题，两种测法
------------------
1. **前视**：第 i 根 bar 上的仓位只该由 ``0..i`` 根决定。所以把序列截断到 ``i``
   （``candles[:i+1]``）**重跑**，末根仓位必须和全量跑出来的同一根一致。
   不一致就说明这根 bar 的决策用到了它之后的数据 —— 这正是 TradingView 上
   "repaint" 的判定口径，也是 freqtrade ``lookahead-analysis`` 做的事。

2. **窗口漂移**：``paper.live()`` 只喂最后 300 根，回测喂 1500+ 根。指标预热长度
   不同，同一根 bar 上的仓位就可能不同 —— 纸面交易和回测悄悄分叉，而且**谁都不会
   报错**。所以固定同一根末 bar，只改窗口长度重跑，比较末根仓位与最近成交。

口径（必须写死，否则两边对不上）
--------------------------------
「某根 bar **结束时**的仓位」：成交的 ``exit_bar`` **不计入**（第 j 根平仓 → j 结束时
空仓）。``paper.trades_to_positions`` 用的是 ``pos[i:j+1]``（bar 内的目标仓位，喂给
执行器用），语义不同，所以这里另写 ``position_series``，不复用。

为什么不用 ``pine.sharpe_ratio`` 之类做判据
------------------------------------------
那些是**全样本**指标，两条曲线的差异会被摊平；而分叉是**逐 bar** 的事，
必须在 bar 级别上比。

产物
----
``data/validation/stability.json``      逐策略判定 + 证据
``data/validation/stability_report.md`` 人读报告
"""

from __future__ import annotations

import hashlib
import json
import os
import time
from concurrent.futures import ThreadPoolExecutor, as_completed

import numpy as np
import pandas as pd

from . import data as mdata
from . import instruments as ins
from . import libs as libmod
from . import pine_run as pr

FLAT, LONG, SHORT = 0, 1, -1

#: 判定「最近成交是否一致」时回看的 bar 数（窗口末尾的信号才是实盘要用的）
TAIL_BARS = 60


# --------------------------------------------------------------------------
# 仓位序列
# --------------------------------------------------------------------------
def _bar_of(trade: dict, bar_key: str, time_key: str,
            times: np.ndarray | None) -> int | None:
    """取成交的 bar 下标：优先用 run_pine 给的 ``*_bar``，没有再用时间换算。"""
    b = trade.get(bar_key)
    if isinstance(b, int) and b >= 0:
        return b
    t = trade.get(time_key)
    if t is None or times is None or not len(times):
        return None
    return int(np.searchsorted(times, int(t), side="left"))


def position_series(trades: list[dict], open_trades: list[dict], n_bars: int,
                    times: np.ndarray | None = None) -> np.ndarray:
    """把成交单摊成「每根 bar 结束时的仓位」，取值 ``1/-1/0``。

    ``exit_bar`` 是**排他**的：平仓那根结束时已经空仓。
    未平仓成交从 ``entry_bar`` 一直占到最后一根（这正是 ``RunResult.position``
    在末根上的取值，两边必须一致，否则前视检测会自己误报）。
    """
    pos = np.zeros(max(0, int(n_bars)), dtype=np.int8)
    n = len(pos)
    if not n:
        return pos

    def clamp(b: int | None, default: int) -> int:
        if b is None:
            return default
        return max(0, min(n, b))

    for t in trades or []:
        size = t.get("size") or 0
        if not size:
            continue
        side = LONG if size > 0 else SHORT
        i = clamp(_bar_of(t, "entry_bar", "entry_time", times), 0)
        j = clamp(_bar_of(t, "exit_bar", "exit_time", times), n)
        if j > i:
            pos[i:j] = side
    for t in open_trades or []:
        size = t.get("size") or 0
        if not size:
            continue
        side = LONG if size > 0 else SHORT
        i = clamp(_bar_of(t, "entry_bar", "entry_time", times), 0)
        pos[i:] = side
    return pos


def recent_signature(res: pr.RunResult, n_bars: int,
                     tail: int = TAIL_BARS) -> list[list[int]]:
    """窗口末尾 ``tail`` 根内的成交指纹 ``[距末根, 持仓根数, 方向]``。

    只比末根仓位太粗：两条曲线完全可能在末根碰巧同向，但中间已经分叉。
    用「相对窗口末尾的偏移」而不是绝对下标，不同长度的窗口才能直接比。
    """
    lo = max(0, int(n_bars) - int(tail))
    sig: list[list[int]] = []
    # 未平仓成交也要算：末根还持着仓，正是纸面交易最关心的一致性问题
    for t in list(res.trades or []) + list(res.open_trades or []):
        size = t.get("size") or 0
        if not size:
            continue
        b = t.get("entry_bar")
        if not isinstance(b, int) or b < lo:
            continue
        x = t.get("exit_bar")
        hold = (x - b) if isinstance(x, int) and x >= b else None
        sig.append([int(n_bars) - 1 - b, -1 if hold is None else int(hold),
                    LONG if size > 0 else SHORT])
    sig.sort(key=lambda r: r[0])
    return sig


# --------------------------------------------------------------------------
# 单次运行
# --------------------------------------------------------------------------
def _run(pine_path: str, df: pd.DataFrame, interval: str, lib_dir: str | None,
         symbol: str | None, timeout: float) -> pr.RunResult:
    payload = mdata.candles_payload(df.reset_index(drop=True), interval)
    return pr.run_pine(pine_path, payload, timeout=timeout, lib_dir=lib_dir,
                       chart_tf=mdata.tf_token(interval), chart_symbol=symbol)


def causality_check(pine_path: str, df: pd.DataFrame, interval: str,
                    points: list[int], *, lib_dir: str | None = None,
                    symbol: str | None = None, timeout: float = 150.0,
                    min_warmup: int = 50, log=None) -> dict:
    """截断末尾重跑：第 i 根仓位能否被「只知道 0..i」复现。

    ``min_warmup`` 之内的点不抽样：指标还没预热完，差异会被误判成前视。
    """
    n = len(df)
    times = df["time"].to_numpy()
    pts = sorted({int(p) for p in points if min_warmup <= int(p) < n - 1})
    base = _run(pine_path, df, interval, lib_dir, symbol, timeout)
    out: dict = {"points": pts, "checked": 0, "violations": [], "skipped": [],
                 "base_kind": base.kind}
    if not base.ok:
        out["error"] = f"基线跑失败（{base.kind}）：{base.error[:160]}"
        return out
    pos_base = position_series(base.trades, base.open_trades, n, times)
    for i in pts:
        r = _run(pine_path, df.iloc[: i + 1], interval, lib_dir, symbol, timeout)
        if not r.ok:
            out["skipped"].append({"bar": i, "kind": r.kind, "error": r.error[:120]})
            continue
        out["checked"] += 1
        got, want = int(r.position), int(pos_base[i])
        if got != want:
            out["violations"].append({
                "bar": i, "time": mdata._fmt(int(times[i])),
                "base": want, "truncated": got,
            })
    out["violation_rate"] = (len(out["violations"]) / out["checked"]
                             if out["checked"] else None)
    return out


def window_check(pine_path: str, df: pd.DataFrame, interval: str,
                 windows: list[int], *, lib_dir: str | None = None,
                 symbol: str | None = None, timeout: float = 150.0,
                 tail: int = TAIL_BARS, log=None) -> dict:
    """固定末根、只改窗口长度：看指标预热长度是否改变末根决策。

    ``windows`` 里大于数据长度的值会被裁到全量（并记下来），免得给出假结论。
    """
    n = len(df)
    full = _run(pine_path, df, interval, lib_dir, symbol, timeout)
    out: dict = {"n_bars": n, "tail": tail, "rows": {}, "base_kind": full.kind,
                 "clipped": []}
    if not full.ok:
        out["error"] = f"全量跑失败（{full.kind}）：{full.error[:160]}"
        return out
    out["full_pos"] = int(full.position)
    out["full_sig"] = recent_signature(full, n, tail)
    for k in sorted({int(k) for k in windows}):
        kk = k
        if kk > n:
            out["clipped"].append(k)
            kk = n
        if kk < 30:
            out["rows"][str(k)] = {"ok": False, "kind": "window_too_short",
                                   "window": kk}
            continue
        r = _run(pine_path, df.iloc[-kk:], interval, lib_dir, symbol, timeout)
        if not r.ok:
            out["rows"][str(k)] = {"ok": False, "kind": r.kind, "window": kk,
                                   "error": r.error[:120]}
            continue
        pos = int(r.position)
        sig = recent_signature(r, kk, tail)
        out["rows"][str(k)] = {
            "ok": True, "kind": r.kind, "window": kk, "trades": len(r.trades),
            "pos": pos, "pos_match": pos == out["full_pos"],
            "sig_match": sig == out["full_sig"],
            "sig": sig,
        }
    rows = [v for v in out["rows"].values() if v.get("ok")]
    out["stable"] = bool(rows) and all(v["pos_match"] and v["sig_match"] for v in rows)
    out["drift"] = sorted(str(v["window"]) for v in rows
                          if not (v["pos_match"] and v["sig_match"]))
    return out


# --------------------------------------------------------------------------
# 批量
# --------------------------------------------------------------------------
def _load_runs(data_dir: str) -> dict:
    p = os.path.join(data_dir, "validation", "w2_runs.json")
    if not os.path.exists(p):
        raise FileNotFoundError(f"{p} 不存在，先跑 `validate w2`")
    with open(p, encoding="utf-8") as fh:
        return json.load(fh)


def _sample_points(n: int, k: int, min_warmup: int) -> list[int]:
    """在 ``[min_warmup, n-2]`` 上等距抽样 k 个点（含末尾那根之前的点）。"""
    lo, hi = max(min_warmup, 1), max(min_warmup, n - 2)
    if hi <= lo:
        return []
    k = max(1, min(k, hi - lo + 1))
    if k == 1:
        return [hi]
    return sorted({int(round(lo + (hi - lo) * i / (k - 1))) for i in range(k)})


# --------------------------------------------------------------------------
# 断点续跑：按策略落盘中间结果，重跑跳过已完成
# --------------------------------------------------------------------------
#: 逐策略断点文件（JSONL，一行一条）。与最终 stability.json 分开：
#: partial 每算完一条就追加并 flush，进程被杀也只丢「正在算的那几条」。
PARTIAL_NAME = "stability.partial.jsonl"


def params_fingerprint(data_dir: str, interval: str, bars: int, points: int,
                       windows: list[int] | None, tail: int, min_trades: int) -> str:
    """影响检测结果的输入指纹。任何一项变了，旧断点一律失效、整条重算。

    纳入指纹的：
    * 显式参数（interval/bars/points/windows/tail/min_trades）；
    * ``w2_runs.json`` 内容 hash（数据源换了要重算）；
    * 本模块与 ``pine_run.py`` 源码 hash（判定口径/执行器改了要重算）。

    故意**不**纳入：jobs、timeout、log —— 它们不改变判定结果，
    不该让一次超时重试把已完成的全废掉。
    """
    h = hashlib.sha256()
    def feed(x) -> None:
        h.update(repr(x).encode("utf-8")); h.update(b"\n")

    feed(("interval", interval))
    feed(("bars", int(bars)))
    feed(("points", int(points)))
    feed(("windows", sorted(int(w) for w in (windows or []))))
    feed(("tail", int(tail)))
    feed(("min_trades", int(min_trades)))

    runs_path = os.path.join(data_dir, "validation", "w2_runs.json")
    feed(("w2_runs", _file_sha256(runs_path)))
    # 判定口径与 Pine 执行器的源码都算进去
    for mod_path in (__file__, os.path.join(os.path.dirname(__file__), "pine_run.py")):
        feed((os.path.basename(mod_path), _file_sha256(mod_path)))
    return h.hexdigest()


def _file_sha256(path: str) -> str:
    h = hashlib.sha256()
    if not path or not os.path.exists(path):
        return "<missing>"
    try:
        with open(path, "rb") as fh:
            for chunk in iter(lambda: fh.read(1 << 20), b""):
                h.update(chunk)
    except OSError:
        return "<unreadable>"
    return h.hexdigest()


def load_partial(path: str, fingerprint: str) -> dict[str, dict]:
    """读断点文件，返回 ``{uuid: result}``；只认指纹一致且结构完整的行。

    坏行（截断/JSON 损坏）直接跳过，不让它污染整批；这也意味着
    被 kill 时正在追加的那半行会被安全忽略。
    """
    done: dict[str, dict] = {}
    if not os.path.exists(path):
        return done
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                rec = json.loads(line)
            except (ValueError, TypeError):
                continue
            if rec.get("fp") != fingerprint:
                continue
            uuid = rec.get("uuid")
            result = rec.get("result")
            if not uuid or not isinstance(result, dict):
                continue
            # 结构完整性：缺 lookahead/window.rows 视为没算完，重跑
            # （下游只从 window['rows'] 取结果，空 window 等于没结果）
            window = result.get("window")
            if not isinstance(result.get("lookahead"), dict) or \
               not isinstance(window, dict) or "rows" not in window:
                continue
            done[uuid] = result
    return done


def append_partial(path: str, uuid: str, fingerprint: str, result: dict) -> None:
    """追加一条断点并立即 flush + fsync，确保被杀时已完成的都落了盘。"""
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    rec = {"uuid": uuid, "fp": fingerprint, "result": result,
           "ts": time.strftime("%Y-%m-%dT%H:%M:%S")}
    with open(path, "a", encoding="utf-8") as fh:
        fh.write(json.dumps(rec, ensure_ascii=False) + "\n")
        fh.flush()
        os.fsync(fh.fileno())


def load_complete(path: str, fingerprint: str) -> dict | None:
    """若最终 stability.json 存在且指纹一致，整批复用（最省事的一种续跑）。"""
    if not os.path.exists(path):
        return None
    try:
        with open(path, encoding="utf-8") as fh:
            out = json.load(fh)
    except (ValueError, OSError):
        return None
    if (out.get("meta") or {}).get("fingerprint") != fingerprint:
        return None
    if not isinstance(out.get("results"), list) or not out["results"]:
        return None
    return out


def analyze(data_dir: str, interval: str = "4h", bars: int = 1500,
            points: int = 6, windows: list[int] | None = None,
            jobs: int = 4, timeout: float = 150.0, limit: int | None = None,
            min_trades: int = 5, tail: int = TAIL_BARS, log=print,
            resume: bool = False) -> dict:
    """对 W2 长窗口里真有成交的策略逐条做前视 + 窗口漂移检测。

    ``resume=True`` 时启用断点续跑：按策略 uuid 跳过已完成的（结果落在
    ``data/validation/stability.partial.jsonl``），只算没算完的；参数或源码
    变了指纹失配，旧断点自动作废。默认 ``False``，行为与旧版完全一致。
    """
    if not pr.node_available():
        raise RuntimeError("node/pinets 未就绪：先 `cd node && npm install`")
    runs = _load_runs(data_dir)
    if runs.get("interval") and runs["interval"] != interval:
        raise ValueError(f"w2_runs.json 是 {runs['interval']} 跑的，现在传的是 {interval}")

    keep = [r for r in runs["results"]
            if r.get("kind") == "ok" and (r.get("trades") or 0) >= min_trades]
    keep.sort(key=lambda r: -(r.get("trades") or 0))
    if limit:
        keep = keep[:limit]
    log(f"stability: {len(keep)} 条策略（>= {min_trades} 笔，窗口 {bars} 根，"
        f"抽样 {points} 点，窗口 {windows or []})")

    fp = params_fingerprint(data_dir, interval, bars, points, windows, tail,
                            min_trades) if resume else ""
    validation_dir = os.path.join(data_dir, "validation")
    partial_path = os.path.join(validation_dir, PARTIAL_NAME)
    full_path = os.path.join(validation_dir, "stability.json")

    # 先试最终产物：整批完成且指纹一致就直接用，连线程池都不用开
    if resume:
        complete = load_complete(full_path, fp)
        # 「指纹一致」只说明参数没变，不说明**这批 keep 都算过了** ——
        # 上一次带 --limit 跑一半也会写出指纹一致的 stability.json，
        # 直接复用就会把剩下的策略永远跳过（报告看起来完整，实际只测了 6 条）。
        have = {r.get("uuid") for r in (complete or {}).get("results", [])} \
            if complete else set()
        if complete is not None and {r["uuid"] for r in keep} <= have:
            log(f"  resume: stability.json 指纹一致且已覆盖 {len(keep)} 条，直接复用")
            complete["_path"] = full_path
            return complete
        if complete is not None:
            log(f"  resume: stability.json 只覆盖 {len(have & {r['uuid'] for r in keep})}"
                f"/{len(keep)} 条，继续补")
        done = load_partial(partial_path, fp)
        if done:
            log(f"  resume: 跳过 {len(done)} 条已完成断点")
    else:
        done = {}

    lib_dir = libmod.lib_root(data_dir)
    sym_candles: dict[str, pd.DataFrame] = {}

    def frame(sym: str) -> pd.DataFrame:
        if sym not in sym_candles:
            sym_candles[sym] = mdata.window_candles(
                mdata.load_candles(data_dir, sym, interval), bars)
        return sym_candles[sym]

    def work(row) -> dict:
        sym = row.get("data_symbol")
        df = frame(sym)
        path = os.path.join(data_dir, row["file"])
        if not os.path.exists(path):
            return {"uuid": row["uuid"], "name": row["name"], "file": row["file"],
                    "data_symbol": sym, "missing_file": True}
        n = len(df)
        pts = _sample_points(n, points, min_warmup=max(50, n // 20))
        t0 = time.time()
        ck = causality_check(path, df, interval, pts, lib_dir=lib_dir, symbol=sym,
                             timeout=timeout)
        wk = window_check(path, df, interval, windows or [], lib_dir=lib_dir,
                          symbol=sym, timeout=timeout, tail=tail)
        return {
            "uuid": row["uuid"], "name": row["name"], "file": row["file"],
            "data_symbol": sym, "symbol_kind": row.get("symbol_kind"),
            "bars": n, "trades": row.get("trades"),
            "lookahead": ck, "window": wk,
            "elapsed_ms": int((time.time() - t0) * 1000),
        }

    # resume：已完成的直接进 results，未完成的才提交计算
    results: list[dict] = [done[r["uuid"]] for r in keep if r["uuid"] in done]
    todo = [r for r in keep if r["uuid"] not in done]
    total = len(keep)
    if resume and done:
        log(f"  续跑：{len(done)} 条跳过，剩 {len(todo)} 条待算")

    import threading
    write_lock = threading.Lock()

    def persist(r: dict) -> None:
        """每算完一条就落盘；非 resume 模式不写，保持旧行为。"""
        if resume:
            with write_lock:
                append_partial(partial_path, r["uuid"], fp, r)

    t0 = time.time()
    if todo:
        with ThreadPoolExecutor(max_workers=max(1, jobs), thread_name_prefix="stab") as ex:
            futs = [ex.submit(work, r) for r in todo]
            for i, fut in enumerate(as_completed(futs), 1):
                r = fut.result()
                results.append(r)
                persist(r)  # 断点：立即 flush，被杀也保住已完成的
                la = r.get("lookahead") or {}
                wk = r.get("window") or {}
                log(f"  [{len(done) + i}/{total}] {(r.get('name') or '')[:34]:34s} "
                    f"lookahead {len(la.get('violations') or [])}/{la.get('checked') or 0}  "
                    f"window {'stable' if wk.get('stable') else 'drift ' + ','.join(wk.get('drift') or [])}  "
                    f"{r.get('elapsed_ms')}ms")
    log(f"  总耗时 {time.time() - t0:.0f}s")

    results.sort(key=lambda r: r["uuid"])
    meta = {"interval": interval, "bars": bars, "points": points,
            "windows": windows or [], "tail": tail,
            "min_trades": min_trades, "generated_at":
            time.strftime("%Y-%m-%dT%H:%M:%S")}
    if resume:
        meta["fingerprint"] = fp
        meta["resumed"] = len(done)
    out = {"meta": meta, "summary": summarise(results), "results": results}
    path = os.path.join(data_dir, "validation", "stability.json")
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(out, fh, ensure_ascii=False, indent=1)
    out["_path"] = path
    return out


def summarise(results: list[dict]) -> dict:
    """把逐策略结果压成报告头部要的几个数（None 表示「没测到」，不是 0）。"""
    s = {"scripts": len(results), "lookahead_checked": 0, "lookahead_bad": 0,
         "window_tested": 0, "window_stable": 0, "drift_at": {},
         "errors": 0, "missing_file": 0}
    for r in results:
        if r.get("missing_file"):
            s["missing_file"] += 1
            continue
        la, wk = r.get("lookahead") or {}, r.get("window") or {}
        if la.get("error") or wk.get("error"):
            s["errors"] += 1
        if la.get("checked"):
            s["lookahead_checked"] += 1
            if la.get("violations"):
                s["lookahead_bad"] += 1
        if wk.get("rows"):
            s["window_tested"] += 1
            if wk.get("stable"):
                s["window_stable"] += 1
            for k in wk.get("drift") or []:
                s["drift_at"][k] = s["drift_at"].get(k, 0) + 1
    return s


# --------------------------------------------------------------------------
# 报告
# --------------------------------------------------------------------------
def _pos_txt(p: int) -> str:
    return {LONG: "多", SHORT: "空"}.get(p, "空仓")


def render(out: dict) -> str:
    """纯 markdown。**不许**让好看的表格代替结论：每个数字都要能追到 json 里。"""
    m, s = out.get("meta", {}), out.get("summary", {})
    L: list[str] = []
    L.append("# 前视 / 窗口稳定性检测\n")
    L.append(f"- 窗口：{m.get('bars')} 根 {m.get('interval')}，"
             f"对比窗口长度 {m.get('windows')}，最近 {m.get('tail')} 根比成交指纹")
    L.append(f"- 前视抽样：每条 {m.get('points')} 个截断点"
             f"（跳过前 1/20 预热段）")
    L.append(f"- 生成时间：{m.get('generated_at')}\n")

    L.append("## 一句话结论\n")
    lc, lb = s.get("lookahead_checked", 0), s.get("lookahead_bad", 0)
    wt, ws = s.get("window_tested", 0), s.get("window_stable", 0)
    L.append(f"- 前视：**{lb}/{lc}** 条策略在截断重跑后末根仓位变了 "
             f"→ 这些策略的仓位依赖未来数据，回测收益不可信。")
    if wt:
        L.append(f"- 窗口漂移：**{wt - ws}/{wt}** 条策略换了窗口长度后末根仓位或"
                 f"最近成交变了 → 这些策略的纸面交易会和回测分叉。")
    else:
        L.append("- 窗口漂移：未测（``--windows`` 为空）。")
    if s.get("drift_at"):
        L.append("  按窗口长度看："
                 + "，".join(f"{k} 根 → {v} 条" for k, v in sorted(
                     s["drift_at"].items(), key=lambda kv: int(kv[0]))))
    L.append("")

    L.append("## 逐策略\n")
    L.append("| 策略 | 标的 | 成交 | 前视违规 | 窗口 | 漂移窗口 |")
    L.append("|---|---|---|---|---|---|")
    for r in out.get("results", []):
        if r.get("missing_file"):
            L.append(f"| {r['name'][:40]} | — | — | 缺文件 | — | — |")
            continue
        la, wk = r.get("lookahead") or {}, r.get("window") or {}
        if la.get("error"):
            la_txt = f"跑不动（{la.get('base_kind')}）"
        elif la.get("checked"):
            la_txt = f"{len(la['violations'])}/{la['checked']}"
        else:
            la_txt = "未测"
        if wk.get("error"):
            wk_txt = f"跑不动（{wk.get('base_kind')}）"
        elif wk.get("rows"):
            wk_txt = "稳定" if wk.get("stable") else "漂移"
        else:
            wk_txt = "未测"
        drift = ",".join(wk.get("drift") or []) or "—"
        L.append(f"| {r['name'][:40]} | {r.get('data_symbol')} | {r.get('trades')} | "
                 f"{la_txt} | {wk_txt} | {drift} |")
    L.append("")

    bad = [r for r in out.get("results", []) if (r.get("lookahead") or {}).get("violations")]
    if bad:
        L.append("## 前视违规证据\n")
        for r in bad[:20]:
            L.append(f"### {r['name'][:60]}  （{r.get('data_symbol')}）")
            for v in r["lookahead"]["violations"][:8]:
                L.append(f"- 第 {v['bar']} 根 {v['time']}：全量跑 {_pos_txt(v['base'])}，"
                         f"截断到该根重跑 {_pos_txt(v['truncated'])}")
            if len(r["lookahead"]["violations"]) > 8:
                L.append(f"- …共 {len(r['lookahead']['violations'])} 处")
            L.append("")

    drifters = [r for r in out.get("results", [])
                if (r.get("window") or {}).get("rows")
                and not (r.get("window") or {}).get("stable")]
    if drifters:
        L.append("## 窗口漂移证据\n")
        L.append("同一根末 bar，只改喂进去的历史长度：\n")
        for r in drifters[:20]:
            wk = r["window"]
            L.append(f"### {r['name'][:60]}  （{r.get('data_symbol')}）")
            L.append(f"全量 {wk['n_bars']} 根末根：{_pos_txt(wk.get('full_pos', 0))}，"
                     f"最近 {wk['tail']} 根 {len(wk.get('full_sig') or [])} 笔")
            L.append("")
            L.append("| 窗口 | 末根仓位 | 同向 | 最近成交一致 |")
            L.append("|---|---|---|---|")
            for k, v in wk["rows"].items():
                if not v.get("ok"):
                    L.append(f"| {k} | — | — | 跑不动（{v.get('kind')}） |")
                else:
                    L.append(f"| {v['window']} | {_pos_txt(v['pos'])} | "
                             f"{'✓' if v['pos_match'] else '✗'} | "
                             f"{'✓' if v['sig_match'] else '✗'} |")
            L.append("")
    return "\n".join(L)


def write_report(data_dir: str, out: dict) -> str:
    p = os.path.join(data_dir, "validation", "stability_report.md")
    with open(p, "w", encoding="utf-8") as fh:
        fh.write(render(out))
    return p
