#!/usr/bin/env python3
"""Colab 412 命中记录器（operator 侧巡查脚本，由 cron 每 5 分钟跑一次）。

每轮扫描控制面 rotation/admin 日志（rotation.jsonl / admin.jsonl），把新的
412 失败追加到控制面 ~/.local/state/colab-lab/quota-412.jsonl（正本）与本地
镜像。去重键 = 整行内容（每行带唯一时间戳）。找不到新命中时静默退出 0。

背景：租约创建撞 412 时，allocate_runtime 以 HTTPError（消息里含 "412"）
抛到轮转控制器，控制器只记一条 action_failed 告警——状态文件里最近 20 条、
且连续相同消息会去重，不适合做 412 台账，所以另建专档。

路径与 SSH 参数均可由环境变量覆盖，默认值就是现行部署的值。
"""
import os
import subprocess
import sys

SSH_HOST = os.environ.get("COLAB_412_SSH_HOST", "collin@188.239.22.114")
SSH_PORT = os.environ.get("COLAB_412_SSH_PORT", "2233")
SSH_KEY = os.environ.get("COLAB_412_SSH_KEY", "/home/hatch/.ssh/id_ed25519")
KNOWN_HOSTS = os.environ.get(
    "COLAB_412_KNOWN_HOSTS", "/home/hatch/.ssh/known_hosts"
)
REMOTE_LOGS = os.environ.get(
    "COLAB_412_REMOTE_LOGS",
    "/home/collin/.local/state/colab-lab/logs/rotation.jsonl "
    "/home/collin/.local/state/colab-lab/logs/admin.jsonl",
)
REMOTE_OUT = os.environ.get(
    "COLAB_412_REMOTE_OUT",
    "/home/collin/.local/state/colab-lab/quota-412.jsonl",
)
LOCAL_OUT = os.environ.get(
    "COLAB_412_LOCAL_OUT", "/home/hatch/workspace/colab-412-hits.jsonl"
)

SSH = [
    "ssh",
    "-o", f"UserKnownHostsFile={KNOWN_HOSTS}",
    "-i", SSH_KEY,
    "-p", SSH_PORT,
    SSH_HOST,
]


def run(cmd, inp=None):
    r = subprocess.run(cmd, input=inp, capture_output=True, text=True, timeout=120)
    return r


def main():
    # 拉候选行：含 412 且是租约创建失败 / 配额类告警
    r = run(SSH + ["grep -h '412' " + REMOTE_LOGS + " 2>/dev/null | grep -E 'action_failed|TOO_MANY' || true"])
    candidates = [ln for ln in r.stdout.splitlines() if ln.strip()]
    seen = set()
    try:
        with open(LOCAL_OUT) as f:
            seen = {ln.rstrip("\n") for ln in f if ln.strip()}
    except FileNotFoundError:
        pass
    new = [ln for ln in candidates if ln not in seen]
    if not new:
        print(f"412-watch: {len(candidates)} candidate lines, 0 new")
        return 0
    blob = "\n".join(new) + "\n"
    # 正本写控制面
    r2 = run(SSH + [f"touch {REMOTE_OUT} && cat >> {REMOTE_OUT}"], inp=blob)
    if r2.returncode != 0:
        print(f"412-watch: remote append FAILED: {r2.stderr[:300]}", file=sys.stderr)
        return 1
    with open(LOCAL_OUT, "a") as f:
        f.write(blob)
    print(f"412-watch: {len(candidates)} candidate lines, {len(new)} new appended")
    for ln in new:
        print("  NEW:", ln[:300])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
