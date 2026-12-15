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
from collections.abc import Iterable
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

import config

STATE_VERSION = 1
DEFAULT_STATE = config.config_dir() / "state.json"

#: 同一个号两次分配之间的礼貌间隔。免费号不设这条会撞 412 / 触发配额惩罚。
DEFAULT_MIN_INTERVAL_S = 30.0
BACKOFF_BASE_S = 60.0
BACKOFF_CAP_S = 3600.0
MAX_JOBS = 200
#: 租约历史也会进 state.json / 公开租约文件；只保留最近的终态记录，避免无限增长。
MAX_LEASES = 200
TERMINAL_LEASE_STATUSES = frozenset({"stopped", "failed", "lost"})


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
    def from_dict(cls, d: dict[str, Any]) -> Account:
        known = {f for f in cls.__dataclass_fields__}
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


def rank(
    accounts: Iterable[Account],
    now: float,
    *,
    min_interval_s: float = DEFAULT_MIN_INTERVAL_S,
    holding: Iterable[str] = (),
) -> tuple[Account | None, list[dict[str, Any]]]:
    """挑一个号，并返回完整的候选评估表（给调度页面用）。"""
    accounts = list(accounts)  # 调用方可能传生成器；先物化，避免二次遍历为空
    holding_set = set(holding)
    rows: list[dict[str, Any]] = []
    usable: list[Account] = []
    for acc in accounts:
        ok, reason = eligibility(
            acc, now, min_interval_s=min_interval_s, holding=acc.slug in holding_set
        )
        rows.append(
            {
                "slug": acc.slug,
                "email": acc.email,
                "ok": ok,
                "reason": reason,
                "consecutive_failures": acc.consecutive_failures,
                "last_used": acc.last_used,
                "cooldown_until": acc.cooldown_until,
            }
        )
        if ok:
            usable.append(acc)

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
        doc: dict[str, Any] = {}
        if self.path.exists():
            try:
                raw = self.path.read_text()
                parsed = json.loads(raw)
            except (OSError, ValueError):
                # ValueError 覆盖 JSONDecodeError 与 UnicodeDecodeError。
                self._quarantine()
                parsed = {}
            if isinstance(parsed, dict):
                bad = any(
                    key in parsed and not isinstance(parsed[key], typ)
                    for key, typ in (("accounts", dict), ("jobs", list), ("leases", dict))
                )
                if not bad:
                    accounts = parsed.get("accounts") or {}
                    leases = parsed.get("leases") or {}
                    jobs = parsed.get("jobs") or []
                    bad = (
                        any(not isinstance(v, dict) for v in accounts.values())
                        or any(not isinstance(v, dict) for v in leases.values())
                        or any(not isinstance(v, dict) for v in jobs)
                    )
                if bad:
                    self._quarantine()
                else:
                    doc = parsed
            else:
                self._quarantine()
        doc.setdefault("version", STATE_VERSION)
        doc.setdefault("accounts", {})
        doc.setdefault("jobs", [])
        doc.setdefault("leases", {})
        # capability bootstrap 失败告警窗口（非敏感：时间戳/错误码/键名）。
        # 旧 state 文件没有该键时补空对象，读写都向后兼容。
        if not isinstance(doc.get("gitcred_capability_failures"), dict):
            doc["gitcred_capability_failures"] = {}
        self._doc = doc
        return doc

    def _quarantine(self) -> None:
        """坏文件先改名保留，再以空状态启动；绝不静默覆盖原文件。"""
        try:
            backup = self.path.with_name(
                f"{self.path.name}.corrupt-{int(time.time())}-{os.getpid()}"
            )
            os.replace(self.path, backup)
        except OSError:
            pass

    def _flush(self) -> None:
        doc = self._load()
        self.path.parent.mkdir(parents=True, exist_ok=True)
        os.chmod(self.path.parent, 0o700)
        tmp = self.path.with_name(f".{self.path.name}.tmp{os.getpid()}-{threading.get_ident()}")
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            with os.fdopen(fd, "w") as f:
                json.dump(doc, f, ensure_ascii=False, indent=2)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, self.path)
        finally:
            try:
                tmp.unlink()
            except OSError:
                pass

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

    def update(self, acc: Account) -> bool:
        """只更新已存在的账号；绝不隐式插入。

        否则 GPU job 跑完时的状态写回会把用户刚删掉的账号原地复活（而且没有凭据）。
        新账号一律走 upsert()。
        """
        with self._lock:
            doc = self._load()
            if acc.slug not in doc["accounts"]:
                return False
            doc["accounts"][acc.slug] = acc.to_dict()
            self._flush()
            return True

    # —— 任务 ——

    def jobs(
        self, limit: int = 50, *, device: str | None = None, status: str | None = None
    ) -> list[dict[str, Any]]:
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

    # —— 执行端租约（executor lease）——
    #
    # 租约占用的是 Colab 账号上唯一的 runtime 槽位，因此必须和账号状态一起
    # 持久化：admin 重启后要先恢复 keepalive，再决定是否继续把该号标记为占用。
    # 这里只存非敏感元数据；relay token / proxy token 一律不进 state。

    # —— gitcred capability 告警窗口（executor lease bootstrap） ——

    def gitcred_capability_failures(self) -> dict[str, Any]:
        """返回 capability bootstrap 失败窗口的内部状态（事件时间戳）。

        只给 executor 进程恢复/发布用；公开租约 state 文件里只有计数/最近
        失败时间与 reason，不包含凭据值。
        """
        with self._lock:
            raw = self._load().get("gitcred_capability_failures")
            return dict(raw) if isinstance(raw, dict) else {}

    def set_gitcred_capability_failures(self, state: dict[str, Any]) -> None:
        with self._lock:
            self._load()["gitcred_capability_failures"] = dict(state)
            self._flush()

    def leases(self) -> list[dict[str, Any]]:
        """全部租约的只读快照（按创建时间倒序）。"""
        with self._lock:
            rows = [dict(v) for v in self._load()["leases"].values()]
        rows.sort(key=lambda r: r.get("created") or 0.0, reverse=True)
        return rows

    def find_lease(self, lease_id: str) -> dict[str, Any] | None:
        with self._lock:
            raw = self._load()["leases"].get(lease_id)
            return dict(raw) if raw else None

    def add_lease(self, lease: dict[str, Any]) -> None:
        with self._lock:
            self._load()["leases"][lease["id"]] = dict(lease)
            self._prune_leases()
            self._flush()

    def update_lease(self, lease_id: str, **fields: Any) -> dict[str, Any] | None:
        with self._lock:
            lease = self._load()["leases"].get(lease_id)
            if lease is None:
                return None
            lease.update(fields)
            self._prune_leases()
            self._flush()
            return dict(lease)

    def update_lease_if(
        self, lease_id: str, expected_status: str, **fields: Any
    ) -> dict[str, Any] | None:
        """仅当租约仍处于 expected_status 时更新（compare-and-set）。

        bootstrap / recover 与 stop 并发时，前者不能把已经 stopping/stopped
        的租约重新写成 active。
        """
        with self._lock:
            lease = self._load()["leases"].get(lease_id)
            if lease is None or lease.get("status") != expected_status:
                return None
            lease.update(fields)
            self._prune_leases()
            self._flush()
            return dict(lease)

    def _prune_leases(self) -> None:
        """只保留最近 MAX_LEASES 条终态租约；holding 记录永不自动删除。"""
        leases = self._load()["leases"]
        excess = len(leases) - MAX_LEASES
        if excess <= 0:
            return
        terminal = sorted(
            (
                (float(v.get("created") or 0.0), k)
                for k, v in leases.items()
                if v.get("status") in TERMINAL_LEASE_STATUSES
            )
        )
        for _, lease_id in terminal[:excess]:
            leases.pop(lease_id, None)

    def remove_lease(self, lease_id: str) -> bool:
        with self._lock:
            doc = self._load()
            existed = doc["leases"].pop(lease_id, None) is not None
            if existed:
                self._flush()
            return existed
