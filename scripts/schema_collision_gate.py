#!/usr/bin/env python3
"""trunk-gate-8 Schema 防撞入组合门 (shadow 默认, --enforce 才 rc1).

组合门入口校验: 多个候选各自贡献 schema 片段 schemas[]
{name,schema_version,owner,unknown_fields,fields{field:type}}, 合并时
同名不同 schema_version、同字段不同型、未知字段策略冲突一律拒绝;
entries[] {schema,schema_version,fields{field:value}} 按合并后 schema
校验版本/未知字段(策略 reject|allow, 缺省 reject)/值类型.
结构坏输入 rc2 UNKNOWN 禁假绿; 语义碰撞 verdict=FAIL.
接线 successor: trunk-gate.yml plan 步喂候选 envelope schema 片段后开 enforce.
"""
import argparse, json, sys

TYPES = {"bool", "int", "float", "string", "list", "object", "any"}

def value_type(v):
    if isinstance(v, bool):
        return "bool"
    if isinstance(v, int):
        return "int"
    if isinstance(v, float):
        return "float"
    if isinstance(v, str):
        return "string"
    if isinstance(v, list):
        return "list"
    if isinstance(v, dict):
        return "object"
    return "null"

def bad_version(v):
    return not isinstance(v, int) or isinstance(v, bool) or v < 1

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--input", required=True)
    ap.add_argument("--enforce", action="store_true")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()

    def emit(rc, obj):
        print(json.dumps(obj, ensure_ascii=False) if a.json else obj)
        return rc

    try:
        doc = json.load(open(a.input))
    except Exception as e:
        return emit(2, {"verdict": "UNKNOWN", "reason": f"input unreadable: {e}", "violations": []})
    schemas = doc.get("schemas") if isinstance(doc, dict) else None
    entries = doc.get("entries", []) if isinstance(doc, dict) else None
    if not isinstance(schemas, list) or not schemas or not isinstance(entries, list):
        return emit(2, {"verdict": "UNKNOWN", "reason": "schemas empty/not list or entries not list", "violations": []})
    for s in schemas:
        if not isinstance(s, dict) or not s.get("name") or bad_version(s.get("schema_version")) \
           or not isinstance(s.get("fields"), dict):
            return emit(2, {"verdict": "UNKNOWN", "reason": f"schema fragment malformed: {s!r}", "violations": []})
    for e in entries:
        if not isinstance(e, dict) or not e.get("schema") or bad_version(e.get("schema_version")) \
           or not isinstance(e.get("fields"), dict):
            return emit(2, {"verdict": "UNKNOWN", "reason": f"entry malformed: {e!r}", "violations": []})

    v = []
    merged = {}  # name -> {version, policy, fields{field:type}}
    for s in schemas:
        name, ver = s["name"], s["schema_version"]
        policy = s.get("unknown_fields", "reject")
        if policy not in ("reject", "allow"):
            v.append({"kind": "invalid_unknown_policy", "schema": name, "policy": policy})
            policy = "reject"
        m = merged.setdefault(name, {"version": ver, "policy": policy, "fields": {}})
        if m["version"] != ver:
            v.append({"kind": "schema_version_collision", "schema": name,
                      "versions": sorted({m["version"], ver})})
        if m["policy"] != policy:
            v.append({"kind": "unknown_policy_collision", "schema": name,
                      "policies": sorted({m["policy"], policy})})
        for field, typ in s["fields"].items():
            if typ not in TYPES:
                v.append({"kind": "unknown_type", "schema": name, "field": field, "type": typ})
                continue
            old = m["fields"].get(field)
            if old is None or old == "any":
                m["fields"][field] = typ
            elif typ != "any" and old != typ:
                v.append({"kind": "field_type_collision", "schema": name, "field": field,
                          "types": sorted({old, typ})})

    for e in entries:
        m = merged.get(e["schema"])
        if m is None:
            v.append({"kind": "undeclared_schema", "schema": e["schema"]})
            continue
        if e["schema_version"] != m["version"]:
            v.append({"kind": "entry_version_mismatch", "schema": e["schema"],
                      "entry_version": e["schema_version"], "declared_version": m["version"]})
        for field, val in e["fields"].items():
            declared = m["fields"].get(field)
            if declared is None:
                if m["policy"] == "reject":
                    v.append({"kind": "unknown_field", "schema": e["schema"], "field": field})
            elif declared != "any" and value_type(val) != declared \
                    and not (declared == "float" and value_type(val) == "int"):
                v.append({"kind": "entry_type_mismatch", "schema": e["schema"], "field": field,
                          "declared": declared, "actual": value_type(val)})

    verdict = "PASS" if not v else "FAIL"
    return emit(1 if (v and a.enforce) else 0,
                {"verdict": verdict, "mode": "enforce" if a.enforce else "shadow",
                 "schemas": len(merged),
                 "merged_fields": sum(len(m["fields"]) for m in merged.values()),
                 "entries": len(entries), "violations": v})

if __name__ == "__main__":
    sys.exit(main())
