"""InstaBox shadow applied=false 退出守卫。

翻转 applied false->true 的前置断言 + 翻转后回读 + 回滚断言。
任一前置缺失即红（禁止翻转）；UNKNOWN/缺项按缺失计，无第三态。
key 只认 cred://cloud/instabox 引用，证据含明文 key 字段直接红。
"""
import json, sys

PLAINTEXT_FIELDS = {"api_key", "key", "token", "secret", "password"}

def _plaintext(ev):
    return [k for k in ev if k.lower() in PLAINTEXT_FIELDS]

def evaluate_flip(ev):
    reasons = []
    if _plaintext(ev):
        reasons.append(f"证据含明文凭据字段 {_plaintext(ev)}，只许 cred:// 引用")
    if ev.get("judge_verdict") != "PASS切流":
        reasons.append(f"判定器非 PASS切流: {ev.get('judge_verdict')!r}")
    if ev.get("cred_ref") != "cred://cloud/instabox":
        reasons.append(f"cred_ref 非 cred://cloud/instabox: {ev.get('cred_ref')!r}")
    if ev.get("cred_probe_status") != 200:
        reasons.append(f"cred probe 非 200: {ev.get('cred_probe_status')!r}")
    if ev.get("provider_merged") is not True:
        reasons.append("colab-lab provider 未合入/UNKNOWN")
    rows = ev.get("true_session_rows") or {}
    for k in ("register", "clone_push", "decision_log"):
        if not isinstance(rows.get(k), int) or rows[k] < 1:
            reasons.append(f"真 session {k} 真行缺失: {rows.get(k)!r}")
    if ev.get("applied_before") is not False:
        reasons.append(f"applied_before 非 false（已翻转或未知）: {ev.get('applied_before')!r}")
    return (not reasons, reasons)

def evaluate_readback(ev):
    reasons = []
    if ev.get("applied") is not True:
        reasons.append(f"回读 applied 非 true: {ev.get('applied')!r}")
    if ev.get("candidate_in_routing") is not True:
        reasons.append("instabox 候选未进 routing 候选集")
    if not isinstance(ev.get("decision_log_rows_after"), int) or ev["decision_log_rows_after"] < 1:
        reasons.append("翻转后 decision log 真行缺失")
    if ev.get("fatal_errors") != 0:
        reasons.append(f"翻转后 fatal_errors 非 0: {ev.get('fatal_errors')!r}")
    return (not reasons, reasons)

def evaluate_rollback(ev):
    reasons = []
    if ev.get("applied") is not False:
        reasons.append(f"回滚后 applied 非 false: {ev.get('applied')!r}")
    if ev.get("candidate_in_routing") is not False:
        reasons.append("回滚后候选仍在 routing 候选集")
    if ev.get("inflight_sessions_drained") is not True:
        reasons.append("在飞 session 未排空/未确认")
    return (not reasons, reasons)

MODES = {"flip": evaluate_flip, "readback": evaluate_readback, "rollback": evaluate_rollback}

def main(argv):
    if len(argv) != 3 or argv[1] not in MODES:
        print("usage: shadow_exit_guard.py {flip|readback|rollback} evidence.json", file=sys.stderr)
        return 2
    with open(argv[2]) as f:
        ev = json.load(f)
    ok, reasons = MODES[argv[1]](ev)
    print(("PASS " if ok else "FAIL ") + argv[1])
    for r in reasons:
        print(" -", r)
    return 0 if ok else 1

if __name__ == "__main__":
    sys.exit(main(sys.argv))
