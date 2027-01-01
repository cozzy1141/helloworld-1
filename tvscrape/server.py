"""HTTP 接口层（FastAPI）。

启动：
    python3 tv_crawl.py serve --port 8787
    # 或 python3 tv_api.py --port 8787
    # 或 uvicorn tvscrape.server:app_factory --factory --port 8787

设计要点
--------
* 读接口（/scripts /stats /search /source）直连 SQLite，毫秒级，随便打；
* 写接口（discover / fetch / enrich）都是**长任务**，一律走
  ``POST /jobs/*`` 投递 → 返回 job_id → ``GET /jobs/{id}`` 轮询进度；
* 全局只允许一个网络任务同时跑（保护对端站点，也避免 sqlite 写冲突），
  其余排队 ``queued``；
* 每个 job 在自己的线程里新建 ``Crawler``，连接不跨线程共享。
"""

from __future__ import annotations

import itertools
import os
import threading
import time
from collections import deque
from typing import Literal

from fastapi import Depends, FastAPI, Header, HTTPException, Query
from fastapi.responses import FileResponse, PlainTextResponse

from . import __version__, api, store

# --------------------------------------------------------------------------
# 后台任务管理
# --------------------------------------------------------------------------
class Job:
    __slots__ = (
        "id", "kind", "params", "status", "created", "started", "finished",
        "progress", "result", "error", "events", "_cancel",
    )

    def __init__(self, jid: str, kind: str, params: dict) -> None:
        self.id = jid
        self.kind = kind
        self.params = params
        self.status = "queued"  # queued|running|done|error|cancelled
        self.created = time.time()
        self.started: float | None = None
        self.finished: float | None = None
        self.progress: dict = {}
        self.result: dict = {}
        self.error: str = ""
        self.events: deque = deque(maxlen=200)
        self._cancel = threading.Event()

    def to_dict(self) -> dict:
        return {
            "id": self.id,
            "kind": self.kind,
            "params": self.params,
            "status": self.status,
            "created": self.created,
            "started": self.started,
            "finished": self.finished,
            "elapsed": round((self.finished or time.time()) - (self.started or self.created), 1),
            "progress": self.progress,
            "result": self.result,
            "error": self.error,
            "events": list(self.events)[-20:],
        }


class JobManager:
    """单并发执行网络任务的后台队列。"""

    def __init__(self, data_dir: str, rate: float, concurrency: int, jitter: float) -> None:
        self.data_dir = data_dir
        self.rate = rate
        self.concurrency = concurrency
        self.jitter = jitter
        self._jobs: dict[str, Job] = {}
        self._order: deque[str] = deque(maxlen=200)
        self._lock = threading.Lock()
        self._run_lock = threading.Lock()  # 网络任务串行闸门
        self._ids = itertools.count(1)

    # -- 投递 --------------------------------------------------------------
    def submit(self, kind: str, params: dict) -> Job:
        jid = f"{kind}-{next(self._ids)}"
        job = Job(jid, kind, params)
        with self._lock:
            self._jobs[jid] = job
            self._order.append(jid)
        t = threading.Thread(target=self._run, args=(job,), daemon=True, name=jid)
        t.start()
        return job

    def get(self, jid: str) -> Job | None:
        return self._jobs.get(jid)

    def list(self) -> list[dict]:
        return [self._jobs[i].to_dict() for i in reversed(self._order) if i in self._jobs]

    def cancel(self, jid: str) -> bool:
        job = self._jobs.get(jid)
        if not job or job.status in ("done", "error", "cancelled"):
            return False
        job._cancel.set()
        if job.status == "queued":
            job.status = "cancelled"
        return True

    # -- 执行 --------------------------------------------------------------
    def _run(self, job: Job) -> None:
        with self._run_lock:
            if job._cancel.is_set():
                job.status = "cancelled"
                job.finished = time.time()
                return
            job.status = "running"
            job.started = time.time()

            def on_event(e: dict) -> None:
                job.progress = e
                job.events.append(e)

            try:
                with api.Crawler(
                    data_dir=self.data_dir,
                    rate=self.rate,
                    concurrency=self.concurrency,
                    jitter=self.jitter,
                ) as tv:
                    if job.kind == "discover":
                        r = tv.discover(
                            on_event=on_event,
                            should_stop=job._cancel.is_set,
                            **job.params,
                        )
                        job.result = {
                            "total": r.total,
                            "pages": r.pages,
                            "pages_done": r.pages_done,
                            "pages_skipped": r.pages_skipped,
                            "added": r.added,
                            "updated": r.updated,
                            "stopped_early": r.stopped_early,
                            "elapsed": r.elapsed,
                        }
                        if r.error:
                            raise RuntimeError(r.error)
                    elif job.kind == "fetch":
                        r = tv.fetch(
                            on_event=on_event,
                            should_stop=job._cancel.is_set,
                            **job.params,
                        )
                        job.result = {
                            "ok": r.ok,
                            "protected": r.protected,
                            "failed": r.failed,
                            "cancelled": r.cancelled,
                            "elapsed": r.elapsed,
                            "rate": r.rate,
                        }
                    elif job.kind == "enrich":
                        r = tv.enrich(
                            on_event=on_event,
                            should_stop=job._cancel.is_set,
                            **job.params,
                        )
                        job.result = {
                            "ok": r.ok,
                            "miss": r.miss,
                            "cancelled": r.cancelled,
                            "elapsed": r.elapsed,
                        }
                    else:
                        raise ValueError(f"unknown job kind: {job.kind}")
                job.status = "cancelled" if job._cancel.is_set() else "done"
            except Exception as exc:  # noqa: BLE001
                job.status = "error"
                job.error = f"{type(exc).__name__}: {exc}"
            finally:
                job.finished = time.time()


# --------------------------------------------------------------------------
# 请求模型
# --------------------------------------------------------------------------
try:  # pydantic v2
    from pydantic import BaseModel

    class DiscoverReq(BaseModel):
        type: Literal["indicators", "strategies", "libraries", "all"] | None = "strategies"
        sort: Literal["latest_popular", "recent_extended"] | None = "recent_extended"
        access: Literal["open", "all"] | None = "open"
        start_page: int = 1
        max_pages: int | None = None
        resume_max_age: int = 6 * 3600
        stop_when_known: bool = True

    class FetchReq(BaseModel):
        limit: int = 50
        where: str = ""
        concurrency: int | None = None

    class EnrichReq(BaseModel):
        limit: int = 50
        concurrency: int | None = None

except Exception:  # pragma: no cover
    class DiscoverReq:  # type: ignore
        pass


def create_app(
    data_dir: str = "data", rate: float = 2.0, concurrency: int = 4, jitter: float = 0.3,
    token: str | None = None,
) -> FastAPI:
    """``token`` 非空时，所有**写**接口要求 ``Authorization: Bearer <token>``。

    默认 None（只给本机用）：不设 token 就等于「谁能连上 127.0.0.1 谁就能让服务器
    去抓一整站」。要绑 0.0.0.0 就必须设 token（或自己在反代上加鉴权）。
    """
    os.makedirs(data_dir, exist_ok=True)
    db_path = os.path.join(data_dir, "tv.db")
    store.open_db(db_path).close()  # 建表/迁移

    jobs = JobManager(data_dir, rate, concurrency, jitter)
    app = FastAPI(
        title="TradingView Scripts Crawler API",
        version=__version__,
        description="列表发现 → Pine 源码回捞 → 本地检索。写操作走 /jobs 异步任务。",
    )

    def require_write_auth(authorization: str | None = Header(default=None)):
        if not token:
            return
        if (authorization or "") != f"Bearer {token}":
            raise HTTPException(401, "需要 Authorization: Bearer <token> 才能投递写任务")

    WRITE = [Depends(require_write_auth)]

    def ro_conn():
        conn = store.open_db(db_path)
        try:
            yield conn
        finally:
            conn.close()

    # -- 元信息 ------------------------------------------------------------
    @app.get("/health", tags=["meta"])
    def health():
        return {"ok": True, "version": __version__, "data_dir": os.path.abspath(data_dir),
                # 把鉴权状态暴露出来：默认 false 意味着「别往公网绑」
                "auth_required": bool(token),
                "bind_safe": os.environ.get("TV_BIND_HOST", "127.0.0.1") in ("127.0.0.1", "localhost")}

    @app.get("/stats", tags=["meta"])
    def stats():
        conn = store.open_db(db_path)
        try:
            return store.stats(conn)
        finally:
            conn.close()

    # -- 读：脚本 ----------------------------------------------------------
    @app.get("/scripts", tags=["scripts"])
    def list_scripts(
        strategy_only: bool = False,
        min_likes: int = 0,
        script_type: str | None = None,
        status: str | None = None,
        with_source: bool = False,
        order_by: Literal["likes", "recent", "views", "name"] = "likes",
        limit: int = Query(50, ge=1, le=1000),
        offset: int = Query(0, ge=0),
    ):
        conn = store.open_db(db_path)
        try:
            return api.query_scripts(
                conn,
                strategy_only=strategy_only,
                min_likes=min_likes,
                script_type=script_type,
                status=status,
                with_source=with_source,
                order_by=order_by,
                limit=limit,
                offset=offset,
            )
        finally:
            conn.close()

    @app.get("/scripts/search", tags=["scripts"])
    def search(
        q: str = Query(..., min_length=1),
        strategy_only: bool = False,
        limit: int = Query(50, ge=1, le=1000),
    ):
        conn = store.open_db(db_path)
        try:
            return api.search_scripts(conn, q, strategy_only=strategy_only, limit=limit)
        finally:
            conn.close()

    @app.get("/scripts/{key}", tags=["scripts"])
    def get_script(key: str):
        conn = store.open_db(db_path)
        try:
            rec = api.find_script(conn, key)
        finally:
            conn.close()
        if not rec:
            raise HTTPException(404, "script not found")
        return rec

    @app.get("/scripts/{key}/source", response_class=PlainTextResponse, tags=["scripts"])
    def get_source(key: str):
        conn = store.open_db(db_path)
        try:
            rec = api.find_script(conn, key)
        finally:
            conn.close()
        if not rec:
            raise HTTPException(404, "script not found")
        src = api.read_source(data_dir, rec)
        if src is None:
            raise HTTPException(404, "source not on disk (status=%s)" % rec.get("status"))
        return PlainTextResponse(src, media_type="text/plain; charset=utf-8")

    @app.get("/export", tags=["scripts"])
    def export(
        format: Literal["jsonl", "csv"] = "csv",
        strategy_only: bool = True,
        min_likes: int = 0,
        script_type: str | None = None,
    ):
        with api.Crawler(data_dir=data_dir, rate=1000, concurrency=1, cache_dir="") as tv:
            out = tv.export(
                format=format,
                strategy_only=strategy_only,
                min_likes=min_likes,
                script_type=script_type,
            )
        path = out.get(format)
        if not path or not os.path.exists(path):
            raise HTTPException(404, "nothing to export")
        return FileResponse(path, filename=os.path.basename(path))

    # -- 写：异步任务 ------------------------------------------------------
    @app.post("/jobs/discover", tags=["jobs"], status_code=202, dependencies=WRITE)
    def job_discover(req: DiscoverReq):
        return jobs.submit("discover", req.model_dump(exclude_none=True)).to_dict()

    @app.post("/jobs/fetch", tags=["jobs"], status_code=202, dependencies=WRITE)
    def job_fetch(req: FetchReq):
        # where 是外部输入且会拼进 SQL，先在请求线程里校验，别等作业线程里才 500
        try:
            store.safe_where(req.where)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        return jobs.submit("fetch", req.model_dump()).to_dict()

    @app.post("/jobs/enrich", tags=["jobs"], status_code=202, dependencies=WRITE)
    def job_enrich(req: EnrichReq):
        return jobs.submit("enrich", req.model_dump()).to_dict()

    @app.get("/jobs", tags=["jobs"])
    def job_list():
        return jobs.list()

    @app.get("/jobs/{jid}", tags=["jobs"])
    def job_detail(jid: str):
        job = jobs.get(jid)
        if not job:
            raise HTTPException(404, "job not found")
        return job.to_dict()

    @app.post("/jobs/{jid}/cancel", tags=["jobs"], dependencies=WRITE)
    def job_cancel(jid: str):
        if not jobs.cancel(jid):
            raise HTTPException(409, "job not cancellable")
        return {"ok": True, "id": jid}

    return app


app_factory = create_app
