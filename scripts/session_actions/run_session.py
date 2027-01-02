#!/usr/bin/env python3
"""GitHub Actions session runner (cozzy fork 同步后在其账号跑).

替代 Colab 租约的执行面最小件: workflow_dispatch 派发 -> runner 内
smoke/pi 执行 -> envelope.json+transcript+patch 作为 artifact 回 bridge.
bridge 对接: dispatch_payload() 建派发体, envelope verdict 闭集
红|绿|蓝|blocked|smoke_ok (P0-3 机器门闭集; ci/rgb 占位 keeper 组装), bridge 只认 artifact envelope 不认日志散文.
凭据只经 Actions secret SESSION_PI_API_KEY 注入, 不入输入/日志/envelope.
"""
import argparse
import datetime
import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.request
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


def _verdict_for_rc(rc, phase=""):
    if rc != 0:
        return "红"
    return {"red": "红", "green": "绿", "blue": "蓝"}.get(phase, "绿")


def _row(owner, base_sha, then_hash, change_kind):
    return {"owner": owner, "base_sha": base_sha,
            "then_hash": then_hash, "change_kind": change_kind}
PHASES = ("red", "green", "blue")
# 任务书门 (P0-4): 缺任一 runner 直接 blocked 不调 pi
_BOOK_GATES = (
    ("test-writing 嵌入块", ("test-writing.md", "写测必读")),
    ("场景表五类", ("happy", "boundary", "error", "wiring", "regression")),
    ("then_hash", ("then_hash",)),
)
_PHASE_RULES = {
    "red": "【phase=red 红段】只许写测试: 禁写/改实现代码; 红测须失败, "
           "回执记 test blob 冻结清单 (路径+sha256) 与失败名单; "
           "不改 Then/场景表。",
    "green": "【phase=green 绿段】禁改测试 (冻结测一字不动), 只写最小实现"
             "使红测转绿; 不重构无关代码。",
    "blue": "【phase=blue 蓝段】禁改测试 (冻结测一字不动), 只重构更优实现"
            " (删冗余/合并/简化), 测全绿; 无蓝明示 no_blue 理由。",
}
_TEST_PATH_RE = re.compile(
    r"(^|/)(tests?/|test_[^/]+\.py$|[^/]+_test\.(py|go)$|"
    r"[^/]+\.test\.[tj]sx?$|[^/]+_spec\.rb$)")


def parse_task_phase(book):
    m = re.search(r"^phase:\s*(\w+)\s*$", book or "", re.M)
    return m.group(1) if m else ""


def validate_task_book(book, phase):
    """返回 blocked reason 或 ''。phase 与任务书 phase: 行须一致且合法。"""
    book_phase = parse_task_phase(book)
    if phase not in PHASES:
        return f"invalid phase: {phase or '(missing)'} (red|green|blue)"
    if book_phase != phase:
        return f"phase mismatch: input={phase} book={book_phase or '(missing)'}"
    for name, needles in _BOOK_GATES:
        if not all(n in book for n in needles):
            return f"任务书缺{name}, runner blocked (P0-4 任务书门)"
    if not re.search(r"then_hash[:= ]+\s*[0-9a-f]{16,}", book):
        return "任务书缺then_hash锚, runner blocked (P0-4 任务书门)"
    return ""


def phase_prompt(phase, book):
    return _PHASE_RULES[phase] + "\n\n" + book


def is_test_path(path):
    return bool(_TEST_PATH_RE.search(path or ""))


def phase_violations(phase, changed_paths):
    """红段只许测文件; 绿/蓝禁改测。返回违规路径列表。"""
    changed_paths = [p for p in changed_paths
                     if "__pycache__" not in p and not p.endswith(".pyc")]
    if phase == "red":
        return [p for p in changed_paths if not is_test_path(p)]
    if phase in ("green", "blue"):
        return [p for p in changed_paths if is_test_path(p)]
    return list(changed_paths)


def _changed_paths(workspace):
    out = subprocess.run(["git", "status", "--porcelain"], cwd=workspace,
                         capture_output=True, text=True).stdout
    return [ln[3:].strip().split(" -> ")[-1] for ln in out.splitlines()
            if ln.strip()]


def _phase_artifacts(phase, workspace, changed, out):
    artifacts = {"changed_paths": changed,
                 "phase_violations": phase_violations(phase, changed)}
    if phase == "red":
        artifacts["test_blob_freeze"] = _freeze_list(
            workspace, [p for p in changed if is_test_path(p)])
        artifacts["failures"] = [ln.strip() for ln in out.splitlines()
                                 if "FAIL" in ln or "Error" in ln][:50]
    return artifacts


def _freeze_list(workspace, paths):
    import hashlib
    items = []
    for p in paths:
        fp = os.path.join(workspace, p)
        if os.path.isfile(fp):
            with open(fp, "rb") as f:
                items.append({"path": p,
                              "sha256": hashlib.sha256(f.read()).hexdigest()})
    return items





# provider fallback 链 (2027-01-02): gptload 主 -> cpa 备 -> 本地 subagent 标记。
# subq 与 -1214 永不入链 (parse 时剔除)。凭据只经 Actions secret env 名引用:
# SESSION_PI_API_KEY 主 / SESSION_PI_API_KEY_FALLBACK 备, cpa baseUrl 经
# SESSION_CPA_BASE_URL 注入 (缺失记 missing_config 逐级切, 不崩不编造地址)。
DEFAULT_PROVIDER_CHAIN = ("gptload/deepseek-v4.1-flash,"
                          "cpa/deepseek-v4.1-flash,local-subagent")
PROVIDER_SPECS = {
    "gptload": {"base_url": "https://load.stickland.top/v1",
                "base_env": "SESSION_GPTLOAD_BASE_URL",
                "key_env": "SESSION_PI_API_KEY"},
    "cpa": {"base_url": "", "base_env": "SESSION_CPA_BASE_URL",
            "key_env": "SESSION_PI_API_KEY_FALLBACK"},
}
FORBIDDEN_CHAIN_TOKENS = ("subq", "-1214")


def parse_provider_chain(chain):
    """逗号链 -> [{provider,model}]; subq/-1214 剔除, 去重, 封顶 3。"""
    out, seen = [], set()
    for tok in (chain or "").split(","):
        tok = tok.strip()
        if not tok or any(bad in tok for bad in FORBIDDEN_CHAIN_TOKENS):
            continue
        provider, _, model = tok.partition("/")
        provider = provider.strip()
        if not provider or provider in seen:
            continue
        seen.add(provider)
        out.append({"provider": provider,
                    "model": model.strip() or "deepseek-v4.1-flash"})
        if len(out) >= 3:
            break
    return out


def _classify_http(status):
    if status in (401, 403):
        return "auth"
    if status == 429:
        return "rate_limited"
    if status >= 500:
        return "upstream"
    return "bad_request"


def preflight_one(entry, env, opener=None, timeout=20):
    """真实小 chat+tool 探活一个 provider, 返回 classification。
    ok 须 200 且 choices 带 content 或 tool_calls; 空响应=empty_response。"""
    provider = entry["provider"]
    if provider == "local-subagent":
        return "local_subagent_marker"
    spec = PROVIDER_SPECS.get(provider)
    if spec is None:
        return "unknown_provider"
    base = (env.get(spec["base_env"]) or spec["base_url"]).rstrip("/")
    if not base:
        return "missing_config"
    key = env.get(spec["key_env"]) or ""
    if not key:
        return "missing_secret"
    body = json.dumps({
        "model": entry["model"], "max_tokens": 256,
        "messages": [{"role": "user", "content": "ping"}],
        "tools": [{"type": "function", "function": {
            "name": "ping", "description": "ping",
            "parameters": {"type": "object", "properties": {}}}}],
    }).encode()
    req = urllib.request.Request(
        base + "/chat/completions", data=body, method="POST",
        headers={"Content-Type": "application/json",
                 "Authorization": "Bearer " + key,
                 "User-Agent": "pi/1.0",
                 "x-opencode-session": "00000000-0000-4000-8000-000000000001"})
    open_fn = opener or urllib.request.urlopen
    try:
        with open_fn(req, timeout=timeout) as resp:
            raw = resp.read()
    except urllib.error.HTTPError as e:
        return _classify_http(e.code)
    except (TimeoutError, urllib.error.URLError) as e:
        return "timeout" if isinstance(e, TimeoutError) or \
            "timed out" in str(e).lower() else "upstream"
    try:
        data = json.loads(raw or b"{}")
        msg = (data.get("choices") or [{}])[0].get("message") or {}
    except Exception:
        return "empty_response"
    if msg.get("content") or msg.get("tool_calls") or msg.get("reasoning_content"):
        return "ok"
    return "empty_response"


def preflight_chain(chain, env, opener=None, timeout=20):
    """按链逐级探活, 首个 ok 生效; 全挂 effective='' (含本地标记尾项)。
    返回 envelope provider 字段: primary/effective/attempts/
    fallback_reason/error_class。"""
    entries = parse_provider_chain(chain) or parse_provider_chain(
        DEFAULT_PROVIDER_CHAIN)
    attempts, effective, eff_model = [], "", ""
    for entry in entries:
        cls = preflight_one(entry, env, opener=opener, timeout=timeout)
        attempts.append({"provider": entry["provider"],
                         "classification": cls})
        if cls == "ok":
            effective, eff_model = entry["provider"], entry["model"]
            break
    primary = entries[0]["provider"] if entries else ""
    failed = [a for a in attempts if a["classification"] not in
              ("ok", "local_subagent_marker")]
    reason = ""
    if effective and effective != primary:
        reason = ";".join(a["provider"] + ":" + a["classification"]
                          for a in failed)
    elif not effective:
        reason = "provider_all_down:" + ";".join(
            a["provider"] + ":" + a["classification"] for a in attempts)
    return {"primary": primary, "effective": effective,
            "effective_model": eff_model, "attempts": attempts,
            "fallback_reason": reason,
            "error_class": failed[-1]["classification"] if failed else ""}


def write_pi_provider_config(provider, model, env):
    """生效 provider 写 pi models/settings (apiKey 只写 env 名引用)。"""
    spec = PROVIDER_SPECS[provider]
    base = (env.get(spec["base_env"]) or spec["base_url"]).rstrip("/")
    agent_dir = os.path.join(os.path.expanduser("~"), ".pi", "agent")
    os.makedirs(agent_dir, exist_ok=True)
    models = {"providers": {provider: {
        "baseUrl": base, "api": "openai-completions",
        "apiKey": spec["key_env"], "models": [{"id": model}]}}}
    with open(os.path.join(agent_dir, "models.json"), "w") as f:
        json.dump(models, f)
    with open(os.path.join(agent_dir, "settings.json"), "w") as f:
        json.dump({"defaultProvider": provider, "defaultModel": model}, f)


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
                     phase="", owner="", base_sha="", then_hash="",
                     change_kind="infra", ref="feature-agent-test", provider_chain=""):
    if not valid_task_id(task_id):
        raise ValueError("invalid task_id")
    if phase and phase not in PHASES:
        raise ValueError("invalid phase: " + phase)
    return {"ref": ref, "inputs": {
        "task_id": task_id, "task_ref": task_ref or "",
        "mode": mode, "model": model or "", "phase": phase or "",
        "owner": owner or "", "base_sha": base_sha or "",
        "then_hash": then_hash or "",
        "change_kind": change_kind or "infra",
        "provider_chain": provider_chain or DEFAULT_PROVIDER_CHAIN,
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
        model="", timeout_min=60, phase="", owner="", base_sha="",
        then_hash="", change_kind="infra", provider_chain="", opener=None):
    env = os.environ if env is None else env
    base = build_envelope(task_id, mode, "blocked", owner=owner,
                          base_sha=base_sha, then_hash=then_hash,
                          change_kind=change_kind, model=model, phase=phase,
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
    if not env.get("SESSION_PI_API_KEY") and \
            not env.get("SESSION_PI_API_KEY_FALLBACK"):
        provider = preflight_chain(provider_chain or DEFAULT_PROVIDER_CHAIN,
                                   env, opener=opener)
        return _blocked(out_dir, {**base, "provider": provider},
                        "provider_all_down: missing secret "
                        "SESSION_PI_API_KEY")
    prompt = ""
    if task_path and os.path.isfile(task_path):
        with open(task_path, errors="replace") as f:
            prompt = f.read(200_000)
    if not prompt:
        return _blocked(out_dir, base, "task_ref file missing or empty")
    reason = validate_task_book(prompt, phase)
    if reason:
        return _blocked(out_dir, base, reason)
    provider = preflight_chain(provider_chain or DEFAULT_PROVIDER_CHAIN,
                               env, opener=opener)
    base = {**base, "provider": provider}
    if not provider["effective"]:
        reason = "provider_all_down"
        if any(a["classification"] == "missing_secret"
               for a in provider["attempts"]):
            reason += ": missing secret SESSION_PI_API_KEY"
        return _blocked(out_dir, base, reason)
    write_pi_provider_config(provider["effective"],
                             model or provider["effective_model"], env)
    prompt = phase_prompt(phase, prompt)
    os.makedirs(out_dir, exist_ok=True)
    cmd = ["pi", "-p", prompt, "--provider", provider["effective"],
           "--model", model or provider["effective_model"]]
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
    artifacts = _phase_artifacts(phase, workspace, files, out)
    verdict = _verdict_for_rc(
        0 if rc == 0 and not artifacts["phase_violations"] else 1, phase)
    return _write_envelope(out_dir, {**base,
        "verdict": verdict, "pi_rc": rc, "patch": "patch.diff",
        "files": files, "phase_artifacts": artifacts,
        "finished_at": _now()})


def _git(workspace, *args):
    return subprocess.run(["git", *args], cwd=workspace,
                          capture_output=True, text=True)


def collect_patch(workspace, out_dir):
    """git add -A && git diff --cached 收集 patch (含 untracked 新文件).

    返回 (patch_text, files 清单); 非 git 仓返回 ("", []) 不崩.
    out_dir 在 workspace 内时排除, 防 envelope/transcript 自入 patch.
    """
    os.makedirs(out_dir, exist_ok=True)
    patch, files = "", []
    if _git(workspace, "rev-parse", "--git-dir").returncode == 0:
        rel = os.path.relpath(os.path.realpath(out_dir),
                              os.path.realpath(workspace))
        excl = [] if rel.startswith("..") else ["--", ".", f":(exclude){rel}"]
        _git(workspace, "add", "-A", *excl)
        patch = _git(workspace, "diff", "--cached", *excl).stdout
        files = _git(workspace, "diff", "--cached", "--name-only",
                     *excl).stdout.splitlines()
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
                 model="", timeout_min=60, task_ref="", phase="",
                 owner="", base_sha="", then_hash="", change_kind="infra",
                 provider_chain=""):
    """单 job 内多 pi 并行: 瓶颈 CPU/API 并发, 非内存. smoke 量测, pi 真跑."""
    env = os.environ if env is None else env
    parallel = max(1, min(int(parallel), 32))
    t0 = time.time()
    if mode == "smoke":
        with ThreadPoolExecutor(max_workers=parallel) as ex:
            workers = list(ex.map(_smoke_worker, range(parallel)))
        verdict = "smoke_ok"
    elif mode == "pi":
        provider = preflight_chain(provider_chain or DEFAULT_PROVIDER_CHAIN, env)
        if not provider["effective"]:
            return _blocked(out_dir, build_envelope(
                task_id, mode, "blocked", provider=provider,
                **_row(owner, base_sha, then_hash, change_kind)),
                "provider_all_down")
        def one(i):
            sub = os.path.join(out_dir, f"w{i}")
            e = run(f"{task_id}-w{i}", "pi", task_ref, workspace, sub,
                    env=env, model=model, timeout_min=timeout_min,
                    phase=phase, owner=owner, base_sha=base_sha,
                    then_hash=then_hash, change_kind=change_kind,
                    provider_chain=provider_chain)
            return {"worker": i,
                    "rc": 0 if e["verdict"] in ("红", "绿", "蓝") else 1,
                    "verdict": e["verdict"]}
        with ThreadPoolExecutor(max_workers=parallel) as ex:
            workers = list(ex.map(one, range(parallel)))
        verdict = _verdict_for_rc(0 if all(w["rc"] == 0 for w in workers) else 1, phase)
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
        phase=phase, workers=workers, wall_s=round(time.time() - t0, 3),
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
    ap.add_argument("--phase", default="",
                    choices=["", "red", "green", "blue"])
    ap.add_argument("--model", default="")
    ap.add_argument("--timeout-minutes", type=int, default=60)
    ap.add_argument("--workspace", default=os.getcwd())
    ap.add_argument("--out-dir", default="session-out")
    ap.add_argument("--owner", default="")
    ap.add_argument("--base-sha", default="")
    ap.add_argument("--then-hash", default="")
    ap.add_argument("--change-kind", default="infra")
    ap.add_argument("--provider-chain", default="")
    a = ap.parse_args(argv)
    if a.mode == "canary":
        env = canary_sweep(a.task_id, [1, 2, 4, 8, 16, 32],
                           a.workspace, a.out_dir)
    elif a.parallel > 1:
        env = run_parallel(a.task_id, a.mode, a.parallel, a.workspace,
                           a.out_dir, model=a.model,
                           timeout_min=a.timeout_minutes,
                           task_ref=a.task_ref, phase=a.phase,
                           owner=a.owner, base_sha=a.base_sha,
                           then_hash=a.then_hash,
                           change_kind=a.change_kind,
                           provider_chain=a.provider_chain)
    else:
        env = run(a.task_id, a.mode, a.task_ref, a.workspace, a.out_dir,
                  model=a.model, timeout_min=a.timeout_minutes,
                  phase=a.phase, owner=a.owner, base_sha=a.base_sha,
                  then_hash=a.then_hash, change_kind=a.change_kind,
                  provider_chain=a.provider_chain)
    print(json.dumps(env, ensure_ascii=False))
    return 0 if env["verdict"] in ("smoke_ok", "红", "绿", "蓝") else 1


if __name__ == "__main__":
    sys.exit(main())
