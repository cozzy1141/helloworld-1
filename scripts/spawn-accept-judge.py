#!/usr/bin/env python3
"""部署后真 session 验收判据件（§1.1）。

判读真行：external 存在 + 双快照转录字节增长 + tail 非 turn_end/usage-only
才判 live PASS；NOEXT 判定窗 >=180s（窗内无 external 只判 UNKNOWN 不误杀）；
缺数据 UNKNOWN 不填 0。

用法:
  spawn-accept-judge.py --snapshot-a a.json --snapshot-b b.json [--noext-window-s 180]
  spawn-accept-judge.py --selftest
快照格式: {"observed_at_ms": int, "sessions": [{"id": str,
  "external_id": str|null, "transcript_bytes": int|null,
  "tail_kind": str|null, "created_at_ms": int|null}]}
tail_kind 取转录尾事件 kind；turn_end/usage_update 视为非活尾。
输出 JSON: {"verdict": PASS|FAIL|UNKNOWN, "sessions": [{id, verdict, reasons}]}
exit: PASS=0 FAIL=1 UNKNOWN=3
"""
import argparse, json, os, sys, tempfile

DEAD_TAILS = {"turn_end", "usage_update", "usage-only", "usage_only"}

def judge_session(a, b, observed_b_ms, noext_window_s):
    reasons = []
    if b is None:
        return "UNKNOWN", ["missing in snapshot-b"]
    ext = b.get("external_id")
    if not ext:
        created = b.get("created_at_ms")
        if created is None or observed_b_ms is None:
            return "UNKNOWN", ["no external, age unknown"]
        age_s = (observed_b_ms - created) / 1000.0
        if age_s >= noext_window_s:
            return "FAIL", [f"NOEXT age={age_s:.0f}s>={noext_window_s}s"]
        return "UNKNOWN", [f"no external yet age={age_s:.0f}s<{noext_window_s}s window"]
    reasons.append("external present")
    if a is None:
        return "UNKNOWN", reasons + ["missing in snapshot-a, no dual snapshot"]
    ba, bb = a.get("transcript_bytes"), b.get("transcript_bytes")
    if ba is None or bb is None:
        return "UNKNOWN", reasons + ["transcript_bytes missing"]
    if bb <= ba:
        return "UNKNOWN", reasons + [f"no byte growth {ba}->{bb}"]
    reasons.append(f"bytes {ba}->{bb}")
    tail = b.get("tail_kind")
    if tail is None:
        return "UNKNOWN", reasons + ["tail_kind missing"]
    if tail in DEAD_TAILS:
        return "UNKNOWN", reasons + [f"tail={tail} not live tail"]
    reasons.append(f"tail={tail}")
    return "PASS", reasons

def judge(snap_a, snap_b, noext_window_s=180):
    if not snap_a or not snap_b:
        return {"verdict": "UNKNOWN", "reasons": ["missing snapshot"], "sessions": []}
    a_by = {s["id"]: s for s in snap_a.get("sessions", [])}
    out = []
    for b in snap_b.get("sessions", []):
        v, r = judge_session(a_by.get(b["id"]), b,
                             snap_b.get("observed_at_ms"), noext_window_s)
        out.append({"id": b["id"], "verdict": v, "reasons": r})
    if not out:
        return {"verdict": "UNKNOWN", "reasons": ["no sessions"], "sessions": []}
    vs = {s["verdict"] for s in out}
    verdict = "FAIL" if "FAIL" in vs else ("PASS" if vs == {"PASS"} else "UNKNOWN")
    return {"verdict": verdict, "sessions": out}

def _snap(obs, sessions):
    return {"observed_at_ms": obs, "sessions": sessions}

def selftest():
    now = 1_700_000_000_000
    cases = []
    # PASS: external + growth + live tail
    a = _snap(now, [{"id": "s1", "external_id": "e1", "transcript_bytes": 100,
                      "tail_kind": "tool_call", "created_at_ms": now - 600_000}])
    b = _snap(now + 60_000, [{"id": "s1", "external_id": "e1", "transcript_bytes": 250,
                               "tail_kind": "agent_message_chunk",
                               "created_at_ms": now - 600_000}])
    cases.append(("pass-live", judge(a, b)["verdict"], "PASS"))
    # FAIL: NOEXT beyond 180s window
    a = _snap(now, [{"id": "s2", "external_id": None, "transcript_bytes": None,
                      "tail_kind": None, "created_at_ms": now - 300_000}])
    b = _snap(now + 60_000, [{"id": "s2", "external_id": None, "transcript_bytes": None,
                               "tail_kind": None, "created_at_ms": now - 300_000}])
    cases.append(("fail-noext", judge(a, b)["verdict"], "FAIL"))
    # UNKNOWN: NOEXT inside window (not misjudged)
    a = _snap(now, [{"id": "s3", "external_id": None, "transcript_bytes": None,
                      "tail_kind": None, "created_at_ms": now - 60_000}])
    b = _snap(now + 60_000, [{"id": "s3", "external_id": None, "transcript_bytes": None,
                               "tail_kind": None, "created_at_ms": now - 60_000}])
    cases.append(("unknown-window", judge(a, b)["verdict"], "UNKNOWN"))
    # UNKNOWN: growth but dead tail; missing data
    a = _snap(now, [{"id": "s4", "external_id": "e4", "transcript_bytes": 100,
                      "tail_kind": "tool_call", "created_at_ms": now - 600_000}])
    b = _snap(now + 60_000, [{"id": "s4", "external_id": "e4", "transcript_bytes": 200,
                               "tail_kind": "turn_end", "created_at_ms": now - 600_000}])
    cases.append(("unknown-deadtail", judge(a, b)["verdict"], "UNKNOWN"))
    cases.append(("unknown-empty", judge(_snap(now, []), _snap(now, []))["verdict"], "UNKNOWN"))
    ok = True
    for name, got, want in cases:
        print(f"{name}: got={got} want={want} {'OK' if got == want else 'MISMATCH'}")
        ok = ok and got == want
    # file round-trip
    with tempfile.TemporaryDirectory() as d:
        pa, pb = os.path.join(d, "a.json"), os.path.join(d, "b.json")
        json.dump(_snap(now, [{"id": "s1", "external_id": "e1", "transcript_bytes": 1,
                                "tail_kind": "tool_call", "created_at_ms": now}]),
                  open(pa, "w"))
        json.dump(_snap(now + 1000, [{"id": "s1", "external_id": "e1",
                                       "transcript_bytes": 2, "tail_kind": "tool_call",
                                       "created_at_ms": now}]), open(pb, "w"))
        v = judge(json.load(open(pa)), json.load(open(pb)))["verdict"]
        print(f"file-roundtrip: got={v} want=PASS {'OK' if v == 'PASS' else 'MISMATCH'}")
        ok = ok and v == "PASS"
    print("SELFTEST", "PASS" if ok else "FAIL")
    return 0 if ok else 1

def main():
    p = argparse.ArgumentParser()
    p.add_argument("--snapshot-a"); p.add_argument("--snapshot-b")
    p.add_argument("--noext-window-s", type=int, default=180)
    p.add_argument("--selftest", action="store_true")
    args = p.parse_args()
    if args.selftest:
        return selftest()
    if not args.snapshot_a or not args.snapshot_b:
        print(json.dumps({"verdict": "UNKNOWN", "reasons": ["missing snapshot args"]}))
        return 3
    try:
        a = json.load(open(args.snapshot_a)); b = json.load(open(args.snapshot_b))
    except Exception as e:
        print(json.dumps({"verdict": "UNKNOWN", "reasons": [f"snapshot read: {e}"]}))
        return 3
    r = judge(a, b, args.noext_window_s)
    print(json.dumps(r, ensure_ascii=False))
    return {"PASS": 0, "FAIL": 1, "UNKNOWN": 3}[r["verdict"]]

if __name__ == "__main__":
    sys.exit(main())
