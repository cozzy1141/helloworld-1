#!/usr/bin/env python3
"""把已验证的 ``executor_loader.py`` 同步到控制面**正在使用**的取源文件。

背景（5377）：bootstrap 的 loader 源码不是从租约侧读取，而是控制面在每次
``build_bootstrap()`` 时执行::

    Path(executor_loader.__file__).read_text(encoding="utf-8")

见 ``harness/executor_lease.py::_executor_bundle()``。因此控制面 checkout/镜像里
的 ``executor_loader.py`` 落后时，新租约的 bootstrap 会继续嵌入旧 loader，即使
beta 分支已经有 ``703a323``（``__EXECUTOR_UNITS__`` + ``evidence.line``）。

本工具只替换**一个**已被 bootstrap 实际读取的文件，不重启控制面进程：

1. 对候选 loader 做行为探针：用空 profile 跑一次 ``ExecutorLoader.install()``，
   要求 stdout 恰好一行 ``__EXECUTOR_UNITS__=``、同目录生成 ``evidence.line``、
   ``evidence.json`` 带 ``evidence_line`` / ``evidence_line_path``、``state.json``
   的 ``evidence_line_ok=true``；探针失败绝不覆盖。
2. 对目标文件先备份（默认 ``/tmp/executor_loader.py.bak-<sha12>-<ts>-<pid>``），
   原子替换（同目录临时文件 + fsync + ``os.replace``），保留 mode/owner。
3. 替换后再跑一次探针；失败自动还原旧字节。``--rollback`` 可用备份还原。
4. ``--check`` 只读：分别报告 source/target 的 sha256 与 evidence.line 契约。

用法（在**已合入修复的 beta checkout**里运行，target 指向控制面实际取源文件）::

    # 控制面直接跑宿主 checkout
    python3 harness/sync_executor_loader.py --check \
      --target /home/collin/colab-lab/harness/executor_loader.py
    python3 harness/sync_executor_loader.py --apply \
      --target /home/collin/colab-lab/harness/executor_loader.py

    # 控制面跑容器：通过 /proc/<pid>/root 写运行中容器的 /app
    PID=$(pgrep -f 'harness admin' | head -1)
    python3 harness/sync_executor_loader.py --apply \
      --target /proc/$PID/root/app/harness/executor_loader.py

    # 回滚（脚本会打印备份路径）
    python3 harness/sync_executor_loader.py --rollback \
      --target <同上> --backup /tmp/executor_loader.py.bak-<...>

生效边界：``_executor_bundle()`` 在每次新租约认领 / ``restart_serve`` 时重新读盘，
没有进程级缓存；替换文件后下一条新租约即生效，无需重启。已在运行的租约不会
被改写（其 bootstrap 已执行完）。本工具只解决 loader 取源；控制面其他 Python
模块的版本同步仍按原部署流程处理。

安全：不打印凭据；只接受能通过 evidence.line 行为探针的候选源码；默认
``--check``，``--apply``/``--rollback`` 必须显式给出；覆盖前必定备份。
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path

TOOL_NAME = "sync_executor_loader"
DEFAULT_LOADER_REL = Path("harness") / "executor_loader.py"
BACKUP_PREFIX = "executor_loader.py.bak"
PROBE_TIMEOUT_S = 60
EVIDENCE_LINE_NAME = "evidence.line"


class SyncError(RuntimeError):
    """同步前置/后置条件不满足（调用方应非零退出，且不得覆盖目标）。"""


_PROBE_SOURCE = r'''
import importlib.util
import json
import sys
import traceback
from pathlib import Path

loader_path = Path(sys.argv[1])
workdir = Path(sys.argv[2])
report = {
    "loader_import_ok": False,
    "install_ok": False,
    "evidence_line": False,
    "evidence_line_file": False,
    "evidence_json_line": False,
    "evidence_json_line_path": "",
    "evidence_line_ok": None,
    "stdout_units_lines": 0,
    "fatal": [],
    "error": "",
}
try:
    from importlib.machinery import SourceFileLoader

    loader = SourceFileLoader("executor_loader_sync_probe", str(loader_path))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"无法构造 import spec: {loader_path}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    report["loader_import_ok"] = True

    config = {
        "version": 1,
        "default_profile": "default",
        "profiles": {"default": {}},
    }
    state = workdir / "state"
    lines = []
    loader = module.ExecutorLoader(
        config,
        origin={"path": str(loader_path), "source": "sync-probe"},
    )
    result = loader.install(
        "default",
        installers={},
        facts={},
        state_path=state / "state.json",
        emit=lines.append,
    )
    report["install_ok"] = True
    report["fatal"] = list(result.get("fatal") or [])

    text_lines = [line for line in lines if isinstance(line, str)]
    units_lines = [line for line in text_lines if line.startswith("__EXECUTOR_UNITS__=")]
    report["stdout_units_lines"] = len(units_lines)
    report["evidence_line"] = len(units_lines) == 1

    sibling = state / "evidence.line"
    report["evidence_line_file"] = sibling.is_file()
    if sibling.is_file():
        report["evidence_line_file_sha256"] = __import__("hashlib").sha256(
            sibling.read_bytes()
        ).hexdigest()

    evidence_json = state / "evidence.json"
    if evidence_json.is_file():
        doc = json.loads(evidence_json.read_text(encoding="utf-8"))
        report["evidence_json_line"] = bool(doc.get("evidence_line"))
        report["evidence_json_line_path"] = str(doc.get("evidence_line_path") or "")

    state_json = state / "state.json"
    if state_json.is_file():
        state_doc = json.loads(state_json.read_text(encoding="utf-8"))
        report["evidence_line_ok"] = state_doc.get("evidence_line_ok")
except Exception as exc:  # noqa: BLE001 - 探针必须把失败转成 JSON，不炸 shell
    report["error"] = f"{type(exc).__name__}: {exc}"
    report["traceback"] = traceback.format_exc(limit=8)
print(json.dumps(report, sort_keys=True))
'''


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: str | Path) -> str:
    return sha256_bytes(Path(path).read_bytes())


def _abspath_no_resolve(path: str | Path) -> Path:
    """转绝对路径但**不解析 symlink**。

    ``/proc/<pid>/root/...`` 是给运行中容器写文件的路径；``Path.resolve()`` 会把
    root 链接解析成宿主根，落到错误位置。这里只做 ``abspath``。
    """
    return Path(os.path.abspath(os.path.expanduser(str(path))))


def resolve_target(args: argparse.Namespace) -> Path:
    if args.target and args.target_repo:
        raise SyncError("--target 与 --target-repo 只能给一个")
    if args.target_repo:
        return _abspath_no_resolve(Path(args.target_repo) / DEFAULT_LOADER_REL)
    if args.target:
        return _abspath_no_resolve(args.target)
    raise SyncError("缺少 --target（或 --target-repo）；不会猜测控制面取源路径")


def probe_loader(path: str | Path) -> dict:
    """在隔离子进程里真实跑一次空 profile 装载，验证 evidence.line 契约。"""
    loader_path = Path(path)
    if not loader_path.is_file():
        return {
            "loader_import_ok": False,
            "install_ok": False,
            "evidence_line": False,
            "evidence_line_file": False,
            "evidence_json_line": False,
            "evidence_line_ok": None,
            "error": f"文件不存在: {loader_path}",
        }
    with tempfile.TemporaryDirectory(prefix=TOOL_NAME + "-probe-") as tmp:
        try:
            proc = subprocess.run(
                [sys.executable, "-I", "-c", _PROBE_SOURCE, str(loader_path), tmp],
                capture_output=True,
                text=True,
                timeout=PROBE_TIMEOUT_S,
                check=False,
            )
        except (OSError, subprocess.TimeoutExpired) as exc:
            return {
                "loader_import_ok": False,
                "install_ok": False,
                "evidence_line": False,
                "evidence_line_file": False,
                "evidence_json_line": False,
                "evidence_line_ok": None,
                "error": f"{type(exc).__name__}: {exc}",
            }
    out = (proc.stdout or "").strip().splitlines()
    if not out:
        return {
            "loader_import_ok": False,
            "install_ok": False,
            "evidence_line": False,
            "evidence_line_file": False,
            "evidence_json_line": False,
            "evidence_line_ok": None,
            "error": (proc.stderr or "探针无输出").strip()[:500],
        }
    try:
        report = json.loads(out[-1])
    except ValueError:
        return {
            "loader_import_ok": False,
            "install_ok": False,
            "evidence_line": False,
            "evidence_line_file": False,
            "evidence_json_line": False,
            "evidence_line_ok": None,
            "error": f"探针输出非 JSON: {out[-1][:300]}",
        }
    if not isinstance(report, dict):
        return {
            "loader_import_ok": False,
            "install_ok": False,
            "evidence_line": False,
            "evidence_line_file": False,
            "evidence_json_line": False,
            "evidence_line_ok": None,
            "error": "探针 JSON 不是对象",
        }
    report.setdefault("error", "")
    if proc.returncode != 0 and not report.get("error"):
        report["error"] = f"探针 rc={proc.returncode}"
    return report


def evidence_contract(report: dict) -> bool:
    """候选源码是否真的会产出 evidence.line（不是只看常量字符串）。"""
    return bool(
        report.get("loader_import_ok")
        and report.get("install_ok")
        and report.get("evidence_line")
        and report.get("evidence_line_file")
        and report.get("evidence_json_line")
        and report.get("evidence_line_ok") is True
        and not report.get("fatal")
    )


def basic_contract(report: dict) -> bool:
    """回滚目标只要求 loader 能 import 并完成一次空装载（允许旧版无 evidence.line）。"""
    return bool(report.get("loader_import_ok") and report.get("install_ok"))


def _contract_line(report: dict) -> str:
    return (
        f"evidence.line={bool(report.get('evidence_line_file'))} "
        f"evidence_json_line={bool(report.get('evidence_json_line'))} "
        f"state_ok={report.get('evidence_line_ok')!r}"
        + (f" error={report.get('error')}" if report.get("error") else "")
    )


def _atomic_write_bytes(path: Path, data: bytes, *, mode: int, uid: int | None, gid: int | None) -> None:
    """同目录临时文件 + fsync + os.replace；保留 mode/owner（尽力）。"""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=path.name + ".", suffix=".tmp", dir=str(path.parent))
    tmp = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(tmp, mode)
        if uid is not None and gid is not None:
            try:
                os.chown(tmp, uid, gid)
            except PermissionError:
                pass
        os.replace(tmp, path)
        try:
            dir_fd = os.open(path.parent, os.O_DIRECTORY)
            try:
                os.fsync(dir_fd)
            finally:
                os.close(dir_fd)
        except OSError:
            pass
    except BaseException:
        try:
            tmp.unlink()
        except OSError:
            pass
        raise


def _target_meta(path: Path) -> tuple[int, int, int]:
    try:
        st = path.stat()
    except OSError:
        return 0o644, os.getuid(), os.getgid()
    return stat.S_IMODE(st.st_mode), st.st_uid, st.st_gid


def _default_backup_path(target: Path, old_sha: str) -> Path:
    stamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
    return Path(tempfile.gettempdir()) / f"{BACKUP_PREFIX}-{old_sha[:12]}-{stamp}-{os.getpid()}"


def _backup_bytes(target: Path, data: bytes, explicit: str = "") -> Path:
    path = _abspath_no_resolve(explicit) if explicit else _default_backup_path(target, sha256_bytes(data))
    if explicit and path.exists():
        raise SyncError(f"备份路径已存在，拒绝覆盖: {path}")
    _atomic_write_bytes(path, data, mode=0o600, uid=os.getuid(), gid=os.getgid())
    if path.read_bytes() != data:
        raise SyncError(f"备份校验失败: {path}")
    return path


def _install_verified(target: Path, source_bytes: bytes, backup_path: str = "") -> tuple[Path, dict]:
    old_bytes = target.read_bytes()
    old_mode, old_uid, old_gid = _target_meta(target)
    backup = _backup_bytes(target, old_bytes, backup_path)
    _atomic_write_bytes(target, source_bytes, mode=old_mode, uid=old_uid, gid=old_gid)
    try:
        report = probe_loader(target)
        if not evidence_contract(report):
            raise SyncError(f"替换后探针失败，自动还原: {_contract_line(report)}")
    except BaseException:
        _atomic_write_bytes(target, old_bytes, mode=old_mode, uid=old_uid, gid=old_gid)
        raise
    return backup, report


def _check(args: argparse.Namespace) -> int:
    target = resolve_target(args)
    source = _abspath_no_resolve(args.source)
    if not source.is_file():
        print(f"source: {source} (不存在)", file=sys.stderr)
        return 2
    source_bytes = source.read_bytes()
    source_report = probe_loader(source)
    source_ok = evidence_contract(source_report)
    print(f"source: {source}")
    print(f"  sha256: {sha256_bytes(source_bytes)}")
    print(f"  contract: {'PASS' if source_ok else 'FAIL'} ({_contract_line(source_report)})")
    if not source_ok:
        print("status: SOURCE_STALE（候选 loader 不会产出 evidence.line，拒绝同步）")
        return 1
    if not target.is_file():
        print(f"target: {target} (不存在)")
        print("status: TARGET_MISSING")
        return 1
    target_bytes = target.read_bytes()
    target_report = probe_loader(target)
    target_ok = evidence_contract(target_report)
    print(f"target: {target}")
    print(f"  sha256: {sha256_bytes(target_bytes)}")
    print(f"  contract: {'PASS' if target_ok else 'FAIL'} ({_contract_line(target_report)})")
    if target_bytes == source_bytes and target_ok:
        print("status: UP_TO_DATE")
        return 0
    if not target_ok:
        print("status: STALE（目标 loader 不产出 evidence.line；用 --apply 同步）")
    else:
        print("status: DIFFERENT（目标已产出 evidence.line 但字节不同；--apply 需 --force 防降级）")
    return 1


def _apply(args: argparse.Namespace) -> int:
    target = resolve_target(args)
    source = _abspath_no_resolve(args.source)
    if not source.is_file():
        raise SyncError(f"候选 loader 不存在: {source}")
    if not target.is_file():
        raise SyncError(f"目标 loader 不存在: {target}")
    source_bytes = source.read_bytes()
    source_report = probe_loader(source)
    if not evidence_contract(source_report):
        raise SyncError(f"候选 loader 未通过 evidence.line 探针: {_contract_line(source_report)}")
    target_bytes = target.read_bytes()
    if target_bytes == source_bytes:
        target_report = probe_loader(target)
        if evidence_contract(target_report):
            print(f"already up to date: {target} sha256={sha256_bytes(source_bytes)}")
            return 0
        raise SyncError(f"字节相同但目标探针失败: {_contract_line(target_report)}")
    target_report = probe_loader(target)
    if evidence_contract(target_report) and not args.force:
        raise SyncError(
            "目标 loader 已能产出 evidence.line 但字节与候选不同；"
            "为防降级需显式 --force（或先人工确认候选更新）"
        )
    backup, report = _install_verified(target, source_bytes, args.backup or "")
    print(f"backup: {backup}")
    print(f"installed: {target}")
    print(f"  sha256: {sha256_bytes(target.read_bytes())}")
    print(f"  contract: PASS ({_contract_line(report)})")
    print("next: 无需重启控制面；触发一条新租约后核对")
    print("      /work/.executor/evidence.line 与 evidence.json 的 evidence_line* 字段")
    return 0


def _rollback(args: argparse.Namespace) -> int:
    target = resolve_target(args)
    if not args.backup:
        raise SyncError("--rollback 需要 --backup <备份文件>")
    backup = _abspath_no_resolve(args.backup)
    if not backup.is_file():
        raise SyncError(f"备份不存在: {backup}")
    backup_bytes = backup.read_bytes()
    backup_report = probe_loader(backup)
    if not basic_contract(backup_report):
        raise SyncError(f"备份 loader 不能完成空装载，拒绝回滚: {_contract_line(backup_report)}")
    if not target.is_file():
        raise SyncError(f"目标 loader 不存在: {target}")
    old_bytes = target.read_bytes()
    mode, uid, gid = _target_meta(target)
    _atomic_write_bytes(target, backup_bytes, mode=mode, uid=uid, gid=gid)
    try:
        report = probe_loader(target)
        if not basic_contract(report):
            raise SyncError(f"回滚后探针失败: {_contract_line(report)}")
    except BaseException:
        _atomic_write_bytes(target, old_bytes, mode=mode, uid=uid, gid=gid)
        raise
    print(f"rolled back: {target}")
    print(f"  sha256: {sha256_bytes(backup_bytes)}")
    print(f"  contract: {_contract_line(report)}")
    if not evidence_contract(report):
        print("note: 该备份是旧 loader（不产出 evidence.line），仅用于撤销本次同步")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog=TOOL_NAME,
        description="同步控制面 bootstrap 实际读取的 executor_loader.py（带 evidence.line 行为探针）",
    )
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--check", action="store_true", help="只读检查 source/target 契约（默认）")
    mode.add_argument("--apply", action="store_true", help="备份后原子替换目标 loader")
    mode.add_argument("--rollback", action="store_true", help="用 --backup 还原目标 loader")
    parser.add_argument("--target", help="控制面实际取源文件路径（可指向 /proc/<pid>/root/...）")
    parser.add_argument("--target-repo", help="控制面仓库根；等价于 <repo>/harness/executor_loader.py")
    parser.add_argument(
        "--source",
        default=str(Path(__file__).with_name("executor_loader.py")),
        help="候选 loader 路径（默认与本工具同目录的 executor_loader.py）",
    )
    parser.add_argument("--backup", help="--apply 自定义备份路径 / --rollback 必填备份路径")
    parser.add_argument("--force", action="store_true", help="目标已产出 evidence.line 时仍允许覆盖")
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if not (args.apply or args.rollback):
        args.check = True
    try:
        if args.rollback:
            return _rollback(args)
        if args.apply:
            return _apply(args)
        return _check(args)
    except SyncError as exc:
        print(f"{TOOL_NAME}: {exc}", file=sys.stderr)
        return 2
    except OSError as exc:
        print(f"{TOOL_NAME}: {type(exc).__name__}: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
