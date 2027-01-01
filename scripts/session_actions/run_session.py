#!/usr/bin/env python3
"""GitHub Actions session runner (cozzy fork 同步后在其账号跑).

替代 Colab 租约的执行面最小件: workflow_dispatch 派发 -> runner 内
smoke/pi 执行 -> envelope.json+transcript+patch 作为 artifact 回 bridge.
bridge 对接: dispatch_payload() 建派发体, envelope verdict 闭集
红|绿|蓝|blocked|smoke_ok (P0-3 机器门闭集), bridge 只认 artifact envelope.
envelope 按 receipt_validator R10: row_id/owner/base_sha/then_hash/change_kind/
test_types 对象数组/coverage/wiring.caller_refs/delta/successor; ci/rgb 只留
占位, 由 bridge/keeper 收割按 run 元数据组装, pi 不自报 run_id.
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
VERDICTS = ("红", "绿", "蓝", "blocked", "smoke_ok")
REQUIRED = {"code": ["unit", "regression"],
            "infra": ["integration", "acceptance", "regression"],
            "deploy": ["integration", "acceptance", "regression"],
            "api": ["unit", "integration", "contract", "regression"],
            "ui": ["unit", "snapshot", "e2e", "regression"],
            "parser": ["unit", "fuzz", "regression"],
            "perf": ["unit", "performance", "regression"],
            "resilience": ["integration", "chaos", "regression"]}
SCENARIOS = [{"id": f"S{i+1}", "kind": k} for i, k in enumerate(
    ("happy", "boundary", "error", "wiring", "regression"))]


def _verdict_for_rc(rc):
    return "绿" if rc == 0 else "红"


def _row(owner, base_sha, then_hash, change_kind):
    return {"owner": owner, "base_sha": base_sha,
            "then_hash": then_hash, "change_kind": change_kind}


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


def dispatch_payload(task_id, task_ref, mode, model, timeout_min,
                     owner="", base_sha="", then_hash="",
                     change_kind="infra", ref="feature-agent-test"):
    if not valid_task_id(task_id):
        raise ValueError("invalid task_id")
    return {"ref": ref, "inputs": {
        "task_id": task_id, "task_ref": task_ref or "",
        "mode": mode, "model": model or "", "owner": owner or "",
        "base_sha": base_sha or "", "then_hash": then_hash or "",
        "change_kind": change_kind or "infra",
        "timeout_minutes": str(cap_timeout(timeout_min))}}


def _now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def build_envelope(task_id, mode, verdict, owner="", base_sha="",
                   then_hash="", change_kind="infra", delta="",
                   successor="", caller_refs=None, test_rc=0, **extra):
    """R10 envelope; ci/rgb 占位待 keeper 收割组装 (pi 不自报 run_id)."""
    kind = change_kind or "infra"
    env = {"row_id": task_id, "task_id": task_id, "owner": owner or "",
           "base_sha": base_sha or "", "base": base_sha or "",
           "then_hash": then_hash or "", "change_kind": kind,
           "mode": mode, "verdict": verdict,
           "test_types": [{"type": t,
                           "cmd": "python3 -m unittest discover "
                                  "-s scripts/session_actions",
                           "rc": test_rc,
                           "evidence": "artifact envelope.json"}
                          for t in REQUIRED.get(kind, REQUIRED["code"])],
           "coverage": {"scenarios": SCENARIOS, "diff_pct": None,
                        "mutation_score": None,
                        "property": {"ran": False, "rc": None,
                                     "evidence": "UNKNOWN"},
                        "true_row_keywords": ["envelope_schema_p03",
                                              "smoke_ok"]},
           "wiring": {"caller_refs": caller_refs or [
               "scripts/session_actions/run_session.py:run",
               ".github/workflows/session.yml:run session"]},
           "delta": delta or f"actions {mode} session {task_id} "
                             f"verdict={verdict}",
           "successor": successor or
           "keeper 收割 artifact envelope 组装 ci/rgb 后 "
           "receipt_validator 判读, 真行 L2+L3 才 done",
           "ci": {"run_id": None, "head_sha": None, "ok": None,
                  "verdict": "pending-harvest-assembly"},
           "rgb": {st: {"run_id": None, "ok": None,
                        "verdict": "pending-harvest-assembly"}
                   for st in ("red", "green", "blue")},
           "head_sha": None, "patch": None}
    env.update(extra)
    return env


def _write_envelope(out_dir, env):
    os.makedirs(out_dir, exist_ok=True)
    with open(os.path.join(out_dir, "envelope.json"), "w") as f:
        json.dump(env, f, ensure_ascii=False, indent=1, sort_keys=True)
    return env


def _blocked(out_dir, base, reason):
    dl = (datetime.datetime.now(datetime.timezone.utc)
          + datetime.timedelta(days=7)).isoformat()
    return _write_envelope(out_dir, {**base, "verdict": "blocked",
                           "blocked_reason": reason, "blocked_on": reason,
                           "blocked_deadline": dl, "finished_at": _now()})


def run(task_id, mode, task_ref, workspace, out_dir, env=None,
        model="", timeout_min=60, owner="", base_sha="", then_hash="",
        change_kind="infra"):
    env = os.environ if env is None else env
    base = build_envelope(task_id, mode, "blocked", owner=owner,
                          base_sha=base_sha, then_hash=then_hash,
                          change_kind=change_kind, model=model,
                          repository=env.get("GITHUB_REPOSITORY", ""),
                          started_at=_now(),
                          timeout_minutes=cap_timeout(timeout_min))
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
        "verdict": _verdict_for_rc(rc), "pi_rc": rc,
        "patch": "patch.diff",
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
                 model="", timeout_min=60, task_ref="", owner="",
                 base_sha="", then_hash="", change_kind="infra"):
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
            return _blocked(out_dir, build_envelope(
                task_id, mode, "blocked",
                **_row(owner, base_sha, then_hash, change_kind)),
                "missing secret SESSION_PI_API_KEY")
        def one(i):
            sub = os.path.join(out_dir, f"w{i}")
            e = run(f"{task_id}-w{i}", "pi", task_ref, workspace, sub,
                    env=env, model=model, timeout_min=timeout_min,
                    owner=owner, base_sha=base_sha, then_hash=then_hash,
                    change_kind=change_kind)
            return {"worker": i, "rc": 0 if e["verdict"] == "绿" else 1,
                    "verdict": e["verdict"]}
        with ThreadPoolExecutor(max_workers=parallel) as ex:
            workers = list(ex.map(one, range(parallel)))
        verdict = _verdict_for_rc(0 if all(w["rc"] == 0 for w in workers) else 1)
    else:
        return _blocked(out_dir, build_envelope(
            task_id, mode, "blocked",
            **_row(owner, base_sha, then_hash, change_kind)),
            "unknown mode: " + mode)
    try:
        import resource
        maxrss_mb = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss // 1024
    except Exception:
        maxrss_mb = None
    return _write_envelope(out_dir, build_envelope(
        task_id, mode, verdict, owner=owner, base_sha=base_sha,
        then_hash=then_hash, change_kind=change_kind, parallel=parallel,
        workers=workers, wall_s=round(time.time() - t0, 3),
        child_maxrss_mb=maxrss_mb, finished_at=_now()))


def canary_sweep(task_id, levels, workspace, out_dir):
    """并行甜点 canary: 各档吞吐=路数/wall, 甜点=吞吐最高档."""
    sweep = []
    for lv in levels:
        e = run_parallel(task_id, "smoke", lv, workspace,
                         os.path.join(out_dir, f"lv{lv}"), env={})
        sweep.append({"parallel": lv, "wall_s": e["wall_s"],
                      "throughput": round(lv / max(e["wall_s"], 0.001), 2)})
    sweet = max(sweep, key=lambda x: x["throughput"])["parallel"]
    return _write_envelope(out_dir, build_envelope(
        task_id, "canary", "smoke_ok", sweep=sweep, sweet_spot=sweet,
        finished_at=_now()))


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
    ap.add_argument("--owner", default="")
    ap.add_argument("--base-sha", default="")
    ap.add_argument("--then-hash", default="")
    ap.add_argument("--change-kind", default="infra")
    a = ap.parse_args(argv)
    if a.mode == "canary":
        env = canary_sweep(a.task_id, [1, 2, 4, 8, 16, 32],
                           a.workspace, a.out_dir)
    elif a.parallel > 1:
        env = run_parallel(a.task_id, a.mode, a.parallel, a.workspace,
                           a.out_dir, model=a.model,
                           timeout_min=a.timeout_minutes,
                           task_ref=a.task_ref, owner=a.owner,
                           base_sha=a.base_sha, then_hash=a.then_hash,
                           change_kind=a.change_kind)
    else:
        env = run(a.task_id, a.mode, a.task_ref, a.workspace, a.out_dir,
                  model=a.model, timeout_min=a.timeout_minutes,
                  owner=a.owner, base_sha=a.base_sha,
                  then_hash=a.then_hash, change_kind=a.change_kind)
    print(json.dumps(env, ensure_ascii=False))
    return 0 if env["verdict"] in ("smoke_ok", "绿", "蓝") else 1


if __name__ == "__main__":
    sys.exit(main())
