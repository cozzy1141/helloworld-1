#!/usr/bin/env python3
"""把本地 harness 脚本送到 Colab runtime 上跑，并回收 stdout / 退出码。

复用 mcp-server-colab-exec 的 `_run_on_colab`：它负责 分配 -> keepalive -> kernel -> 执行 -> 释放，
失败路径也会 unassign（不留孤儿 runtime，免费号尤其重要）。

用法:
    python3 run_remote.py colab-lab/harness/env_report.py --out /tmp/env.json
    python3 run_remote.py colab-lab/harness/bench_matmul.py --quick
    python3 run_remote.py --account cozzy1147 --accelerator T4 harness/bench_matmul.py --quick

选项（可放在脚本名前后）:
    --account SLUG      用 vault 里 colab/account/<SLUG> 的账号；不给则走 colab/oauth 单账号
    --accelerator NAME  T4（默认，免费档）/ L4 / A100（付费档）
    --timeout SECONDS   远端执行超时，默认 900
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


def _parse_opts(args: list[str]) -> tuple[dict[str, str], list[str]]:
    """从参数里摘出本工具的 --account/--accelerator/--timeout，其余原样透传。"""
    opts: dict[str, str] = {}
    rest: list[str] = []
    i = 0
    while i < len(args):
        arg = args[i]
        key = None
        value = None
        for flag in ("--account", "--accelerator", "--timeout"):
            if arg == flag:
                key, value = flag, args[i + 1] if i + 1 < len(args) else None
                i += 1
            elif arg.startswith(flag + "="):
                key, value = flag, arg[len(flag) + 1 :]
        if key is not None:
            if value is None or value == "":
                print(f"缺少参数值：{key}", file=sys.stderr)
                raise SystemExit(2)
            opts[key] = value
        else:
            rest.append(arg)
        i += 1
    return opts, rest


def main() -> int:
    opts, rest = _parse_opts(sys.argv[1:])
    if not rest:
        print(__doc__)
        return 2
    script = Path(rest[0])
    argv = rest[1:]
    import gpu

    try:
        accelerator = gpu.validate_accelerator(opts.get("--accelerator", "T4"))
    except ValueError as exc:
        print(str(exc), file=sys.stderr)
        return 2
    try:
        timeout = int(opts.get("--timeout", "900"))
    except ValueError:
        print("--timeout 必须是整数秒", file=sys.stderr)
        return 2
    if timeout < 1:
        print("--timeout 必须是正整数秒", file=sys.stderr)
        return 2

    account = opts.get("--account")
    if account:
        # 指定账号：用该账号的 vault 条目取 token，替换 server 的取凭据路径。
        from google.oauth2.credentials import Credentials
        from mcp_server_colab_exec import server as srv

        token = colab_auth.get_account_token(account)
        srv.get_credentials = lambda: Credentials(token=token)  # noqa: E731
        print(f"[local] account={account} token ok")
    else:
        creds = get_credentials()
        print(f"[local] token ok, expires in {creds.expiry}")
    src = script.read_text()
    remote = REMOTE_TEMPLATE.format(src=src, name=script.name, argv=argv)

    who = f"account={account}" if account else "account=colab/oauth"
    print(f"[local] sending {script.name} ({len(src)} bytes) -> requesting {accelerator} ({who})")
    t0 = time.time()
    stdout, stderr, exit_code = _run_on_colab(remote, accelerator, timeout=timeout)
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
