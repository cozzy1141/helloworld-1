"""SNT1 survival event log (skeleton)."""
"""SNT1 生存日志：事件 schema + JSONL 追加写入器 + 折叠 + sessions join。

设计契约（与 SNT-2 估计器对齐）：
- 事件源为 append-only JSONL，每行一个事件，字段：
  ts(epoch float), ts_iso, provider, account, lease_id, seq(每租约单调), event, data{}。
- 写入器幂等：同一 (lease_id, seq) 重复写入为空操作（返回 False）。
- 每行写入后 flush + fsync；打开时修复截断尾行（读侧容忍，写侧截断）。
- 折叠（fold）把一条租约的事件序列聚合成完整生存记录。
- 会话桥接：sessions.jsonl 按 lease_id join，checkpoint_loss_min 为近似口径。
- 所有写入失败只记日志，绝不阻断租约主流程（见 record()）。
"""

from __future__ import annotations

import json
import os
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable

# —— 事件名 ——
EVENT_REGISTER_START = "register_start"  # 起租：push/deploy/create 落地
EVENT_QUEUED = "queued"                  # 观察到排队/部署中
EVENT_RUNNING = "running"                # 平台侧已 running（kaggle kernel running）
EVENT_ACTIVE = "active"                  # 注册完成（bridge serve 心跳到位）
EVENT_WAKE = "wake"                      # modelscope sleeping 唤醒（同代重建）
EVENT_ALIVE = "alive"                    # 存活心跳（探活成功）
EVENT_DRAINING = "draining"              # 主动排空开始
EVENT_DEATH = "death"                    # 终态：退休/丢失
EVENT_SUCCESSOR = "successor_start"      # 接班租约已起（写在旧租约上）

PROVIDERS = ("kaggle", "colab", "modelscope")

#: 计划性退休原因（regime=planned）；其余死亡原因归 regime=lost。
PLANNED_CAUSES = frozenset({"drained", "session_max", "stopped", "rotate", "ttl", "manual"})

ENV_LOG_PATH = "SURVIVAL_LOG_PATH"
ENV_SESSIONS_PATH = "SURVIVAL_SESSIONS_PATH"
DEFAULT_FILENAME = "survival-events.jsonl"
DEFAULT_SESSIONS_FILENAME = "sessions.jsonl"


def default_log_path() -> Path:
    """默认事件日志路径：SURVIVAL_LOG_PATH 覆盖，否则 state_dir()/survival-events.jsonl。"""
    raw = os.environ.get(ENV_LOG_PATH)
    if raw:
        return Path(raw).expanduser()
    try:
        import config

        return config.state_dir() / DEFAULT_FILENAME
    except Exception:  # noqa: BLE001 — config 不可用时退回 ~/.local/state
        return Path.home() / ".local" / "state" / "colab-lab" / DEFAULT_FILENAME


def default_sessions_path() -> Path:
    raw = os.environ.get(ENV_SESSIONS_PATH)
    if raw:
        return Path(raw).expanduser()
    try:
        import config

        return config.state_dir() / DEFAULT_SESSIONS_FILENAME
    except Exception:  # noqa: BLE001
        return Path.home() / ".local" / "state" / "colab-lab" / DEFAULT_SESSIONS_FILENAME


def _iso(ts: float) -> str:
    return datetime.fromtimestamp(ts, tz=timezone.utc).isoformat(timespec="milliseconds")


def _parse_line(line: str) -> dict[str, Any] | None:
    """解析一行事件；非法行（含截断尾行）返回 None。"""
    line = line.strip()
    if not line:
        return None
    try:
        obj = json.loads(line)
    except (json.JSONDecodeError, ValueError):
        return None
    return obj if isinstance(obj, dict) else None


class SurvivalEventLog:
    """append-only JSONL 事件写入器（幂等 + fsync + 尾行截断容忍）。"""

    def __init__(self, path: str | Path):
        self.path = Path(path).expanduser()
        self._lock = threading.Lock()
        self._seqs: dict[str, int] = {}
        self._repair_tail()

    # —— 尾行修复与索引 ——

    def _repair_tail(self) -> None:
        """打开时修复文件尾部：无换行结尾的残缺行截掉，完整但无换行的行补换行。"""
        if not self.path.exists():
            return
        data = self.path.read_bytes()
        if not data:
            return
        if data.endswith(b"\n"):
            head, tail = data, b""
        else:
            cut = data.rfind(b"\n")
            head, tail = data[: cut + 1], data[cut + 1 :]
            if tail.strip():
                if _parse_line(tail.decode("utf-8", "replace")) is not None:
                    head = data + b"\n"  # 完整行缺换行：补上
                # 否则 tail 是截断行：直接丢弃（截断到 head）
            if head != data:
                tmp = self.path.with_suffix(self.path.suffix + ".tmp")
                tmp.write_bytes(head)
                os.replace(tmp, self.path)
        for line in head.decode("utf-8", "replace").splitlines():
            ev = _parse_line(line)
            if ev is None:
                continue
            lid = str(ev.get("lease_id") or "")
            seq = ev.get("seq")
            if lid and isinstance(seq, int):
                self._seqs[lid] = max(self._seqs.get(lid, 0), seq)
