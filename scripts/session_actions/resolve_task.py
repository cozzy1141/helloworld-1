#!/usr/bin/env python3
"""push 派发契约解析: before..sha diff 新增 tasks/*.md -> task_id/task_ref.

bridge 派发器 push tasks/<dispatch_id>.md 到 agent 分支触发 session
workflow; dispatch_id = task_id + "-" + 8hex. 任务书 frontmatter/首行
task_id 优先, 否则由文件名剥 8hex 后缀还原. 无 tasks 变更 found=false,
workflow 回退 canary-task.md 兼容旧行为. 输出写 $GITHUB_OUTPUT.

BDD 机器化 (actions-bdd-machine): 任务书 frontmatter 带 scenario_ref 或
phase 时, pi 启动前校验场景文件/then_hash 对锚/S6S7S8 齐/red_cards=0/
author!=executor, 失败 bdd_blocked=true 且 workflow 跳过 pi 安装步,
run_session 写 envelope verdict=blocked pi_started=false. 无
scenario_ref 且无 phase = legacy canary 放行.
场景文件 scenarios/<row>.scenarios.json:
{row_id,author,change_kind,scenarios:[{id,kind,given,when,then,
red_cards}],trace:{<scenario_id>:[断言/测试名]}}.
then_hash 与 keeper _kt_then_hash 同算法 (norm id/kind/then.strip,
json sort_keys separators sha256).
"""
import argparse
import hashlib
import json
import os
import re
import subprocess
import sys

TASK_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
FRONTMATTER_RE = re.compile(r"^task_id:\s*(\S+)\s*$", re.M)
DISPATCH_SUFFIX_RE = re.compile(r"-[0-9a-f]{8}$")
FM_KEYS = ("task_id", "phase", "scenario_ref", "then_hash",
           "change_kind", "scenario_author", "executor")
PHASES = ("red", "green", "blue")
KIND_BY_ID = {"S1": "happy", "S2": "boundary", "S3": "error",
              "S4": "wiring", "S5": "regression", "S6": "behavior",
              "S7": "lifecycle", "S8": "presentation"}
REQUIRED_KINDS = ("behavior", "lifecycle", "presentation")  # S6/S7/S8


def parse_task_id(content, task_ref):
    m = FRONTMATTER_RE.search(content or "")
    if m and TASK_ID_RE.match(m.group(1)):
        return m.group(1)
    stem = os.path.basename(task_ref)
    if stem.endswith(".md"):
        stem = stem[:-3]
    stem = DISPATCH_SUFFIX_RE.sub("", stem)
    return stem if TASK_ID_RE.match(stem) else ""


def parse_frontmatter(content):
    """任务书 frontmatter/首行键值 (正则扫行, 与 task_id 同口径)."""
    fm = {}
    for key in FM_KEYS:
        m = re.search(r"^%s:\s*(\S+)\s*$" % key, content or "", re.M)
        if m:
            fm[key] = m.group(1)
    return fm


def then_hash(scenarios):
    """keeper _kt_then_hash 复刻: 只取 id/kind/then.strip, 顺序敏感."""
    norm = [{"id": str(x.get("id") or ""), "kind": str(x.get("kind") or ""),
             "then": str(x.get("then") or "").strip()}
            for x in (scenarios or []) if isinstance(x, dict)]
    return hashlib.sha256(json.dumps(
        norm, ensure_ascii=False, sort_keys=True,
        separators=(",", ":")).encode()).hexdigest()


def _red_cards(scenario):
    v = scenario.get("red_cards", 0)
    if isinstance(v, bool):
        return int(v)
    if isinstance(v, (int, float)):
        return int(v)
    if isinstance(v, (list, tuple)):
        return len(v)
    return 0


def _example_units(scenario):
    ex = scenario.get("examples")
    return len(ex) if isinstance(ex, list) and ex else 1


def trace_stats(scenarios, trace):
    """trace 按 example 展开计数: 每条 example 须一条断言绑定.

    total=sum(max(1,len(examples))), bound=sum(min(len(trace[id]),units)),
    coverage=bound/total*100. 无 examples 时一条 Then 一断言.
    """
    trace = trace if isinstance(trace, dict) else {}
    gaps = []
    bound = total = 0
    for s in scenarios or []:
        if not isinstance(s, dict):
            continue
        sid = str(s.get("id") or "")
        units = _example_units(s)
        names = trace.get(sid)
        names = [x for x in names if str(x).strip()] \
            if isinstance(names, (list, tuple)) else []
        got = min(len(names), units)
        bound += got
        total += units
        if got < units:
            gaps.append(sid)
    coverage = round(bound / total * 100, 2) if total else 0.0
    return bound, total, coverage, gaps


def _scenario_kinds(scenarios):
    kinds = set()
    for s in scenarios or []:
        if not isinstance(s, dict):
            continue
        kind = str(s.get("kind") or "").lower()
        if not kind:
            kind = KIND_BY_ID.get(str(s.get("id") or "").upper(), "")
        if kind:
            kinds.add(kind)
    return kinds


def validate_bdd(workspace, fm):
    """BDD 启动前校验. 返回 dict; blocked=True 时 pi 不得启动."""
    fm = fm or {}
    phase = fm.get("phase", "")
    ref = fm.get("scenario_ref", "")
    out = {"blocked": False, "reason": "", "phase": phase,
           "scenario_ref": ref, "then_hash": fm.get("then_hash", ""),
           "change_kind": fm.get("change_kind", "") or "infra",
           "author": fm.get("scenario_author", ""),
           "executor": fm.get("executor", ""),
           "scenario_count": 0, "trace_bound": 0, "trace_total": 0,
           "trace_coverage": 0.0, "trace_gaps": [], "scenarios": []}
    if not ref and not phase:
        return out  # legacy canary 放行
    reasons = []
    if phase and phase not in PHASES:
        reasons.append("bdd: invalid phase %s" % phase)
    if not ref:
        reasons.append("bdd: scenario_ref missing")
        out["blocked"] = True
        out["reason"] = "; ".join(reasons)
        return out
    if "://" in ref or os.path.isabs(ref):
        reasons.append("bdd: scenario_ref must be repo-relative")
        out["blocked"] = True
        out["reason"] = "; ".join(reasons)
        return out
    path = os.path.realpath(os.path.join(workspace, ref))
    if os.path.commonpath([path, os.path.realpath(workspace)]) != \
            os.path.realpath(workspace):
        reasons.append("bdd: scenario_ref escapes workspace")
        out["blocked"] = True
        out["reason"] = "; ".join(reasons)
        return out
    try:
        with open(path) as f:
            doc = json.load(f)
    except (OSError, ValueError) as e:
        reasons.append("bdd: scenario file unreadable %s (%s)" % (ref, e))
        out["blocked"] = True
        out["reason"] = "; ".join(reasons)
        return out
    scenarios = doc.get("scenarios") if isinstance(doc, dict) else None
    scenarios = scenarios if isinstance(scenarios, list) else []
    out["scenarios"] = scenarios
    if not out["author"]:
        out["author"] = str(doc.get("author") or "")
    if not fm.get("change_kind") and doc.get("change_kind"):
        out["change_kind"] = str(doc["change_kind"])
    computed = then_hash(scenarios)
    anchor = fm.get("then_hash", "")
    out["then_hash"] = computed
    if not anchor:
        reasons.append("bdd: then_hash missing")
    elif not (computed.startswith(anchor[:12]) or
              anchor.startswith(computed[:12])):
        reasons.append("bdd: then_hash mismatch anchor=%s computed=%s"
                       % (anchor[:12], computed[:12]))
    kinds = _scenario_kinds(scenarios)
    missing = [k for k in REQUIRED_KINDS if k not in kinds]
    if missing:
        ids = [sid for sid, k in KIND_BY_ID.items() if k in missing]
        reasons.append("bdd: missing scenario kinds %s (%s)"
                       % (",".join(missing), ",".join(sorted(ids))))
    red_total = sum(_red_cards(s) for s in scenarios
                    if isinstance(s, dict))
    if red_total:
        reasons.append("bdd: red_cards=%d must be 0" % red_total)
    if not out["author"] or not out["executor"] or \
            out["author"] == out["executor"]:
        reasons.append("bdd: author must differ from executor "
                       "(author=%s executor=%s)"
                       % (out["author"] or "missing",
                          out["executor"] or "missing"))
    bound, total, coverage, gaps = trace_stats(scenarios, doc.get("trace"))
    out.update({"scenario_count": len(
                    [s for s in scenarios if isinstance(s, dict)]),
                "trace_bound": bound,
                "trace_total": total, "trace_coverage": coverage,
                "trace_gaps": gaps})
    out["blocked"] = bool(reasons)
    out["reason"] = "; ".join(reasons)
    return out


def bdd_prompt_suffix(fm, validation):
    """phase prompt 注入: red 盲写 step, green/blue trace 缺口清单."""
    phase = (fm or {}).get("phase", "")
    if not phase and not (fm or {}).get("scenario_ref"):
        return ""
    lines = ["", "--- BDD 机器化 (phase=%s scenario_ref=%s then_hash=%s) ---"
             % (phase or "-", validation.get("scenario_ref", ""),
                validation.get("then_hash", "")[:12])]
    for s in validation.get("scenarios") or []:
        if isinstance(s, dict):
            lines.append("%s %s Then: %s examples=%d"
                         % (s.get("id", ""), s.get("kind", ""),
                            s.get("then", ""), _example_units(s)
                            if isinstance(s.get("examples"), list)
                            and s.get("examples") else 0))
    if phase == "red":
        lines.append(
            "红阶段盲写 step: 只根据上面场景 Then 写失败测试/断言并冻结, "
            "不看实现、不写实现、不改 Then; 一条 Then 一断言, "
            "场景带 examples 时按 Examples 参数化 (每条 example 一个"
            "参数化断言用例), 测试名须可回填 trace 绑定且数量与 "
            "example 展开数相等. 本指令不提供任何实现提示.")
    elif phase in ("green", "blue"):
        gaps = validation.get("trace_gaps") or []
        if gaps:
            lines.append("trace 缺口清单 (未绑断言的场景): %s; "
                         "实现后须为每个 Then 绑定可执行断言/测试名, "
                         "trace_coverage 须达 100 才可 done."
                         % ", ".join(gaps))
        else:
            lines.append("trace 已全绑 (coverage=100); 实现不得改 Then, "
                         "蓝阶段重构测不改.")
    return "\n".join(lines) + "\n"


def pick_latest(items):
    """items: [(path, commit_ts)] -> 最新 path (多文件其余由 bridge 串行)."""
    if not items:
        return ""
    return max(items, key=lambda x: (x[1], x[0]))[0]


def _git(workspace, *args):
    return subprocess.check_output(
        ["git", "-C", workspace, *args], text=True).strip()


def changed_tasks(workspace, before, sha):
    if before and set(before) != {"0"}:
        try:
            out = _git(workspace, "diff", "--name-only", "--diff-filter=AM",
                       f"{before}..{sha}", "--", "tasks/")
            return [p for p in out.splitlines() if p.endswith(".md")]
        except subprocess.CalledProcessError:
            pass  # before 不可达 (force/浅克隆) 回退 HEAD commit
    out = _git(workspace, "diff-tree", "--root", "--no-commit-id",
               "--name-only", "-r", "--diff-filter=AM", sha, "--", "tasks/")
    return [p for p in out.splitlines() if p.endswith(".md")]


def _fmt_num(v):
    return str(int(v)) if float(v) == int(float(v)) else str(v)


def resolve(workspace, before, sha):
    base = {"found": "false", "task_id": "", "task_ref": "",
            "bdd_blocked": "false", "bdd_block_reason": "",
            "phase": "", "scenario_ref": "", "then_hash": "",
            "change_kind": "infra", "scenario_count": "0",
            "trace_coverage": "0"}
    paths = changed_tasks(workspace, before, sha)
    if not paths:
        return base
    items = []
    for p in paths:
        try:
            ts = int(_git(workspace, "log", "-1", "--format=%ct", sha, "--", p))
        except (subprocess.CalledProcessError, ValueError):
            ts = 0
        items.append((p, ts))
    task_ref = pick_latest(items)
    try:
        with open(os.path.join(workspace, task_ref)) as f:
            content = f.read(8192)
    except OSError:
        content = ""
    task_id = parse_task_id(content, task_ref)
    if not task_id:
        return base
    fm = parse_frontmatter(content)
    v = validate_bdd(workspace, fm)
    reason = " ".join(v["reason"].splitlines())
    return {**base, "found": "true", "task_id": task_id,
            "task_ref": task_ref,
            "bdd_blocked": "true" if v["blocked"] else "false",
            "bdd_block_reason": reason,
            "phase": v["phase"], "scenario_ref": v["scenario_ref"],
            "then_hash": v["then_hash"], "change_kind": v["change_kind"],
            "scenario_count": str(v["scenario_count"]),
            "trace_coverage": _fmt_num(v["trace_coverage"])}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--workspace", default=".")
    ap.add_argument("--before", default="")
    ap.add_argument("--sha", default="")
    a = ap.parse_args()
    out = resolve(a.workspace, a.before, a.sha or "HEAD")
    print(" ".join(f"{k}={v}" for k, v in out.items()))
    gh_out = os.environ.get("GITHUB_OUTPUT")
    if gh_out:
        with open(gh_out, "a") as f:
            for k, v in out.items():
                f.write(f"{k}={v}\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
