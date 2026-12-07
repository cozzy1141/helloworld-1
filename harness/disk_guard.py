#!/usr/bin/env python3
"""进程侧磁盘韧性（ENOSPC）容错写封装 —— 2026-12-07 控制面磁盘写满事故的进程侧硬化。

事故复盘：2026-12-07 11:05 控制面磁盘写满时，Kaggle 控制器因 ENOSPC 写
``kaggle-lease-state.json`` 失败抛 Traceback 崩溃，靠监督重启恢复。磁盘侧
已有四层防护，本模块做进程侧韧性。

设计契约（所有控制器/harness 状态写统一走本封装）：

- 原子写：tmp 文件 + fsync + ``os.replace`` 原子替换；任何失败（含 ENOSPC）
  都在 finally 里清理 tmp，目标文件保持上一版完整，不留半截文件。
- ENOSPC（及 EDQUOT）先指数退避重试：``base_s * 2^n`` 封顶 ``max_s``，
  ``max_retries`` 次后放弃本轮落盘。时钟与 sleep 可注入——测试用假时钟/假
  sleep 记录退避序列，禁止用真实 sleep 凑绿。
- 重试耗尽进入降级（degraded）：内存态接管成为权威状态，``write`` 只更新
  内存并返回 False，进程不崩、不抛；已确认的 REGISTER/claim 语义保存在内存态。
- 降级期间只做只读轮询探测（同样退避限频，不反复写盘）；磁盘空间恢复后
  自动把最近一次内存态补写落盘，并记录降级区间（degraded_from / recovered_at /
  degraded_s / probe_attempts）到 ``intervals`` 与日志。
- 读侧配合：持有 writer 的存储类在降级时以内存态为准（见各模块的 _load）。
"""

from __future__ import annotations

import errno
import json
import logging
import os
import time
from pathlib import Path
from typing import Any, Callable

#: 磁盘满类错误号（ENOSPC=28 无空间，EDQUOT=122 超出配额）。
ENOSPC_ERRNOS = frozenset({errno.ENOSPC, errno.EDQUOT})

DEFAULT_MAX_RETRIES = 4
DEFAULT_BASE_BACKOFF_S = 0.5
DEFAULT_MAX_BACKOFF_S = 8.0


def is_disk_full_error(exc: BaseException) -> bool:
    """是否磁盘满类 OSError（ENOSPC/EDQUOT）。"""
    return isinstance(exc, OSError) and exc.errno in ENOSPC_ERRNOS


def atomic_write_bytes(path: str | Path, data: bytes, *, mode: int = 0o600) -> None:
    """原子写字节：tmp + fsync + os.replace。

    任何失败（含 ENOSPC）都清理 tmp，目标文件保持旧版完整，绝不留下半截文件。
    调用方应捕获 OSError 做退避/降级（见 ResilientStateWriter）。
    """
    target = Path(path).expanduser()
    parent = target.parent
    parent.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(parent, 0o700)
    except OSError:
        pass
    tmp = target.with_name(f".{target.name}.tmp{os.getpid()}-{os.urandom(4).hex()}")
    try:
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
        try:
            os.write(fd, data)
            os.fsync(fd)
        finally:
            os.close(fd)
        os.replace(tmp, target)
    finally:
        try:
            tmp.unlink()
        except OSError:
            pass
    try:
        os.chmod(target, mode)
    except OSError:
        pass


def atomic_write_json(
    path: str | Path, doc: Any, *, trailing_newline: bool = False, mode: int = 0o600
) -> None:
    """原子写 JSON（默认与既有状态文件格式一致：无尾换行、indent=2、0600）。"""
    text = json.dumps(doc, ensure_ascii=False, indent=2, allow_nan=False)
    if trailing_newline:
        text += "\n"
    atomic_write_bytes(path, text.encode("utf-8"), mode=mode)


class ExponentialBackoff:
    """指数退避序列：delay = min(max_s, base_s * 2^attempt)。

    ``sleep``/``monotonic`` 可注入；``max_retries=None`` 表示不限次数（用于降级后的
    只读轮询探测）。测试里传假 sleep，断言退避序列而不真实睡眠。
    """

    def __init__(
        self,
        *,
        sleep: Callable[[float], None] = time.sleep,
        monotonic: Callable[[], float] = time.monotonic,
        base_s: float = DEFAULT_BASE_BACKOFF_S,
        max_s: float = DEFAULT_MAX_BACKOFF_S,
        max_retries: int | None = DEFAULT_MAX_RETRIES,
    ) -> None:
        self._sleep = sleep
        self._monotonic = monotonic
        self.base_s = float(base_s)
        self.max_s = float(max_s)
        self.max_retries = max_retries
        self.attempts = 0

    def monotonic(self) -> float:
        return self._monotonic()

    def reset(self) -> None:
        self.attempts = 0

    def next_delay(self) -> float | None:
        """下一次重试前应等待的秒数；超过 max_retries 返回 None（放弃）。"""
        if self.max_retries is not None and self.attempts >= self.max_retries:
            return None
        delay = min(self.max_s, self.base_s * (2 ** self.attempts))
        self.attempts += 1
        return delay

    def wait(self, delay: float) -> None:
        self._sleep(delay)


class ResilientStateWriter:
    """单个状态文件的容错写封装（契约见模块 docstring）。

    用法：存储类持有 writer，``_save(doc)`` 改为 ``self._writer.write(doc)``；
    ``_load`` 在 ``writer.degraded`` 时以内存态 ``writer.memory`` 为准。
    """

    def __init__(
        self,
        path: str | Path,
        *,
        label: str = "",
        now: Callable[[], float] = time.time,
        sleep: Callable[[float], None] = time.sleep,
        monotonic: Callable[[], float] = time.monotonic,
        max_retries: int | None = DEFAULT_MAX_RETRIES,
        base_backoff_s: float = DEFAULT_BASE_BACKOFF_S,
        max_backoff_s: float = DEFAULT_MAX_BACKOFF_S,
        logger: logging.Logger | None = None,
        serialize: Callable[[Any], bytes] | None = None,
        atomic_write: Callable[[Path, Any], None] | None = None,
    ) -> None:
        self.path = Path(path).expanduser()
        self.label = label or self.path.name
        self._now = now
        self._monotonic = monotonic
        self._log = logger or logging.getLogger("colab_lab.disk_guard")
        self._serialize = serialize or (
            lambda doc: json.dumps(doc, ensure_ascii=False, indent=2, allow_nan=False).encode("utf-8")
        )
        #: 可替换的落盘函数（接收 path/doc）；用于保留既有模块的原子写接缝。
        self._atomic_write = atomic_write
        self._backoff = ExponentialBackoff(
            sleep=sleep,
            monotonic=monotonic,
            base_s=base_backoff_s,
            max_s=max_backoff_s,
            max_retries=max_retries,
        )
        self._probe_backoff = ExponentialBackoff(
            sleep=sleep,
            monotonic=monotonic,
            base_s=base_backoff_s,
            max_s=max_backoff_s,
            max_retries=None,  # 降级后只读轮询不放弃
        )
        #: 降级期间的权威内存态（None 表示尚未降级或无待写内容）。
        self._memory: Any = None
        self._degraded = False
        self._degraded_from = 0.0
        self._probe_attempts = 0
        self._next_probe_mono = 0.0
        #: 已结束的降级区间记录（恢复后自动补写时追加）。
        self.intervals: list[dict[str, Any]] = []

    # —— 状态 ——

    @property
    def degraded(self) -> bool:
        return self._degraded

    @property
    def memory(self) -> Any:
        return self._memory

    def status(self) -> dict[str, Any]:
        return {
            "label": self.label,
            "path": str(self.path),
            "degraded": self._degraded,
            "degraded_from": self._degraded_from if self._degraded else 0.0,
            "pending_in_memory": self._degraded and self._memory is not None,
            "intervals": [dict(i) for i in self.intervals],
        }

    # —— 写 ——

    def _write_doc(self, doc: Any) -> None:
        if self._atomic_write is not None:
            self._atomic_write(self.path, doc)
        else:
            atomic_write_bytes(self.path, self._serialize(doc))

    def write(self, doc: Any) -> bool:
        """写 doc；本调用最终落盘成功返回 True，降级只写内存返回 False。对 OSError 不抛出。"""
        if self._degraded:
            self._memory = doc
            self._probe()
            return not self._degraded
        self._backoff.reset()
        while True:
            try:
                self._write_doc(doc)
                return True
            except OSError as exc:
                delay = self._backoff.next_delay()
                if delay is None:
                    self._enter_degraded(doc, exc)
                    return False
                self._log.warning(
                    "disk_guard_write_retry label=%s path=%s attempt=%d errno=%s delay=%.3f",
                    self.label, self.path, self._backoff.attempts, exc.errno, delay,
                )
                self._backoff.wait(delay)

    def poll(self) -> bool:
        """降级期间的只读轮询探测；恢复返回 True。非降级时为空操作返回 False。"""
        if not self._degraded:
            return False
        return self._probe()

    # —— 内部 ——

    def _enter_degraded(self, doc: Any, exc: OSError) -> None:
        self._degraded = True
        self._degraded_from = self._now()
        self._memory = doc
        self._probe_attempts = 0
        self._probe_backoff.reset()
        self._next_probe_mono = self._monotonic()
        self._log.warning(
            "disk_guard_degraded label=%s path=%s errno=%s disk_full=%s degraded_from=%.3f "
            "(内存态接管，只读轮询等恢复)",
            self.label, self.path, exc.errno, is_disk_full_error(exc), self._degraded_from,
        )

    def _probe(self) -> bool:
        """退避限频的恢复探测；成功则补写内存态并记录降级区间。"""
        mono = self._monotonic()
        if mono < self._next_probe_mono:
            return False
        delay = self._probe_backoff.next_delay()
        assert delay is not None  # max_retries=None 不会耗尽
        self._next_probe_mono = mono + delay
        self._probe_attempts += 1
        doc = self._memory if self._memory is not None else {}
        try:
            self._write_doc(doc)
        except OSError as exc:
            self._log.warning(
                "disk_guard_probe_failed label=%s path=%s errno=%s attempt=%d",
                self.label, self.path, exc.errno, self._probe_attempts,
            )
            return False
        recovered_at = self._now()
        interval = {
            "label": self.label,
            "path": str(self.path),
            "degraded_from": self._degraded_from,
            "recovered_at": recovered_at,
            "degraded_s": round(recovered_at - self._degraded_from, 3),
            "probe_attempts": self._probe_attempts,
        }
        self.intervals.append(interval)
        self._degraded = False
        self._memory = None
        self._probe_backoff.reset()
        self._log.warning(
            "disk_guard_recovered label=%s path=%s degraded_s=%.3f probe_attempts=%d (已自动补写内存态)",
            self.label, self.path, interval["degraded_s"], self._probe_attempts,
        )
        return True
