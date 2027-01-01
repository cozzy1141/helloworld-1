"""命令行：``python -m stratsrc <crawl|list|stats|export>``。

示例
----
    python -m stratsrc crawl -s prorealcode --limit 50          # 前 50 条，含源码落盘
    python -m stratsrc crawl -s mql5 --pages 1 --limit 20       # 只翻第一页并下载源文件
    python -m stratsrc crawl -s github                          # freqtrade + jesse 全量
    python -m stratsrc stats
    python -m stratsrc export --out data/strat_sources.jsonl --only-source
"""

from __future__ import annotations

import argparse
import json
import logging
import sys

from tvscrape.net import PoliteClient

from . import __version__
from .context import CrawlContext
from .sources import BLURB, REGISTRY, get
from .store import Store

log = logging.getLogger("stratsrc.cli")

DEFAULT_DATA = "data"
DEFAULT_DB = "data/stratsrc.db"


def _add_common(p: argparse.ArgumentParser) -> None:
    p.add_argument("--data", default=DEFAULT_DATA, help="数据根目录（源码/blob 落这里）")
    p.add_argument("--db", default=None, help=f"SQLite 路径（默认 {DEFAULT_DB}）")
    # 默认不写死：取来源模块的 SUGGESTED_RATE（MQL5 对突发极敏感，见其模块注释）
    p.add_argument("--rate", type=float, default=None, help="同 host 每秒请求上限（默认取来源建议值）")
    p.add_argument("--jitter", type=float, default=0.3)
    p.add_argument("--concurrency", type=int, default=2)
    p.add_argument("--timeout", type=float, default=30.0)
    p.add_argument("--retries", type=int, default=3)
    p.add_argument("--user-agent", default=None)
    p.add_argument("--proxy", default=None)
    p.add_argument("-v", "--verbose", action="store_true")


def _client(args, module=None) -> PoliteClient:
    rate = args.rate if args.rate is not None else getattr(module, "SUGGESTED_RATE", 1.0)
    kwargs = dict(
        rate=rate,
        jitter=args.jitter,
        concurrency=args.concurrency,
        timeout=args.timeout,
        retries=args.retries,
        proxy=args.proxy,
    )
    if args.user_agent:
        kwargs["user_agent"] = args.user_agent
    return PoliteClient(**kwargs)


def _store(args) -> Store:
    return Store(args.db or f"{args.data}/stratsrc.db")


# --------------------------------------------------------------------------
def cmd_crawl(args) -> int:
    names = sorted(REGISTRY) if args.source == "all" else [args.source]
    with _store(args) as store:
        totals = {"seen": 0, "new": 0, "with_source": 0}
        for name in names:
            mod = get(name)
            # 每个源一套客户端：限速要按站点容忍度走，不能一个 rate 通吃
            client = _client(args, mod)
            ctx = CrawlContext(
                client=client,
                store=store,
                data_dir=args.data,
                limit=args.limit,
                max_pages=args.pages,
                download=not args.no_download,
                on_event=_printer(args),
            )
            run_id = store.start_run(name)
            print(f"\n== {name}: {BLURB.get(name, '')}")
            try:
                res = mod.crawl(ctx, pages=args.pages or None)
            except Exception as exc:  # noqa: BLE001 —— 一个源失败不影响别的源
                client.close()
                store.finish_run(run_id, seen=ctx.seen, new=ctx.new,
                                 with_source=ctx.with_source, notes=f"error: {exc}")
                print(f"   ✗ {name} 失败：{exc}", file=sys.stderr)
                if args.verbose:
                    log.exception("crawl failed")
                continue
            store.finish_run(run_id, seen=ctx.seen, new=ctx.new,
                             with_source=ctx.with_source, notes="")
            client.close()
            print(
                f"   ✓ seen={res['seen']} new={res['new']} with_source={res['with_source']}"
                f"  requests={client.requests_made}"
            )
            for k in totals:
                totals[k] += res.get(k, 0)
        print(f"\n合计 seen={totals['seen']} new={totals['new']} with_source={totals['with_source']}")
        print(f"索引：{store.path}")
    return 0


def _printer(args):
    if args.quiet:
        def quiet(_event):  # pragma: no cover - 简单闭包
            return None
        return quiet

    def show(event: dict) -> None:
        stage = event.get("stage")
        if stage == "page":
            print(f"   page {event.get('page')}: items={event.get('items')} new={event.get('new')}")
        elif stage == "repo":
            print(f"   repo {event.get('repo')}: {event.get('files')} py files")
        elif stage == "page_stop":
            print(f"   page {event.get('page')} stop: HTTP {event.get('status')}")
        elif stage == "warn":
            print(f"   ! {event.get('id') or event.get('repo')}: {event.get('msg')}")
        elif stage == "row" and args.verbose:
            print(
                f"     [{event['status']:>7}] {event.get('site')}/{event.get('id')} "
                f"{event.get('lang') or '-':<10} {event.get('kind'):<10} {event.get('title')}"
            )
    return show


def cmd_list(args) -> int:
    with _store(args) as store:
        n = 0
        for row in store.iter_rows(args.source, only_source=args.only_source):
            n += 1
            flag = "SRC" if row["has_source"] else "---"
            print(f"{flag} {row['source_site']:<12} {row['source_id'][:40]:<40} "
                  f"{row['lang'] or '-':<10} {row['decl_kind']:<10} {row['title'][:50]}")
            if args.limit and n >= args.limit:
                break
        print(f"\n{n} 行")
    return 0


def cmd_stats(args) -> int:
    with _store(args) as store:
        st = store.stats()
        print(f"total={st['total']}  with_source={st['with_source']}")
        print("by_kind:", json.dumps(st["by_kind"], ensure_ascii=False))
        for row in st["by_site"]:
            print(f"  {row['source_site']:<14} n={row['n']:<6} src={row['n_src']}")
    return 0


def cmd_export(args) -> int:
    with _store(args) as store:
        n = store.export_jsonl(args.out, only_source=args.only_source)
        print(f"导出 {n} 行 → {args.out}")
    return 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="stratsrc", description="多站点策略来源抓取（SQLite 索引）")
    p.add_argument("--version", action="version", version=f"stratsrc {__version__}")
    sub = p.add_subparsers(dest="cmd", required=True)

    c = sub.add_parser("crawl", help="抓取并落库")
    _add_common(c)
    c.add_argument("-s", "--source", default="all",
                   help=f"来源名或 all：{', '.join(sorted(REGISTRY))}")
    c.add_argument("--limit", type=int, default=0, help="本轮最多写入多少条（0=不限）")
    c.add_argument("--pages", type=int, default=0, help="最多翻多少页（0=来源默认）")
    c.add_argument("--no-download", action="store_true", help="不下载/不落盘源码")
    c.add_argument("-q", "--quiet", action="store_true", help="只打页级进度")
    c.set_defaults(func=cmd_crawl)

    l = sub.add_parser("list", help="按站列出已入库条目")
    _add_common(l)
    l.add_argument("-s", "--source", default=None)
    l.add_argument("--limit", type=int, default=20)
    l.add_argument("--only-source", action="store_true", help="只看 has_source=1")
    l.set_defaults(func=cmd_list)

    s = sub.add_parser("stats", help="统计")
    _add_common(s)
    s.set_defaults(func=cmd_stats)

    e = sub.add_parser("export", help="导出 JSONL")
    _add_common(e)
    e.add_argument("--out", default="data/strat_sources.jsonl")
    e.add_argument("--only-source", action="store_true")
    e.set_defaults(func=cmd_export)
    return p


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    logging.basicConfig(
        level=logging.DEBUG if getattr(args, "verbose", False) else logging.WARNING,
        format="%(levelname)s %(name)s: %(message)s",
    )
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
