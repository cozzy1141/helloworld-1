#!/usr/bin/env python3
"""Gate inventory reconciliation gate (§4.1 machine gates).

Bidirectional check between gate scripts on disk (default *_gate.py,
--discover-glob adds more) and the shadow-promotion registry entries:
a script with no registry entry is an orphan_gate (never promoted,
never sampled); a registry entry with no script is a ghost_entry.
Duplicate stems/entries and missing owner are violations. Shadow
default reports rc0; --enforce rc1 on violations. Missing root/
registry or zero scripts/entries rc2 UNKNOWN (never fake green).
"""
import argparse, fnmatch, json, sys
from pathlib import Path

SKIP = {"vendor", "node_modules", "__pycache__"}

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", required=True)
    ap.add_argument("--registry", required=True)
    ap.add_argument("--enforce", action="store_true")
    ap.add_argument("--discover-glob", action="append", default=[])
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()
    patterns = ["*_gate.py"] + a.discover_glob

    def emit(status, rc, **kw):
        out = {"status": status, "scripts": 0, "registered": 0,
               "orphans": 0, "ghosts": 0, "violations": [], **kw}
        print(json.dumps(out) if a.json else
              f"{status} scripts={out['scripts']} registered={out['registered']} "
              f"orphans={out['orphans']} ghosts={out['ghosts']} "
              f"violations={out['violations']}")
        return rc

    root = Path(a.root).expanduser()
    if not root.is_dir():
        return emit("UNKNOWN", 2, violations=[f"root_missing:{root}"])
    try:
        entries = json.loads(Path(a.registry).expanduser().read_text())["entries"]
        if not isinstance(entries, list) or not entries:
            raise ValueError("empty")
    except Exception as ex:
        return emit("UNKNOWN", 2, violations=[f"registry_unreadable:{ex}"])

    scripts = {}
    violations = []
    for p in sorted(root.rglob("*.py")):
        rel = p.relative_to(root)
        if any(part in SKIP or part.startswith(".") for part in rel.parts[:-1]):
            continue
        if p.name.startswith("test_"):
            continue
        if not any(fnmatch.fnmatch(p.name, pat) for pat in patterns):
            continue
        if p.stem in scripts:
            violations.append(f"{p.stem}:duplicate_script:{scripts[p.stem]}|{rel}")
        else:
            scripts[p.stem] = str(rel)
    if not scripts:
        return emit("UNKNOWN", 2, violations=["no_gate_scripts_found"])

    registered = {}
    for i, e in enumerate(entries):
        gate = e.get("gate") if isinstance(e, dict) else None
        if gate and gate.endswith(".py"):
            gate = gate[:-3]
        if gate and gate in registered:
            violations.append(f"{gate}:duplicate")
        if not gate or not e.get("owner"):
            violations.append(f"{gate or '#' + str(i)}:missing_gate_or_owner")
            continue
        registered[gate] = e

    orphans = sorted(set(scripts) - set(registered))
    ghosts = sorted(set(registered) - set(scripts))
    violations += [f"{g}:orphan_gate" for g in orphans]
    violations += [f"{g}:ghost_entry" for g in ghosts]

    status = "RED" if violations else "GREEN"
    rc = 1 if (violations and a.enforce) else 0
    return emit(status, rc, scripts=len(scripts),
                registered=len(registered), orphans=len(orphans),
                ghosts=len(ghosts), violations=violations)

if __name__ == "__main__":
    sys.exit(main())
