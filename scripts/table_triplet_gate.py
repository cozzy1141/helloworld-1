#!/usr/bin/env python3
"""New-table triplet gate (PLAN §4.1 batch1): every CREATE TABLE ships
writer+reader+reconcile in the same batch, registered with file refs that
exist and mention the table. Shadow by default; --enforce rc1 on violation;
missing root/registry rc2 UNKNOWN (never fake-green). Zero deps."""
import argparse, json, re, sys
from pathlib import Path

CREATE = re.compile(r"CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?[\"'`]?([A-Za-z_][A-Za-z0-9_]*)", re.I)
SKIP = {".git", "vendor", "node_modules"}

def scan_tables(root):
    tables = {}
    for p in sorted(root.rglob("*.go")):
        if any(part in SKIP or part.startswith(".") for part in p.relative_to(root).parts[:-1]):
            continue
        if p.name.endswith("_test.go"):
            continue
        for m in CREATE.finditer(p.read_text(errors="replace")):
            tables.setdefault(m.group(1), str(p.relative_to(root)))
    return tables

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", required=True)
    ap.add_argument("--registry", required=True)
    ap.add_argument("--enforce", action="store_true")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()
    root, reg = Path(a.root), Path(a.registry)
    def emit(verdict, rc, violations, tables=0):
        out = {"verdict": verdict, "tables": tables, "violations": violations,
               "mode": "enforce" if a.enforce else "shadow"}
        print(json.dumps(out) if a.json else f"{verdict} tables={tables} violations={len(violations)}")
        for v in violations:
            if not a.json: print(f"  {v['kind']} {v['table']} {v.get('detail','')}")
        return rc
    if not root.is_dir() or not reg.is_file():
        return emit("UNKNOWN", 2, [{"kind": "missing_input", "table": "-",
                    "detail": f"root={root} registry={reg}"}])
    try:
        data = json.loads(reg.read_text())
        entries, existing = data["entries"], set(data.get("existing_tables", []))
    except Exception as e:
        return emit("UNKNOWN", 2, [{"kind": "bad_registry", "table": "-", "detail": str(e)}])
    created = scan_tables(root)
    if not created and not entries:
        return emit("UNKNOWN", 2, [{"kind": "no_tables", "table": "-", "detail": "scan empty"}])
    violations, seen = [], set()
    for e in entries:
        t = e.get("table", "")
        if t in seen:
            violations.append({"kind": "duplicate", "table": t}); continue
        seen.add(t)
        if t not in created and t not in existing:
            violations.append({"kind": "ghost_entry", "table": t,
                               "detail": "not created in tree, not in existing_tables"})
        for role in ("writer", "reader", "reconcile"):
            ref = (e.get(role) or "").strip()
            if not ref:
                violations.append({"kind": "missing_triplet", "table": t, "detail": role}); continue
            f = root / ref
            if not f.is_file():
                violations.append({"kind": "ref_missing_file", "table": t, "detail": f"{role}={ref}"})
            elif t not in f.read_text(errors="replace"):
                violations.append({"kind": "ref_no_mention", "table": t, "detail": f"{role}={ref}"})
    for t, src in sorted(created.items()):
        if t not in seen:
            violations.append({"kind": "unregistered_table", "table": t, "detail": src})
    verdict = "RED" if violations else "GREEN"
    return emit(verdict, 1 if violations and a.enforce else 0, violations, len(created))

if __name__ == "__main__":
    sys.exit(main())
