"""命令行壳：只做参数解析与打印，逻辑全部在 ``tvscrape.api.Crawler``。"""

from __future__ import annotations

import argparse
import json
import logging
import sys

from . import api, discover as disc

log = logging.getLogger("tv.cli")

DEFAULT_DATA = "data"


def _crawler(args) -> api.Crawler:
    return api.Crawler(
        data_dir=args.data,
        db_path=args.db,
        rate=args.rate,
        concurrency=args.concurrency,
        jitter=args.jitter,
        timeout=args.timeout,
        retries=args.retries,
        user_agent=args.user_agent,
        cookie=args.cookie,
        cookie_file=args.cookie_file,
        proxy=args.proxy,
        cache_dir=args.cache_dir,
        delay=args.delay,
    )


# --------------------------------------------------------------------------
def cmd_discover(args) -> int:
    with _crawler(args) as tv:

        def on_event(e):
            if e.get("skipped"):
                print(f"page {e['page']:>3}  skipped（{args.resume_max_age}s 内抓过）")
                return
            print(
                f"page {e['page']:>3}/{e.get('pages') or '?':>3}  items={e['items']:>2}"
                f"  new={e['new']:>2} upd={e['updated']:>2}  total={e['total']}"
            )

        r = tv.discover(
            type=args.type,
            sort=args.sort,
            access=args.access,
            start_page=args.start_page,
            max_pages=args.max_pages,
            resume_max_age=args.resume_max_age,
            stop_when_known=not args.no_stop_when_known,
            on_event=on_event,
        )
        if r.error:
            print(f"出错：{r.error}", file=sys.stderr)
            return 1
        print(
            f"\n发现完成：total={r.total} pages={r.pages} 抓取={r.pages_done} 跳过={r.pages_skipped}"
            f" 新增={r.added} 更新={r.updated} 耗时={r.elapsed}s"
            + ("（已全部在库，提前收工）" if r.stopped_early else "")
        )
        s = tv.stats()
        print(f"库内 {s['n']} 条（已取源码 {s['with_source']}，真实策略 {s['strategies']}）")
    return 0


def cmd_fetch(args) -> int:
    with _crawler(args) as tv:

        def on_event(e):
            st = e["status"]
            if st == "fetched":
                print(
                    f"[{e['done']}/{e['total']}] OK  {e.get('decl_type') or '?':<9} "
                    f"v{e.get('pine_version')} {e.get('bytes'):>7}B  {e['name'][:52]}"
                )
            else:
                print(
                    f"[{e['done']}/{e['total']}] {st.upper():<9} {e['name'][:52]}"
                    f"  ({(e.get('error') or '')[:56]})"
                )

        r = tv.fetch(
            limit=args.limit,
            where=args.where,
            concurrency=args.concurrency,
            on_event=on_event,
        )
        print(
            f"\n完成：ok={r.ok} protected={r.protected} failed={r.failed}"
            f" 耗时={r.elapsed}s 吞吐={r.rate} req/s requests={r.requests}"
        )
    return 0


def cmd_enrich(args) -> int:
    with _crawler(args) as tv:

        def on_event(e):
            if e["status"] == "ok":
                print(
                    f"[{e['done']}/{e['total']}] OK views={e['views']:>6} "
                    f"tags={e['tags'][:40]:<40} {e['name'][:32]}"
                )
            else:
                print(f"[{e['done']}/{e['total']}] MISS {e['name'][:50]}")

        r = tv.enrich(limit=args.limit, concurrency=args.concurrency, on_event=on_event)
        print(f"\n增强完成：ok={r.ok} miss={r.miss} 耗时={r.elapsed}s")
    return 0


def cmd_export(args) -> int:
    with _crawler(args) as tv:
        out = tv.export(
            format=args.format,
            strategy_only=args.strategy_only,
            min_likes=args.min_likes,
            script_type=args.script_type,
        )
        for k, v in out.items():
            print(f"共 {v} 条" if k == "count" else f"写出 {v}")
    return 0


def cmd_stats(args) -> int:
    with _crawler(args) as tv:
        s = tv.stats()
        print(json.dumps(s, indent=2, ensure_ascii=False))
        print("\n按声明类型分布：")
        for r in tv.conn.execute(
            "SELECT decl_type, is_strategy, COUNT(*) c FROM scripts WHERE source_len>0"
            " GROUP BY decl_type, is_strategy ORDER BY c DESC"
        ):
            print(f"  {r['decl_type'] or '(unknown)':<12} is_strategy={r['is_strategy']}  {r['c']}")
        print("\nTop 10 点赞策略：")
        for r in tv.list_scripts(strategy_only=True, limit=10):
            print(f"  {r['likes']:>5}  {r['name'][:56]:<56} @{r['author']}")
    return 0


def cmd_inspect(args) -> int:
    with _crawler(args) as tv:
        rec = tv.get(args.key)
        if not rec:
            print("库中没有该脚本")
            return 1
        print(json.dumps(rec, indent=2, ensure_ascii=False)[:4000])
        src = tv.source(args.key)
        if src:
            print("\n--- 源码前 2000 字 ---")
            print(src[:2000])
    return 0


def cmd_search(args) -> int:
    with _crawler(args) as tv:
        rows = tv.search(args.query, strategy_only=args.strategy_only, limit=args.limit)
        for r in rows:
            print(
                f"{r['likes']:>5}  {r['decl_type'] or '?':<9} {r['name'][:52]:<52} @{r['author']}"
            )
        print(f"\n命中 {len(rows)} 条")
    return 0


def cmd_serve(args) -> int:
    import uvicorn

    from .server import create_app

    import os

    token = getattr(args, "token", None) or os.environ.get("TV_API_TOKEN")
    if args.host not in ("127.0.0.1", "localhost") and not token:
        print(f"⚠️  绑定 {args.host} 但没设 --token / TV_API_TOKEN："
              "写接口（/jobs/*）对任何能连上的人敞开，会变成抓取代理。")
    os.environ["TV_BIND_HOST"] = args.host
    app = create_app(
        args.data, rate=args.rate, concurrency=args.concurrency, jitter=args.jitter,
        token=token,
    )
    uvicorn.run(app, host=args.host, port=args.port)
    return 0


# --------------------------------------------------------------------------
def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="tv_crawl",
        description="TradingView /scripts/ 策略爬虫：列表发现 → Pine 源码回捞 → 索引导出",
        epilog="效率旋钮：--rate 控对端压力（每秒请求数），--concurrency 控 RTT 隐藏，两者独立。",
    )
    p.add_argument("--data", default=DEFAULT_DATA, help="数据目录（默认 data/）")
    p.add_argument("--db", default=None, help="sqlite 路径（默认 <data>/tv.db）")
    p.add_argument("--rate", type=float, default=2.0,
                   help="同一 host 每秒请求数上限（默认 2.0，礼貌闸门）")
    p.add_argument("--concurrency", type=int, default=4, help="并发线程数（默认 4）")
    p.add_argument("--jitter", type=float, default=0.3, help="抖动上限秒（默认 0.3）")
    p.add_argument("--delay", type=float, default=None,
                   help="[兼容] 旧参数，等价于 --rate 1/delay")
    p.add_argument("--cache-dir", default=None,
                   help="开启 HTTP 条件请求缓存（默认关；列表页 500KB/页，落盘不划算）")
    p.add_argument("--timeout", type=float, default=30.0)
    p.add_argument("--retries", type=int, default=4)
    p.add_argument("--proxy", default=None)
    p.add_argument("--user-agent", default=None)
    p.add_argument("--cookie", default=None)
    p.add_argument("--cookie-file", default=None, help="Netscape cookies.txt 路径")
    p.add_argument("-v", "--verbose", action="store_true")

    sub = p.add_subparsers(dest="cmd", required=True)

    d = sub.add_parser("discover", help="翻页抓列表，建索引")
    d.add_argument("--type", default="strategies", choices=disc.SCRIPT_TYPES + (None,))
    d.add_argument("--sort", default="recent_extended", choices=disc.SORTS + (None,))
    d.add_argument("--access", default="open", choices=("open", "all", None))
    d.add_argument("--start-page", type=int, default=1)
    d.add_argument("--max-pages", type=int, default=None, help="只抓前 N 页（调试用）")
    d.add_argument("--resume-max-age", type=int, default=6 * 3600,
                   help="该页 N 秒内抓过则跳过（默认 21600；0=不做增量）")
    d.add_argument("--no-stop-when-known", action="store_true",
                   help="禁用“某页 0 新增即停止”的早停")
    d.set_defaults(func=cmd_discover)

    f = sub.add_parser("fetch", help="回捞 Pine 源码")
    f.add_argument("--limit", type=int, default=50)
    f.add_argument("--where", default="", help="附加 SQL 过滤条件，如 \"likes>=20\"")
    f.set_defaults(func=cmd_fetch)

    en = sub.add_parser("enrich", help="可选：回抓详情页补 tags/浏览量")
    en.add_argument("--limit", type=int, default=50)
    en.set_defaults(func=cmd_enrich)

    e = sub.add_parser("export", help="导出 jsonl / csv")
    e.add_argument("--format", default="jsonl,csv")
    e.add_argument("--strategy-only", action="store_true")
    e.add_argument("--min-likes", type=int, default=0)
    e.add_argument("--script-type", default=None)
    e.set_defaults(func=cmd_export)

    s = sub.add_parser("stats", help="统计概览")
    s.set_defaults(func=cmd_stats)

    i = sub.add_parser("inspect", help="查看单条记录与源码")
    i.add_argument("key", help="uuid / part / id")
    i.set_defaults(func=cmd_inspect)

    se = sub.add_parser("search", help="本地库模糊搜索")
    se.add_argument("query")
    se.add_argument("--strategy-only", action="store_true")
    se.add_argument("--limit", type=int, default=20)
    se.set_defaults(func=cmd_search)

    sv = sub.add_parser("serve", help="起 HTTP API 服务")
    sv.add_argument("--host", default="127.0.0.1")
    sv.add_argument("--port", type=int, default=8787)
    sv.add_argument("--token", default=None,
                    help="写接口鉴权令牌（也可用环境变量 TV_API_TOKEN）；绑非本机地址时应设置")
    sv.set_defaults(func=cmd_serve)
    return p


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.INFO,
        format="%(levelname)s %(name)s: %(message)s",
    )
    try:
        return args.func(args)
    except KeyboardInterrupt:
        print("\n中断，进度已保存，可重跑续抓。", file=sys.stderr)
        return 130
