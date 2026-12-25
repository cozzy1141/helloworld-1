#!/usr/bin/env python3
"""§1.1 canary 一键采集演练二值包：fixture db 演练 PASS/UNKNOWN/FAIL 三态。
演练不算真行；agents=0 verdict 必须 UNKNOWN 不填 0。术语 session。
用法: spawn-canary-drill.py [--evidence out.json] | --selftest
exit: 三态全对=0 任一错=1
"""
import argparse, importlib.util, json, os, sqlite3, sys, tempfile, time

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("handle", os.path.join(HERE, "spawn-canary-handle.py"))
handle = importlib.util.module_from_spec(spec); spec.loader.exec_module(handle)

def fixture(tmp, streak, externals=True):
    db = os.path.join(tmp, "bridge.db"); tr = os.path.join(tmp, "t.jsonl")
    open(tr, "w").write('{"k":"agent_message_chunk"}\n' * 10)
    con = sqlite3.connect(db)
    con.execute("CREATE TABLE lanes (external_id TEXT, transcript_path TEXT)")
    if externals:
        con.execute("INSERT INTO lanes VALUES ('ext-drill-1', ?)", (tr,))
    con.execute("CREATE TABLE metrics_samples (source TEXT, subject TEXT, metric TEXT, value REAL, observed_at INTEGER, labels_json TEXT)")
    now = int(time.time() * 1000)
    for metric, val in (("spawn_canary.known", 1),
                        ("spawn_canary.consecutive_zero_cancelled", streak)):
        con.execute("INSERT INTO metrics_samples VALUES ('spawn-canary','fleet',?,?,?,'{}')",
                    (metric, val, now))
    con.commit(); con.close()
    return db, tr

def drill():
    cases = []
    # PASS: agents>0 + external + 双快照字节增长 + streak>=20
    with tempfile.TemporaryDirectory() as tmp:
        db, tr = fixture(tmp, 20)
        a = handle.snapshot(db)
        with open(tr, "a") as f: f.write('{"k":"tool_call"}\n' * 5)
        out = handle.judge(a, handle.snapshot(db), 1, 10)
        cases.append({"case": "pass", "want": "PASS", "got": out["verdict"],
                      "streak": out["streak"], "growing": out["growing"], "reasons": out["reasons"]})
    # UNKNOWN: agents=0 无分母，不填 0
    with tempfile.TemporaryDirectory() as tmp:
        db, tr = fixture(tmp, 20)
        s = handle.snapshot(db)
        out = handle.judge(s, s, 0, 0)
        cases.append({"case": "unknown-agents0", "want": "UNKNOWN", "got": out["verdict"],
                      "streak": out["streak"], "growing": out["growing"], "reasons": out["reasons"]})
    # UNKNOWN: streak<20 起算中
    with tempfile.TemporaryDirectory() as tmp:
        db, tr = fixture(tmp, 7)
        a = handle.snapshot(db)
        with open(tr, "a") as f: f.write('{"k":"tool_call"}\n' * 5)
        out = handle.judge(a, handle.snapshot(db), 1, 10)
        cases.append({"case": "unknown-streak<20", "want": "UNKNOWN", "got": out["verdict"],
                      "streak": out["streak"], "growing": out["growing"], "reasons": out["reasons"]})
    # FAIL: agents>0 但无 external
    with tempfile.TemporaryDirectory() as tmp:
        db, tr = fixture(tmp, 20, externals=False)
        s = handle.snapshot(db)
        out = handle.judge(s, s, 1, 10)
        cases.append({"case": "fail-noexternal", "want": "FAIL", "got": out["verdict"],
                      "streak": out["streak"], "growing": out["growing"], "reasons": out["reasons"]})
    ok = all(c["want"] == c["got"] for c in cases)
    return {"drill": "spawn-canary-drill", "marker": "SPAWN-CANARY-DRILL-DONE",
            "binary": "PASS" if ok else "FAIL", "cases": cases,
            "note": "fixture 演练不算真行；真行待 agents>0 供给恢复后采集判读"}

def main():
    p = argparse.ArgumentParser()
    p.add_argument("--evidence"); p.add_argument("--selftest", action="store_true")
    args = p.parse_args()
    ev = drill()
    for c in ev["cases"]:
        print(f"{'PASS' if c['want']==c['got'] else 'FAIL'} {c['case']} want={c['want']} got={c['got']}")
    if args.evidence:
        with open(args.evidence, "w") as f:
            json.dump(ev, f, ensure_ascii=False, indent=1)
    print(json.dumps({"binary": ev["binary"]}, ensure_ascii=False))
    return 0 if ev["binary"] == "PASS" else 1

if __name__ == "__main__":
    sys.exit(main())
