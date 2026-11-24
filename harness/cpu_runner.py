#!/usr/bin/env python3
"""本地 CPU 执行器：真子进程、进程组、超时和 rlimit。**只用标准库**。

它**不是沙箱**：子进程与 harness 同 UID，能读宿主文件、能联网。这里只做
“误伤隔离”——独立工作目录、清洗环境变量、`-I` 忽略 user site / PYTHONPATH、
POSIX rlimit。真正隔离需要容器 / systemd slice / firejail，非 stdlib 范围。

唯一入口::

    run_source(src, name, argv, workdir=..., timeout=..., artifact_path=...,
               limits=..., on_spawn=..., abort=...)

返回值与 `remote_runner` 的执行结果同形状，再由 `extract_local()` 收尾。
"""

from __future__ import annotations

import json
import os
import resource
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

CPU_LOG_CAP_BYTES = 1024 * 1024
MAX_ARTIFACT_BYTES = 2 * 1024 * 1024
DEFAULT_LIMITS = {
    "mem_bytes": 4 * 1024**3,
    "fsize_bytes": 256 * 1024**2,
    "nofile": 256,
}
TERM_GRACE_S = 2.0
TRUNCATED_MARK = "\n…(truncated)\n"


def build_env(workdir: Path, artifact_path: Path | None = None) -> dict[str, str]:
    """从零重建环境变量白名单；父进程的 token / 配置 / PYTHONPATH 一律不继承。"""
    env = {
        "PATH": "/usr/local/bin:/usr/bin:/bin",
        "LANG": os.environ.get("LANG") or "C.UTF-8",
        "LC_ALL": os.environ.get("LC_ALL") or os.environ.get("LANG") or "C.UTF-8",
        "PYTHONUNBUFFERED": "1",
        "HOME": str(workdir),
        "TMPDIR": str(workdir / "tmp"),
        "COLAB_LAB_DEVICE": "cpu",
    }
    if artifact_path is not None:
        env["COLAB_LAB_OUT"] = str(artifact_path)
    return env


# 通过一个极小的启动器在 exec 之前设 rlimit，而不是用 preexec_fn。
# preexec_fn 在 fork 后、exec 前运行，而 harness 是多线程的：此时若别的线程持有
# malloc/导入锁，子进程可能死锁（Python 文档明确警告）。启动器只是另一个普通的
# exec，不在 fork 钩子里做任何事。
_LIMIT_LAUNCHER = r"""
import os, resource, sys
for which, soft, hard in %r:
    try:
        resource.setrlimit(which, (soft, hard))
    except Exception:
        pass
os.execv(sys.executable, [sys.executable, "-I", "-B", "-u", "source.py"] + sys.argv[1:])
"""


def _limit_pairs(limits: dict[str, Any] | None, timeout: int) -> list[tuple[int, int, int]] | None:
    """把限制展开成 (resource, soft, hard)；非 POSIX 返回 None。"""
    if os.name != "posix":
        return None
    limits = {**DEFAULT_LIMITS, **(limits or {})}
    cpu_soft = max(1, int(timeout) + 5)
    cpu_hard = cpu_soft + 5
    return [
        (resource.RLIMIT_CPU, cpu_soft, cpu_hard),
        (resource.RLIMIT_AS, int(limits["mem_bytes"]), int(limits["mem_bytes"])),
        (resource.RLIMIT_FSIZE, int(limits["fsize_bytes"]), int(limits["fsize_bytes"])),
        (resource.RLIMIT_NOFILE, int(limits["nofile"]), int(limits["nofile"])),
        (resource.RLIMIT_CORE, 0, 0),
    ]


def terminate_group(proc: subprocess.Popen, grace_s: float = TERM_GRACE_S) -> None:
    """先 SIGTERM 整个进程组，宽限期后 SIGKILL。绝不向单个 pid 发信号。

    注意：只 `wait()` 父进程是不够的 —— 子进程可能忽略 SIGTERM，而父进程先退出。
    `start_new_session=True` 保证 pgid == 子进程 pid，而且**组长退出后 pgid 仍然有效**，
    只要组里还有成员。所以这里直接用 proc.pid，不依赖 getpgid（组长已退出时它会失败，
    从而漏掉后台子孙）。
    """
    pgid = proc.pid
    try:
        os.killpg(pgid, signal.SIGTERM)
    except (ProcessLookupError, PermissionError):
        return
    deadline = time.monotonic() + max(0.0, grace_s)
    while time.monotonic() < deadline:
        if proc.poll() is None:
            try:
                proc.wait(timeout=0.05)
            except subprocess.TimeoutExpired:
                pass
        try:
            os.killpg(pgid, 0)
        except ProcessLookupError:
            return
        except PermissionError:  # pragma: no cover - 同 UID 不该出现
            return
        time.sleep(0.02)
    try:
        os.killpg(pgid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:  # pragma: no cover - SIGKILL 后不该发生
        pass


def _read_capped(path: Path) -> tuple[str, bool]:
    try:
        size = path.stat().st_size
        with path.open("rb") as f:
            raw = f.read(CPU_LOG_CAP_BYTES)
    except OSError:
        return "", False
    truncated = size > CPU_LOG_CAP_BYTES
    text = raw.decode("utf-8", errors="replace")
    if truncated:
        text += TRUNCATED_MARK
    return text, truncated


def run_source(
    src: str,
    name: str,
    argv: list[str] | None = None,
    *,
    workdir: str | Path,
    timeout: int = 300,
    artifact_path: str | Path | None = None,
    limits: dict[str, Any] | None = None,
    on_spawn: Callable[[subprocess.Popen], None] | None = None,
    abort: Any = None,
) -> dict[str, Any]:
    """把源码写进 workdir/source.py，用隔离环境跑成子进程。"""
    workdir = Path(workdir)
    workdir.mkdir(parents=True, exist_ok=True)
    os.chmod(workdir, 0o700)
    (workdir / "tmp").mkdir(exist_ok=True)
    os.chmod(workdir / "tmp", 0o700)
    source_path = workdir / "source.py"
    source_path.write_text(src)
    os.chmod(source_path, 0o600)

    artifact = Path(artifact_path) if artifact_path is not None else None
    pairs = _limit_pairs(limits, timeout)
    if pairs is not None:
        cmd = [sys.executable, "-I", "-B", "-u", "-c",
               _LIMIT_LAUNCHER % (pairs,), *(argv or [])]
    else:
        cmd = [sys.executable, "-I", "-B", "-u", "source.py", *(argv or [])]
    stdout_path = workdir / "stdout.log"
    stderr_path = workdir / "stderr.log"
    env = build_env(workdir, artifact)
    t0 = time.monotonic()
    timed_out = False
    aborted = False

    with stdout_path.open("wb") as out_f, stderr_path.open("wb") as err_f:
        proc = subprocess.Popen(
            cmd,
            cwd=str(workdir),
            stdin=subprocess.DEVNULL,
            stdout=out_f,
            stderr=err_f,
            env=env,
            start_new_session=True,
        )
        if on_spawn is not None:
            try:
                on_spawn(proc)
            except Exception:  # noqa: BLE001 - 记录句柄失败不该杀死任务
                pass
        deadline = t0 + max(1, int(timeout))
        while True:
            if abort is not None and getattr(abort, "is_set", lambda: False)():
                aborted = True
                terminate_group(proc)
                break
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                timed_out = True
                terminate_group(proc)
                break
            try:
                proc.wait(timeout=min(0.2, remaining))
                break
            except subprocess.TimeoutExpired:
                continue

    # 正常退出时也可能留下后台子孙；它们还在同一个进程组里，一并收掉，
    # 否则会逃过 workdir 清理、继续占 CPU/写文件。
    if not timed_out and not aborted:
        terminate_group(proc, grace_s=0.5)
    duration = round(time.monotonic() - t0, 3)
    if timed_out:
        rc = -9
    elif aborted:
        rc = -15
    else:
        rc = proc.returncode if proc.returncode is not None else -1
    stdout, out_truncated = _read_capped(stdout_path)
    stderr, err_truncated = _read_capped(stderr_path)
    return {
        "stdout": stdout,
        "stderr": stderr,
        "exit_code": rc,
        "timed_out": timed_out,
        "aborted": aborted,
        "duration_s": duration,
        "truncated": out_truncated or err_truncated,
        "workdir": str(workdir),
        "artifact_path": str(artifact) if artifact is not None else None,
    }


def read_artifact(path: str | Path, max_bytes: int = MAX_ARTIFACT_BYTES) -> Any:
    """读单个 JSON 产物；拒绝符号链接 / 非常规文件，超限截断成 `_unparsed`。"""
    path = Path(path)
    try:
        st = os.lstat(path)
    except OSError:
        return None
    import stat as stat_mod

    if stat_mod.S_ISLNK(st.st_mode) or not stat_mod.S_ISREG(st.st_mode):
        return None
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(path, flags)
    except OSError:
        return None
    try:
        with os.fdopen(fd, "rb") as f:
            raw = f.read(max_bytes + 1)
    except OSError:
        return None
    over = len(raw) > max_bytes
    if over:
        raw = raw[:max_bytes]
    text = raw.decode("utf-8", errors="replace")
    if over:
        return {"_truncated": True, "_unparsed": text[:2000]}
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        return {"_unparsed": text[:2000]}


def extract_local(result: dict[str, Any],
                  artifact_path: str | Path | None = None) -> dict[str, Any]:
    """与 `remote_runner.extract` 同形状：{rc, artifact, tail}。

    `run_source` 的结果里带 `artifact_path`，所以只传 result 也能读产物。
    """
    rc = result.get("exit_code")
    if rc is None:
        rc = -1
    if artifact_path is None:
        artifact_path = result.get("artifact_path")
    tail = ((result.get("stdout") or "") + (result.get("stderr") or ""))[-2000:]
    artifact = read_artifact(artifact_path) if artifact_path else None
    return {"rc": int(rc), "artifact": artifact, "tail": tail}


def make_workdir(root: str | Path, job_id: str) -> Path:
    root = Path(root)
    root.mkdir(parents=True, exist_ok=True)
    os.chmod(root, 0o700)
    return Path(tempfile.mkdtemp(prefix=f"job-{job_id}-", dir=root))


def cleanup_workdir(path: str | Path | None) -> None:
    if not path:
        return
    shutil.rmtree(path, ignore_errors=True)
