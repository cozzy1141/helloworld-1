#!/usr/bin/env python3
"""GitHub Actions session runner (cozzy fork 同步后在其账号跑).

替代 Colab 租约的执行面最小件: workflow_dispatch 派发 -> runner 内
smoke/pi 执行 -> envelope.json+transcript+patch 作为 artifact 回 bridge.
bridge 对接: dispatch_payload() 建派发体, envelope verdict 闭集
smoke_ok|done|blocked|failed, bridge 只认 artifact envelope 不认日志散文.
凭据只经 Actions secret SESSION_PI_API_KEY 注入, 不入输入/日志/envelope.
"""
import argparse
import datetime
import json
import os
import re
import subprocess
import sys

MAX_TIMEOUT_MIN = 330  # Actions job 上限 360min, 留收尾窗
TASK_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
VERDICTS = ("smoke_ok", "done", "blocked", "failed")


def valid_task_id(task_id):
    return bool(TASK_ID_RE.match(task_id or ""))


def cap_timeout(minutes):
    return max(1, min(int(minutes), MAX_TIMEOUT_MIN))


def resolve_task_ref(workspace, task_ref):
    """task_ref 只许仓内相对路径指针, 禁 URL/逃逸 (防任意抓取与注入)."""
    if not task_ref:
        return ""
    if "://" in task_ref or os.path.isabs(task_ref):
        raise ValueError("task_ref must be a repo-relative path")
    path = os.path.realpath(os.path.join(workspace, task_ref))
    if os.path.commonpath([path, os.path.realpath(workspace)]) != \
            os.path.realpath(workspace):
        raise ValueError("task_ref escapes workspace")
    return path


def dispatch_payload(task_id, task_ref, mode, model, timeout_min):
    if not valid_task_id(task_id):
        raise ValueError("invalid task_id")
    return {"ref": "main", "inputs": {
        "task_id": task_id, "task_ref": task_ref or "",
        "mode": mode, "model": model or "",
        "timeout_minutes": str(cap_timeout(timeout_min))}}


def _now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def _write_envelope(out_dir, env):
    os.makedirs(out_dir, exist_ok=True)
    with open(os.path.join(out_dir, "envelope.json"), "w") as f:
        json.dump(env, f, ensure_ascii=False, indent=1, sort_keys=True)
    return env


def run(task_id, mode, task_ref, workspace, out_dir, env=None,
        model="", timeout_min=60):
    env = os.environ if env is None else env
    base = {"task_id": task_id, "mode": mode, "model": model,
            "change_kind": "infra",
            "test_types": ["integration", "acceptance", "regression"],
            "run_id": env.get("GITHUB_RUN_ID", ""),
            "head_sha": env.get("GITHUB_SHA", ""),
            "repository": env.get("GITHUB_REPOSITORY", ""),
            "started_at": _now(), "timeout_minutes": cap_timeout(timeout_min)}
    if not valid_task_id(task_id):
        return _write_envelope(out_dir, {**base, "verdict": "blocked",
                               "blocked_reason": "invalid task_id"})
    try:
        task_path = resolve_task_ref(workspace, task_ref)
    except ValueError as e:
        return _write_envelope(out_dir, {**base, "verdict": "blocked",
                               "blocked_reason": str(e)})
    if mode == "smoke":
        return _write_envelope(out_dir, {**base, "verdict": "smoke_ok",
                               "finished_at": _now()})
    if mode != "pi":
        return _write_envelope(out_dir, {**base, "verdict": "blocked",
                               "blocked_reason": "unknown mode: " + mode})
    if not env.get("SESSION_PI_API_KEY"):
        return _write_envelope(out_dir, {**base, "verdict": "blocked",
            "blocked_reason": "missing secret SESSION_PI_API_KEY"})
    prompt = ""
    if task_path and os.path.isfile(task_path):
        with open(task_path, errors="replace") as f:
            prompt = f.read(200_000)
    if not prompt:
        return _write_envelope(out_dir, {**base, "verdict": "blocked",
            "blocked_reason": "task_ref file missing or empty"})
    os.makedirs(out_dir, exist_ok=True)
    cmd = ["pi", "-p", prompt]
    if model:
        cmd[1:1] = ["--model", model]
    try:
        proc = subprocess.run(cmd, cwd=workspace, capture_output=True,
                              text=True, timeout=cap_timeout(timeout_min) * 60,
                              env={**env})
        rc, out = proc.returncode, proc.stdout + proc.stderr
    except (OSError, subprocess.TimeoutExpired) as e:
        rc, out = 1, str(e)
    with open(os.path.join(out_dir, "transcript.log"), "w") as f:
        f.write(out[-500_000:])
    # patch artifact: pi 改动以 diff 回 bridge 审, runner 不直推 (contents:read)
    diff = subprocess.run(["git", "diff"], cwd=workspace,
                          capture_output=True, text=True)
    with open(os.path.join(out_dir, "patch.diff"), "w") as f:
        f.write(diff.stdout)
    return _write_envelope(out_dir, {**base,
        "verdict": "done" if rc == 0 else "failed", "pi_rc": rc,
        "finished_at": _now()})


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--task-id", required=True)
    ap.add_argument("--mode", default="smoke", choices=["smoke", "pi"])
    ap.add_argument("--task-ref", default="")
    ap.add_argument("--model", default="")
    ap.add_argument("--timeout-minutes", type=int, default=60)
    ap.add_argument("--workspace", default=os.getcwd())
    ap.add_argument("--out-dir", default="session-out")
    a = ap.parse_args(argv)
    env = run(a.task_id, a.mode, a.task_ref, a.workspace, a.out_dir,
              model=a.model, timeout_min=a.timeout_minutes)
    print(json.dumps(env, ensure_ascii=False))
    return 0 if env["verdict"] in ("smoke_ok", "done") else 1


if __name__ == "__main__":
    sys.exit(main())
