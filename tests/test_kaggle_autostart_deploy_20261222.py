#!/usr/bin/env python3
"""Kaggle 控制器自启的部署形态回归：entrypoint / compose 默认 CMD / cron。

背景（PLAN:266）：宿主机或容器重启后 Kaggle 控制器没有自启。仓内已有
``docker/entrypoint.sh``（容器形态）、``harness/keepalive.sh``（cron 遗留形态）
两处接线。既有测试只读脚本文本，本文件补“真的执行入口脚本”的夹具：

* entrypoint 用隔离 ``HOME``/state/lease + PATH 里的 ``python3`` stub 真跑，
  stub 只记录 argv，不启动控制器；这样不需要 ``/app``、不需要 root，也不会
  留下常驻进程。
* compose 形态就是镜像 ``ENTRYPOINT`` + 默认 ``CMD``（不带参数运行），
  与显式 ``admin`` 形态分开钉住。
* 真实进程冷启冒烟见 ``reports/colab-kaggle-autostart-check-20261222.md``。

先失败夹具证据：把本文件放到 ``ed4611f^``（entrypoint 尚无自启段）的隔离
worktree 里运行，entrypoint 相关用例会失败（没有 ``kaggle-autostart --loop``
调用）；在当前 beta 上全部通过。报告里保留红/绿两段原文。
"""

from __future__ import annotations

import json
import os
import shlex
import subprocess
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ENTRYPOINT = ROOT / "docker" / "entrypoint.sh"
KEEPALIVE = ROOT / "harness" / "keepalive.sh"

WAIT_S = 5.0


def _stub_python(tmp_path: Path) -> Path:
    """PATH 里的 python3 stub：只把 argv 追加到 $CAPTURE，不执行任何模块。"""
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    stub = bin_dir / "python3"
    stub.write_text(
        "#!/usr/bin/env bash\n"
        "printf '%s\\n' \"$*\" >> \"$CAPTURE\"\n"
        "exit 0\n",
        encoding="utf-8",
    )
    stub.chmod(0o755)
    return bin_dir


def _run_entrypoint(
    tmp_path: Path,
    *args: str,
    mode: str = "auto",
    with_lease: bool = True,
) -> tuple[subprocess.CompletedProcess[str], list[str]]:
    """真跑 entrypoint：只把脚本里的 ``cd /app`` 重定向到本仓。

    通过预定义 ``cd`` shell 函数替换硬编码的 ``/app``，其余每一行都是仓内
    原脚本；``python3`` 是 stub，故不会拉起真实控制器。
    """
    home = tmp_path / "home"
    home.mkdir()
    state = tmp_path / "state"
    lease = tmp_path / "kaggle-lease.json"
    if with_lease:
        lease.write_text(
            json.dumps({"version": 1, "updated": 1, "leases": []}),
            encoding="utf-8",
        )
    capture = tmp_path / "capture.txt"
    capture.write_text("", encoding="utf-8")
    bin_dir = _stub_python(tmp_path)

    env = dict(os.environ)
    env.update(
        {
            "PATH": f"{bin_dir}{os.pathsep}{env.get('PATH', '')}",
            "HOME": str(home),
            "COLAB_LAB_STATE": str(state),
            "KAGGLE_LEASE_FILE": str(lease),
            "COLAB_LAB_KAGGLE_AUTOSTART": mode,
            "CAPTURE": str(capture),
            "REPO": str(ROOT),
        }
    )
    quoted = " ".join(shlex.quote(a) for a in args)
    script = (
        'cd() { if [ "$1" = "/app" ]; then builtin cd "$REPO"; '
        'else builtin cd "$@"; fi; }; '
        f'source "$REPO/docker/entrypoint.sh" {quoted}'
    )
    proc = subprocess.run(
        ["bash", "-c", script],
        env=env,
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=30,
        check=False,
    )
    deadline = time.time() + WAIT_S
    lines: list[str] = []
    while time.time() < deadline:
        lines = capture.read_text(encoding="utf-8").splitlines()
        if any("kaggle-autostart --loop" in line for line in lines):
            break
        time.sleep(0.05)
    return proc, lines


def _autostart_lines(lines: list[str]) -> list[str]:
    return [line for line in lines if "kaggle-autostart --loop" in line]


def _admin_lines(lines: list[str]) -> list[str]:
    return [line for line in lines if "harness admin" in line]


def test_entrypoint_admin_form_starts_exactly_one_loop_with_shared_paths(tmp_path):
    proc, lines = _run_entrypoint(tmp_path, "admin", "--help")

    assert proc.returncode == 0, proc.stderr
    auto = _autostart_lines(lines)
    assert len(auto) == 1, lines
    line = auto[0]
    assert "--root /app" in line
    assert f"--lease-file {tmp_path / 'kaggle-lease.json'}" in line
    assert f"--state-dir {tmp_path / 'state'}" in line
    assert f"--log {tmp_path / 'state' / 'logs' / 'kaggle-controller.log'}" in line
    assert "--interval 60" in line
    assert _admin_lines(lines) == ["-m harness admin --help"]


def test_entrypoint_compose_default_cmd_form_starts_autostart(tmp_path):
    """compose 不写 command 时走镜像 CMD；entrypoint 无参数形态必须自启。"""
    proc, lines = _run_entrypoint(tmp_path)

    assert proc.returncode == 0, proc.stderr
    assert _admin_lines(lines) == [
        "-m harness admin --host 0.0.0.0 --port 8790"
    ], lines
    auto = _autostart_lines(lines)
    assert len(auto) == 1, lines
    assert "--root /app" in auto[0]


def test_entrypoint_auto_without_lease_does_not_start(tmp_path):
    proc, lines = _run_entrypoint(tmp_path, "admin", "--help", with_lease=False)

    assert proc.returncode == 0, proc.stderr
    assert _admin_lines(lines) == ["-m harness admin --help"]
    assert _autostart_lines(lines) == []


def test_entrypoint_explicit_off_does_not_start_even_with_lease(tmp_path):
    proc, lines = _run_entrypoint(tmp_path, "admin", "--help", mode="0")

    assert proc.returncode == 0, proc.stderr
    assert _admin_lines(lines) == ["-m harness admin --help"]
    assert _autostart_lines(lines) == []


def test_entrypoint_explicit_on_starts_without_lease(tmp_path):
    proc, lines = _run_entrypoint(
        tmp_path, "admin", "--help", mode="1", with_lease=False
    )

    assert proc.returncode == 0, proc.stderr
    assert len(_autostart_lines(lines)) == 1, lines


def test_compose_contract_is_image_entrypoint_plus_admin_cmd():
    """compose 形态依赖 Dockerfile 的 ENTRYPOINT/CMD 契约，不允许被文档漂移。"""
    dockerfile = (ROOT / "Dockerfile").read_text(encoding="utf-8")
    entrypoint = ENTRYPOINT.read_text(encoding="utf-8")

    assert 'ENTRYPOINT ["/usr/local/bin/entrypoint"]' in dockerfile
    assert 'CMD ["admin", "--host", "0.0.0.0", "--port", "8790"]' in dockerfile
    assert "cd /app" in entrypoint
    assert 'exec python3 -m harness "$@"' in entrypoint


def test_cron_keepalive_block_invokes_same_guard_with_paths_and_closed_lock_fd():
    text = KEEPALIVE.read_text(encoding="utf-8")
    block = text.split("# ——— Kaggle 租约控制器自启/看门狗", 1)[1]
    block = block.split("\nif ! pgrep", 1)[0]

    assert 'python3 "$ROOT/harness/kaggle_autostart.py"' in block
    for arg in (
        '--root "$ROOT"',
        '--lease-file "$KAGGLE_LEASE_FILE"',
        '--state-dir "$STATE"',
        '--log "$LOG_DIR/kaggle-controller.log"',
        "9>&-",
    ):
        assert arg in block, arg
