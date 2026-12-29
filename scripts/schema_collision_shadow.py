#!/usr/bin/env python3
"""trunk-gate-8 R5: schema collision gate 接线 shadow (观测, 默认不 enforce).

trunk-gate.yml plan 步调用: 收集 base(main) + 各候选树内
.trunk/schema-fragments.json ({"schemas":[...], "entries":[...]}, 片段格式见
schema_collision_gate.py), 合并喂 gate.judge 判定.
shadow (缺省): verdict 只落 artifact/summary 观测, rc 恒 0 不拦整班;
--enforce (successor 才开): FAIL rc1, UNKNOWN rc2.
无任何片段 = UNKNOWN/no_schema_fragments, 源不可达/片段结构坏 = UNKNOWN,
缺失不填 0, 绝不假 PASS.
"""
import argparse, json, os, subprocess, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import schema_collision_gate as gate

FRAGMENT_PATH = ".trunk/schema-fragments.json"


def judge_sources(sources, enforce=False):
    """sources: [{owner, sha, doc|None, error|None}] -> (rc, verdict dict)."""
    mode = "enforce" if enforce else "shadow"
    base = {"mode": mode, "schemas": 0, "entries": 0, "violations": [], "owners": [],
            "sources": [{"owner": s["owner"], "sha": s.get("sha"),
                         "present": s.get("doc") is not None} for s in sources]}

    def done(verdict, **kw):
        out = {**base, "verdict": verdict, **kw}
        if not enforce:
            return 0, out
        return {"PASS": 0, "FAIL": 1, "UNKNOWN": 2}[verdict], out

    errors = [s for s in sources if s.get("error")]
    if errors:
        return done("UNKNOWN", reason=f"source_error:{errors[0]['owner']}:{errors[0]['error']}")
    docs = [s for s in sources if s.get("doc") is not None]
    if not docs:
        return done("UNKNOWN", reason="no_schema_fragments")
    schemas, entries, owners = [], [], set()
    for s in docs:
        if err := gate._structural_error(s["doc"]):
            return done("UNKNOWN", reason=f"fragment_malformed:{s['owner']}:{err}")
        for frag in s["doc"]["schemas"]:
            frag = {**frag, "owner": frag.get("owner") or s["owner"]}
            owners.add(frag["owner"])
            schemas.append(frag)
        entries.extend(s["doc"].get("entries", []))
    verdict, violations, merged = gate.judge({"schemas": schemas, "entries": entries})
    return done(verdict, schemas=len(merged), entries=len(entries),
                violations=violations, owners=sorted(owners))


def read_source(repo, owner, sha, path):
    """读 ref 树内片段文件; 文件缺失 doc=None, ref 不可达/JSON 坏 error."""
    def git(*a):
        return subprocess.run(["git", "-C", repo, *a], capture_output=True, text=True)
    if git("cat-file", "-e", f"{sha}^{{commit}}").returncode != 0:
        return {"owner": owner, "sha": sha, "doc": None, "error": "candidate_unreachable"}
    p = git("show", f"{sha}:{path}")
    if p.returncode != 0:
        return {"owner": owner, "sha": sha, "doc": None, "error": None}
    try:
        return {"owner": owner, "sha": sha, "doc": json.loads(p.stdout), "error": None}
    except Exception as e:
        return {"owner": owner, "sha": sha, "doc": None, "error": f"fragment_unparseable:{e}"}


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--repo", default=".")
    ap.add_argument("--base-sha", required=True)
    ap.add_argument("--candidates-json", required=True,
                    help='[{"id":..., "sha":...}] (plan 步 candidates 输出)')
    ap.add_argument("--fragment-path", default=FRAGMENT_PATH)
    ap.add_argument("--out", help="verdict JSON 落盘路径 (artifact)")
    ap.add_argument("--enforce", action="store_true",
                    help="successor 开: FAIL rc1 / UNKNOWN rc2; 缺省 shadow rc 恒 0")
    a = ap.parse_args(argv)
    try:
        cands = json.loads(a.candidates_json)
    except Exception as e:
        cands, parse_err = [], str(e)
    else:
        parse_err = None
    sources = [read_source(a.repo, "main", a.base_sha, a.fragment_path)]
    sources += [read_source(a.repo, c["id"], c["sha"], a.fragment_path) for c in cands]
    if parse_err:
        sources.append({"owner": "plan", "sha": None, "doc": None,
                        "error": f"candidates_unparseable:{parse_err}"})
    rc, verdict = judge_sources(sources, enforce=a.enforce)
    verdict.update({"base_sha": a.base_sha, "fragment_path": a.fragment_path,
                    "candidates": [c["id"] for c in cands]})
    text = json.dumps(verdict, ensure_ascii=False, indent=2)
    print(text)
    if a.out:
        with open(a.out, "w") as f:
            f.write(text + "\n")
    if summary := os.environ.get("GITHUB_STEP_SUMMARY"):
        present = sum(1 for s in verdict["sources"] if s["present"])
        with open(summary, "a") as f:
            f.write(f"## schema collision gate ({verdict['mode']}): {verdict['verdict']}\n")
            f.write(f"- fragments present {present}/{len(verdict['sources'])} sources, "
                    f"schemas={verdict['schemas']} entries={verdict['entries']} "
                    f"violations={len(verdict['violations'])}"
                    f"{' reason=' + verdict['reason'] if 'reason' in verdict else ''}\n")
            for v in verdict["violations"]:
                f.write(f"- violation {v}\n")
    return rc


if __name__ == "__main__":
    sys.exit(main())
