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
import time
from concurrent.futures import ThreadPoolExecutor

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


def _blocked(out_dir, base, reason):
    return _write_envelope(out_dir, {**base, "verdict": "blocked",
                           "blocked_reason": reason})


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
        return _blocked(out_dir, base, "invalid task_id")
    try:
        task_path = resolve_task_ref(workspace, task_ref)
    except ValueError as e:
        return _blocked(out_dir, base, str(e))
    if mode == "smoke":
        return _write_envelope(out_dir, {**base, "verdict": "smoke_ok",
                               "finished_at": _now()})
    if mode != "pi":
        return _blocked(out_dir, base, "unknown mode: " + mode)
    if not env.get("SESSION_PI_API_KEY"):
        return _blocked(out_dir, base, "missing secret SESSION_PI_API_KEY")
    prompt = ""
    if task_path and os.path.isfile(task_path):
        with open(task_path, errors="replace") as f:
            prompt = f.read(200_000)
    if not prompt:
        return _blocked(out_dir, base, "task_ref file missing or empty")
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
    # git add -A 后 diff --cached 才含 untracked 新文件 (旧 git diff 抓不到)
    patch, files = collect_patch(workspace, out_dir)
    return _write_envelope(out_dir, {**base,
        "verdict": "done" if rc == 0 else "failed", "pi_rc": rc,
        "files": files, "finished_at": _now()})


def collect_patch(workspace, out_dir):
    """git add -A && git diff --cached 收集 patch (含 untracked 新文件).

    返回 (patch_text, files 清单); 非 git 仓返回 ("", []) 不崩.
    out_dir 在 workspace 内时排除, 防 envelope/transcript 自入 patch.
    """
    os.makedirs(out_dir, exist_ok=True)
    def git(*a):
        return subprocess.run(["git", *a], cwd=workspace,
                              capture_output=True, text=True)
    if git("rev-parse", "--git-dir").returncode != 0:
        patch, files = "", []
    else:
        excl = []
        rel = os.path.relpath(os.path.realpath(out_dir),
                              os.path.realpath(workspace))
        if not rel.startswith(".."):
            excl = ["--", ".", f":(exclude){rel}"]
        git("add", "-A", *excl)
        patch = git("diff", "--cached", *excl).stdout
        names = git("diff", "--cached", "--name-only", *excl).stdout
        files = [ln for ln in names.splitlines() if ln]
    with open(os.path.join(out_dir, "patch.diff"), "w") as f:
        f.write(patch)
    return patch, files


def _smoke_worker(i):
    # 模拟 pi 单路 CPU 负载 (canary 量甜点; 真 pi 内存 50-100MB/个)
    t0 = time.time(); x = 0
    for n in range(2_000_000):
        x += n * n
    return {"worker": i, "rc": 0, "wall_s": round(time.time() - t0, 3)}


def run_parallel(task_id, mode, parallel, workspace, out_dir, env=None,
                 model="", timeout_min=60, task_ref=""):
    """单 job 内多 pi 并行: 瓶颈 CPU/API 并发, 非内存. smoke 量测, pi 真跑."""
    env = os.environ if env is None else env
    parallel = max(1, min(int(parallel), 32))
    t0 = time.time()
    if mode == "smoke":
        with ThreadPoolExecutor(max_workers=parallel) as ex:
            workers = list(ex.map(_smoke_worker, range(parallel)))
        verdict = "smoke_ok"
    elif mode == "pi":
        if not env.get("SESSION_PI_API_KEY"):
            return _blocked(out_dir, {"task_id": task_id, "mode": mode},
                            "missing secret SESSION_PI_API_KEY")
        def one(i):
            sub = os.path.join(out_dir, f"w{i}")
            e = run(f"{task_id}-w{i}", "pi", task_ref, workspace, sub,
                    env=env, model=model, timeout_min=timeout_min)
            return {"worker": i, "rc": 0 if e["verdict"] == "done" else 1,
                    "verdict": e["verdict"]}
        with ThreadPoolExecutor(max_workers=parallel) as ex:
            workers = list(ex.map(one, range(parallel)))
        verdict = "done" if all(w["rc"] == 0 for w in workers) else "failed"
    else:
        return _blocked(out_dir, {"task_id": task_id, "mode": mode},
                        "unknown mode: " + mode)
    try:
        import resource
        maxrss_mb = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss // 1024
    except Exception:
        maxrss_mb = None
    return _write_envelope(out_dir, {
        "task_id": task_id, "mode": mode, "parallel": parallel,
        "change_kind": "infra", "verdict": verdict, "workers": workers,
        "wall_s": round(time.time() - t0, 3), "child_maxrss_mb": maxrss_mb,
        "run_id": env.get("GITHUB_RUN_ID", ""),
        "head_sha": env.get("GITHUB_SHA", ""), "finished_at": _now()})


def canary_sweep(task_id, levels, workspace, out_dir):
    """并行甜点 canary: 各档吞吐=路数/wall, 甜点=吞吐最高档."""
    sweep = []
    for lv in levels:
        e = run_parallel(task_id, "smoke", lv, workspace,
                         os.path.join(out_dir, f"lv{lv}"), env={})
        sweep.append({"parallel": lv, "wall_s": e["wall_s"],
                      "throughput": round(lv / max(e["wall_s"], 0.001), 2)})
    sweet = max(sweep, key=lambda x: x["throughput"])["parallel"]
    return _write_envelope(out_dir, {
        "task_id": task_id, "mode": "canary", "change_kind": "infra",
        "verdict": "smoke_ok", "sweep": sweep, "sweet_spot": sweet,
        "finished_at": _now()})


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--task-id", required=True)
    ap.add_argument("--mode", default="smoke", choices=["smoke", "pi", "canary"])
    ap.add_argument("--parallel", type=int, default=1)
    ap.add_argument("--task-ref", default="")
    ap.add_argument("--model", default="")
    ap.add_argument("--timeout-minutes", type=int, default=60)
    ap.add_argument("--workspace", default=os.getcwd())
    ap.add_argument("--out-dir", default="session-out")
    a = ap.parse_args(argv)
    if a.mode == "canary":
        env = canary_sweep(a.task_id, [1, 2, 4, 8, 16, 32],
                           a.workspace, a.out_dir)
    elif a.parallel > 1:
        env = run_parallel(a.task_id, a.mode, a.parallel, a.workspace,
                           a.out_dir, model=a.model,
                           timeout_min=a.timeout_minutes,
                           task_ref=a.task_ref)
    else:
        env = run(a.task_id, a.mode, a.task_ref, a.workspace, a.out_dir,
                  model=a.model, timeout_min=a.timeout_minutes)
    print(json.dumps(env, ensure_ascii=False))
    return 0 if env["verdict"] in ("smoke_ok", "done") else 1


if __name__ == "__main__":
    sys.exit(main())
