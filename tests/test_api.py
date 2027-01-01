#!/usr/bin/env python3
"""离线自测：本地查询层 + HTTP API（不联网，全部走临时数据目录）。

    python3 tests/test_api.py
"""

import json
import os
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from tvscrape import api, store  # noqa: E402


def seed(root: str) -> str:
    db = os.path.join(root, "tv.db")
    conn = store.open_db(db)
    assert store.upsert_items(conn, []) == (0, 0)
    from tvscrape.discover import FeedItem

    items = [
        FeedItem(
            id=1, uuid="AAA111", part="PUB;aaa", version="1",
            name="VWAP Reclaim Strategy", author="alice",
            url="https://www.tradingview.com/script/AAA111-x/",
            script_type="strategy", access=1, likes=500,
            views=0, comments=3, created_at="", symbol="", exchange="",
            is_picked=False, description="anchored vwap pullback",
        ),
        FeedItem(
            id=2, uuid="BBB222", part="PUB;bbb", version="2",
            name="EMA Cross Indicator", author="bob",
            url="https://www.tradingview.com/script/BBB222-x/",
            script_type="studies", access=1, likes=1200,
            views=0, comments=1, created_at="", symbol="", exchange="",
            is_picked=False, description="ema cross",
        ),
    ]
    ins, upd = store.upsert_items(conn, items)
    assert (ins, upd) == (2, 0), (ins, upd)

    # 一条真策略（源码声明 strategy），一条实为 indicator
    store.mark(conn, "PUB;aaa", status="fetched", source_len=10, decl_type="strategy",
               decl_name="vwap", is_strategy=1, params_json=json.dumps({"initial_capital": 1000}),
               stats_json=json.dumps({"plot": 2}), inputs=4, file_path="s/a.pine",
               views=900, tags="vwap,trend")
    store.mark(conn, "PUB;bbb", status="fetched", source_len=10, decl_type="indicator",
               decl_name="ema", is_strategy=0, params_json="{}", stats_json="{}",
               inputs=2, file_path="s/b.pine", views=5000, tags="ema")
    store.mark(conn, "PUB;aaa", status="fetched")  # 重复标记幂等
    conn.commit()
    conn.close()
    return db


def main() -> int:
    tmp = tempfile.mkdtemp(prefix="tvapi-")
    db = seed(tmp)
    conn = store.open_db(db)

    # --- 查询层 ---
    assert len(api.query_scripts(conn)) == 2
    assert [r["uuid"] for r in api.query_scripts(conn, strategy_only=True)] == ["AAA111"]
    assert [r["uuid"] for r in api.query_scripts(conn, min_likes=1000)] == ["BBB222"]
    assert [r["uuid"] for r in api.query_scripts(conn, order_by="views")] == ["BBB222", "AAA111"]
    assert [r["uuid"] for r in api.query_scripts(conn, with_source=True, limit=1)] == ["BBB222"]
    assert len(api.search_scripts(conn, "vwap")) == 1
    assert len(api.search_scripts(conn, "ema", strategy_only=True)) == 0

    rec = api.find_script(conn, "AAA111")
    assert rec and rec["is_strategy"] == 1 and rec["params"] == {"initial_capital": 1000}
    assert rec["tag_list"] == ["vwap", "trend"]
    assert api.find_script(conn, "PUB;bbb")["uuid"] == "BBB222"
    assert api.find_script(conn, "nope") is None
    conn.close()

    # 源码文件
    os.makedirs(os.path.join(tmp, "s"), exist_ok=True)
    with open(os.path.join(tmp, "s", "a.pine"), "w", encoding="utf-8") as fh:
        fh.write("//@version=6\nstrategy('x')\n")
    conn = store.open_db(db)
    assert "version=6" in api.read_source(tmp, api.find_script(conn, "AAA111"))
    assert api.read_source(tmp, api.find_script(conn, "BBB222")) is None
    conn.close()

    with api.Crawler(data_dir=tmp, rate=1000, concurrency=1) as tv:
        st = tv.stats()
        assert st["n"] == 2 and st["strategies"] == 1 and st["fetched"] == 2
        assert len(tv.list_scripts(strategy_only=True)) == 1
        assert tv.search("ema")[0]["uuid"] == "BBB222"
        assert tv.get("AAA111")["decl_type"] == "strategy"
        assert "strategy('x')" in tv.source("AAA111")
        out = tv.export(format="jsonl,csv", strategy_only=True)
        assert out["count"] == 1 and os.path.exists(out["jsonl"]) and os.path.exists(out["csv"])
        assert json.loads(open(out["jsonl"], encoding="utf-8").read().strip())["uuid"] == "AAA111"

    # --- HTTP API ---
    from fastapi.testclient import TestClient

    from tvscrape.server import create_app

    cli = TestClient(create_app(tmp, rate=1000, concurrency=1))
    assert cli.get("/health").json()["ok"] is True
    assert cli.get("/stats").json()["n"] == 2
    assert len(cli.get("/scripts").json()) == 2
    assert [r["uuid"] for r in cli.get("/scripts?strategy_only=true").json()] == ["AAA111"]
    assert cli.get("/scripts/search?q=vwap").json()[0]["uuid"] == "AAA111"
    assert cli.get("/scripts/AAA111").json()["name"].startswith("VWAP")
    assert "version=6" in cli.get("/scripts/AAA111/source").text
    assert cli.get("/scripts/nope").status_code == 404
    assert cli.get("/jobs").json() == []

    print("ok")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
