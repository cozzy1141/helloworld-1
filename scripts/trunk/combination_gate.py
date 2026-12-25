#!/usr/bin/env python3
"""Shadow combination gate judge (local, offline, stdlib only).

First shadow train on top of the trunk-wire successor package: that package
judged packages one by one; this judge adds the missing combination semantics
from trunk-1-mechanism §3: candidate-prefix whole-tree gate, red bisect eject,
green FF *suggestion*. It never executes git/FF/deploy/enable:
applied/ff_executed are always False (landing != deploy != enable).

Input JSON (stdin or --file): see SPEC.md.
Exit: PASS 0 / FAIL 1 / UNKNOWN 3. Missing/bad-typed evidence -> UNKNOWN,
never filled with 0/false; UNKNOWN != red (no eject on environment failure).
"""
import argparse, json, re, sys

HEX = re.compile(r"^[0-9a-fA-F]{7,64}$")
WHOLE = ("build_pass", "vet_pass", "tests_pass", "smoke_pass")


def _out(verdict, action, reasons, eject=(), rebuild=(), ff=None, probe=None,
         count=0, green_prefix=0):
    return {"verdict": verdict, "action": action, "shadow": True,
            "applied": False, "ff_executed": False, "reasons": list(reasons),
            "eject": list(eject), "rebuild_change_ids": list(rebuild),
            "ff_suggestion": ff, "next_probe_prefix_len": probe,
            "candidate_count": count, "green_prefix_len": green_prefix}


def _unknown(reasons, count=0):
    return _out("UNKNOWN", "SHADOW_HOLD", reasons, count=count)


def plan_bisect(n, known):
    """Next prefix_len to probe given {prefix_len: status}; None if the
    first failing prefix is already isolated (or n<=1). Prefix results are
    assumed monotone: PASS prefix => all shorter PASS, FAIL => longer FAIL."""
    lo = max([k for k, v in known.items() if v == "PASS"] + [0])
    fails = [k for k, v in known.items() if v == "FAIL"]
    if not fails:
        return None
    hi = min(fails)
    if hi - lo <= 1:
        return None
    return (lo + hi) // 2


def judge(d):
    if not isinstance(d, dict):
        return _unknown(["input_not_object"])
    if "candidates" not in d and "packages" in d:
        # trunk-wire successor shape: per-package only, no prefix tree.
        return _unknown(["legacy_no_prefix_tree"])
    if d.get("mode") != "shadow":
        return _unknown(["mode_not_shadow"])
    reasons = []
    for k in ("repo", "base_main_sha", "candidate_sha", "tree_hash",
              "ff_possible", "candidates", "prefix_results"):
        if d.get(k) is None:
            reasons.append(f"missing:{k}")
    if reasons:
        return _unknown(reasons)
    if not (isinstance(d["repo"], str) and d["repo"].strip()):
        reasons.append("empty:repo")
    for k in ("base_main_sha", "candidate_sha", "tree_hash"):
        if not (isinstance(d[k], str) and HEX.match(d[k])):
            reasons.append(f"bad_sha:{k}")
    if not isinstance(d["ff_possible"], bool):
        reasons.append("bad_type:ff_possible")
    if "require_all_prefixes" in d and not isinstance(d["require_all_prefixes"], bool):
        reasons.append("bad_type:require_all_prefixes")
    cands = d["candidates"]
    if not isinstance(cands, list) or not cands:
        return _unknown(reasons + ["candidates_empty_no_denominator"])
    n = len(cands)
    seen_ids, seen_heads = set(), set()
    for i, c in enumerate(cands):
        if not isinstance(c, dict):
            return _unknown([f"candidate_not_object:{i}"], n)
        for k in ("change_id", "session_id", "head_sha", "tests_pass",
                  "smoke_pass", "conflicts", "depends_on"):
            if c.get(k) is None:
                reasons.append(f"missing:candidates[{i}].{k}")
        if reasons:
            continue
        if not (isinstance(c["change_id"], str) and c["change_id"].strip()):
            reasons.append(f"empty:change_id[{i}]")
        elif c["change_id"] in seen_ids:
            reasons.append(f"duplicate_change_id:{c['change_id']}")
        seen_ids.add(c.get("change_id"))
        if not (isinstance(c["session_id"], str) and c["session_id"].strip()):
            reasons.append(f"empty:session_id[{i}]")
        if not (isinstance(c["head_sha"], str) and HEX.match(c["head_sha"])):
            reasons.append(f"bad_sha:head_sha[{i}]")
        elif c["head_sha"] in seen_heads:
            reasons.append(f"duplicate_head_sha:{c['head_sha']}")
        seen_heads.add(c.get("head_sha"))
        for k in ("tests_pass", "smoke_pass", "conflicts"):
            if not isinstance(c[k], bool):  # int 1/0 is not bool evidence
                reasons.append(f"bad_type:{c['change_id']}.{k}")
        deps = c["depends_on"]
        if not isinstance(deps, list) or not all(isinstance(x, str) for x in deps):
            reasons.append(f"bad_type:{c['change_id']}.depends_on")
        else:
            earlier = {x["change_id"] for x in cands[:i] if isinstance(x, dict)}
            for dep in deps:
                if dep not in earlier:
                    reasons.append(f"dependency_not_earlier:{c['change_id']}->{dep}")
    if reasons:
        return _unknown(reasons, n)

    prefixes = d["prefix_results"]
    if not isinstance(prefixes, list) or not prefixes:
        return _unknown(["missing_prefix_results"], n)
    by_len = {}
    for p in prefixes:
        if not isinstance(p, dict):
            return _unknown(["prefix_not_object"], n)
        plen = p.get("prefix_len")
        if not isinstance(plen, int) or isinstance(plen, bool) or not 1 <= plen <= n:
            return _unknown([f"bad_prefix_len:{plen!r}"], n)
        if plen in by_len:
            return _unknown([f"duplicate_prefix:{plen}"], n)
        if p.get("status") not in ("PASS", "FAIL", "UNKNOWN"):
            return _unknown([f"bad_status:prefix{plen}"], n)
        for k in ("candidate_sha", "tree_hash"):
            if not (isinstance(p.get(k), str) and HEX.match(p[k])):
                return _unknown([f"bad_sha:prefix{plen}.{k}"], n)
        for k in ("evidence", "checked_at"):
            if not (isinstance(p.get(k), str) and p[k].strip()):
                return _unknown([f"empty:prefix{plen}.{k}"], n)
        whole = p.get("whole_tree")
        if not isinstance(whole, dict):
            return _unknown([f"missing_whole_tree:prefix{plen}"], n)
        if p["status"] in ("PASS", "FAIL"):
            for k in WHOLE:
                if not isinstance(whole.get(k), bool):
                    return _unknown([f"bad_type:prefix{plen}.whole_tree.{k}"], n)
            if p["status"] == "PASS" and not all(whole[k] for k in WHOLE):
                return _unknown([f"inconsistent_pass:prefix{plen}"], n)
            if p["status"] == "FAIL" and all(whole[k] for k in WHOLE):
                return _unknown([f"inconsistent_fail:prefix{plen}"], n)
        by_len[plen] = p
    if n not in by_len:
        return _unknown(["missing_full_prefix"], n)
    full = by_len[n]
    if full["candidate_sha"] != d["candidate_sha"] or full["tree_hash"] != d["tree_hash"]:
        return _unknown(["full_prefix_binding_mismatch"], n)
    if d.get("require_all_prefixes") and len(by_len) != n:
        return _unknown(["missing_intermediate_prefix"], n)
    known = {k: p["status"] for k, p in by_len.items()}
    if "UNKNOWN" in known.values():
        # Environment failure: rerun same tree, never eject a session's change.
        probe = min(k for k, v in known.items() if v == "UNKNOWN")
        return _out("UNKNOWN", "SHADOW_HOLD", [f"prefix_unknown:{probe}"],
                    probe=probe, count=n)
    fail_lens = [k for k, v in known.items() if v == "FAIL"]
    pass_lens = [k for k, v in known.items() if v == "PASS"]
    if fail_lens and pass_lens and max(pass_lens) > min(fail_lens):
        return _unknown(["nonmonotonic_prefix_flaky"], n)  # rerun, do not guess
    green_prefix = max(pass_lens) if pass_lens and not fail_lens else (
        max([k for k in pass_lens if k < min(fail_lens)] + [0]) if fail_lens else 0)

    if d["ff_possible"] is not True:
        return _out("FAIL", "SHADOW_REBUILD", ["not_ff_possible"],
                    rebuild=[c["change_id"] for c in cands], count=n,
                    green_prefix=green_prefix)

    # Per-candidate pre-gate reds eject regardless of the whole-tree result.
    culprits = {}  # index -> reason
    for i, c in enumerate(cands):
        if c["conflicts"]:
            culprits[i] = "conflicts"
        elif not c["tests_pass"]:
            culprits[i] = "tests_not_pass"
        elif not c["smoke_pass"]:
            culprits[i] = "smoke_not_pass"

    if not culprits and full["status"] == "PASS":
        ff = {"from_sha": d["base_main_sha"], "to_sha": d["candidate_sha"],
              "tree_hash": d["tree_hash"],
              "change_ids": [c["change_id"] for c in cands],
              "note": "shadow suggestion only; broker must re-verify FF+tree before any land"}
        return _out("PASS", "SHADOW_FF_SUGGESTED", [f"candidates={n}", "full_prefix_whole_tree_green"],
                    ff=ff, count=n, green_prefix=n)

    if not culprits:
        # Whole-tree red, no per-candidate red: bisect prefixes to isolate.
        probe = plan_bisect(n, known)
        if probe is not None:
            return _out("FAIL", "SHADOW_BISECT_REQUIRED",
                        [f"full_prefix_red", f"probe_prefix:{probe}"],
                        probe=probe, count=n, green_prefix=green_prefix)
        culprits[min(fail_lens) - 1] = "first_failing_prefix"

    # Eject culprits + transitive dependents; independent tail rebuilds on a
    # new tree (retest). The tested green prefix before the first culprit may
    # still be FF-suggested in shadow, bound to its exact sha/tree.
    ejected = dict(culprits)
    changed = True
    while changed:
        changed = False
        ejected_ids = {cands[i]["change_id"] for i in ejected}
        for i, c in enumerate(cands):
            if i not in ejected:
                hit = [dep for dep in c["depends_on"] if dep in ejected_ids]
                if hit:
                    ejected[i] = f"depends_on_ejected:{hit[0]}"
                    changed = True
    first = min(ejected)
    ff = None
    if first > 0 and first in by_len and by_len[first]["status"] == "PASS":
        p = by_len[first]
        ff = {"from_sha": d["base_main_sha"], "to_sha": p["candidate_sha"],
              "tree_hash": p["tree_hash"],
              "change_ids": [c["change_id"] for c in cands[:first]],
              "note": "shadow suggestion only; green prefix before ejected change"}
    rebuild = [c["change_id"] for i, c in enumerate(cands)
               if i > first and i not in ejected]
    eject = [{"change_id": cands[i]["change_id"],
              "session_id": cands[i]["session_id"], "reason": ejected[i]}
             for i in sorted(ejected)]
    return _out("FAIL", "SHADOW_EJECT",
                [f"eject:{e['change_id']}:{e['reason']}" for e in eject],
                eject=eject, rebuild=rebuild, ff=ff, count=n,
                green_prefix=green_prefix)


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--file")
    a = ap.parse_args(argv)
    raw = open(a.file).read() if a.file else sys.stdin.read()
    try:
        d = json.loads(raw) if raw.strip() else None
    except Exception as e:
        print(json.dumps(_unknown([f"bad_json:{e}"])))
        return 3
    r = judge(d)
    print(json.dumps(r, ensure_ascii=False))
    return {"PASS": 0, "FAIL": 1, "UNKNOWN": 3}[r["verdict"]]


if __name__ == "__main__":
    sys.exit(main())
