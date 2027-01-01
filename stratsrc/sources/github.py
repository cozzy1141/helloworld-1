"""GitHub 策略仓 —— 用 ``git clone --depth 1``，不用 API。

为什么不用 REST API
-------------------
``api.github.com`` 匿名只有 60 次/小时，jesse 那 13 个策略目录逐个列一次就吃掉 1/5；
而 ``raw.githubusercontent.com`` 不受同一限额。既然这些仓都很小（深度 1 克隆几 MB），
直接 ``git clone --depth 1`` 最省事：一次网络操作拿到全量历史快照，还能 ``git log`` 看演进。

实测（2026-11-20）
-----------------
* ``freqtrade/freqtrade-strategies``：5670★，``user_data/strategies/*.py`` **30 个**，2026-09 仍在更新；
* ``jesse-ai/example-strategies``：13 个策略目录（含 ``TradingView_RSI`` 这种 Pine 移植品）。
"""

from __future__ import annotations

import os
import subprocess
from dataclasses import dataclass
from pathlib import Path

from ..context import CrawlContext
from ..model import Row

NAME = "github"


@dataclass(frozen=True)
class Repo:
    repo: str          # owner/name
    subdir: str        # 只扫这个目录；空 = 全仓（跳过 .git 与测试）
    note: str

    @property
    def slug(self) -> str:
        return self.repo.replace("/", "__")

    @property
    def url(self) -> str:
        return f"https://github.com/{self.repo}"


REPOS: tuple[Repo, ...] = (
    Repo("freqtrade/freqtrade-strategies", "user_data/strategies", "freqtrade Python 策略"),
    Repo("jesse-ai/example-strategies", "", "jesse 示例策略目录"),
)

SKIP_DIRS = {".git", ".github", "tests", "test", "__pycache__"}


def clone(ctx: CrawlContext, repo: Repo) -> Path:
    """深度 1 克隆到 ``<data>/git/<slug>``；已存在则复用（不 pull，避免脏工作区）。"""
    root = Path(ctx.data_dir) / "git" / repo.slug
    if (root / ".git").exists():
        return root
    root.parent.mkdir(parents=True, exist_ok=True)
    cmd = [
        "git", "clone", "--depth", "1", "--quiet",
        f"https://github.com/{repo.repo}.git", str(root),
    ]
    subprocess.run(cmd, check=True, capture_output=True, timeout=300)
    return root


def iter_py_files(root: Path, subdir: str = "") -> list[Path]:
    base = root / subdir if subdir else root
    if not base.exists():
        return []
    out: list[Path] = []
    for path in sorted(base.rglob("*.py")):
        rel = path.relative_to(root)
        if any(part in SKIP_DIRS for part in rel.parts):
            continue
        out.append(path)
    return out


def row_from_file(repo: Repo, root: Path, path: Path) -> Row:
    rel = path.relative_to(root).as_posix()
    try:
        code = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        code = ""
    return Row.from_code(
        source_site=NAME,
        source_id=f"{repo.repo}/{rel}",
        url=f"{repo.url}/blob/HEAD/{rel}",
        title=rel.rsplit("/", 1)[-1],
        author=repo.repo.split("/")[0],
        code=code,
        notes=repo.note,
    )


def crawl(ctx: CrawlContext, *, pages: int | None = None) -> dict[str, int]:
    for repo in REPOS:
        if ctx.should_stop():
            break
        try:
            root = clone(ctx, repo)
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired, OSError) as exc:
            ctx.emit("warn", repo=repo.repo, msg=f"clone failed: {exc}")
            continue
        files = iter_py_files(root, repo.subdir)
        ctx.emit("repo", repo=repo.repo, files=len(files))
        for path in files:
            if ctx.should_stop():
                return {"seen": ctx.seen, "new": ctx.new, "with_source": ctx.with_source}
            row = row_from_file(repo, root, path)
            if ctx.store.exists(NAME, row.source_id):
                ctx.emit("skip", id=row.source_id)
                continue
            ctx.save(row)
    return {"seen": ctx.seen, "new": ctx.new, "with_source": ctx.with_source}
