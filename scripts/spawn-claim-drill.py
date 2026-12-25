#!/usr/bin/env python3
"""§1.1 启用执行序演练：按 claim 清单顺序模拟四开关 canary 判定。
任一 FAIL 停序并输出回滚序（逆序）；UNKNOWN 停序不回滚（待分母）；全 PASS 才 ENABLED。
exit: PASS=0 FAIL=1 UNKNOWN=3。缺数据 UNKNOWN 不填 0。"""
import argparse, json, sys

ORDER = ["spawn-guard", "fourfail", "envassert", "disposition"]
ROLLBACK = {
    "spawn-guard": "BRIDGE_SPAWN_GUARD=off",
    "fourfail": "BRIDGE_FOURFAIL=off",
    "envassert": "BRIDGE_ENVASSERT=off",
    "disposition": "BRIDGE_DISPOSITION_{ABANDON,SPLIT,RESUME}=off",
}

def drill(verdicts):
    """verdicts: dict switch->PASS|FAIL|UNKNOWN（缺失=UNKNOWN）。"""
    steps, enabled = [], []
    for sw in ORDER:
        v = verdicts.get(sw, "UNKNOWN")
        if v not in ("PASS", "FAIL", "UNKNOWN"):
            v = "UNKNOWN"
        steps.append({"switch": sw, "verdict": v})
        if v == "PASS":
            enabled.append(sw)
            continue
        if v == "FAIL":
            return {"overall": "FAIL", "stopped_at": sw, "enabled": enabled,
                    "rollback": [ROLLBACK[s] for s in reversed(enabled)] + [ROLLBACK[sw]],
                    "steps": steps}
        return {"overall": "UNKNOWN", "stopped_at": sw, "enabled": enabled,
                "rollback": [], "steps": steps}
    return {"overall": "PASS", "stopped_at": None, "enabled": enabled,
            "rollback": [], "steps": steps}

def selftest():
    cases = [
        ("all-pass", {s: "PASS" for s in ORDER}, "PASS", None, []),
        ("fail-third", {"spawn-guard": "PASS", "fourfail": "PASS",
                        "envassert": "FAIL", "disposition": "PASS"},
         "FAIL", "envassert",
         ["BRIDGE_OWNER_FOURFAIL=off".replace("BRIDGE_OWNER_FOURFAIL", "BRIDGE_FOURFAIL"),
          "BRIDGE_SPAWN_GUARD=off", "BRIDGE_ENVASSERT=off"]),
        ("unknown-first-agents0", {}, "UNKNOWN", "spawn-guard", []),
        ("fail-first", {"spawn-guard": "FAIL"}, "FAIL", "spawn-guard",
         ["BRIDGE_SPAWN_GUARD=off"]),
    ]
    # fail-third rollback order: enabled reversed (fourfail, guard) + failed switch
    ok = True
    for name, verdicts, want, stopped, _rb in cases:
        r = drill(verdicts)
        good = r["overall"] == want and r["stopped_at"] == stopped
        if name == "fail-third":
            good = good and r["rollback"] == ["BRIDGE_FOURFAIL=off",
                                              "BRIDGE_SPAWN_GUARD=off",
                                              "BRIDGE_ENVASSERT=off"] \
                   and r["enabled"] == ["spawn-guard", "fourfail"]
        print(name, r["overall"], "stopped_at=", r["stopped_at"],
              "rollback=", r["rollback"], "ok" if good else "MISMATCH")
        ok = ok and good
    print("SELFTEST", "PASS" if ok else "FAIL")
    return 0 if ok else 1

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--selftest", action="store_true")
    ap.add_argument("--verdicts", help="JSON dict switch->PASS|FAIL|UNKNOWN")
    a = ap.parse_args()
    if a.selftest:
        return selftest()
    verdicts = json.loads(a.verdicts) if a.verdicts else {}
    r = drill(verdicts)
    print(json.dumps(r, ensure_ascii=False))
    return {"PASS": 0, "FAIL": 1, "UNKNOWN": 3}[r["overall"]]

if __name__ == "__main__":
    sys.exit(main())
