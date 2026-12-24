#!/usr/bin/env python3
"""Push-queue acceptance machine gate: whole-queue audit cell (U4-14).

Existing pieces this does NOT duplicate:
  - keeper-state/push_queue_gate.py: single-entry check + append,
    audit without --check-file / status filter / shadow-enforce / json.
  - scripts/acceptance_batch_gate.py (U4-6): receipts-directory batch,
    no queue-entry pinning.
This gate audits the queue as a whole, the cell keeper runs each round:
every ACTIVE entry must carry an acceptance receipt judged by the
acceptance validator, pinned to that entry's package name + sha256.

Grades (门A分级): overall=PASS -> acceptance_check strict verdict;
overall=PASS_S2 -> enqueue grade only (L1 fail-first red+green + L4,
grade capped C, no L2/L3 claims, S7 successor named; never S7).
UNKNOWN/WARN/missing receipt never counts green.

Shadow by default (report, rc0); --enforce rc1 on any red or sample
below --min-sample. Queue missing/unreadable/no active entries rc2
UNKNOWN (never fake-green on zero sample). --check-file also verifies
tgz bytes hash to the entry sha256. Terminal states (merged/held_red/
done/superseded/dead) excluded unless --all. Duplicate active 包名 or
sha256 is red (same bytes queued twice = double-apply risk).
"""
import argparse
import hashlib
import importlib.util
import json
import os
import re
import sys

TERMINAL = {"merged", "held_red", "done", "superseded", "dead", "closed"}


def is_terminal(status):
    st = str(status or "queued")
    return st in TERMINAL or st.startswith(
        ("merged_", "merged-", "held_red_", "superseded"))
ALIASES = {
    "包名": ("包名", "name", "package"),
    "tgz": ("tgz", "tarball"),
    "sha256": ("sha256",),
    "验收回单": ("验收回单", "acceptance_receipt", "receipt"),
    "状态": ("状态", "status", "state"),
}
HEALTHY_ONLY = re.compile(r"^(healthy|200)\b", re.I)


def get(entry, key):
    for alias in ALIASES[key]:
        if isinstance(entry, dict) and entry.get(alias) not in (None, "", []):
            return entry[alias]
    return None


def load_validator(path):
    if not path or not os.path.isfile(path):
        return None
    spec = importlib.util.spec_from_file_location("acceptance_check", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def check_pass_s2(receipt, entry, healthy_re):
    red = []

    def need(cond, msg):
        if not cond:
            red.append(f"PASS_S2 {msg}")

    need(receipt.get("package") == get(entry, "包名"),
         f"receipt package={receipt.get('package')!r} not pinned to "
         f"entry 包名={get(entry, '包名')!r}")
    need(isinstance(receipt.get("sha256"), str)
         and receipt["sha256"].lower() == str(get(entry, "sha256")).lower(),
         "receipt sha256 not pinned to entry sha256")
    grade = str(receipt.get("grade_claim") or "").upper()
    need(grade in {"C", "C-", "D"}, f"grade_claim={grade!r} above C cap")
    life = receipt.get("lifecycle") or {}
    need(not any(life.get(k) for k in ("merged", "deployed", "enabled")),
         "lifecycle claims merged/deployed/enabled on S2 receipt")
    succ = receipt.get("s7_successor") or {}
    need(bool(receipt.get("s7_criteria")) and bool(succ.get("owner"))
         and bool(succ.get("deadline")),
         "s7_criteria/s7_successor owner+deadline missing")
    need(not receipt.get("hard_blocks"), "hard_blocks present")
    scenarios = receipt.get("scenarios") or []
    need(bool(scenarios), "no scenarios")
    l1_red = l1_green = l4 = False
    for s in scenarios:
        sid = s.get("id", "?") if isinstance(s, dict) else "?"
        if not isinstance(s, dict):
            red.append("PASS_S2 scenario not an object")
            continue
        need(s.get("verdict") == "PASS",
             f"{sid}: verdict={s.get('verdict')!r} != PASS")
        for e in s.get("evidence") or []:
            if not isinstance(e, dict):
                continue
            level, ref, rc = e.get("level"), str(e.get("ref") or ""), e.get("rc")
            need(bool(ref), f"{sid}: evidence without ref")
            if level in {"L2", "L3"}:
                red.append(f"PASS_S2 {sid}: {level} claimed pre-deploy, "
                           "must go overall=PASS strict")
            elif level == "L1":
                need(bool(e.get("command")) and isinstance(rc, int)
                     and not isinstance(rc, bool),
                     f"{sid}: L1 needs command+int rc")
                if rc == 0:
                    need(not healthy_re.match(ref),
                         f"{sid}: healthy/200 cannot be L1 green")
                    l1_green = True
                elif isinstance(rc, int) and not isinstance(rc, bool):
                    l1_red = True
            elif level == "L4":
                l4 = True
            else:
                red.append(f"PASS_S2 {sid}: evidence level invalid {level!r}")
    need(l1_red, "no L1 fail-first red evidence")
    need(l1_green, "no L1 green evidence")
    need(l4, "no L4 evidence")
    return red


def check_entry(entry, base_dir, check_file, validator):
    red = []
    if not isinstance(entry, dict):
        return ["entry is not a JSON object"]
    name, sha = get(entry, "包名"), get(entry, "sha256")
    if not name:
        red.append("包名 missing")
    if not (isinstance(sha, str) and len(sha) == 64
            and all(c in "0123456789abcdef" for c in sha.lower())):
        red.append(f"sha256 not full 64-hex: {sha!r}")
        sha = None
    if check_file and sha:
        tgz = get(entry, "tgz")
        tgz = os.path.expanduser(tgz) if tgz else tgz
        path = tgz if tgz and os.path.isabs(tgz) else os.path.join(
            base_dir, tgz or "")
        if not tgz or not os.path.isfile(path):
            red.append(f"tgz not found: {path}")
        else:
            h = hashlib.sha256()
            with open(path, "rb") as fh:
                for chunk in iter(lambda: fh.read(1 << 20), b""):
                    h.update(chunk)
            if h.hexdigest() != sha.lower():
                red.append("sha256 mismatch vs tgz bytes "
                           f"(file={h.hexdigest()})")
    receipt = get(entry, "验收回单")
    if receipt is None:
        red.append("验收回单 missing (prose criteria carry no evidence)")
        return red
    if isinstance(receipt, str):
        receipt = os.path.expanduser(receipt)
        path = receipt if os.path.isabs(receipt) else os.path.join(
            base_dir, receipt)
        try:
            with open(path, encoding="utf-8") as fh:
                receipt = json.load(fh)
        except (OSError, json.JSONDecodeError) as exc:
            red.append(f"验收回单 unreadable: {exc}")
            return red
    if not isinstance(receipt, dict):
        red.append("验收回单 neither path nor object")
        return red
    healthy_re = getattr(validator, "HEALTHY_ONLY", HEALTHY_ONLY) \
        if validator else HEALTHY_ONLY
    overall = receipt.get("overall")
    if overall == "PASS_S2":
        red.extend(check_pass_s2(receipt, entry, healthy_re))
    elif overall == "PASS":
        if validator is None:
            red.append("validator missing: PASS receipt cannot be judged "
                       "(UNKNOWN, never fake-green)")
        else:
            for line in validator.check(receipt, strict=True):
                red.append(f"acceptance_check: {line}")
    else:
        red.append(f"overall={overall!r} != PASS/PASS_S2 "
                   "(UNKNOWN/WARN never green)")
    return red


def audit(queue_path, check_file=False, include_all=False, validator=None):
    """Return (report dict, exit-kind) where kind in ok/red/unknown."""
    try:
        with open(queue_path, encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, json.JSONDecodeError) as exc:
        return {"verdict": "UNKNOWN", "error": str(exc), "active": 0,
                "green": 0, "red": 0, "entries": []}, "unknown"
    queue = data.get("queue", []) if isinstance(data, dict) else data
    if not isinstance(queue, list):
        return {"verdict": "UNKNOWN", "error": "queue is not a list",
                "active": 0, "green": 0, "red": 0, "entries": []}, "unknown"
    base = os.path.dirname(os.path.abspath(queue_path))
    active = [e for e in queue if include_all
              or not is_terminal(get(e, "状态"))]
    if not active:
        return {"verdict": "UNKNOWN", "error": "no active entries",
                "active": 0, "green": 0, "red": 0, "entries": []}, "unknown"
    seen_name, seen_sha, entries = {}, {}, []
    for e in active:
        red = check_entry(e, base, check_file, validator)
        name, sha = get(e, "包名"), get(e, "sha256")
        for key, seen, label in ((name, seen_name, "包名"),
                                 (sha, seen_sha, "sha256")):
            if key and key in seen:
                red.append(f"duplicate active {label} {key!r} "
                           f"(also {seen[key]!r})")
            elif key:
                seen[key] = name
        entries.append({"name": name, "status": get(e, "状态"),
                        "green": not red, "red": red})
    green = sum(1 for e in entries if e["green"])
    report = {"verdict": "GREEN" if green == len(entries) else "RED",
              "active": len(entries), "green": green,
              "red": len(entries) - green, "entries": entries}
    return report, ("ok" if green == len(entries) else "red")


def main(argv=None):
    ap = argparse.ArgumentParser(
        description="Push-queue whole-queue acceptance gate")
    ap.add_argument("queue", help="push-queue.json")
    ap.add_argument("--validator", help="path to acceptance_check.py")
    ap.add_argument("--check-file", action="store_true")
    ap.add_argument("--all", action="store_true",
                    help="include terminal-state entries")
    ap.add_argument("--enforce", action="store_true",
                    help="rc1 on red/sample-short (default shadow rc0)")
    ap.add_argument("--min-sample", type=int, default=0)
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args(argv)
    validator = load_validator(args.validator) if args.validator else None
    if args.validator and validator is None:
        report = {"verdict": "UNKNOWN", "active": 0, "green": 0, "red": 0,
                  "entries": [],
                  "error": f"validator not found: {args.validator}"}
        kind = "unknown"
    else:
        report, kind = audit(args.queue, args.check_file, args.all,
                             validator)
    report["sample_ok"] = report["active"] >= args.min_sample
    report["mode"] = "enforce" if args.enforce else "shadow"
    if args.json:
        print(json.dumps(report, ensure_ascii=False))
    else:
        for e in report["entries"]:
            print(f"{'GREEN' if e['green'] else 'RED  '} {e['name']} "
                  f"状态={e['status']}"
                  + ("" if e["green"] else ": " + "; ".join(e["red"][:4])))
        print(f"{report['verdict']} active={report['active']} "
              f"green={report['green']} red={report['red']} "
              f"sample_ok={report['sample_ok']} mode={report['mode']}"
              + (f" error={report['error']}" if report.get("error") else ""))
    if kind == "unknown":
        return 2
    if args.enforce and (kind == "red" or not report["sample_ok"]):
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
