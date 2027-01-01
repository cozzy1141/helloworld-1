"""`--where` 注入面 + HTTP 层校验的离线测试（不联网）。"""
from __future__ import annotations

import os
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from tvscrape import store  # noqa: E402


def test_safe_where_accepts_normal_filters():
    assert store.safe_where("") == ""
    assert store.safe_where("  ") == ""
    assert store.safe_where("likes>=50") == "likes>=50"
    assert store.safe_where("is_strategy=1 AND likes > 10") == "is_strategy=1 AND likes > 10"
    assert store.safe_where("(likes>10 OR views>100) AND status='new'".replace("'new'", "1"))


def test_safe_where_rejects_injection():
    for bad in [
        "likes=1; DROP TABLE scripts",
        "likes=1 -- 注释",
        "likes=1 /* x */",
        "likes=(SELECT 1)",
        "likes='50'",
        "1=1 UNION SELECT * FROM sqlite_master",
        "not_a_column=1",
    ]:
        with pytest.raises(ValueError):
            store.safe_where(bad)


def test_pending_uses_safe_where(tmp_path):
    conn = store.open_db(str(tmp_path / "tv.db"))
    from tvscrape.discover import FeedItem

    store.upsert_items(conn, [FeedItem(id=1, uuid="1", part="PUB;1", version="1",
                                       name="a", url="u", script_type="strategies",
                                       access=1, author="me", description="", created_at="",
                                       likes=100)])
    assert len(store.pending(conn, 10, "likes>=50")) == 1
    assert len(store.pending(conn, 10, "likes>=500")) == 0
    with pytest.raises(ValueError):
        store.pending(conn, 10, "likes=1; DROP TABLE scripts")
    conn.close()


def test_jobs_fetch_returns_400_on_bad_where(tmp_path):
    """注入串应该在校验层就 400，而不是等作业线程里炸成 500。"""
    fastapi = pytest.importorskip("fastapi")
    from fastapi.testclient import TestClient

    from tvscrape import server

    app = server.create_app(data_dir=str(tmp_path), rate=100, concurrency=1)
    client = TestClient(app)
    assert client.get("/health").status_code == 200
    r = client.post("/jobs/fetch", json={"limit": 1, "where": "likes=1; DROP TABLE scripts"})
    assert r.status_code == 400
    assert "where" in r.json()["detail"]
    # 正常过滤条件可以进队列
    r2 = client.post("/jobs/fetch", json={"limit": 1, "where": "likes>=50"})
    assert r2.status_code == 202


def test_write_endpoints_require_token(tmp_path):
    """回归：写接口在没有 token 时一律 401，别把服务器变成抓取代理。

    读接口保持开放（只读本地库），/health 必须把鉴权状态说出来。
    """
    pytest.importorskip("fastapi")
    from fastapi.testclient import TestClient

    from tvscrape import server

    client = TestClient(server.create_app(data_dir=str(tmp_path), rate=100, concurrency=1,
                                          token="s3cret"))
    assert client.get("/health").json()["auth_required"] is True
    assert client.get("/scripts").status_code == 200
    assert client.post("/jobs/enrich", json={"limit": 1}).status_code == 401
    assert client.post("/jobs/fetch", json={"limit": 1}).status_code == 401
    assert client.post("/jobs/fetch", json={"limit": 1},
                       headers={"Authorization": "Bearer wrong"}).status_code == 401
    ok = client.post("/jobs/fetch", json={"limit": 1},
                     headers={"Authorization": "Bearer s3cret"})
    assert ok.status_code == 202 and ok.json()["status"] in ("queued", "running")


def test_no_token_keeps_local_default_open(tmp_path):
    """不设 token 时行为不变（本机默认用法），但 /health 要提示 auth_required=false。"""
    pytest.importorskip("fastapi")
    from fastapi.testclient import TestClient

    from tvscrape import server

    client = TestClient(server.create_app(data_dir=str(tmp_path), rate=100, concurrency=1))
    assert client.get("/health").json()["auth_required"] is False
    assert client.post("/jobs/enrich", json={"limit": 1}).status_code == 202
