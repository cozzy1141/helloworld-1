"""G1：把 G0 放行的策略真跑一遍，统计 PineTS 在真实语料上的通过率。

这一步是整个验证路线的**生死门**：如果一批抓来的脚本只有 20% 能跑通，
那"用 PineTS 直接复现"就不成立，应该退到「TradingView 上跑 + webhook 纸上撮合」。

输出
----
``data/validation/g1.json``          逐条结果（含成交单，供后续成本层复用）
``data/validation/g1_report.md``     人看的报告
"""

from __future__ import annotations

import json
import os
import time
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed

from . import data as mdata
from . import fingerprint as fpmod
from . import g0 as g0mod
from . import libs as libmod
from . import pine_run as pr


def _decl_fields(uuid: str, decl: dict, data_dir: str, interval: str) -> tuple[str, str]:
    """脚本声明的标的 + 本地可复现性（same/proxy/missing）。"""
    from . import instruments as ins

    sym, exch = decl.get(uuid, (None, None))
    return (sym or ""), ins.plan(sym, exch, data_dir, interval)["kind"]


def _classify(res: pr.RunResult) -> str:
    if res.kind in ("version_skip", "timeout", "pine_error"):
        return res.kind
    if res.kind == "zero_trades":
        return "zero_trades"
    return "ok"


def census(
    data_dir: str = "data",
    symbol: str = "BTCUSDT",
    interval: str = "4h",
    bars: int = 3000,
    jobs: int = 6,
    limit: int | None = None,
    min_version: int = 5,
    timeout: float = 45.0,
    min_trades: int = 1,
    max_loops: int = 10_000_000,
    retry_short: bool = True,
    ltf_interval: str | None = None,
    use_cache: bool = True,
    log=print,
) -> dict:
    from .store_bridge import open_scripts_db

    conn = open_scripts_db(data_dir)
    g0rows = g0mod.prescreen(conn, min_version=min_version)
    keep = [r for r in g0rows if r.keep]
    if limit:
        keep = keep[:limit]
    log(f"G0: 共 {len(g0rows)} 条源码，放行 {len(keep)} 条进 G1")
    log(f"G0 分布: {g0mod.summarize(g0rows)}")

    df = mdata.load_candles(data_dir, symbol, interval)
    if len(df) > bars:
        df = df.iloc[-bars:].reset_index(drop=True)
    candles = mdata.candles_payload(df, interval)
    log(f"数据: {symbol} {interval} {len(candles)} 根 "
        f"({mdata._fmt(int(df['time'].iloc[0]))} ~ {mdata._fmt(int(df['time'].iloc[-1]))})")

    # 社区库（import user/name/version）先备好，否则这类脚本一律 needs_lib
    paths = [os.path.join(data_dir, r.file_path) for r in keep]
    need = libmod.collect_imports(paths)
    lib_status: dict[str, str] = {}
    if need:
        log(f"社区库: 引用 {len(need)} 个，开始解析…")
        lib_status = libmod.ensure_libs(data_dir, sorted(need))
        log("  " + libmod.lib_report(lib_status))
    lib_dir = libmod.lib_root(data_dir)

    # 作者发布标的：零成交很可能只是「这条策略不是给这个标的写的」
    conn2 = open_scripts_db(data_dir)
    decl = {r_[0]: (r_[1], r_[2]) for r_ in conn2.execute(
        "SELECT uuid, symbol, exchange FROM scripts")}

    short_df = df.iloc[-max(200, len(candles) // 3):].reset_index(drop=True)
    short = mdata.candles_payload(short_df, interval)
    # 更低周期数据（`request.security(sym, "5", x)`）：文件不存在 → 空 dict → 显式 needs_ltf
    ltf: dict[str, list[dict]] = {}
    if ltf_interval:
        ltf = mdata.ltf_payload(data_dir, symbol, ltf_interval, df)
        if ltf:
            log(f"低周期数据: {symbol} {ltf_interval} "
                f"{sum(len(v) for v in ltf.values())} 根（喂给 request.security）")
        else:
            log(f"低周期数据: 缺 {symbol}-{ltf_interval}.parquet，该类脚本会报 needs_ltf")

    # ---- 指纹缓存：只复用「输入完全没变」的结果（见 validate/fingerprint.py） ----
    # 每个策略一条指纹：源码内容 + 数据窗口 + 图表格口/标的 + census 参数 +
    # 该策略引用的社区库内容 + 执行器版本。jobs 不进指纹（只影响并行度）。
    window_sig = (symbol, interval, int(df["time"].iloc[0]),
                  int(df["time"].iloc[-1]), len(candles))
    ltf_sig = tuple(sorted(
        (tf, len(rows), int(rows[0]["openTime"]) if rows else 0,
         int(rows[-1]["closeTime"]) if rows else 0) for tf, rows in ltf.items()))
    cache_params = {
        "timeout": float(timeout), "min_version": int(min_version),
        "max_loops": int(max_loops), "retry_short": bool(retry_short),
        "ltf_interval": ltf_interval or "", "ltf": ltf_sig,
        "min_trades": int(min_trades),
    }
    libs_of = fpmod.libs_by_script(paths, need)
    prev = (fpmod.load_results(os.path.join(data_dir, "validation", "g1.json"))
            if use_cache else {})

    cached: list[dict] = []
    todo: list[g0mod.G0Row] = []
    fp_by_uuid: dict[str, str] = {}
    for row in keep:
        path = os.path.join(data_dir, row.file_path)
        fp_by_uuid[row.uuid] = fpmod.g1_fingerprint(
            data_dir, path=path, window=window_sig,
            chart_tf=mdata.tf_token(interval), chart_symbol=symbol,
            libs=libs_of.get(path, ()), params=cache_params)
        rec = prev.get(row.uuid)
        # 源码文件已不存在 → 不复用（work() 会记 pine_error「源码文件缺失」）
        if (rec is not None and rec.get("fp") == fp_by_uuid[row.uuid]
                and fpmod.cacheable(rec, "g1") and os.path.exists(path)):
            rec = dict(rec)
            # 声明标的/可复现性来自数据库，不属于「运行结果」，每次都按当前值重算
            rec["decl_symbol"], rec["symbol_kind"] = _decl_fields(
                row.uuid, decl, data_dir, interval)
            cached.append(rec)
        else:
            todo.append(row)
    hits = len(cached)
    if not use_cache:
        log("G1: --no-cache，全量重跑（不复用任何已有结果）")
    elif prev:
        log(f"G1 缓存: 命中 {hits} 条，待重跑 {len(todo)} 条"
            f"（指纹 v{fpmod.FINGERPRINT_VERSION}）")

    def work(row: g0mod.G0Row):
        path = os.path.join(data_dir, row.file_path)
        if not os.path.exists(path):
            return row, pr.RunResult(script=path, kind="pine_error", error="源码文件缺失"), False
        res = pr.run_pine(path, candles, timeout=timeout, min_version=min_version,
                          max_loops=max_loops, lib_dir=lib_dir,
                          chart_tf=mdata.tf_token(interval), chart_symbol=symbol,
                          ltf=ltf)
        # 超时/循环爆掉经常是"窗口里有病态数据"而不是脚本本身重，换个短窗口再试一次
        retried = False
        if retry_short and res.kind in ("timeout", "pine_error") and \
                pr.classify_error(res.error, res.kind) in ("timeout", "too_heavy"):
            short_ltf = (mdata.ltf_payload(data_dir, symbol, ltf_interval, short_df)
                         if ltf_interval else ltf)
            res2 = pr.run_pine(path, short, timeout=timeout, min_version=min_version,
                               max_loops=max_loops, lib_dir=lib_dir,
                               chart_tf=mdata.tf_token(interval), chart_symbol=symbol,
                               ltf=short_ltf)
            if res2.kind in ("ok", "zero_trades"):
                res2.shims = res.shims
                res2.error = f"（长窗口 {res.kind}，短窗口通过）"
                res, retried = res2, True
        return row, res, retried

    results: list[dict] = []
    done = 0
    t0 = time.time()
    with ThreadPoolExecutor(max_workers=max(1, jobs), thread_name_prefix="g1") as ex:
        futs = [ex.submit(work, r) for r in todo]
        for fut in as_completed(futs):
            row, res, retried = fut.result()
            done += 1
            kind = _classify(res)
            if kind == "ok" and res.trade_count < min_trades:
                kind = "too_few_trades"
            err_kind = "" if kind in ("ok", "zero_trades") else pr.classify_error(res.error, res.kind)
            decl_symbol, symbol_kind = _decl_fields(row.uuid, decl, data_dir, interval)
            results.append({
                "fp": fp_by_uuid[row.uuid],
                "part": row.part, "uuid": row.uuid, "name": row.name,
                "pine_version": row.pine_version, "inputs": row.inputs,
                "htf": row.htf_calls, "orders": row.order_calls,
                "file": row.file_path,
                "kind": kind,
                "trades": res.trade_count,
                "elapsed_ms": res.elapsed_ms,
                "error": res.error[:300], "error_kind": res.error_kind,
                "err_bucket": err_kind, "retried_short": retried,
                "shims": res.shims,
                "pine": res.pine,
                "trade_list": res.trades,
                "decl_symbol": decl_symbol,
                "symbol_kind": symbol_kind,
            })
            if done % 10 == 0 or done == len(todo):
                ok = sum(1 for r in results if r["kind"] == "ok")
                log(f"  [{done}/{len(todo)}] ok={ok} "
                    f"({ok / done:.0%}) 最近: {row.name[:36]} → {kind} "
                    f"trades={res.trade_count} {res.elapsed_ms}ms")

    results.extend(cached)
    elapsed = time.time() - t0
    by_kind = Counter(r["kind"] for r in results)
    out = {
        "meta": {
            "symbol": symbol, "interval": interval, "bars": len(candles),
            "range": [mdata._fmt(int(df["time"].iloc[0])), mdata._fmt(int(df["time"].iloc[-1]))],
            "jobs": jobs, "limit": limit, "timeout": timeout,
            "elapsed_s": round(elapsed, 1),
            "cache": {"enabled": bool(use_cache), "hits": hits,
                      "missed": len(todo),
                      "fingerprint_version": fpmod.FINGERPRINT_VERSION},
            "g0": g0mod.summarize(g0rows),
            "tested": len(results),
            "libs": lib_status,
        },
        "by_kind": dict(by_kind),
        "results": sorted(results, key=lambda r: (r["kind"] != "ok", -r["trades"])),
    }
    outdir = os.path.join(data_dir, "validation")
    os.makedirs(outdir, exist_ok=True)
    with open(os.path.join(outdir, "g1.json"), "w", encoding="utf-8") as fh:
        json.dump(out, fh, ensure_ascii=False)
    report_path = os.path.join(outdir, "g1_report.md")
    with open(report_path, "w", encoding="utf-8") as fh:
        fh.write(render_report(out))
    log(f"G1 完成：{elapsed:.1f}s（缓存命中 {hits} 条 / 重跑 {len(todo)} 条），"
        f"报告 → {report_path}")
    return out


# --------------------------------------------------------------------------
def _err_bucket(msg: str) -> str:
    m = (msg or "").strip()
    if not m:
        return "(无信息)"
    for pat in ("is not defined", "not a function", "Invalid value of the",
                "Cannot read", "Cannot convert", "maximum loop", "Undeclared",
                "PineRuntimeError", "unsupported", "Unsupported"):
        if pat in m:
            head = m.split(pat)[0][-60:]
            return f"{head}{pat}".strip()[:90]
    return m[:90]


def render_report(out: dict) -> str:
    meta, rows = out["meta"], out["results"]
    tested = meta["tested"] or 1
    ok = sum(1 for r in rows if r["kind"] == "ok")
    lines: list[str] = []
    A = lines.append

    A("# G1 报告：PineTS 在本语料上的实跑通过率\n")
    A(f"- 数据：**{meta['symbol']} {meta['interval']}**，{meta['bars']} 根 "
      f"（{meta['range'][0]} ~ {meta['range'][1]}）")
    A(f"- 规模：G0 放行 **{tested}** 条，并发 {meta['jobs']}，单条超时 {meta['timeout']:.0f}s，"
      f"总耗时 **{meta['elapsed_s']}s**")
    ok_full = sum(1 for r in rows if r["kind"] == "ok" and not r.get("retried_short"))
    ok_short = ok - ok_full
    A(f"- **通过率：{ok}/{tested} = {ok / tested:.0%}**（有成交单且无运行错误）")
    if ok_short:
        # 口径必须披露：短窗口重试通过的那几条，实际上没用满整条历史
        A(f"  - 其中 **长窗口 {ok_full} 条**、**短窗口重试后才通过 {ok_short} 条**"
          f"（下表带 † ；两者混在一个通过率里会高估覆盖能力）")
    libs_meta = meta.get("libs") or {}
    if libs_meta:
        usable = sum(1 for v in libs_meta.values() if v in ("ok", "builtin") or v.startswith("fallback"))
        A(f"- 社区库：引用 {len(libs_meta)} 个，可用 {usable} 个（"
          + "、".join(f"`{k}`={v}" for k, v in list(libs_meta.items())[:6])
          + ("…" if len(libs_meta) > 6 else "") + "）")
    A("")

    A("## G0 预筛分布\n")
    A("| 结论 | 条数 |\n|:--|--:|")
    for k, v in sorted(meta["g0"].items(), key=lambda kv: -kv[1]):
        A(f"| `{k}` | {v} |")

    A("\n## G1 结果分布\n")
    A("| 结论 | 条数 | 占比 |\n|:--|--:|--:|")
    for k, v in sorted(out["by_kind"].items(), key=lambda kv: -kv[1]):
        A(f"| `{k}` | {v} | {v / tested:.0%} |")

    zero = [r for r in rows if r["kind"] == "zero_trades"]
    if zero and any("symbol_kind" in r for r in zero):
        z_same = sum(1 for r in zero if r.get("symbol_kind") == "same")
        z_proxy = sum(1 for r in zero if r.get("symbol_kind") == "proxy")
        z_miss = sum(1 for r in zero if r.get("symbol_kind") == "missing")
        A(f"\n> 零成交 {len(zero)} 条里：同标的 {z_same} 条、代理标的 {z_proxy} 条、"
          f"**标的根本没有 {z_miss} 条**（脚本是给 AAPL/NIFTY/NQ1! 之类写的，"
          "在这份数据上不交易是预期内的，不能算成「策略没信号」）。")

    ver = Counter(r["pine_version"] for r in rows)
    A("\n## 按 Pine 版本\n")
    A("| 版本 | 条数 | 能跑 | 通过率 |\n|:--|--:|--:|--:|")
    for v in sorted(ver):
        sub = [r for r in rows if r["pine_version"] == v]
        o = sum(1 for r in sub if r["kind"] == "ok")
        A(f"| v{v} | {len(sub)} | {o} | {o / len(sub):.0%} |")

    errs = Counter(_err_bucket(r["error"]) for r in rows if r["kind"] == "pine_error")
    if errs:
        A("\n## 报错 TOP（PineTS 的缺口清单）\n")
        A("| 错误 | 次数 |\n|:--|--:|")
        for e, c in errs.most_common(12):
            safe = e.replace("|", "\\|")
            A(f"| `{safe}` | {c} |")

    buckets = Counter(r["err_bucket"] for r in rows if r.get("err_bucket"))
    if buckets:
        A("\n## 失败原因分桶（PineTS 的缺口清单）\n")
        A("| 桶 | 条数 | 含义 |\n|:--|--:|:--|")
        meaning = {
            "needs_lib": "用了社区库 import（TradingView 库不在 GitHub，需手工挂 resolver）",
            "transpile": "Pine→JS 转译失败（语法覆盖缺口）",
            "session": "session 字符串解析缺口",
            "htf": "request.security / timeframe 参数缺口",
            "too_heavy": "循环预算耗尽（脚本本身病态或窗口有极端数据）",
            "timeout": "超时（含短窗口重试仍失败）",
            "undefined_ref": "引用了未实现的变量/函数",
            "unsupported_method": "调用了不存在的内置方法",
            "other": "其它",
        }
        for k, v in buckets.most_common():
            A(f"| `{k}` | {v} | {meaning.get(k, '')} |")

    trade_rows = [r for r in rows if r["kind"] == "ok"]
    A(f"\n## 跑通且有交易（{len(trade_rows)} 条，按成交数降序）\n")
    A("| 成交 | 耗时 | 版本 | 策略自带净利 | 买持对比 | 名称 |\n|--:|--:|:--:|--:|--:|:--|")
    for r in sorted(trade_rows, key=lambda r: -r["trades"])[:40]:
        p = r["pine"] or {}
        net = p.get("netprofit")
        bh = p.get("buy_and_hold_pnl")
        A(f"| {r['trades']}† | {r['elapsed_ms'] / 1000:.1f}s | v{r['pine_version']} | " if r.get("retried_short") else
          f"| {r['trades']} | {r['elapsed_ms'] / 1000:.1f}s | v{r['pine_version']} | "
          f"{'' if net is None else f'{net:,.0f}'} | "
          f"{'' if bh is None else f'{bh:,.0f}'} | {r['name'][:44]} |")

    zero = [r for r in rows if r["kind"] == "zero_trades"]
    if zero:
        A(f"\n## 跑通但 0 成交（{len(zero)} 条，多半是条件在窗口内没触发/参数不适配）\n")
        for r in zero[:20]:
            A(f"- {r['name'][:60]}")

    shim = [r for r in rows if r["shims"]]
    if shim:
        A(f"\n## 被 shim 过的策略（{len(shim)} 条，报告里留痕）\n")
        for r in shim[:10]:
            A(f"- {r['name'][:50]} ← {', '.join(r['shims'])}")

    A("\n> † = 长窗口（整条历史）超时/循环爆掉，换 1/3 短窗口重试才通过，"
      "只能算「部分覆盖」。")
    A("\n> 判据：通过率 ≥60% 才值得继续投入成本层/统计门；否则退「TV webhook 零移植」路线。")
    return "\n".join(lines) + "\n"
