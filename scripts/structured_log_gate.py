#!/usr/bin/env python3
"""Structured-log / correlation-id gate (PLAN 4.1 batch2, shadow default).

Complements error_classification_gate (u4t, classification half): this is
the correlation-id half -- every log sample from a registered component
must be structured, carry its correlation field, required fields and a
known level, and must not leak secret-named fields.

Registry: {"entries":[{component,owner,correlation_field,required_fields[]}]}
Samples:  {"samples":[{component,fields:{...}}]}
Violations: missing_correlation_id (absent/empty/null: UNKNOWN, never PASS)
 / missing_required_field / unknown_level / unstructured_log /
 secret_in_log / unregistered_component / ghost_entry / duplicate /
 missing_fields.
shadow rc0, --enforce rc1 on violations, missing/bad/empty input rc2 UNKNOWN.
"""
import argparse, json, re, sys

LEVELS = {"debug", "info", "warn", "warning", "error", "fatal"}
SECRET_RE = re.compile(r"(password|passwd|secret|token|api[_-]?key|credential|private[_-]?key)",
                       re.IGNORECASE)

def load(path, key):
    with open(path) as f:
        data = json.load(f)
    items = data.get(key)
    if not isinstance(items, list) or not items:
        raise ValueError(f"{key} missing/empty")
    return items

def blank(v):
    return v is None or (isinstance(v, str) and not v.strip())

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--registry", required=True)
    ap.add_argument("--samples", required=True)
    ap.add_argument("--enforce", action="store_true")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()
    try:
        entries = load(a.registry, "entries")
        samples = load(a.samples, "samples")
    except Exception as e:
        print(json.dumps({"verdict": "UNKNOWN", "error": str(e), "violations": []}))
        return 2
    viol = []
    def add(kind, comp, detail=""):
        viol.append({"kind": kind, "component": comp, "detail": detail})
    reg = {}
    for e in entries:
        comp = e.get("component") if isinstance(e, dict) else None
        if comp and comp in reg:
            add("duplicate", comp)
        if (not isinstance(e, dict) or not comp or not e.get("owner")
                or not e.get("correlation_field")
                or not isinstance(e.get("required_fields"), list)
                or not e["required_fields"]):
            add("missing_fields", comp or "?",
                "component/owner/correlation_field/required_fields required")
            continue
        if comp in reg:
            continue
        reg[comp] = e
    seen = set()
    for s in samples:
        if not isinstance(s, dict) or not isinstance(s.get("fields"), dict) \
                or not s.get("component"):
            add("unstructured_log", (s or {}).get("component", "?") if isinstance(s, dict) else "?",
                "sample must be {component, fields:{...}}")
            continue
        comp, fields = s["component"], s["fields"]
        if comp not in reg:
            add("unregistered_component", comp)
            continue
        seen.add(comp)
        entry = reg[comp]
        corr = entry["correlation_field"]
        if blank(fields.get(corr)):
            add("missing_correlation_id", comp, f"{corr} absent/empty: UNKNOWN not PASS")
        for f in entry["required_fields"]:
            if f != corr and blank(fields.get(f)):
                add("missing_required_field", comp, f)
        level = fields.get("level")
        if not isinstance(level, str) or level.lower() not in LEVELS:
            add("unknown_level", comp, repr(level))
        for k in fields:
            if SECRET_RE.search(k):
                add("secret_in_log", comp, k)
    for comp in reg:
        if comp not in seen:
            add("ghost_entry", comp, "registered but no log samples")
    verdict = "FAIL" if viol else "PASS"
    out = {"verdict": verdict, "mode": "enforce" if a.enforce else "shadow",
           "components": len(reg), "samples": len(samples), "violations": viol}
    print(json.dumps(out, ensure_ascii=False) if a.json else
          f"{verdict} components={len(reg)} samples={len(samples)} violations={len(viol)}")
    return 1 if (a.enforce and viol) else 0

if __name__ == "__main__":
    sys.exit(main())
