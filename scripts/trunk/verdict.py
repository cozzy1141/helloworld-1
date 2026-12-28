#!/usr/bin/env python3
"""Trunk merge-queue prefix verdict -> land decision (pure stdlib, shadow-safe).

Background: trunk replaces beta.  Candidates queue in order [A, B, C, ...];
each prefix [A], [A+B], [A+B+C], ... is tested as the exact tree that would
land, and one verdict JSON per prefix is dropped into a directory.  This tool
reads that directory and emits ONE land-decision JSON on stdout:

  * the maximal *contiguous* green prefix (all prefixes 1..g PASS),
  * the kicked candidate (only the first candidate whose addition turned a
    green prefix red -- the only one the evidence actually incriminates),
  * candidates held for retest (never kicked on absent/contested evidence).

Safety rules (the point of the exercise):
  * UNKNOWN / missing / WARN is never PASS: it does not advance past itself
    and it never kicks anybody ("UNKNOWN 不滚不推进").
  * Contested evidence (duplicate verdicts disagreeing, non-nested candidate
    lists, a PASS after a FAIL/UNKNOWN, explicit verdict contradicting its
    own gates) never lands the contested tree and never kicks on it.  An
    uncontested green prefix *before* the contest may still land.
  * Only the first red addition is kicked.  Later candidates were only ever
    tested on top of the kicked one, so their verdicts are invalidated, not
    incriminating: they are held and must be retested as fresh prefixes.
  * Canary gates: a *health* gate is a land/enable precondition; an *effect*
    gate is post-enable acceptance, so effect UNKNOWN/PENDING does not block
    landing (health 可启用 / effect 后验收).  Effect FAIL still blocks: a
    measured bad effect is evidence, not absence of evidence.

Input: a directory of *.json files, one per prefix.  Canonical shape:

    {"prefix_len": 2,
     "candidates": ["branch-a", "branch-b"],   // ordered, length == prefix_len
     "head_sha": "abc123...",                  // optional, exact tree tested
     "verdict": "PASS" | "FAIL" | "UNKNOWN",
     "gates": {"build": "PASS", "canary_health": "PASS",
               "canary_effect": "UNKNOWN"},    // optional
     "reason": "free text"}                    // optional

Aliases accepted for interop with sibling packages: prefix/k/index for
prefix_len; candidate_ids/branches/queue for candidates; candidate/branch
(the single added candidate) when no list is present; status/result for
verdict; sha/tree_sha for head_sha.  Verdict words: PASS/GREEN/OK/SUCCESS,
FAIL/RED/FAILURE, UNKNOWN/PENDING/RUNNING/MISSING/SKIP/WARN/ERROR.
If "verdict" is absent but "gates" is present, the verdict is derived from
the gates (effect-UNKNOWN excluded, see above).

Output decision JSON (schema "trunk.verdict/1"):
    decision: LAND | LAND_PARTIAL | KICK | HOLD | NOOP
    land_prefix_len / land_candidates / land_head_sha
    kicked_candidates / held_candidates
    max_green_prefix_len, reason_code, reasons[], conflicts[], prefixes[]

Exit codes: 0 = a decision was produced (including HOLD/KICK/NOOP);
2 = usage error / input directory missing; 3 = HOLD with --fail-on-hold.
Unparseable verdict files yield HOLD (land nothing) rather than a crash:
an unreadable verdict might have been prefix 1.

Usage:
    verdict.py <verdict-dir> [--out FILE] [--fail-on-hold]
    verdict.py --selftest
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import tempfile

SCHEMA = "trunk.verdict/1"

_PASS = {"PASS", "PASSED", "GREEN", "OK", "SUCCESS", "SUCCEEDED"}
_FAIL = {"FAIL", "FAILED", "RED", "FAILURE"}
_UNKNOWN = {
    "UNKNOWN", "PENDING", "RUNNING", "MISSING", "SKIP", "SKIPPED",
    "WARN", "WARNING", "ERROR", "TIMEOUT", "CANCELLED", "CANCELED", "",
}


def norm_verdict(raw):
    """Normalize a verdict word to PASS/FAIL/UNKNOWN; None if unrecognized."""
    if raw is None:
        return None
    if isinstance(raw, bool):
        return "PASS" if raw else "FAIL"
    word = str(raw).strip().upper()
    if word in _PASS:
        return "PASS"
    if word in _FAIL:
        return "FAIL"
    if word in _UNKNOWN:
        return "UNKNOWN"
    return None


def _first(d, keys):
    for k in keys:
        if k in d and d[k] is not None:
            return d[k]
    return None


def _gate_verdict(value):
    """A gate value is a word, or a dict carrying verdict/status/result."""
    if isinstance(value, dict):
        return norm_verdict(_first(value, ("verdict", "status", "result")))
    return norm_verdict(value)


def derive_from_gates(gates):
    """Derive a prefix verdict from its gates dict.

    Returns (verdict_or_None, effect_pending_bool).  Effect gates that are
    merely UNKNOWN do not block (post-enable acceptance); every other
    non-PASS gate does.  Any FAIL anywhere (effect included) is a FAIL.
    """
    if not isinstance(gates, dict) or not gates:
        return None, False
    verdicts = {}
    for name, value in gates.items():
        verdicts[str(name)] = _gate_verdict(value)
    if any(v == "FAIL" for v in verdicts.values()):
        return "FAIL", False
    effect_pending = any(
        "effect" in name.lower() and v == "UNKNOWN"
        for name, v in verdicts.items()
    )
    blocking_unknown = any(
        v != "PASS" and not ("effect" in name.lower() and v == "UNKNOWN")
        for name, v in verdicts.items()
    )
    if blocking_unknown:
        return "UNKNOWN", effect_pending
    return "PASS", effect_pending


def parse_verdict_file(path):
    """Parse one verdict file -> normalized record dict (may carry 'error')."""
    name = os.path.basename(path)
    try:
        with open(path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, ValueError) as exc:
        return {"file": name, "error": "unparseable: %s" % exc}
    if not isinstance(data, dict):
        return {"file": name, "error": "top level is not a JSON object"}

    candidates = _first(data, ("candidates", "candidate_ids", "branches", "queue"))
    if candidates is not None:
        if not isinstance(candidates, list) or not all(
            isinstance(c, str) and c for c in candidates
        ):
            return {"file": name, "error": "candidates is not a list of strings"}
        candidates = list(candidates)
    added = _first(data, ("candidate", "branch", "added_candidate"))
    if added is not None and not isinstance(added, str):
        return {"file": name, "error": "candidate is not a string"}

    prefix_len = _first(data, ("prefix_len", "prefix", "k", "index"))
    if prefix_len is None and candidates is not None:
        prefix_len = len(candidates)
    if prefix_len is not None:
        if isinstance(prefix_len, bool) or not isinstance(prefix_len, int):
            return {"file": name, "error": "prefix_len is not an integer"}
        if prefix_len < 0:
            return {"file": name, "error": "prefix_len is negative"}
    if candidates is not None and prefix_len is not None and len(candidates) != prefix_len:
        return {
            "file": name,
            "error": "len(candidates)=%d != prefix_len=%d"
            % (len(candidates), prefix_len),
        }
    if prefix_len is None:
        return {"file": name, "error": "no prefix_len and no candidates list"}

    gates = data.get("gates") if isinstance(data.get("gates"), dict) else None
    gate_verdict, effect_pending = derive_from_gates(gates)
    explicit = norm_verdict(_first(data, ("verdict", "status", "result")))
    if _first(data, ("verdict", "status", "result")) is not None and explicit is None:
        return {"file": name, "error": "unrecognized verdict word"}
    verdict = explicit if explicit is not None else gate_verdict
    if verdict is None:
        verdict = "UNKNOWN"  # a verdict file with no verdict proves nothing

    # Explicit verdict contradicting its own gates is contested evidence.
    # (Effect-UNKNOWN is already excluded from gate_verdict, so a PASS with
    # effect pending is consistent, per health/effect split.)
    gate_conflict = (
        explicit is not None
        and gate_verdict is not None
        and explicit != gate_verdict
    )

    head_sha = _first(data, ("head_sha", "sha", "tree_sha"))
    return {
        "file": name,
        "prefix_len": prefix_len,
        "candidates": candidates,
        "added": added,
        "head_sha": str(head_sha) if head_sha is not None else None,
        "verdict": verdict,
        "gate_conflict": gate_conflict,
        "effect_pending": effect_pending,
        "reason": data.get("reason"),
    }


def decide(records):
    """Core decision over parsed records. Pure function; see module docstring."""
    conflicts = []
    reasons = []

    def result(decision, land_len, kicked, held, reason_code, order, by_len):
        land = order[:land_len]
        head_sha = None
        if land_len > 0 and land_len in by_len:
            head_sha = by_len[land_len].get("head_sha")
        return {
            "schema": SCHEMA,
            "decision": decision,
            "land_prefix_len": land_len,
            "land_candidates": land,
            "land_head_sha": head_sha,
            "kicked_candidates": kicked,
            "held_candidates": held,
            "max_green_prefix_len": land_len,
            "candidate_order": order,
            "reason_code": reason_code,
            "reasons": reasons,
            "conflicts": conflicts,
            "prefixes": [
                {
                    "prefix_len": k,
                    "verdict": by_len[k]["verdict"],
                    "head_sha": by_len[k].get("head_sha"),
                    "effect_pending": bool(by_len[k].get("effect_pending")),
                    "files": by_len[k]["files"],
                }
                for k in sorted(by_len)
            ],
        }

    # Unparseable files: we cannot know which prefix they were -> land nothing.
    bad = [r for r in records if "error" in r]
    if bad:
        for r in bad:
            conflicts.append({"kind": "unparseable", "file": r["file"],
                              "detail": r["error"]})
        reasons.append("unparseable verdict file(s); holding everything")
        return result("HOLD", 0, [], [], "UNPARSEABLE_VERDICT", [], {})

    records = [r for r in records if r["prefix_len"] > 0]
    if not records:
        reasons.append("no candidates queued")
        return result("NOOP", 0, [], [], "EMPTY", [], {})

    # Canonical candidate order: the longest candidates list wins; the
    # singular 'added' fields fill gaps.  Disagreement = structural conflict.
    order = []
    for r in sorted(records, key=lambda r: r["prefix_len"]):
        if r["candidates"]:
            if len(r["candidates"]) > len(order):
                if order and r["candidates"][: len(order)] != order:
                    conflicts.append({
                        "kind": "non_nested_candidates",
                        "prefix_len": r["prefix_len"], "file": r["file"],
                        "detail": "candidates %r do not extend %r"
                        % (r["candidates"], order),
                    })
                else:
                    order = list(r["candidates"])
            elif r["candidates"] != order[: len(r["candidates"])]:
                conflicts.append({
                    "kind": "non_nested_candidates",
                    "prefix_len": r["prefix_len"], "file": r["file"],
                    "detail": "candidates %r != prefix of %r"
                    % (r["candidates"], order),
                })
    n = max([len(order)] + [r["prefix_len"] for r in records])
    # Fill order slots from 'added' fields where no list covered them.
    order = order + [None] * (n - len(order))
    for r in records:
        if r["added"]:
            slot = r["prefix_len"] - 1
            if order[slot] is None:
                order[slot] = r["added"]
            elif order[slot] != r["added"]:
                conflicts.append({
                    "kind": "candidate_mismatch", "prefix_len": r["prefix_len"],
                    "file": r["file"],
                    "detail": "added %r != order slot %r" % (r["added"], order[slot]),
                })
    if any(c is None for c in order):
        # We know a prefix length exists but not who sits in it: cannot land
        # or kick an unnamed candidate.
        missing = [i + 1 for i, c in enumerate(order) if c is None]
        conflicts.append({"kind": "unnamed_candidate", "prefix_lens": missing,
                          "detail": "no candidates list / added field names them"})
        order = [c if c is not None else "<unknown-%d>" % (i + 1)
                 for i, c in enumerate(order)]

    # Merge duplicate verdicts per prefix_len.  Identical duplicates are
    # idempotent; disagreeing verdict or head_sha is contested.
    by_len = {}
    contested = set()
    for r in records:
        k = r["prefix_len"]
        if r["gate_conflict"]:
            contested.add(k)
            conflicts.append({"kind": "verdict_vs_gates", "prefix_len": k,
                              "file": r["file"],
                              "detail": "explicit verdict contradicts gates"})
        if k not in by_len:
            by_len[k] = dict(r, files=[r["file"]])
            continue
        prev = by_len[k]
        prev["files"].append(r["file"])
        if prev["verdict"] != r["verdict"]:
            contested.add(k)
            conflicts.append({
                "kind": "duplicate_verdict", "prefix_len": k,
                "detail": "%s vs %s" % (prev["verdict"], r["verdict"]),
                "files": list(prev["files"]),
            })
        if (prev.get("head_sha") and r.get("head_sha")
                and prev["head_sha"] != r["head_sha"]):
            contested.add(k)
            conflicts.append({
                "kind": "duplicate_head_sha", "prefix_len": k,
                "detail": "%s vs %s" % (prev["head_sha"], r["head_sha"]),
                "files": list(prev["files"]),
            })
        if prev.get("head_sha") is None:
            prev["head_sha"] = r.get("head_sha")
        prev["effect_pending"] = bool(prev.get("effect_pending")
                                      or r.get("effect_pending"))
    for c in conflicts:
        if c["kind"] in ("non_nested_candidates", "candidate_mismatch"):
            contested.add(c["prefix_len"])
        if c["kind"] == "unnamed_candidate":
            contested.update(c["prefix_lens"])

    # Maximal contiguous green prefix: 1..g all present, PASS, uncontested.
    g = 0
    while (g + 1 <= n and (g + 1) in by_len and (g + 1) not in contested
           and by_len[g + 1]["verdict"] == "PASS"):
        g += 1

    if g == n:
        reasons.append("all %d prefix(es) green" % n)
        return result("LAND", g, [], [], "ALL_GREEN", order, by_len)

    nxt = g + 1
    held_from_next = order[nxt - 1:]
    later_pass = [k for k in sorted(by_len)
                  if k > nxt and by_len[k]["verdict"] == "PASS"
                  and k not in contested]

    # Contested next prefix: land the uncontested green part, kick nobody.
    if nxt in contested:
        reasons.append("prefix %d evidence contested; no land/kick on it" % nxt)
        decision = "LAND_PARTIAL" if g else "HOLD"
        return result(decision, g, [], held_from_next,
                      "CONFLICT", order, by_len)

    # Missing next prefix: absence of evidence advances/kicks nothing.
    if nxt not in by_len:
        reasons.append("no verdict for prefix %d" % nxt)
        if later_pass:
            conflicts.append({"kind": "pass_after_gap", "prefix_lens": later_pass,
                              "detail": "PASS beyond missing prefix %d" % nxt})
        decision = "LAND_PARTIAL" if g else "HOLD"
        return result(decision, g, [], held_from_next,
                      "MISSING_PREFIX", order, by_len)

    verdict_next = by_len[nxt]["verdict"]
    if verdict_next == "UNKNOWN":
        # UNKNOWN 不滚不推进: hold the tail, kick nobody, even if a later
        # prefix claims PASS (that claim jumped over the unknown).
        reasons.append("prefix %d UNKNOWN; holding tail" % nxt)
        if later_pass:
            conflicts.append({"kind": "pass_after_unknown",
                              "prefix_lens": later_pass,
                              "detail": "PASS beyond UNKNOWN prefix %d" % nxt})
        decision = "LAND_PARTIAL" if g else "HOLD"
        return result(decision, g, [], held_from_next,
                      "UNKNOWN_PREFIX", order, by_len)

    # verdict_next == FAIL.  A later PASS makes attribution unreliable
    # (flake or interaction): contested, kick nobody.
    if later_pass:
        conflicts.append({"kind": "non_monotonic", "prefix_len": nxt,
                          "detail": "prefix %d FAIL but %r PASS"
                          % (nxt, later_pass)})
        reasons.append("non-monotonic verdicts; attribution unreliable")
        decision = "LAND_PARTIAL" if g else "HOLD"
        return result(decision, g, [], held_from_next,
                      "CONFLICT_NON_MONOTONIC", order, by_len)

    # Clean first-red: kick exactly the candidate that turned it red; the
    # rest were only tested on top of it and must be retested fresh.
    kicked = [order[nxt - 1]]
    held = order[nxt:]
    reasons.append("prefix %d FAIL after %d green; kicking %s, "
                   "holding %d for retest" % (nxt, g, kicked[0], len(held)))
    decision = "LAND_PARTIAL" if g else "KICK"
    return result(decision, g, kicked, held, "FIRST_RED", order, by_len)


def decide_dir(directory):
    if not os.path.isdir(directory):
        raise NotADirectoryError(directory)
    records = []
    for name in sorted(os.listdir(directory)):
        if name.endswith(".json"):
            records.append(parse_verdict_file(os.path.join(directory, name)))
    return decide(records)


# ---------------------------------------------------------------- selftest

def _write(directory, name, obj):
    with open(os.path.join(directory, name), "w", encoding="utf-8") as fh:
        json.dump(obj, fh)


def _prefix(k, verdict, cands=("a", "b", "c"), **extra):
    d = {"prefix_len": k, "candidates": list(cands[:k]),
         "head_sha": "sha%d" % k, "verdict": verdict}
    d.update(extra)
    return d


def selftest():
    cases = []

    def check(name, files, expect):
        with tempfile.TemporaryDirectory() as td:
            for fname, obj in files:
                _write(td, fname, obj)
            got = decide_dir(td)
        ok = all(got.get(k) == v for k, v in expect.items())
        cases.append((name, ok, got, expect))
        return got

    # Required 1: 2 green 1 red -> land 2, kick the red branch.
    check("2green1red_kick",
          [("p1.json", _prefix(1, "PASS")), ("p2.json", _prefix(2, "PASS")),
           ("p3.json", _prefix(3, "FAIL"))],
          {"decision": "LAND_PARTIAL", "land_prefix_len": 2,
           "land_candidates": ["a", "b"], "land_head_sha": "sha2",
           "kicked_candidates": ["c"], "held_candidates": []})

    # Required 2a: conflict -- duplicate verdicts for prefix 2 disagree.
    got = check("conflict_duplicate",
                [("p1.json", _prefix(1, "PASS")),
                 ("p2a.json", _prefix(2, "PASS")),
                 ("p2b.json", _prefix(2, "FAIL")),
                 ("p3.json", _prefix(3, "PASS"))],
                {"decision": "LAND_PARTIAL", "land_prefix_len": 1,
                 "kicked_candidates": [], "held_candidates": ["b", "c"],
                 "reason_code": "CONFLICT"})
    assert got["conflicts"], "conflict case must report conflicts"

    # Required 2b: conflict -- non-monotonic FAIL then PASS (flake suspect).
    check("conflict_non_monotonic",
          [("p1.json", _prefix(1, "FAIL")), ("p2.json", _prefix(2, "PASS"))],
          {"decision": "HOLD", "land_prefix_len": 0,
           "kicked_candidates": [], "held_candidates": ["a", "b"],
           "reason_code": "CONFLICT_NON_MONOTONIC"})

    # Required 3: all red -> kick only head (rest never tested without it).
    check("all_red",
          [("p1.json", _prefix(1, "FAIL")), ("p2.json", _prefix(2, "FAIL")),
           ("p3.json", _prefix(3, "FAIL"))],
          {"decision": "KICK", "land_prefix_len": 0,
           "kicked_candidates": ["a"], "held_candidates": ["b", "c"]})

    # Required 4: empty candidates -> NOOP.
    check("empty", [],
          {"decision": "NOOP", "land_prefix_len": 0,
           "kicked_candidates": [], "held_candidates": [],
           "reason_code": "EMPTY"})

    # Extra: all green lands everything.
    check("all_green",
          [("p1.json", _prefix(1, "PASS")), ("p2.json", _prefix(2, "PASS"))],
          {"decision": "LAND", "land_prefix_len": 2,
           "kicked_candidates": [], "held_candidates": []})

    # Extra: UNKNOWN head -> HOLD, no advance, no kick (UNKNOWN 不滚不推进).
    check("unknown_head",
          [("p1.json", _prefix(1, "UNKNOWN")), ("p2.json", _prefix(2, "PASS"))],
          {"decision": "HOLD", "land_prefix_len": 0,
           "kicked_candidates": [], "held_candidates": ["a", "b"]})

    # Extra: green then UNKNOWN -> land green part, hold tail, kick nobody.
    check("green_then_unknown",
          [("p1.json", _prefix(1, "PASS")), ("p2.json", _prefix(2, "UNKNOWN")),
           ("p3.json", _prefix(3, "UNKNOWN"))],
          {"decision": "LAND_PARTIAL", "land_prefix_len": 1,
           "kicked_candidates": [], "held_candidates": ["b", "c"]})

    # Extra: missing prefix 2 with PASS at 3 -> land 1 only.
    check("missing_prefix",
          [("p1.json", _prefix(1, "PASS")), ("p3.json", _prefix(3, "PASS"))],
          {"decision": "LAND_PARTIAL", "land_prefix_len": 1,
           "kicked_candidates": [], "held_candidates": ["b", "c"],
           "reason_code": "MISSING_PREFIX"})

    # Extra: gates-derived verdict; effect UNKNOWN does not block,
    # health UNKNOWN does (health 可启用 / effect 后验收).
    check("gates_effect_pending_ok",
          [("p1.json", {"prefix_len": 1, "candidates": ["a"],
                        "gates": {"build": "PASS", "canary_health": "PASS",
                                  "canary_effect": "UNKNOWN"}})],
          {"decision": "LAND", "land_prefix_len": 1})
    check("gates_health_unknown_blocks",
          [("p1.json", {"prefix_len": 1, "candidates": ["a"],
                        "gates": {"build": "PASS",
                                  "canary_health": "UNKNOWN"}})],
          {"decision": "HOLD", "land_prefix_len": 0,
           "kicked_candidates": []})

    # Extra: identical duplicates are idempotent, not a conflict.
    check("duplicate_identical",
          [("p1a.json", _prefix(1, "PASS")), ("p1b.json", _prefix(1, "PASS"))],
          {"decision": "LAND", "land_prefix_len": 1})

    failed = 0
    for name, ok, got, expect in cases:
        print("%s %s" % ("PASS" if ok else "FAIL", name))
        if not ok:
            failed += 1
            print("  expect subset: %s" % json.dumps(expect, sort_keys=True))
            print("  got: %s" % json.dumps(got, sort_keys=True))
    print("selftest: %d/%d passed" % (len(cases) - failed, len(cases)))
    return 1 if failed else 0


def main(argv=None):
    parser = argparse.ArgumentParser(
        description="Trunk prefix verdicts -> land decision JSON")
    parser.add_argument("directory", nargs="?",
                        help="directory of per-prefix verdict *.json files")
    parser.add_argument("--out", help="also write decision JSON to this file")
    parser.add_argument("--fail-on-hold", action="store_true",
                        help="exit 3 when decision is HOLD")
    parser.add_argument("--selftest", action="store_true")
    args = parser.parse_args(argv)

    if args.selftest:
        return selftest()
    if not args.directory:
        parser.error("directory is required (or --selftest)")
    try:
        decision = decide_dir(args.directory)
    except NotADirectoryError:
        print(json.dumps({"ok": False, "error": "not a directory: %s"
                          % args.directory}), file=sys.stderr)
        return 2
    text = json.dumps(decision, indent=2, sort_keys=True)
    print(text)
    if args.out:
        tmp = args.out + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            fh.write(text + "\n")
        os.replace(tmp, args.out)
    if args.fail_on_hold and decision["decision"] == "HOLD":
        return 3
    return 0


if __name__ == "__main__":
    sys.exit(main())
