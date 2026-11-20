#!/usr/bin/env python3
"""把本地 harness 脚本送到 Colab runtime 上跑，并回收 stdout / 退出码。

复用 mcp-server-colab-exec 的 `_run_on_colab`：它负责 分配 -> keepalive -> kernel -> 执行 -> 释放，
失败路径也会 unassign（不留孤儿 runtime，免费号尤其重要）。

用法:
    python3 run_remote.py colab-lab/harness/env_report.py --out /tmp/env.json
    python3 run_remote.py colab-lab/harness/bench_matmul.py --quick
"""

from __future__ import annotations

import re
import sys
import time
from pathlib import Path

import colab_auth  # 先装桥，再 import server：取 token 走 vault，不碰明文文件

colab_auth.install()
from mcp_server_colab_exec.colab_runtime import get_credentials  # noqa: E402
from mcp_server_colab_exec.server import _run_on_colab  # noqa: E402

REMOTE_TEMPLATE = """\
import sys, traceback
SRC = {src!r}
NAME = {name!r}
ARGV = {argv!r}

rc = 0
try:
    sys.argv = [NAME] + ARGV
    exec(compile(SRC, NAME, "exec"), {{"__name__": "__main__", "__file__": NAME}})
except SystemExit as e:
    rc = int(e.code or 0)
except BaseException:
    traceback.print_exc()
    rc = 1

# 把 --out 指的文件也一并回传（runtime 释放后文件就没了，证据要现在拿）
if "--out" in ARGV:
    try:
        p = ARGV[ARGV.index("--out") + 1]
        print("__PI_ARTIFACT__ " + p)
        print(open(p).read())
        print("__PI_ARTIFACT_END__")
    except Exception as e:
        print("artifact read failed:", e)
print("__PI_EXIT__", rc)
"""


def main() -> int:
    if len(sys.argv) < 2:
        print(__doc__)
        return 2
    script = Path(sys.argv[1])
    argv = sys.argv[2:]
    accelerator = "T4"

    creds = get_credentials()
    src = script.read_text()
    remote = REMOTE_TEMPLATE.format(src=src, name=script.name, argv=argv)

    print(f"[local] token ok, expires in {creds.expiry}")
    print(f"[local] sending {script.name} ({len(src)} bytes) -> requesting {accelerator}")
    t0 = time.time()
    stdout, stderr, exit_code = _run_on_colab(remote, accelerator, timeout=900)
    dt = time.time() - t0

    print(f"\n===== remote stdout ({dt:.1f}s wall) =====")
    print(stdout.rstrip())
    if stderr.strip():
        print("\n===== remote stderr =====")
        print(stderr.rstrip()[:4000])

    m = re.search(r"^__PI_EXIT__ (\d+)$", stdout, re.M)
    remote_rc = int(m.group(1)) if m else (exit_code if exit_code is not None else -1)
    print(f"\n[remote rc] {remote_rc}   [transport rc] {exit_code}   [wall] {dt:.1f}s")

    art = re.search(r"^__PI_ARTIFACT__ ([^\n]+)\n(.*?)\n__PI_ARTIFACT_END__", stdout, re.M | re.S)
    if art:
        dest = Path("results")
        dest.mkdir(exist_ok=True)
        local = dest / f"{script.stem}.remote.json"
        local.write_text(art.group(2))
        print(f"[artifact] {art.group(1)} -> {local}")
    return remote_rc


if __name__ == "__main__":
    sys.exit(main())
