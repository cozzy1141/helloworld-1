"""验证流水线 CLI：`python -m validate <子命令>`。

    validate download --symbol BTCUSDT --interval 4h
    validate g0
    validate g1 --bars 1500 --jobs 8
    validate w2 --bars 5000 --jobs 6 --n-sims 1000
    validate report
    validate paper --strategy <uuid> --days 1

设计原则：每个子命令只做一件事，产物全部落在 ``data/validation/``，
任何一步都可以单独重跑而不用重复前面的昂贵计算。
"""

from __future__ import annotations

import argparse
import json
import os
import sys


def cmd_download(args) -> int:
    from . import data as mdata

    syms = [s.strip().upper() for s in args.symbol.split(",")]
    ivs = [s.strip() for s in args.interval.split(",")]
    for sym in syms:
        for iv in ivs:
            print(f"[download] {sym} {iv}")
            mdata.download(args.data_dir, sym, iv, start=args.start,
                           with_tail=not args.no_tail, verbose=True)
    return 0


def cmd_g0(args) -> int:
    from . import g0 as g0mod
    from .store_bridge import open_scripts_db

    conn = open_scripts_db(args.data_dir)
    rows = g0mod.prescreen(conn, min_version=args.min_version)
    summ = g0mod.summarize(rows)
    print(json.dumps(summ, indent=1, ensure_ascii=False))
    keep = [r for r in rows if r.keep][: args.limit or 20]
    print(f"\n放行样例（前 {len(keep)} 条）：")
    for r in keep:
        print(f"  v{r.pine_version} orders={r.order_calls:<2} inputs={r.inputs:<3} "
              f"htf={r.htf_calls:<2} {r.name[:52]:<52} {'; '.join(r.reasons)}")
    return 0


def cmd_g1(args) -> int:
    from . import g1

    out = g1.census(args.data_dir, symbol=args.symbol, interval=args.interval,
                    ltf_interval=args.ltf,
                    bars=args.bars, jobs=args.jobs, limit=args.limit,
                    timeout=args.timeout, min_version=args.min_version,
                    use_cache=not args.no_cache)
    print(json.dumps(out["by_kind"], indent=1, ensure_ascii=False))
    print(f"报告：{os.path.join(args.data_dir, 'validation', 'g1_report.md')}")
    return 0


def cmd_w2(args) -> int:
    from . import report as rp
    from . import w2 as w2mod

    runs = args.data_dir and os.path.join(args.data_dir, "validation", "w2_runs.json")
    if not (args.reuse and runs and os.path.exists(runs)):
        w2mod.rerun_long(args.data_dir, args.symbol, args.interval, bars=args.bars,
                         jobs=args.jobs, timeout=args.timeout,
                         use_cache=not args.no_cache)
    out = w2mod.analyze(args.data_dir, args.symbol, args.interval,
                        capital=args.capital, n_sims=args.n_sims)
    text = rp.render_w2(out)
    path = os.path.join(args.data_dir, "validation", "w2_report.md")
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(text)
    print(text[:4000])
    print(f"\n完整报告：{path}")
    return 0


def cmd_stability(args) -> int:
    from . import stability as stab

    out = stab.analyze(args.data_dir, interval=args.interval, bars=args.bars,
                       points=args.points,
                       windows=[int(x) for x in str(args.windows).split(",") if x.strip()],
                       jobs=args.jobs, timeout=args.timeout, limit=args.limit,
                       min_trades=args.min_trades, tail=args.tail,
                       resume=getattr(args, "resume", False))
    path = stab.write_report(args.data_dir, out)
    print(stab.render(out)[:4000])
    print(f"\njson：{out.get('_path')}\n报告：{path}")
    return 0


def cmd_report(args) -> int:
    from . import report as rp

    path = os.path.join(args.data_dir, "validation", "w2.json")
    with open(path, encoding="utf-8") as fh:
        out = json.load(fh)
    text = rp.render_w2(out)
    dest = os.path.join(args.data_dir, "validation", "w2_report.md")
    with open(dest, "w", encoding="utf-8") as fh:
        fh.write(text)
    print(f"重渲染 → {dest}")
    return 0


def cmd_paper(args) -> int:
    from . import paper as papermod

    return papermod.main(args)


def cmd_libs(args) -> int:
    from . import libs as libmod

    paths = args.pine or []
    if not paths:
        root = os.path.join(args.data_dir, "scripts")
        for dirpath, _dirs, files in os.walk(root):
            paths += [os.path.join(dirpath, f) for f in files if f.endswith(".pine")]
    need = libmod.collect_imports(paths)
    print(f"源码 {len(paths)} 个，引用社区库 {len(need)} 个")
    status = libmod.ensure_libs(args.data_dir, sorted(need), rate=args.rate)
    print(libmod.lib_report(status))
    for k, v in sorted(status.items()):
        print(f"  {k:<50} {v}")
    return 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="python -m validate",
                                description="TradingView 策略验证流水线（G0→G1→成本→统计门→纸上交易）")
    p.add_argument("--data-dir", default="data")
    sub = p.add_subparsers(dest="cmd", required=True)

    d = sub.add_parser("download", help="下载并缓存交易所历史 K 线")
    d.add_argument("--symbol", default="BTCUSDT,ETHUSDT")
    d.add_argument("--interval", default="4h")
    d.add_argument("--start", default="2017-08-01")
    d.add_argument("--no-tail", action="store_true", help="不补当月 REST 尾巴")
    d.set_defaults(func=cmd_download)

    g0 = sub.add_parser("g0", help="元数据预筛（零成本）")
    g0.add_argument("--min-version", type=int, default=5)
    g0.add_argument("--limit", type=int, default=20)
    g0.set_defaults(func=cmd_g0)

    g1 = sub.add_parser("g1", help="PineTS 批量实跑，出通过率")
    g1.add_argument("--symbol", default="BTCUSDT")
    g1.add_argument("--interval", default="4h")
    g1.add_argument("--bars", type=int, default=1500)
    g1.add_argument("--jobs", type=int, default=8)
    g1.add_argument("--timeout", type=float, default=45.0)
    g1.add_argument("--limit", type=int, default=None)
    g1.add_argument("--min-version", type=int, default=5)
    g1.add_argument("--ltf", default=None,
                    help="更低周期数据（如 5m），喂给 request.security 的低周期请求")
    g1.add_argument("--no-cache", action="store_true",
                    help="禁用指纹缓存，强制全量重跑（默认按指纹复用 g1.json 里的结果）")
    g1.set_defaults(func=cmd_g1)

    w2 = sub.add_parser("w2", help="长窗口重跑 + 成本重放 + 统计门")
    w2.add_argument("--symbol", default="BTCUSDT")
    w2.add_argument("--interval", default="4h")
    w2.add_argument("--bars", type=int, default=5000)
    w2.add_argument("--jobs", type=int, default=6)
    w2.add_argument("--timeout", type=float, default=150.0)
    w2.add_argument("--capital", type=float, default=10_000.0)
    w2.add_argument("--n-sims", type=int, default=1000)
    w2.add_argument("--reuse", action="store_true", help="复用已有 w2_runs.json，不重跑")
    w2.add_argument("--no-cache", action="store_true",
                    help="禁用指纹缓存，强制全量重跑（默认按指纹复用 w2_runs.json 里的结果）")
    w2.set_defaults(func=cmd_w2)

    sb = sub.add_parser("stability", help="前视检测 + 窗口漂移（纸面/回测一致性）")
    sb.add_argument("--symbol", default="BTCUSDT")
    sb.add_argument("--interval", default="4h")
    sb.add_argument("--bars", type=int, default=1500)
    sb.add_argument("--points", type=int, default=6, help="每条策略的截断抽样点数")
    sb.add_argument("--windows", default="100,300,1000",
                    help="要对比的窗口长度，逗号分隔；300 是 paper.live 的默认值")
    sb.add_argument("--tail", type=int, default=60, help="比成交指纹时回看的 bar 数")
    sb.add_argument("--min-trades", type=int, default=5)
    sb.add_argument("--jobs", type=int, default=4)
    sb.add_argument("--timeout", type=float, default=150.0)
    sb.add_argument("--limit", type=int, default=None)
    sb.add_argument("--resume", action="store_true",
                    help="断点续跑：跳过已完成的策略，只算没算完的（结果按 uuid 落盘）")
    sb.set_defaults(func=cmd_stability)

    r = sub.add_parser("report", help="用已有 w2.json 重渲染报告")
    r.set_defaults(func=cmd_report)

    pa = sub.add_parser("paper", help="纸上交易桥（撮合自检 / OKX 公开行情 / freqtrade 导出）")
    pa.add_argument("--strategy", default="", help="uuid / part 前缀 / 名称片段")
    pa.add_argument("--interval", default=None)
    pa.add_argument("--capital", type=float, default=10_000.0)
    pa.add_argument("--all", action="store_true", help="对全部跑通策略做撮合自检")
    pa.add_argument("--export-freqtrade", action="store_true", help="导出信号 parquet + 策略 + dry_run 配置")
    pa.add_argument("--pair", default="BTC/USDT:USDT")
    pa.add_argument("--live", action="store_true", help="用 OKX 公开行情做在场模拟成交")
    pa.add_argument("--okx-symbol", default="BTC-USDT")
    pa.add_argument("--okx-interval", default="5m")
    pa.add_argument("--okx-bars", type=int, default=300)
    pa.add_argument("--iterations", type=int, default=1)
    pa.add_argument("--sleep", type=float, default=30.0)
    pa.set_defaults(func=cmd_paper)

    lb = sub.add_parser("libs", help="解析 Pine 社区库 import")
    lb.add_argument("--pine", nargs="*")
    lb.add_argument("--rate", type=float, default=2.0)
    lb.set_defaults(func=cmd_libs)

    # --data-dir 原来只能写在子命令前面（`validate g0 --data-dir x` 会报
    # "unrecognized arguments"）。给每个子命令也挂一份，默认 SUPPRESS 保证
    # 不覆盖写在前面那份；两处都能写，后者优先。
    for sp in sub.choices.values():
        sp.add_argument("--data-dir", default=argparse.SUPPRESS,
                        help="数据根目录（默认 data；写在子命令前后都可以）")
    return p


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
