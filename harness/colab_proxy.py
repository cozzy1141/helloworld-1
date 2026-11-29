#!/usr/bin/env python3
"""Colab backend 稳定入口代理（方案 A）。

relay 侧仍然是“每个账号一个 backend 名/端口”：

    colab-a=127.0.0.1:19002
    colab-b=127.0.0.1:19003
    colab-c=127.0.0.1:19004   (可选)

本代理监听一个稳定端口（默认 127.0.0.1:19000），``backends.json`` 只指向它。
轮转时只切换**新连接**的上游；已有连接保持原上游直到自然关闭，这样：

* exec：切换后新任务立刻走新账号；
* 会话：旧连接继续跑，等回合边界/超时后再迁移或断开；
* 上层 bridge 的 URL 永远不变，不需要改 backends.json。

控制面文件
----------
control（RotationController 原子写，v1 单目标，向后兼容）::

    {"target": "colab-b", "generation": 7, "updated": 1795300000.0}

control v2（均衡模式）::

    {"mode": "balance",
     "targets": ["colab-a", "colab-b", "colab-c"],
     "weights": {"colab-a": 1, "colab-b": 2, "colab-c": 0},
     "generation": 8, "updated": 1795300000.0}

含 ``mode == "balance"`` 时按均衡模式；否则只要含 ``target`` 就按 v1 单目标
模式跑（旧 controller 不需要改）。``generation`` 单调递增：低于已生效值的
写入被忽略，防止 stale writer 把流量切回去。

均衡模式下每条**新** TCP 连接独立选目标：权重 ``<= 0`` 的目标摘掉，在剩余
目标里取 ``_counts / weight``（实时连接数除以权重）最小的；平局取名字字典序
首个。等权时退化为“最少连接”，权重大的后端在同等连接数下更容易被选中。
粘性（proxy stickiness）：同一派发的两次调用（acp-remote 的 env PUT 与
session/new）是两条独立 TCP 连接，按连接均衡会分落不同租约，远端找不到
env 文件而 exit 2。为此 acp-remote 在两条调用上都带 ``X-Bridge-Sticky:
<trace>`` 请求头（trace 即 env 文件名里的 ``acp-<trace>``）；代理在选目标
前只偷看 HTTP 请求头（至第一个空行，0.5 秒超时），取出该头作为粘性键：
首次见到某 trace 时按正常均衡选目标并记录 pin（trace → 租约，TTL 600
秒、命中滑动续期、上限 10000 条）；同一 trace 的后续连接直接走 pin 里的
租约。pin 指向的目标不在 active 集里、或拨号失败时，pin 被清除，本次连接
关闭（不自动换上游——env 尚未落盘，换上游会造成 env 分裂），由 acp-remote
重试整次派发。无该头的连接（健康检查等）走正常均衡，旧行为不变。代理仍
只做 TCP 透传：偷看只读请求头、且读出的字节原样转发给上游，不解析业务；
偷看失败（超时/非 HTTP/超大头）时按无 hint 处理。
选中目标拨号失败时直接关闭该客户端连接、记日志，不自动换到另一个上游。
若一次 control 里所有目标权重都 <= 0（或目标列表为空/非法），保持上一个
有效目标集不变并告警，绝不切空。

status（本代理写）::

    {"version": 1, "mode": "balance",
     "target": "", "generation": 8,
     "targets": ["colab-a", "colab-b", "colab-c"],
     "weights": {"colab-a": 1, "colab-b": 2, "colab-c": 0},
     "applied_at": 1795300000.1,
     "connections": {"colab-a": 0, "colab-b": 2, "colab-c": 0},
     "updated": 1795300001.2}

``connections`` 始终是 per-backend 实时连接数；``target`` 只在单目标模式有值。

Controller 的交接顺序：

1. 新 lease READY；
2. 写 control target=新 backend，generation+1；
3. 等 status 的 generation 匹配（确认新连接已切到新上游）；
4. 更新租约公开视图（bridge 的 colab-lease.json），让准入按新 lease 计算；
5. 等 status.connections[旧 backend] == 0 或 drain_timeout，再 stop 旧 lease。

本文件只做 TCP 透传，不解析 HTTP/WebSocket/HMAC；不持有任何 token。唯一
例外是粘性：只偷看 HTTP 请求头里的 X-Bridge-Sticky，读出的字节原样转发。
"""

from __future__ import annotations

import argparse
import asyncio
import json
import logging
import math
import os
import re
import signal
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    # keepalive 用 `python3 -I` 启动；隔离模式不会把脚本目录放进 sys.path。
    sys.path.insert(0, str(HERE))

import config  # noqa: E402
import logging_setup  # noqa: E402


def now() -> float:
    return time.time()


LOG = logging_setup.get_logger("colab-proxy")


def log(msg: str, *, level: int = logging.INFO, event: str = "proxy", **fields: Any) -> None:
    LOG.log(level, msg, extra=logging_setup.make_extra(event=event, **fields))


def write_json(path: str | Path, doc: dict[str, Any]) -> None:
    """原子写 0600。失败只影响控制面可观测性，不影响转发。"""
    target = Path(path).expanduser()
    parent = target.parent
    # 只对自己新建的目录收紧权限；不能对已存在的 /tmp 之类 chmod 0700。
    if not parent.exists():
        parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        try:
            os.chmod(parent, 0o700)
        except OSError:
            pass
    else:
        parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_name(f".{target.name}.tmp{os.getpid()}-{os.urandom(4).hex()}")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, "w") as f:
            json.dump(doc, f, ensure_ascii=False, indent=2)
            f.write("\n")
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, target)
    finally:
        try:
            tmp.unlink()
        except OSError:
            pass


def read_json(path: str | Path) -> dict[str, Any] | None:
    try:
        raw = Path(path).expanduser().read_text()
    except (OSError, ValueError):
        # ValueError 覆盖 UnicodeDecodeError；非 UTF-8 控制文件必须 fail-safe。
        return None
    try:
        doc = json.loads(raw)
    except json.JSONDecodeError:
        return None
    return doc if isinstance(doc, dict) else None


# —— 粘性（proxy stickiness）——
# acp-remote 在同一派发的 env PUT 与 session/new 上都带
# ``X-Bridge-Sticky: <trace>``（trace 即 env 文件名里的 acp-<trace>），
# 代理以该头为键把两次调用 pin 到同一租约，消除 env 分裂。
STICKY_HEADER = "x-bridge-sticky"
# trace 只允许 URL/文件名/请求头都安全的字符，长度 1..128。
_STICKY_TRACE_RE = re.compile(r"^[A-Za-z0-9._\-]{1,128}$")
# pin 存活：600 秒（覆盖一次最长 workspace 推送 + env PUT + session/new），
# 命中滑动续期；表满 10000 条时不再记录新 pin。
STICKY_TTL_S = 600.0
STICKY_MAX_ENTRIES = 10000


def _extract_sticky_trace(head: bytes) -> str:
    """从 HTTP 请求头块里提取 ``X-Bridge-Sticky`` 的值（trace）。

    找不到、值非法（空/过长/含不安全字符）时返回 ``""``，调用方按无 hint
    处理。头名大小写不敏感；只取第一个出现的该头。
    """
    if not head:
        return ""
    try:
        text = head.decode("ascii", errors="strict")
    except UnicodeDecodeError:
        return ""
    for line in text.split("\r\n"):
        if ":" not in line:
            continue
        name, _, value = line.partition(":")
        if name.strip().lower() == STICKY_HEADER:
            candidate = value.strip()
            if _STICKY_TRACE_RE.match(candidate):
                return candidate
            return ""
    return ""


@dataclass(frozen=True)
class Upstream:
    name: str
    host: str
    port: int


@dataclass(frozen=True)
class Target:
    name: str
    generation: int = 0


@dataclass
class TargetSet:
    """一次 control 解析出的有效目标集。"""

    mode: str  # "single" | "balance"
    targets: list[str]  # 配置里的目标（含权重 0），用于状态展示
    weights: dict[str, int | float]
    active: list[str]  # 权重 > 0、可参与选择的目标
    single_target: str = ""  # 仅 single 模式使用


class ColabProxy:
    """单端口 TCP 代理；目标集由 control 文件驱动（v1 单目标 / v2 均衡）。"""

    def __init__(
        self,
        listen_host: str,
        listen_port: int,
        upstreams: dict[str, Upstream],
        control_path: str | Path,
        status_path: str | Path,
        *,
        default_target: str = "",
        poll_s: float = 1.0,
    ) -> None:
        if not upstreams:
            raise ValueError("至少需要一个 upstream")
        self.listen_host = listen_host
        self.listen_port = int(listen_port)
        self.upstreams = dict(upstreams)
        self.control_path = str(Path(control_path).expanduser())
        self.status_path = str(Path(status_path).expanduser())
        self.poll_s = max(0.05, float(poll_s))
        if default_target and default_target not in self.upstreams:
            # 不能把未知名字留到 _handle 里才 KeyError；那会在 try/finally
            # 之外抛异常，已接受的客户端连接永远挂着。
            raise ValueError(f"default-target 不在 upstream 里：{default_target!r}")
        self._target = Target(default_target or next(iter(self.upstreams)))
        self._mode = "single"
        self._targets: list[str] = [self._target.name]
        self._weights: dict[str, int | float] = {self._target.name: 1}
        self._active: list[str] = [self._target.name]
        self._generation = 0
        self._server: asyncio.AbstractServer | None = None
        self._poll_task: asyncio.Task | None = None
        self._conns: set[tuple[asyncio.StreamWriter, asyncio.StreamWriter]] = set()
        self._counts: dict[str, int] = {name: 0 for name in self.upstreams}
        self._closed = False
        self._last_error = ""
        self._applied_at = 0.0
        # 粘性表：trace -> (租约名, 过期时间戳)。TTL 滑动续期，见 _sticky_lookup。
        self._sticky: dict[str, tuple[str, float]] = {}
        self._sticky_ttl = STICKY_TTL_S
        self._sticky_max = STICKY_MAX_ENTRIES

    # —— 生命周期 ——

    async def start(self) -> int:
        self._server = await asyncio.start_server(self._handle, self.listen_host, self.listen_port)
        sock = self._server.sockets[0]
        self.listen_port = int(sock.getsockname()[1])
        self._poll_once()  # 启动时先应用一次 control，避免 status generation 滞后
        self._applied_at = now()
        self._write_status()
        self._poll_task = asyncio.create_task(self._poll_loop())
        log(
            f"listening {self.listen_host}:{self.listen_port} "
            f"mode={self._mode} targets={','.join(self._targets)} "
            f"upstreams={','.join(self.upstreams)}"
        )
        return self.listen_port

    async def stop(self) -> None:
        self._closed = True
        if self._poll_task is not None:
            self._poll_task.cancel()
            try:
                await self._poll_task
            except (asyncio.CancelledError, Exception):
                pass
            self._poll_task = None
        server = self._server
        self._server = None
        if server is not None:
            server.close()
        # 先关闭现有连接再等 server 关闭：handler 还在 pump 时 wait_closed()
        # 可能等待 handler 退出。3.12+ 上是否会挂起未在控制面（3.11）复现，
        # 这里按防御性写法处理。
        for cw, uw in list(self._conns):
            for w in (cw, uw):
                try:
                    w.close()
                except Exception:  # noqa: BLE001
                    pass
        self._conns.clear()
        for name in self._counts:
            self._counts[name] = 0
        if server is not None:
            await server.wait_closed()
        self._write_status()

    @property
    def target(self) -> str:
        """当前单目标名；均衡模式没有单一 target，返回空串。"""
        return self._target.name if self._mode == "single" else ""

    @property
    def mode(self) -> str:
        return self._mode

    # —— target 轮询 ——

    async def _poll_loop(self) -> None:
        while not self._closed:
            await asyncio.sleep(self.poll_s)
            try:
                self._poll_once()
            except Exception as exc:  # noqa: BLE001 — 轮询任务不能因为一次坏文件退出
                msg = f"poll error: {type(exc).__name__}: {exc}"
                if self._last_error != msg:
                    log(msg)
                    self._last_error = msg

    def _state_desc(self) -> str:
        if self._mode == "balance":
            return "balance:" + ",".join(self._targets)
        return self._target.name

    def _reject_control(self, msg: str, *, level: int = logging.INFO) -> None:
        """坏 control / 全 0 权重：记一次日志并保持上一个有效目标集。"""
        if self._last_error != msg:
            log(
                f"{msg}（保持 {self._state_desc()}）",
                level=level,
                event="control_invalid",
            )
            self._last_error = msg

    def _parse_single(self, doc: dict[str, Any]) -> TargetSet | None:
        name = str(doc.get("target") or "").strip()
        if not name or name not in self.upstreams:
            self._reject_control(f"invalid target {name!r}")
            return None
        return TargetSet(
            mode="single",
            targets=[name],
            weights={name: 1},
            active=[name],
            single_target=name,
        )

    def _parse_balance(self, doc: dict[str, Any]) -> TargetSet | None:
        raw_targets = doc.get("targets")
        if not isinstance(raw_targets, list) or not raw_targets:
            self._reject_control("invalid balance targets（空或不是列表）")
            return None
        raw_weights = doc.get("weights")
        if raw_weights is None:
            raw_weights = {}
        if not isinstance(raw_weights, dict):
            self._reject_control("invalid balance weights（不是对象）")
            return None

        targets: list[str] = []
        weights: dict[str, int | float] = {}
        for item in raw_targets:
            if not isinstance(item, str):
                self._reject_control(f"invalid balance target {item!r}")
                return None
            name = item.strip()
            if not name or name not in self.upstreams:
                self._reject_control(f"unknown balance target {name!r}")
                return None
            if name in weights:
                continue  # 重复目标只保留第一次出现
            raw_weight = raw_weights.get(name, 1)
            if isinstance(raw_weight, bool) or not isinstance(raw_weight, (int, float)):
                self._reject_control(f"invalid weight for {name!r}: {raw_weight!r}")
                return None
            weights[name] = raw_weight
            targets.append(name)

        active = [name for name in targets if weights[name] > 0]
        if not active:
            # 全 0 权重是运维显式“暂时摘掉所有上游”还是坏配置？不猜：不切空。
            self._reject_control(
                "all balance weights <= 0，拒绝切换到空目标集",
                level=logging.WARNING,
            )
            return None
        return TargetSet(mode="balance", targets=targets, weights=weights, active=active)

    def _poll_once(self) -> None:
        doc = read_json(self.control_path)
        if doc is None:
            # 控制文件缺失/损坏：保持上一个有效目标集（fail-safe）。
            if self._last_error != "control missing":
                log(
                    f"control missing/invalid: {self.control_path}（保持 {self._state_desc()}）"
                )
                self._last_error = "control missing"
            return
        try:
            generation = int(doc.get("generation") or 0)
        except (TypeError, ValueError):
            generation = 0
        # 已经有更新的 controller 写过更高的 generation：忽略迟到的旧写入，
        # 否则 stale writer 能把流量切回旧账号。
        if generation < self._generation:
            msg = f"stale generation {generation} < {self._generation}"
            if self._last_error != msg:
                log(f"{msg}（保持 {self._state_desc()}）")
                self._last_error = msg
            return

        mode = str(doc.get("mode") or "").strip().lower()
        if mode == "balance":
            plan = self._parse_balance(doc)
        else:
            # v1：只要含 target 就按单目标跑，旧 controller 无需改。
            plan = self._parse_single(doc)
        if plan is None:
            return  # 具体原因已在 _parse_* 里记录

        unchanged = (
            plan.mode == self._mode
            and plan.targets == self._targets
            and plan.weights == self._weights
            and generation == self._generation
            and (plan.mode != "single" or plan.single_target == self._target.name)
        )
        if unchanged:
            self._last_error = ""
            return

        self._mode = plan.mode
        self._targets = plan.targets
        self._weights = plan.weights
        self._active = plan.active
        if plan.mode == "single":
            self._target = Target(plan.single_target, generation)
        self._generation = generation
        self._applied_at = now()
        self._last_error = ""
        if plan.mode == "balance":
            log(
                "targets -> balance "
                f"[{','.join(plan.targets)}] active=[{','.join(plan.active)}] "
                f"weights={plan.weights} (generation={generation})"
            )
        else:
            log(f"target -> {plan.single_target} (generation={generation})")
        self._write_status()

    # —— 粘性 ——

    def _sticky_purge_expired(self) -> None:
        now_ts = now()
        expired = [k for k, (_, exp) in self._sticky.items() if exp <= now_ts]
        for k in expired:
            del self._sticky[k]

    def _sticky_lookup(self, trace: str) -> str | None:
        """查 pin：存在、未过期、且租约仍在 active 集里才返回租约名。

        命中时滑动续期（避免长 workspace 推送期间 pin 过期）。
        """
        if not trace:
            return None
        self._sticky_purge_expired()
        entry = self._sticky.get(trace)
        if entry is None:
            return None
        lease, _exp = entry
        if lease not in self._active:
            # 租约已不在 active 集（权重 0/被摘掉）：pin 失效，删掉。
            del self._sticky[trace]
            return None
        self._sticky[trace] = (lease, now() + self._sticky_ttl)
        return lease

    def _sticky_record(self, trace: str, lease: str) -> None:
        """记录 pin。表满时不记录新 pin（宁缺毋滥，不逐出有效 pin）。"""
        if not trace or not lease:
            return
        self._sticky_purge_expired()
        if len(self._sticky) >= self._sticky_max and trace not in self._sticky:
            return
        self._sticky[trace] = (lease, now() + self._sticky_ttl)

    def _sticky_clear(self, trace: str) -> None:
        self._sticky.pop(trace, None)

    async def _peek_head(self, creader: asyncio.StreamReader) -> bytes:
        """偷看 HTTP 请求头（至第一个空行），用于提取粘性 hint。

        只读头、不解析业务；失败（超时/非 HTTP/超大头）返回 ``b""``，
        调用方按无 hint 处理。注意：读出的字节已从流里消费掉，调用方
        须原样转发给上游。
        """
        try:
            head = await asyncio.wait_for(creader.readuntil(b"\r\n\r\n"), timeout=0.5)
        except (
            asyncio.IncompleteReadError,
            asyncio.LimitOverrunError,
            asyncio.TimeoutError,
            ConnectionError,
            OSError,
        ):
            return b""
        if len(head) > 16384:
            return b""
        return head

    def _select_target(self, sticky_trace: str = "") -> str | None:
        """为一条**新**连接选上游：最小 ``连接数 / 权重``，平局取字典序首个。

        等权 (1:1) 时退化为原来的“最少连接”，旧行为不变；权重越大，同样
        连接数下比值越小，新连接越倾向它。权重 ``<= 0`` 的目标由
        ``_parse_balance`` 摘出 ``_active``，这里再防御性跳过一次。

        粘性：``sticky_trace`` 非空时先查 pin（同一 trace 的后续连接直接
        走 pin 里的租约）；无 pin 时按正常均衡选目标并记录 pin。无 hint
        时行为与旧版完全一致。
        """
        if sticky_trace:
            pinned = self._sticky_lookup(sticky_trace)
            if pinned is not None:
                return pinned
        if self._mode == "single":
            chosen = self._target.name
        elif not self._active:
            # 正常不会发生（全 0 权重被拒绝），防御性兜底。
            return None
        else:

            def _cost(name: str) -> tuple[float, str]:
                weight = self._weights.get(name, 1.0)
                # 权重无效时按无穷大处理：绝不把新连接送给权重 <= 0 的目标。
                if (
                    isinstance(weight, bool)
                    or not isinstance(weight, (int, float))
                    or not math.isfinite(weight)
                    or weight <= 0
                ):
                    return (float("inf"), name)
                return (self._counts.get(name, 0) / float(weight), name)

            chosen = min(self._active, key=_cost)
        if sticky_trace:
            self._sticky_record(sticky_trace, chosen)
        return chosen

    # —— 转发 ——

    async def _handle(self, creader: asyncio.StreamReader, cwriter: asyncio.StreamWriter) -> None:
        # 粘性：先偷看 HTTP 请求头里的 X-Bridge-Sticky（trace），同一 trace 的
        # 两次调用（env PUT 与 session/new）路由到同一租约，消除 env 分裂。
        # 偷看失败则无 hint，走正常均衡；偷看读出的字节须原样转发给上游。
        head = await self._peek_head(creader)
        trace = _extract_sticky_trace(head)
        name = self._select_target(sticky_trace=trace)
        up = self.upstreams.get(name) if name is not None else None
        if up is None or self._closed:
            cwriter.close()
            try:
                await cwriter.wait_closed()
            except Exception:  # noqa: BLE001
                pass
            return
        try:
            ureader, uwriter = await asyncio.open_connection(up.host, up.port)
        except (OSError, ValueError, OverflowError) as exc:
            # 粘性目标拨号失败：清除 pin，让重试重新均衡；不自动换上游
            # （env 尚未落盘，换上游会造成 env 分裂）。
            if trace:
                self._sticky_clear(trace)
            # 只关闭当前连接；不自动重试到另一个上游（避免掩盖后端故障）。
            log(
                f"connect {up.name} {up.host}:{up.port} failed: {exc}"
                "（关闭当前连接，不切换到其他上游）",
                level=logging.WARNING,
                event="upstream_connect_failed",
                upstream=up.name,
            )
            cwriter.close()
            try:
                await cwriter.wait_closed()
            except Exception:  # noqa: BLE001
                pass
            return

        # stop() 可能在这条连接完成握手前就清空了 _conns；不能再注册新连接。
        if self._closed:
            for w in (cwriter, uwriter):
                try:
                    w.close()
                except Exception:  # noqa: BLE001
                    pass
            return
        pair = (cwriter, uwriter)
        self._conns.add(pair)
        self._counts[up.name] = self._counts.get(up.name, 0) + 1
        self._write_status()
        try:
            if head:
                # 偷看时已消费的请求头原样转发，客户端无感知。
                uwriter.write(head)
                await uwriter.drain()
            await asyncio.gather(
                self._pump(creader, uwriter),
                self._pump(ureader, cwriter),
            )
        finally:
            self._conns.discard(pair)
            self._counts[up.name] = max(0, self._counts.get(up.name, 1) - 1)
            for w in (cwriter, uwriter):
                try:
                    w.close()
                except Exception:  # noqa: BLE001
                    pass
            self._write_status()

    @staticmethod
    async def _pump(src: asyncio.StreamReader, dst: asyncio.StreamWriter) -> None:
        try:
            while True:
                data = await src.read(65536)
                if not data:
                    break
                dst.write(data)
                await dst.drain()
        except (ConnectionError, asyncio.IncompleteReadError, OSError):
            pass
        finally:
            try:
                dst.write_eof()
            except (OSError, RuntimeError):
                pass

    # —— 状态发布 ——

    def _write_status(self) -> None:
        doc = {
            "version": 1,
            "mode": self._mode,
            "target": self._target.name if self._mode == "single" else "",
            "targets": list(self._targets),
            "weights": dict(self._weights),
            "generation": self._generation,
            "applied_at": self._applied_at or now(),
            "connections": dict(self._counts),
            "sticky": len(self._sticky),
            "updated": now(),
        }
        # generation 跟着 control 走；这里记录的是“已生效”的 generation。
        try:
            write_json(self.status_path, doc)
        except OSError as exc:
            if self._last_error != str(exc):
                log(
                    f"write status failed: {exc}",
                    level=logging.WARNING,
                    event="status_write_failed",
                )
                self._last_error = str(exc)


def parse_listen(value: str) -> tuple[str, int]:
    host, _, port = value.rpartition(":")
    if not host or not port.isdigit() or not (0 <= int(port) <= 65535):
        raise argparse.ArgumentTypeError("listen 格式应为 host:port（端口 0..65535）")
    return host, int(port)


def parse_upstream(value: str) -> Upstream:
    name, sep, addr = value.partition("=")
    if not sep or not name:
        raise argparse.ArgumentTypeError("upstream 格式应为 name=host:port")
    host, _, port = addr.rpartition(":")
    if not host or not port.isdigit() or not (1 <= int(port) <= 65535):
        raise argparse.ArgumentTypeError("upstream 地址格式应为 host:port（端口 1..65535）")
    return Upstream(name=name, host=host, port=int(port))


async def serve(args: argparse.Namespace) -> None:
    upstreams = {u.name: u for u in args.upstream}
    host, port = args.listen
    proxy = ColabProxy(
        host,
        port,
        upstreams,
        args.control,
        args.status,
        default_target=args.default_target,
        poll_s=args.poll,
    )
    await proxy.start()
    log(
        f"listening on {host}:{port}",
        event="proxy_start",
        upstreams=sorted(upstreams),
        default_target=args.default_target,
    )

    loop = asyncio.get_running_loop()
    stop = asyncio.Event()
    for sig in (signal.SIGTERM, signal.SIGINT):
        try:
            loop.add_signal_handler(sig, stop.set)
        except (NotImplementedError, RuntimeError):
            pass
    await stop.wait()
    log("shutting down", event="proxy_stop")
    await proxy.stop()


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Colab backend 稳定入口 TCP 代理")
    ap.add_argument(
        "--listen",
        type=parse_listen,
        default=("127.0.0.1", 19000),
        help="监听地址，默认 127.0.0.1:19000",
    )
    ap.add_argument(
        "--upstream",
        type=parse_upstream,
        action="append",
        required=True,
        help="name=host:port，可重复；如 colab-a=127.0.0.1:19002",
    )
    ap.add_argument(
        "--control",
        default=str(Path.home() / ".local" / "state" / "colab-lab" / "colab-proxy.json"),
        help="RotationController 写入的 target 控制文件",
    )
    ap.add_argument(
        "--status",
        default=str(Path.home() / ".local" / "state" / "colab-lab" / "colab-proxy-status.json"),
        help="代理写出的生效状态/连接数",
    )
    ap.add_argument(
        "--default-target", default="", help="control 缺失时的初始 target；默认第一个 upstream"
    )
    ap.add_argument("--poll", type=float, default=1.0, help="control 轮询间隔（秒）")
    ap.add_argument(
        "--log-dir",
        default=config.log_dir(),
        help=f"结构化日志目录（默认 {logging_setup.default_log_dir()}）",
    )
    ap.add_argument(
        "--log-level",
        default=config.log_level_name() or logging_setup.DEFAULT_LEVEL,
        help="日志级别（默认 INFO）",
    )
    ap.add_argument(
        "--log-no-console", action="store_true", help="不往 stderr 打日志（后台守护用）"
    )
    ap.add_argument("--log-max-bytes", type=int, default=None, help="单个日志文件上限")
    ap.add_argument("--log-backups", type=int, default=None, help="轮转保留份数")
    args = ap.parse_args(argv)
    try:
        logging_setup.configure(
            "colab-proxy",
            log_dir=args.log_dir,
            level=args.log_level,
            console=False if args.log_no_console else None,
            max_bytes=args.log_max_bytes,
            backups=args.log_backups,
        )
    except (OSError, ValueError) as exc:
        print(f"日志配置失败：{exc}", file=sys.stderr)
        return 2
    try:
        asyncio.run(serve(args))
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
