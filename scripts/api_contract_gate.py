#!/usr/bin/env python3
"""API compatibility / contract gate (shadow default).

Baseline: {"entries":[{name,owner,
            request_fields:[{name,type,required}],
            response_fields:[{name,type,required}],
            status_codes:[int],
            deprecated?:{sunset:"YYYY-MM-DD",replacement?}}]}
Current:  {"endpoints":[same shape minus owner/deprecated]}
Compatible (PASS): new optional request field, new response field,
new status code. Breaking violations: removed_endpoint (unless
deprecated and sunset <= --today) / deprecated_past_sunset (still
served after sunset) / unregistered_endpoint (new endpoint must be
registered in baseline first) / removed_response_field /
response_field_type_changed / weakened_response_field (required ->
optional) / added_required_request_field (new required, or optional
flipped required: breaks existing clients) /
removed_request_field / request_field_type_changed /
removed_status_code / unknown_type (null/empty/unknown/any:
UNKNOWN, never PASS) / duplicate / missing_fields.
shadow rc0, --enforce rc1 on violations, missing/bad/empty input
rc2 UNKNOWN (no fake green).
"""
import argparse, datetime, json, sys

UNKNOWN_TYPES = {"", "unknown", "any", "null", "none"}

def load(path, key):
    with open(path) as f:
        data = json.load(f)
    items = data.get(key)
    if not isinstance(items, list) or not items:
        raise ValueError(f"{key} missing/empty")
    return items

def text(v):
    return isinstance(v, str) and bool(v.strip())

def fields(e, key):
    v = e.get(key)
    return v if isinstance(v, list) else None

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--baseline", required=True)
    ap.add_argument("--current", required=True)
    ap.add_argument("--today", default=datetime.date.today().isoformat())
    ap.add_argument("--enforce", action="store_true")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()
    try:
        entries = load(a.baseline, "entries")
        endpoints = load(a.current, "endpoints")
        today = datetime.date.fromisoformat(a.today)
    except Exception as e:
        print(json.dumps({"verdict": "UNKNOWN", "error": str(e), "violations": []}))
        return 2
    viol = []
    def add(kind, name, detail=""):
        viol.append({"kind": kind, "name": name, "detail": detail})

    def index(items, need_owner):
        out = {}
        for e in items:
            name = e.get("name") if isinstance(e, dict) else None
            if name and name in out:
                add("duplicate", name)
                continue
            if not isinstance(e, dict) or not text(name) \
                    or (need_owner and not text(e.get("owner"))) \
                    or fields(e, "request_fields") is None \
                    or fields(e, "response_fields") is None \
                    or not isinstance(e.get("status_codes"), list):
                add("missing_fields", name or "?",
                    "name/owner/request_fields/response_fields/status_codes required")
                continue
            out[name] = e
        return out

    def fmap(e, key, ep):
        out = {}
        for f in e[key]:
            if not isinstance(f, dict) or not text(f.get("name")):
                add("missing_fields", ep, f"{key} entry needs name")
                continue
            if f["name"] in out:
                add("duplicate", ep, f"{key}:{f['name']}")
                continue
            t = f.get("type")
            if not text(t) or t.strip().lower() in UNKNOWN_TYPES:
                add("unknown_type", ep, f"{key}:{f['name']} type={t!r} UNKNOWN not PASS")
            out[f["name"]] = f
        return out

    base = index(entries, need_owner=True)
    cur = index(endpoints, need_owner=False)
    for name, e in base.items():
        dep = e.get("deprecated") if isinstance(e.get("deprecated"), dict) else None
        sunset = None
        if dep and text(dep.get("sunset")):
            try:
                sunset = datetime.date.fromisoformat(dep["sunset"])
            except ValueError:
                add("missing_fields", name, "deprecated.sunset must be YYYY-MM-DD")
        if name not in cur:
            if sunset is None or today < sunset:
                add("removed_endpoint", name,
                    "baseline endpoint gone" + (f" before sunset {sunset}" if sunset else ""))
            continue
        if sunset is not None and today >= sunset:
            add("deprecated_past_sunset", name, f"sunset={sunset} still served")
        c = cur[name]
        b_req, c_req = fmap(e, "request_fields", name), fmap(c, "request_fields", name)
        b_res, c_res = fmap(e, "response_fields", name), fmap(c, "response_fields", name)
        for fn, bf in b_res.items():
            cf = c_res.get(fn)
            if cf is None:
                add("removed_response_field", name, fn)
                continue
            if text(bf.get("type")) and text(cf.get("type")) \
                    and bf["type"] != cf["type"]:
                add("response_field_type_changed", name,
                    f"{fn}: {bf['type']}->{cf['type']}")
            if bf.get("required") and not cf.get("required"):
                add("weakened_response_field", name, f"{fn} required->optional")
        for fn, bf in b_req.items():
            cf = c_req.get(fn)
            if cf is None:
                add("removed_request_field", name, fn)
                continue
            if text(bf.get("type")) and text(cf.get("type")) \
                    and bf["type"] != cf["type"]:
                add("request_field_type_changed", name,
                    f"{fn}: {bf['type']}->{cf['type']}")
            if cf.get("required") and not bf.get("required"):
                add("added_required_request_field", name, f"{fn} optional->required")
        for fn, cf in c_req.items():
            if fn not in b_req and cf.get("required"):
                add("added_required_request_field", name, f"{fn} new required")
        for code in e["status_codes"]:
            if code not in c["status_codes"]:
                add("removed_status_code", name, str(code))
    for name in cur:
        if name not in base:
            add("unregistered_endpoint", name, "register in baseline before shipping")
    verdict = "FAIL" if viol else "PASS"
    out = {"verdict": verdict, "mode": "enforce" if a.enforce else "shadow",
           "baseline": len(base), "current": len(cur), "violations": viol}
    print(json.dumps(out) if a.json else
          f"{verdict} baseline={len(base)} current={len(cur)} violations={len(viol)}")
    return 1 if (viol and a.enforce) else 0

if __name__ == "__main__":
    sys.exit(main())
