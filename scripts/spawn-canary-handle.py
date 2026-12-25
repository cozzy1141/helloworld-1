#!/usr/bin/env python3
"""§1.1 agents>0 后 canary 句柄预备件：一键采集句柄包
(external 列表 / 双快照转录字节 / streak / verdict)。
供给未恢复 (agents=0 或无样本分母) verdict=UNKNOWN 不填 0，不冒充真行。
用法: spawn-canary-handle.py --db bridge.db [--interval 30] [--agents N --frames N]
      spawn-canary-handle.py --selftest
exit: PASS=0 FAIL=1 UNKNOWN=3
合并≠部署≠启用；术语 session。
"""
import argparse, json, os, sqlite3, sys, tempfile, time

def snapshot(db_path):
    snap = {"at_ms": int(time.time()*1000), "externals": [], "transcript_bytes": {},
            "canary": None, "guard": None, "reasons": []}
    try:
        con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
        con.row_factory = sqlite3.Row
    except Exception as e:
        snap["reasons"].append(f"db open failed: {e}"); return snap
    tables = {r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    if "lanes" in tables:
        cols = {r[1] for r in con.execute("PRAGMA table_info(lanes)")}
        ext_col = "external_id" if "external_id" in cols else None
        tr_col = "transcript_path" if "transcript_path" in cols else None
        if ext_col:
            for r in con.execute(f"SELECT {ext_col} e{','+tr_col+' t' if tr_col else ''} FROM lanes WHERE {ext_col} IS NOT NULL AND {ext_col}!=''"):
                snap["externals"].append(r["e"])
                if tr_col and r["t"]:
                    try: snap["transcript_bytes"][r["e"]] = os.path.getsize(r["t"])
                    except Exception: snap["transcript_bytes"][r["e"]] = None
        else:
            snap["reasons"].append("lanes.external_id missing")
    else:
        snap["reasons"].append("missing table: lanes")
    if "metrics_samples" in tables:
        for src, key in (("spawn-canary", "canary"), ("spawn-guard", "guard")):
            row = con.execute("SELECT MAX(observed_at) FROM metrics_samples WHERE source=?", (src,)).fetchone()
            at = row[0] if row else None
            if at is not None:
                dims = {r["metric"]: r["value"] for r in con.execute(
                    "SELECT metric,value FROM metrics_samples WHERE source=? AND observed_at=?", (src, at))}
                snap[key] = {"observed_at_ms": at, "dims": dims}
    con.close()
    return snap

def judge(a, b, agents, frames):
    out = {"verdict": "UNKNOWN", "reasons": [], "agents": agents, "frames": frames,
           "external_count": len(b["externals"]), "growing": [], "streak": None,
           "snapshot_a": a, "snapshot_b": b}
    if agents is None or frames is None:
        out["reasons"].append("agents/frames unknown: supply not proven"); return out
    if agents == 0 or frames == 0:
        out["reasons"].append("agents/frames=0: no denominator, UNKNOWN not 0%"); return out
    if not b["externals"]:
        out["verdict"] = "FAIL"; out["reasons"].append("agents>0 but no external"); return out
    for e in b["externals"]:
        ba, bb = a["transcript_bytes"].get(e), b["transcript_bytes"].get(e)
        if ba is not None and bb is not None and bb > ba:
            out["growing"].append(e)
    canary = b.get("canary") or {}
    dims = canary.get("dims") or {}
    streak = dims.get("spawn_canary.consecutive_zero_cancelled")
    out["streak"] = streak
    if not out["growing"]:
        out["reasons"].append("no transcript byte growth in dual snapshot"); return out
    if streak is None:
        out["reasons"].append("streak unknown"); return out
    if streak >= 20:
        out["verdict"] = "PASS"
    else:
        out["reasons"].append(f"streak {streak} < 20, counting")
    return out

def collect(db, interval, agents, frames):
    a = snapshot(db)
    if interval > 0: time.sleep(interval)
    b = snapshot(db)
    return judge(a, b, agents, frames)

def _fixture(tmp, streak, grow):
    db = os.path.join(tmp, "bridge.db"); tr = os.path.join(tmp, "t.jsonl")
    open(tr, "w").write('{"k":"agent_message_chunk"}\n' * (10 if grow else 1))
    con = sqlite3.connect(db)
    con.execute("CREATE TABLE lanes (external_id TEXT, transcript_path TEXT)")
    con.execute("INSERT INTO lanes VALUES ('ext-1', ?)", (tr,))
    con.execute("CREATE TABLE metrics_samples (source TEXT, subject TEXT, metric TEXT, value REAL, observed_at INTEGER, labels_json TEXT)")
    now = int(time.time()*1000)
    con.execute("INSERT INTO metrics_samples VALUES ('spawn-canary','fleet','spawn_canary.known',1,?,'{}')", (now,))
    con.execute("INSERT INTO metrics_samples VALUES ('spawn-canary','fleet','spawn_canary.consecutive_zero_cancelled',?,?, '{}')", (streak, now))
    con.commit(); con.close()
    return db, tr

def selftest():
    cases = []
    with tempfile.TemporaryDirectory() as tmp:
        db, tr = _fixture(tmp, 20, False)
        a = snapshot(db)
        with open(tr, "a") as f: f.write('{"k":"tool_call"}\n' * 5)
        b = snapshot(db)
        cases.append(("pass", judge(a, b, 1, 10)["verdict"] == "PASS"))
        cases.append(("unknown-agents0", judge(a, b, 0, 0)["verdict"] == "UNKNOWN"))
        cases.append(("unknown-nogrowth", judge(b, b, 1, 10)["verdict"] == "UNKNOWN"))
        cases.append(("unknown-streak<20", judge(a, b, 1, 10)["streak"] == 20))
    with tempfile.TemporaryDirectory() as tmp:
        db, tr = _fixture(tmp, 3, True)
        con = sqlite3.connect(db); con.execute("DELETE FROM lanes"); con.commit(); con.close()
        s = snapshot(db)
        cases.append(("fail-noexternal", judge(s, s, 1, 10)["verdict"] == "FAIL"))
    ok = all(v for _, v in cases)
    for name, v in cases: print(f"{'PASS' if v else 'FAIL'} {name}")
    return 0 if ok else 1

def main():
    p = argparse.ArgumentParser()
    p.add_argument("--db"); p.add_argument("--interval", type=float, default=30)
    p.add_argument("--agents", type=int); p.add_argument("--frames", type=int)
    p.add_argument("--selftest", action="store_true")
    args = p.parse_args()
    if args.selftest: return selftest()
    if not args.db:
        print(json.dumps({"verdict": "UNKNOWN", "reasons": ["--db required"]})); return 3
    out = collect(args.db, args.interval, args.agents, args.frames)
    print(json.dumps(out, ensure_ascii=False))
    return {"PASS": 0, "FAIL": 1}.get(out["verdict"], 3)

if __name__ == "__main__":
    sys.exit(main())
