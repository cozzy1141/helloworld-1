#!/usr/bin/env python3
"""Finite-cap/timeout default guard: numeric cap-like defaults in Go must
carry a `source:` comment (same line or preceding line) naming the measured
hard limit. 0 = unlimited is always allowed. Shadow by default."""
import argparse, json, re, sys
from pathlib import Path

CAP_WORDS = ("max", "limit", "cap", "timeout", "deadline", "batch", "quota", "concurren", "retry", "retries", "ttl", "interval")
DECL = re.compile(r"^\s*(?:const|var)\s+([A-Za-z_]\w*)\s*(?:[\w.\[\]*]+\s*)?=\s*([0-9][0-9_]*(?:\.[0-9]+)?)\b")
SKIP_DIRS = {"vendor", "node_modules"}

def scan(root: Path):
    files = [p for p in root.rglob("*.go")
             if not p.name.endswith("_test.go")
             and not any(part.startswith(".") or part in SKIP_DIRS for part in p.relative_to(root).parts[:-1])]
    violations, sourced = [], 0
    for p in sorted(files):
        lines = p.read_text(errors="replace").splitlines()
        for i, line in enumerate(lines):
            m = DECL.match(line)
            if not m:
                continue
            name, val = m.group(1), float(m.group(2).replace("_", ""))
            if val == 0 or not any(w in name.lower() for w in CAP_WORDS):
                continue
            ctx = line + "\n" + (lines[i - 1] if i else "")
            if "source:" in ctx:
                sourced += 1
            else:
                violations.append({"file": str(p.relative_to(root)), "line": i + 1, "name": name, "value": m.group(2)})
    return files, violations, sourced

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", required=True)
    ap.add_argument("--enforce", action="store_true")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()
    root = Path(a.root)
    if not root.is_dir():
        print(json.dumps({"status": "UNKNOWN", "reason": "root missing"})); return 2
    files, violations, sourced = scan(root)
    if not files:
        print(json.dumps({"status": "UNKNOWN", "reason": "no go files"})); return 2
    r = {"status": "RED" if violations else "GREEN", "mode": "enforce" if a.enforce else "shadow",
         "files": len(files), "total": sourced + len(violations), "sourced": sourced,
         "unsourced": len(violations), "violations": violations[:50]}
    print(json.dumps(r) if a.json else f"{r['status']} {r['mode']} total={r['total']} unsourced={r['unsourced']}")
    return 1 if (a.enforce and violations) else 0

if __name__ == "__main__":
    sys.exit(main())
