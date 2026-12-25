"""InstaBox FAIL-close guard: only final (past 18:00) FAIL may execute close actions.
PASS verdict refuses close. Missing action = red. Plaintext key fields = rc2."""
import json, sys
CRITERIA = ["shadow_deployed","provider_merged","cred_probe",
            "session_registered","session_clone_push","decision_log"]
SECRET_FIELDS = {"key","api_key","token","secret","password","credential"}

def _has_secret(obj):
    if isinstance(obj, dict):
        return any(k in SECRET_FIELDS or _has_secret(v) for k, v in obj.items())
    if isinstance(obj, list):
        return any(_has_secret(v) for v in obj)
    return False

def binary_table(criteria):
    return [f"{c}: {criteria.get(c,'UNKNOWN')}" for c in CRITERIA]

def plan_line(criteria):
    p = sum(1 for c in CRITERIA if criteria.get(c) == "PASS")
    return (f"InstaBox FAIL关闭 2026-12-25 18:00 shadow停用 applied=false固化 "
            f"判据PASS {p}/6 其余UNKNOWN 证据 u3-instabox-decision-20261225.md")

def evaluate(ev):
    if not isinstance(ev, dict) or ev.get("verdict") not in ("PASS切流", "FAIL关闭"):
        return 2, ["bad_input"]
    if _has_secret(ev):
        return 2, ["plaintext_key_field"]
    if ev["verdict"] == "PASS切流":
        return 1, ["pass_verdict_refuse_close"]
    if not ev.get("past_deadline"):
        return 1, ["nonfinal_fail_refuse_close"]
    a = ev.get("actions") or {}
    miss = []
    if a.get("shadow_applied_false") is not True: miss.append("shadow_applied_false")
    if a.get("candidate_removed") is not True: miss.append("candidate_removed")
    if a.get("canary_suspended_data_retained") is not True: miss.append("canary_suspended_data_retained")
    if a.get("canary_deleted") is True and a.get("canary_suspended_data_retained") is not True:
        miss.append("canary_deleted_without_retain")
    kr = a.get("key_revocation")
    if not (isinstance(kr, list) and len(kr) >= 2): miss.append("key_revocation")
    pl = a.get("plan_line") or ""
    if "FAIL关闭" not in pl: miss.append("plan_line")
    return (0, []) if not miss else (1, miss)

if __name__ == "__main__":
    try:
        ev = json.load(open(sys.argv[1]))
    except Exception:
        print("bad_input"); sys.exit(2)
    rc, miss = evaluate(ev)
    for row in binary_table(ev.get("criteria") or {}): print(row)
    print(plan_line(ev.get("criteria") or {}))
    print("OK" if rc == 0 else "MISSING " + ",".join(miss))
    sys.exit(rc)
