#!/usr/bin/env python3
"""bridge 对接最小件: 派发 session workflow + 读回 envelope artifact.

用法: dispatch.py --repo cozzy1141/bridge --task-id X --task-ref docs/x.md --mode pi
只经 gh CLI (调用方已登录对应账号); 本地不执行仓内代码.
"""
import argparse
import json
import subprocess
import sys

from run_session import dispatch_payload


def dispatch(repo, task_id, task_ref, mode, model, timeout_min,
             ref="feature-agent-test", phase=""):
    payload = dispatch_payload(task_id, task_ref, mode, model,
                               timeout_min, phase=phase)
    payload["ref"] = ref
    proc = subprocess.run(
        ["gh", "api", f"repos/{repo}/actions/workflows/session.yml/dispatches",
         "--method", "POST", "--input", "-"],
        input=json.dumps(payload), capture_output=True, text=True)
    return {"rc": proc.returncode, "stderr": proc.stderr.strip(),
            "payload": payload}


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--repo", required=True)
    ap.add_argument("--task-id", required=True)
    ap.add_argument("--task-ref", default="")
    ap.add_argument("--mode", default="smoke", choices=["smoke", "pi"])
    ap.add_argument("--model", default="")
    ap.add_argument("--timeout-minutes", type=int, default=60)
    ap.add_argument("--ref", default="feature-agent-test")
    ap.add_argument("--phase", default="",
                    choices=["", "red", "green", "blue"])
    a = ap.parse_args(argv)
    out = dispatch(a.repo, a.task_id, a.task_ref, a.mode, a.model,
                   a.timeout_minutes, a.ref, phase=a.phase)
    print(json.dumps(out, ensure_ascii=False))
    return out["rc"]


if __name__ == "__main__":
    sys.exit(main())
