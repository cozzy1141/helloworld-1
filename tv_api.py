#!/usr/bin/env python3
"""HTTP API 启动入口：python3 tv_api.py --port 8787"""

import argparse

import uvicorn

from tvscrape.server import create_app


def main() -> None:
    ap = argparse.ArgumentParser(description="TradingView 爬虫 HTTP API")
    ap.add_argument("--data", default="data", help="数据目录（默认 data/）")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8787)
    ap.add_argument("--rate", type=float, default=2.0, help="同一 host 每秒请求上限")
    ap.add_argument("--concurrency", type=int, default=4, help="并发线程数")
    ap.add_argument("--jitter", type=float, default=0.3)
    ap.add_argument("--reload", action="store_true")
    a = ap.parse_args()
    if a.reload:
        uvicorn.run("tvscrape.server:create_app", factory=True, host=a.host, port=a.port,
                    reload=True)
    else:
        uvicorn.run(
            create_app(a.data, rate=a.rate, concurrency=a.concurrency, jitter=a.jitter),
            host=a.host,
            port=a.port,
        )


if __name__ == "__main__":
    main()
