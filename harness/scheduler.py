#!/usr/bin/env python3
"""账号调度：纯策略 + 状态存储。不碰网络、不碰密钥，因此可以完整单测。

调度的目标不是"最大化利用率"，而是**在免费档的约束下尽量少浪费配额**：
一人一次一个 runtime、配额动态收回、连续失败往往意味着这个号今天已经到点了。
所以策略是「先避坑，再轮转」：

1. 过滤：停用 / 冷却中 / 已持有 runtime / 距上次使用不足最小间隔 / 退避中
2. 排序：连续失败次数少的优先，其次最久没用的优先（轮转）
3. 失败即退避：第 n 次连续失败冷却 `60 * 2^(n-1)` 秒，上限 1 小时

每个候选被拒的原因都会作为字符串返回，调度页面直接展示 ——
"现在为什么没号可用"是运维时最常问的一句，不能只留一个空列表。
"""

from __future__ import annotations

import json
import os
import threading
import time
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any, Iterable

STATE_VERSION = 1
DEFAULT_STATE = Path(os.environ.get("COLAB_LAB_CONFIG") or (Path.home() / ".config" / "colab-lab")) / "state.json"

#: 同一个号两次分配之间的礼貌间隔。免费号不设这条会撞 412 / 触发配额惩罚。
DEFAULT_MIN_INTERVAL_S = 30.0
BACKOFF_BASE_S = 60.0
BACKOFF_CAP_S = 3600.0
MAX_JOBS = 200


def job_device(job: dict[str, Any]) -> str:
    """任务所属设备。老记录没有 `device` 字段，一律按 GPU 处理以保持兼容。"""
    value = job.get("device")
    return value if value in ("cpu", "gpu") else "gpu"


def backoff_seconds(consecutive_failures: int) -> float:
    """第 n 次连续失败的冷却时长。n<=0 时为 0。"""
    if consecutive_failures <= 0:
        return 0.0
    return min(BACKOFF_BASE_S * (2 ** (consecutive_failures - 1)), BACKOFF_CAP_S)


@dataclass
class Account:
    slug: str
    email: str = ""
    enabled: bool = True
    added_at: float = field(default_factory=time.time)
    last_used: float | None = None
    consecutive_failures: int = 0
    cooldown_until: float = 0.0
    last_error: str = ""

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> "Account":
        known = {f for f in cls.__dataclass_fields__}  # type: ignore[attr-defined]
        return cls(**{k: v for k, v in d.items() if k in known})

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def eligibility(
    acc: Account,
    now: float,
    *,
    min_interval_s: float = DEFAULT_MIN_INTERVAL_S,
    holding: bool = False,
) -> tuple[bool, str]:
    """返回 (可用, 原因)。原因在可用时是排序依据的说明，不可用时是拒绝理由。"""
    if not acc.enabled:
        return False, "已停用"
    if holding:
        return False, "占用中：该号当前还有一个 runtime"
    if acc.cooldown_until > now:
        return False, f"退避中：还剩 {int(acc.cooldown_until - now)} 秒" + (
            f"（连续失败 {acc.consecutive_failures} 次）" if acc.consecutive_failures else ""
        )
    if acc.last_used is not None:
        gap = now - acc.last_used
        if gap < min_interval_s:
            return False, f"刚用过：距上次 {int(gap)} 秒 < 最小间隔 {int(min_interval_s)} 秒"
    if acc.consecutive_failures:
        return True, f"可用（连续失败 {acc.consecutive_failures} 次，优先级降低）"
    return True, "可用"


def rank(accounts: Iterable[Account], now: float, *,
         min_interval_s: float = DEFAULT_MIN_INTERVAL_S,
         holding: Iterable[str] = ()) -> tuple[Account | None, list[dict[str, Any]]]:
    """挑一个号，并返回完整的候选评估表（给调度页面用）。"""
    holding_set = set(holding)
    rows: list[dict[str, Any]] = []
    for acc in accounts:
        ok, reason = eligibility(acc, now, min_interval_s=min_interval_s,
                                 holding=acc.slug in holding_set)
        rows.append({"slug": acc.slug, "email": acc.email, "ok": ok, "reason": reason,
                     "consecutive_failures": acc.consecutive_failures,
                     "last_used": acc.last_used, "cooldown_until": acc.cooldown_until})

    usable = [a for a in accounts if next(r for r in rows if r["slug"] == a.slug)["ok"]]
    # 失败少的先上；同等失败次数时最久没用的先上（轮转），最后用 slug 保证顺序稳定
    usable.sort(key=lambda a: (a.consecutive_failures, a.last_used or 0.0, a.slug))
    chosen = usable[0] if usable else None
    rows.sort(key=lambda r: (not r["ok"], r["consecutive_failures"], r["slug"]))
    return chosen, rows


def on_success(acc: Account, now: float | None = None) -> Account:
    now = time.time() if now is None else now
    acc.last_used = now
    acc.consecutive_failures = 0
    acc.cooldown_until = 0.0
    acc.last_error = ""
    return acc


def on_failure(acc: Account, error: str, now: float | None = None) -> Account:
    now = time.time() if now is None else now
    acc.last_used = now
    acc.consecutive_failures += 1
    acc.cooldown_until = now + backoff_seconds(acc.consecutive_failures)
    acc.last_error = error[:300]
    return acc


class StateStore:
    """账号元数据 + 任务历史的原子读写。秘密本身在 cred.py 的仓库里，这里只放非敏感状态。"""

    def __init__(self, path: Path | None = None) -> None:
        self.path = Path(path or DEFAULT_STATE)
        self._lock = threading.RLock()
        self._doc: dict[str, Any] | None = None

    # —— 文件 ——

    def _load(self) -> dict[str, Any]:
        if self._doc is not None:
            return self._doc
        if self.path.exists():
            try:
                doc = json.loads(self.path.read_text())
            except json.JSONDecodeError:
                doc = {}
        else:
            doc = {}
        doc.setdefault("version", STATE_VERSION)
        doc.setdefault("accounts", {})
        doc.setdefault("jobs", [])
        self._doc = doc
        return doc

    def _flush(self) -> None:
        doc = self._load()
        self.path.parent.mkdir(parents=True, exist_ok=True)
        os.chmod(self.path.parent, 0o700)
        tmp = self.path.with_suffix(f".json.tmp{os.getpid()}")
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            json.dump(doc, f, ensure_ascii=False, indent=2)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, self.path)

    # —— 账号 ——

    def accounts(self) -> list[Account]:
        with self._lock:
            return [Account.from_dict(d) for d in self._load()["accounts"].values()]

    def get(self, slug: str) -> Account | None:
        with self._lock:
            raw = self._load()["accounts"].get(slug)
            return Account.from_dict(raw) if raw else None

    def upsert(self, acc: Account) -> Account:
        with self._lock:
            doc = self._load()
            existing = doc["accounts"].get(acc.slug)
            if existing:  # 保留运行时状态，只更新身份信息
                merged = Account.from_dict({**existing, "email": acc.email, "enabled": acc.enabled})
                doc["accounts"][acc.slug] = merged.to_dict()
                self._flush()
                return merged
            doc["accounts"][acc.slug] = acc.to_dict()
            self._flush()
            return acc

    def remove(self, slug: str) -> bool:
        with self._lock:
            doc = self._load()
            existed = doc["accounts"].pop(slug, None) is not None
            if existed:
                self._flush()
            return existed

    def update(self, acc: Account) -> None:
        with self._lock:
            self._load()["accounts"][acc.slug] = acc.to_dict()
            self._flush()

    # —— 任务 ——

    def jobs(self, limit: int = 50, *, device: str | None = None,
             status: str | None = None) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._load()["jobs"]
            if device is not None:
                rows = [j for j in rows if job_device(j) == device]
            if status is not None:
                rows = [j for j in rows if j.get("status") == status]
            return list(reversed(rows[-limit:]))

    def find_job(self, job_id: str) -> dict[str, Any] | None:
        """按 id 找任务，返回只读快照（要改就走 update_job 才会落盘）。"""
        with self._lock:
            for job in reversed(self._load()["jobs"]):
                if job.get("id") == job_id:
                    return dict(job)
        return None

    def add_job(self, job: dict[str, Any]) -> None:
        with self._lock:
            doc = self._load()
            doc["jobs"].append(job)
            del doc["jobs"][:-MAX_JOBS]
            self._flush()

    def update_job(self, job_id: str, **fields: Any) -> dict[str, Any] | None:
        with self._lock:
            doc = self._load()
            for job in reversed(doc["jobs"]):
                if job.get("id") == job_id:
                    job.update(fields)
                    self._flush()
                    return job
        return None
