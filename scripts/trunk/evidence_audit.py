#!/usr/bin/env python3
"""Read-only queued evidence audit: per-field binary + provenance + gaps.

Never writes the tables. Source of truth for a field is its own key in the
queue entry (owner!=session_id, commit!=head_sha, sha256=package tgz sha).
Also reports what each missing field must be supplied by (owner of补齐).
"""
import argparse, json, sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
import shadow_runner  # noqa: E402

SUPPLIER = {
    "session_id": "派发/结算 session 本人登记（codeg session id），非 owner 名",
    "head_sha": "session 分支 head（ls-remote 回读），非 commit/merge sha、非包 sha256",
    "tests_pass": "该 head 整树 test runner 句柄（命令+rc+log sha）",
    "smoke_pass": "该 head smoke runner 句柄（启动/关键路径/接口）",
    "conflicts": "对当前 beta/main 的三方冲突检查句柄（bool，缺失≠false）",
    "depends_on": "登记时声明的 change_id 列表（空列表须显式写 []，缺失≠无依赖）",
}

def audit(push_queue, task_table, states=("queued",)):
    train = shadow_runner.extract_train(push_queue, task_table, states=states)
    out = shadow_runner.audit_evidence(train)
    out.update({"states": list(states), "base": train["base"],
                "counts": train["counts"], "warnings": train["warnings"],
                "supplier": SUPPLIER,
                "whole_tree_missing": ["candidate_sha", "tree_hash",
                                       "ff_possible", "prefix_results"]})
    return out

def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--push-queue", required=True)
    ap.add_argument("--task-table", required=True)
    ap.add_argument("--states", default="queued")
    ap.add_argument("--out")
    a = ap.parse_args(argv)
    out = audit(json.loads(Path(a.push_queue).read_text()),
                json.loads(Path(a.task_table).read_text()),
                tuple(s for s in a.states.split(",") if s))
    if a.out:
        Path(a.out).write_text(json.dumps(out, ensure_ascii=False, indent=1))
    print(json.dumps({k: out[k] for k in ("states", "total", "complete")},
                     ensure_ascii=False))
    for f, d in out["per_field"].items():
        print(f"{f}: {d['present']}/{d['total']}")
    return 0 if out["complete"] == out["total"] and out["total"] else 3

if __name__ == "__main__":
    sys.exit(main())
