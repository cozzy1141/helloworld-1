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
import threading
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


CHECKPOINT_PHASES = ("ready", "red", "green", "blue", "done", "blocked")
MAX_RELAY_ATTEMPT = 3
MIN_PARALLEL_SAMPLES = 3
DEFAULT_SAFETY_FACTOR = 0.7
MAX_PARALLEL = 32


def validate_checkpoint(cp):
    """checkpoint 格式 v1 校验, 返回错误列表 (空=合法). 与 Go 侧同口径."""
    errs = []
    if not isinstance(cp, dict):
        return ["checkpoint must be a JSON object"]
    if not valid_task_id(str(cp.get("task_id", ""))):
        errs.append("checkpoint task_id format")
    if cp.get("phase") not in CHECKPOINT_PHASES:
        errs.append("checkpoint phase unknown")
    attempt = cp.get("attempt")
    if not isinstance(attempt, int) or not 0 <= attempt <= MAX_RELAY_ATTEMPT:
        errs.append("checkpoint attempt out of range")
    if not cp.get("updated_at"):
        errs.append("checkpoint updated_at required")
    for key in ("done", "blocked", "next"):
        v = cp.get(key, [])
        if not isinstance(v, list) or len(v) > 100 or any(
                not isinstance(x, str) or not x.strip() or len(x) > 2000
                for x in v):
            errs.append("checkpoint %s list invalid" % key)
    if cp.get("phase") != "done" and not cp.get("next"):
        errs.append("checkpoint next required unless phase=done")
    patch_ref = cp.get("patch_ref", "")
    if patch_ref and (len(patch_ref) > 512 or any(
            c in patch_ref for c in " \t\r\n")):
        errs.append("checkpoint patch_ref must be a pointer")
    return errs


def rebuild_context(cp, task_book):
    """successor 上下文重建: 已完成不重做, 只续 next."""
    errs = validate_checkpoint(cp)
    if errs:
        raise ValueError("; ".join(errs))
    if not (task_book or "").strip():
        raise ValueError("successor task book required")
    lines = ["# relay successor: task_id=%s phase=%s attempt=%s" % (
        cp["task_id"], cp["phase"], cp["attempt"]),
        "relay_checkpoint relay_successor_dispatch",
        "## 已完成（不要重做）"]
    lines += ["- " + x for x in cp.get("done", [])] or ["- （无）"]
    lines.append("## 阻塞")
    lines += ["- " + x for x in cp.get("blocked", [])] or ["- （无）"]
    lines.append("## 下一步")
    lines += ["- " + x for x in cp.get("next", [])] or ["- （无）"]
    if cp.get("patch_ref"):
        lines += ["## 前任 patch 指针", cp["patch_ref"]]
    lines += ["## 原任务书", task_book]
    return "\n".join(lines) + "\n"


def parse_meminfo(text):
    """MemTotal/MemAvailable kB -> MB 整数."""
    vals = {}
    for line in (text or "").splitlines():
        m = re.match(r"(MemTotal|MemAvailable):\s+(\d+) kB", line)
        if m:
            vals[m.group(1)] = int(m.group(2)) // 1024
    return vals.get("MemTotal", 0), vals.get("MemAvailable", 0)


def runner_probe(meminfo_path="/proc/meminfo"):
    """workflow 启动探针: runner 可用内存 (free/cgroup) + CPU 核数."""
    total = avail = 0
    try:
        with open(meminfo_path) as f:
            total, avail = parse_meminfo(f.read())
    except OSError:
        pass
    # cgroup v2 上限比宿主机小的时候以 cgroup 为准 (可用=上限-当前)
    try:
        with open("/sys/fs/cgroup/memory.max") as f:
            raw = f.read().strip()
        with open("/sys/fs/cgroup/memory.current") as f:
            current = int(f.read().strip())
        if raw != "max":
            limit_mb = int(raw) // (1024 * 1024)
            if 0 < limit_mb < total:
                total = limit_mb
                avail = max(0, limit_mb - current // (1024 * 1024))
    except (OSError, ValueError):
        pass
    return {"runner_mem_total_mb": total, "runner_mem_avail_mb": avail,
            "runner_cpu_cores": os.cpu_count() or 1}


def _proc_rss_mb(pid, proc_root="/proc"):
    try:
        with open(os.path.join(proc_root, str(pid), "status")) as f:
            for line in f:
                if line.startswith("VmRSS:"):
                    return int(line.split()[1]) // 1024
    except (OSError, ValueError, IndexError):
        pass
    return 0


def process_tree_rss_mb(root_pid, proc_root="/proc"):
    """root 进程树 RSS 合计 MB (含构建/测试子进程)."""
    children = {}
    try:
        pids = [int(x) for x in os.listdir(proc_root) if x.isdigit()]
    except OSError:
        return _proc_rss_mb(root_pid, proc_root)
    for pid in pids:
        try:
            with open(os.path.join(proc_root, str(pid), "stat")) as f:
                ppid = int(f.read().rsplit(") ", 1)[1].split()[1])
            children.setdefault(ppid, []).append(pid)
        except (OSError, ValueError, IndexError):
            continue
    total, stack, seen = 0, [root_pid], set()
    while stack:
        pid = stack.pop()
        if pid in seen:
            continue
        seen.add(pid)
        total += _proc_rss_mb(pid, proc_root)
        stack.extend(children.get(pid, []))
    return total


def parallel_limit(avail_mb, peak_mb, samples=1,
                   safety=DEFAULT_SAFETY_FACTOR):
    """单 action session 上限 = floor(可用内存*安全系数/单session RSS峰值);
    样本不足 UNKNOWN, 不编上限. 与 Go ParallelLimit 同公式."""
    if not safety or safety <= 0:
        safety = DEFAULT_SAFETY_FACTOR
    safety = min(safety, 1.0)
    out = {"limit": 0, "state": "UNKNOWN", "safety_factor": safety,
           "samples": samples}
    if samples < MIN_PARALLEL_SAMPLES or avail_mb <= 0 or peak_mb <= 0:
        out["reason"] = "insufficient samples"
        return out
    limit = int(avail_mb * safety // peak_mb)
    out.update(limit=max(1, min(MAX_PARALLEL, limit)), state="ok",
               reason="floor(%d*%.2f/%d)" % (avail_mb, safety, peak_mb))
    return out


def _memory_envelope_fields(peak_mb, env):
    probe = runner_probe()
    warn_mb = int(env.get("SESSION_RSS_WARN_MB", "0") or 0)
    return {**probe, "session_rss_peak_mb": int(peak_mb),
            # 超阈值只预警不杀: envelope 标记, 处置归 keeper/dispatcher
            "session_rss_warn": bool(warn_mb and peak_mb > warn_mb),
            "parallel_limit": parallel_limit(
                probe["runner_mem_avail_mb"], int(peak_mb), samples=1)}



def dispatch_payload(task_id, task_ref, mode, model, timeout_min,
                     checkpoint_ref=""):
    if not valid_task_id(task_id):
        raise ValueError("invalid task_id")
    inputs = {"task_id": task_id, "task_ref": task_ref or "",
              "mode": mode, "model": model or "",
              "timeout_minutes": str(cap_timeout(timeout_min))}
    if checkpoint_ref:
        # checkpoint 指针兼容: 空时不带键, 现契约不变
        inputs["checkpoint_ref"] = checkpoint_ref
    return {"ref": "main", "inputs": inputs}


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
        model="", timeout_min=60, checkpoint_ref=""):
    env = os.environ if env is None else env
    base = {"task_id": task_id, "mode": mode, "model": model,
            "change_kind": "infra",
            "test_types": ["integration", "acceptance", "regression"],
            "run_id": env.get("GITHUB_RUN_ID", ""),
            "head_sha": env.get("GITHUB_SHA", ""),
            "repository": env.get("GITHUB_REPOSITORY", ""),
            "started_at": _now(), "timeout_minutes": cap_timeout(timeout_min)}
    if checkpoint_ref:
        base["checkpoint_ref"] = checkpoint_ref
    if not valid_task_id(task_id):
        return _blocked(out_dir, base, "invalid task_id")
    try:
        task_path = resolve_task_ref(workspace, task_ref)
        checkpoint = None
        if checkpoint_ref:
            cp_path = resolve_task_ref(workspace, checkpoint_ref)
            with open(cp_path) as f:
                checkpoint = json.load(f)
            errs = validate_checkpoint(checkpoint)
            if errs:
                raise ValueError("checkpoint invalid: " + "; ".join(errs))
            base["relay_attempt"] = checkpoint["attempt"]
            base["relay_keywords"] = ["relay_checkpoint",
                                      "relay_successor_dispatch"]
    except (ValueError, OSError) as e:
        return _blocked(out_dir, base, str(e))
    if mode == "smoke":
        return _write_envelope(out_dir, {**base, "verdict": "smoke_ok",
                               **_memory_envelope_fields(
                                   process_tree_rss_mb(os.getpid()), env),
                               "finished_at": _now()})
    if mode != "pi":
        return _blocked(out_dir, base, "unknown mode: " + mode)
    if not env.get("SESSION_PI_API_KEY"):
        return _blocked(out_dir, base, "missing secret SESSION_PI_API_KEY")
    prompt = ""
    if task_path and os.path.isfile(task_path):
        with open(task_path, errors="replace") as f:
            prompt = f.read(200_000)
    if checkpoint is not None:
        # successor 从 checkpoint 续跑: 重建上下文前置, 已完成不重做
        try:
            prompt = rebuild_context(checkpoint, prompt or "(smoke successor)")
        except ValueError as e:
            return _blocked(out_dir, base, str(e))
    if not prompt:
        return _blocked(out_dir, base, "task_ref file missing or empty")
    os.makedirs(out_dir, exist_ok=True)
    cmd = ["pi", "-p", prompt]
    if model:
        cmd[1:1] = ["--model", model]
    peak = [process_tree_rss_mb(os.getpid())]
    try:
        proc = subprocess.Popen(cmd, cwd=workspace, stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT, text=True,
                                env={**env})
        stop = threading.Event()

        def _sample():
            while not stop.wait(0.5):
                peak[0] = max(peak[0], process_tree_rss_mb(proc.pid))

        sampler = threading.Thread(target=_sample, daemon=True)
        sampler.start()
        try:
            out, _ = proc.communicate(
                timeout=cap_timeout(timeout_min) * 60)
            rc = proc.returncode
        except subprocess.TimeoutExpired:
            proc.kill()
            out, _ = proc.communicate()
            rc = 1
            out = (out or "") + "\n[session timeout killed]"
        finally:
            stop.set()
            peak[0] = max(peak[0], process_tree_rss_mb(os.getpid()))
    except OSError as e:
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
        **_memory_envelope_fields(peak[0], env),
        "finished_at": _now()})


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
    ap.add_argument("--checkpoint-ref", default="")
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
                  model=a.model, timeout_min=a.timeout_minutes,
                  checkpoint_ref=a.checkpoint_ref)
    print(json.dumps(env, ensure_ascii=False))
    return 0 if env["verdict"] in ("smoke_ok", "done") else 1


if __name__ == "__main__":
    sys.exit(main())
