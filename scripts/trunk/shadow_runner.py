#!/usr/bin/env python3
"""Trunk shadow runner, first train (local, offline, stdlib only).

Feeds the real train-prefix shape into the combination gate
(trunk-fanout-20261225/b-combination-gate/combination_gate.py, judge reused
as the single truth, not re-implemented):

- train order = keeper-state/push-queue.json queue order, filtered to
  queued-family states (default queued + queued_script); other states are
  counted, never silently dropped. task-table.json ready tasks are reported
  in order as the ready denominator; they carry no head/tree evidence, so
  they are not fabricated into code candidates.
- Real queued entries usually have no commit/head_sha and no
  tests/smoke/conflicts booleans or session_id. Missing evidence stays
  missing: verdict UNKNOWN / SHADOW_HOLD, no eject, no FF suggestion.
  Evidence is never invented (missing != 0/false, UNKNOWN != red).
- An explicit evidence overlay (--evidence) may supply per-candidate
  evidence + prefix whole-tree results + ff_possible. Overlay runs are
  labelled simulated_evidence in every output; they exercise the red
  bisect/eject and green FF-suggestion paths on the real train order.
- Shadow only: applied/ff_executed are always False. No git, no merge,
  no deploy, no enable, no network. Landing != deploy != enable.

CLI exit mirrors the gate: PASS 0 / FAIL 1 / UNKNOWN 3; the markdown
report is written in all cases.
"""
import argparse, collections, importlib.util, json, sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
DEFAULT_GATE = (HERE / ".." / ".." / "trunk-fanout-20261225"
                / "b-combination-gate" / "combination_gate.py")
DEFAULT_STATES = ("queued", "queued_script")
CAND_FIELDS = ("session_id", "head_sha", "tests_pass", "smoke_pass",
               "conflicts", "depends_on")


def _load_gate(path=None):
    p = Path(path) if path else DEFAULT_GATE
    spec = importlib.util.spec_from_file_location("combination_gate", p)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _prefix_match(a, b):
    return bool(a and b) and (a.startswith(b) or b.startswith(a))


def extract_train(push_queue, task_table, states=DEFAULT_STATES, limit=0):
    """Real queued/ready order -> train shape. limit=0 means whole queue."""
    queue = push_queue.get("queue") or []
    tasks = (task_table or {}).get("tasks") or []
    by_state = collections.Counter(str(e.get("状态")) for e in queue
                                   if isinstance(e, dict))
    queued = [(i, e) for i, e in enumerate(queue)
              if isinstance(e, dict) and e.get("状态") in states]
    window = queued[:limit] if limit and limit > 0 else queued
    candidates, seen, warnings = [], set(), []
    for pos, (idx, e) in enumerate(window, 1):
        cid = e.get("包名")
        if cid in seen:
            warnings.append(f"duplicate_change_id_in_queue:{cid}")
        seen.add(cid)
        # Evidence only from its own field: owner is not a session_id and
        # commit (often a merge/beta commit) is not the candidate head_sha.
        cand = {"position": pos, "queue_index": idx, "change_id": cid,
                "source_state": e.get("状态"),
                "package_sha256": e.get("sha256"),
                "branch": e.get("branch"), "repo": e.get("repo"),
                "owner": e.get("owner"), "commit": e.get("commit")}
        cand["evidence_source"] = {}
        for f in CAND_FIELDS:
            cand[f] = e.get(f)
            cand["evidence_source"][f] = "push_queue" if e.get(f) is not None else "missing"
        candidates.append(cand)
    ready = [t.get("id") for t in tasks
             if isinstance(t, dict) and t.get("状态") == "ready"]
    base = {"main_head": push_queue.get("main_head"),
            "beta_head": push_queue.get("beta_head"),
            "task_table_beta_head": (task_table or {}).get("beta_head"),
            "deployed_sha": (task_table or {}).get("deployed_sha"),
            "push_queue_updated": push_queue.get("updated"),
            "task_table_updated": (task_table or {}).get("updated")}
    if base["beta_head"] and base["task_table_beta_head"] and not _prefix_match(
            str(base["beta_head"]), str(base["task_table_beta_head"])):
        warnings.append(
            f"beta_head_mismatch:push-queue={base['beta_head']} "
            f"task-table={base['task_table_beta_head']} (one source is stale; "
            "base binding must be re-verified before any land)")
    if base["main_head"] and base["deployed_sha"] and not _prefix_match(
            str(base["main_head"]), str(base["deployed_sha"])):
        warnings.append(
            f"main_head_vs_deployed:main={base['main_head']} "
            f"deployed={base['deployed_sha']} (landing != deploy)")
    return {"candidates": candidates, "ready_task_ids": ready, "base": base,
            "warnings": warnings, "states": list(states),
            "counts": {"queue_total": len(queue), "by_state": dict(by_state),
                       "queued_total": len(queued),
                       "train_window": len(candidates),
                       "ready_total": len(ready),
                       "task_total": len(tasks)}}


def audit_evidence(train):
    """Per-field binary completeness + provenance for one extracted train."""
    cands = train["candidates"]
    per_field = {}
    for f in CAND_FIELDS:
        present = sum(1 for c in cands if c.get(f) is not None)
        per_field[f] = {"present": present, "total": len(cands),
                        "missing_change_ids": [c["change_id"] for c in cands
                                               if c.get(f) is None]}
    complete = sum(1 for c in cands
                   if all(c.get(f) is not None for f in CAND_FIELDS))
    return {"total": len(cands), "complete": complete, "per_field": per_field,
            "candidates": [{"change_id": c["change_id"],
                            "source_state": c.get("source_state"),
                            "evidence_source": c.get("evidence_source", {}),
                            "missing": [f for f in CAND_FIELDS if c.get(f) is None]}
                           for c in cands]}


def _hold(reasons, missing, train, simulated=False):
    return {"verdict": "UNKNOWN", "action": "SHADOW_HOLD", "shadow": True,
            "applied": False, "ff_executed": False,
            "simulated_evidence": simulated, "reasons": list(reasons),
            "missing_evidence": list(missing), "eject": [],
            "rebuild_change_ids": [], "ff_suggestion": None,
            "next_probe_prefix_len": None, "next_probe_change_ids": [],
            "candidate_count": len(train["candidates"]), "green_prefix_len": 0,
            "gate": None}


def run_shadow(train, evidence=None, gate_path=None):
    """Judge one shadow train. evidence=None is the honest real-queue run."""
    cands = train["candidates"]
    if not cands:
        return _hold(["candidates_empty_no_denominator"],
                     ["queued_candidates"], train)
    ev = evidence or {}
    simulated = bool(ev.get("simulated"))
    ev_cands = ev.get("candidates") or {}
    known_ids = [c["change_id"] for c in cands]
    unknown_overlay = [cid for cid in ev_cands if cid not in known_ids]
    if unknown_overlay:
        return _hold([f"overlay_unknown_change_id:{cid}"
                      for cid in unknown_overlay], [], train, simulated)

    # Overlay may fill evidence, never rewrite identity: a differing
    # change_id, or session/head contradicting the queue, is a HOLD.
    for c in cands:
        ov = ev_cands.get(c["change_id"]) or {}
        for f in ("change_id", "session_id", "head_sha"):
            if ov.get(f) is not None and c.get(f) is not None and ov[f] != c[f]:
                return _hold([f"overlay_identity_override:{c['change_id']}.{f}"],
                             [], train, simulated)
            if f == "change_id" and ov.get(f) not in (None, c["change_id"]):
                return _hold([f"overlay_identity_override:{c['change_id']}.change_id"],
                             [], train, simulated)
    missing, gate_cands = [], []
    for c in cands:
        merged = {"change_id": c["change_id"]}
        src = dict(c.get("evidence_source") or {})
        for f in CAND_FIELDS:
            merged[f] = c.get(f)
        for f, v in (ev_cands.get(c["change_id"]) or {}).items():
            if f in CAND_FIELDS and v is not None:
                merged[f] = v; src[f] = "overlay"
        merged["evidence_source"] = src
        for f in CAND_FIELDS:
            if merged.get(f) is None:
                missing.append(f"{c['change_id']}.{f}")
        gate_cands.append(merged)
    if not train["base"].get("main_head"):
        missing.append("base_main_sha")
    for k in ("candidate_sha", "tree_hash", "ff_possible", "prefix_results"):
        if ev.get(k) is None:
            missing.append(k)
    stale = [w for w in train["warnings"] if w.startswith("beta_head_mismatch")]
    if stale:
        # Judging against a stale base is worse than no verdict.
        return _hold(["base_stale_beta_head_mismatch"] + stale, missing, train, simulated)
    if missing:
        # No whole-tree evidence -> no verdict beyond UNKNOWN. Never eject
        # a session's change for missing/environment evidence.
        return _hold(["missing_evidence_no_whole_tree_verdict"], missing,
                     train, simulated)

    gate_input = {"mode": "shadow", "repo": ev.get("repo") or "bridge",
                  "base_main_sha": train["base"]["main_head"],
                  "candidate_sha": ev["candidate_sha"],
                  "tree_hash": ev["tree_hash"],
                  "ff_possible": ev["ff_possible"],
                  "candidates": gate_cands,
                  "prefix_results": ev["prefix_results"]}
    if "require_all_prefixes" in ev:
        gate_input["require_all_prefixes"] = ev["require_all_prefixes"]
    gate = _load_gate(gate_path).judge(gate_input)
    probe = gate.get("next_probe_prefix_len")
    return {"verdict": gate["verdict"], "action": gate["action"],
            "shadow": True, "applied": False, "ff_executed": False,
            "simulated_evidence": simulated, "reasons": gate["reasons"],
            "missing_evidence": [], "eject": gate["eject"],
            "rebuild_change_ids": gate["rebuild_change_ids"],
            "ff_suggestion": gate["ff_suggestion"],
            "next_probe_prefix_len": probe,
            "next_probe_change_ids": known_ids[:probe] if probe else [],
            "candidate_count": gate["candidate_count"],
            "green_prefix_len": gate["green_prefix_len"], "gate": gate}


def render_report(train, result, title="trunk shadow 第一班报告"):
    c = train["counts"]
    lines = [f"# {title}", "",
             "- mode=shadow（只出报告，不真合；landing≠deploy≠enable）",
             f"- verdict={result['verdict']} action={result['action']}",
             "- applied=false ff_executed=false",
             f"- simulated_evidence={str(result['simulated_evidence']).lower()}"
             + ("（overlay 模拟证据，非真实整树结果）"
                if result["simulated_evidence"] else "（真实队列形态，无 overlay）"),
             f"- 分母: queue_total={c['queue_total']} queued_total={c['queued_total']} "
             f"train_window={c['train_window']} ready_total={c['ready_total']} "
             f"task_total={c['task_total']}",
             f"- by_state={json.dumps(c['by_state'], ensure_ascii=False, sort_keys=True)}",
             f"- base: main_head={train['base']['main_head']} "
             f"beta_head={train['base']['beta_head']} "
             f"task_table_beta_head={train['base']['task_table_beta_head']} "
             f"deployed_sha={train['base']['deployed_sha']}",
             f"- ready序(task-table): {train['ready_task_ids'] or '[]（当前无 ready）'}",
             "", "## train 前缀序（push-queue queued/ready 序原样）", "",
             "| # | queue_index | change_id | source_state | head_sha | package_sha256 |",
             "|---|---|---|---|---|---|"]
    for cand in train["candidates"]:
        lines.append(f"| {cand['position']} | {cand['queue_index']} | "
                     f"{cand['change_id']} | {cand['source_state']} | "
                     f"{cand['head_sha'] or 'MISSING'} | "
                     f"{str(cand['package_sha256'])[:16] if cand['package_sha256'] else 'MISSING'} |")
    lines += ["", "## 判定", "",
              f"- reasons={result['reasons']}",
              f"- green_prefix_len={result['green_prefix_len']}"
              f"/{result['candidate_count']}"]
    if result["missing_evidence"]:
        lines.append(f"- missing_evidence={result['missing_evidence']}")
        lines.append("- 缺整树证据只 hold：不 eject 任何 session 的 change，"
                     "不给 FF 建议；补证据后同序重跑。")
    if result["eject"]:
        lines.append("- eject（回原 session 修）: " + json.dumps(
            result["eject"], ensure_ascii=False))
    if result["rebuild_change_ids"]:
        lines.append(f"- rebuild_change_ids（tree 已变须重测）: "
                     f"{result['rebuild_change_ids']}")
    if result["next_probe_prefix_len"]:
        lines.append(f"- next_probe_prefix_len={result['next_probe_prefix_len']} "
                     f"probe_change_ids={result['next_probe_change_ids']}"
                     "（红二分下一步：只测该前缀整树，不盲 eject）")
    if result["ff_suggestion"]:
        lines.append("- ff_suggestion（shadow 建议，broker 落地前须自验 FF+tree）: "
                     + json.dumps(result["ff_suggestion"], ensure_ascii=False))
    if train["warnings"]:
        lines += ["", "## warnings", ""] + [f"- {w}" for w in train["warnings"]]
    lines += ["", "## 边界", "",
              "- 本运行器不执行 git/merge/deploy/enable，不 SSH、不推仓；"
              "证据真伪靠 overlay/runner 句柄复查。",
              "- shadow 建议与真实 beta/main 结果对账（对照期）是启用前置，未在本班。"]
    return "\n".join(lines) + "\n"


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--push-queue", required=True)
    ap.add_argument("--task-table", required=True)
    ap.add_argument("--evidence", help="evidence overlay JSON (simulated or runner)")
    ap.add_argument("--limit", type=int, default=0,
                    help="train window size; 0 = all queued (default)")
    ap.add_argument("--states", default=",".join(DEFAULT_STATES))
    ap.add_argument("--gate", help="path to combination_gate.py")
    ap.add_argument("--out", help="write markdown report here")
    a = ap.parse_args(argv)
    train = extract_train(json.loads(Path(a.push_queue).read_text()),
                          json.loads(Path(a.task_table).read_text()),
                          states=tuple(s for s in a.states.split(",") if s),
                          limit=a.limit)
    evidence = json.loads(Path(a.evidence).read_text()) if a.evidence else None
    result = run_shadow(train, evidence, gate_path=a.gate)
    if a.out:
        Path(a.out).write_text(render_report(train, result))
    print(json.dumps(result, ensure_ascii=False))
    return {"PASS": 0, "FAIL": 1, "UNKNOWN": 3}[result["verdict"]]


if __name__ == "__main__":
    sys.exit(main())
