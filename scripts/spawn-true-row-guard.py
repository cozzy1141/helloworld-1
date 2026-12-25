#!/usr/bin/env python3
"""§1.1 spawn 真行计数守卫（单一口径，合并 spawn-20-canary-probe +
spawn-accept-judge）：successor 票→新 external、双口径连续20零cancelled
（canary consecutive_zero_cancelled + 终局 zero_streak）、cancelled 率、
双快照 live 判读（external+字节增长+非死尾，NOEXT 窗>=180s）。
缺数据 UNKNOWN 不填 0。合并≠部署≠启用。
用法: spawn-true-row-guard.py --db bridge.db [--snapshot-a a.json --snapshot-b b.json]
      spawn-true-row-guard.py --selftest
exit: PASS=0 FAIL=1 UNKNOWN=3
"""
import argparse, gzip, json, os, sqlite3, sys, tempfile, time

import argparse, gzip, json, os, sqlite3, sys, tempfile, time

NEEDLES = ["dispatch_repo_probe_failed","repo_probe_failed","repo probe failed",
 "spawn_cancelled","spawn cancelled","spawn_no_ext","cancelled before spawn",
 "cancel before spawn","spawn 取消","spawn取消","派发 capability 仓库探测失败",
 "queue_exhausted","queue exhausted","排队耗尽","prompt-only","prompt_only","prompt only"]
TERMINAL = ("settled","merged","deployed","abandoned","completed","cancelled","failed")
AGENT_KINDS = {"agent_message_chunk","agent_thought_chunk","tool_call","tool_call_update"}

def transcript_prompt_only(path):
    """三态: True=prompt-only, False=有 agent 输出, None=UNKNOWN(不可读/超限/空)"""
    try:
        if os.path.getsize(path) > 8*1024*1024: return None
        op = gzip.open if path.endswith(".gz") else open
        seen = False
        with op(path, "rt", errors="replace") as f:
            for line in f:
                line = line.strip()
                if not line: continue
                try: obj = json.loads(line)
                except Exception: continue
                seen = True
                stack = [obj]
                while stack:
                    o = stack.pop()
                    if isinstance(o, dict):
                        for k in ("k","kind","type","sessionUpdate"):
                            if o.get(k) in AGENT_KINDS: return False
                        stack.extend(o.values())
                    elif isinstance(o, list):
                        stack.extend(o)
        return True if seen else None
    except Exception:
        return None

def probe(db_path, n=20, max_age_ms=1800000, now_ms=None):
    out = {"verdict": "UNKNOWN", "reasons": [], "canary": None, "terminal": None}
    now_ms = now_ms or int(time.time()*1000)
    try:
        con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
        con.row_factory = sqlite3.Row
    except Exception as e:
        out["reasons"].append(f"db open failed: {e}"); return out
    tables = {r[0] for r in con.execute(
        "SELECT name FROM sqlite_master WHERE type='table'")}
    for t in ("metrics_samples", "lanes"):
        if t not in tables:
            out["reasons"].append(f"missing table: {t}"); return out
    # --- canary 最新行集 pivot ---
    row = con.execute(
        "SELECT MAX(observed_at) FROM metrics_samples WHERE source='spawn-canary' AND subject='fleet'"
    ).fetchone()
    at = row[0] if row else None
    if at is None:
        out["reasons"].append("no spawn-canary row yet")
    else:
        dims = {r["metric"]: r["value"] for r in con.execute(
            "SELECT metric,value FROM metrics_samples WHERE source='spawn-canary' AND subject='fleet' AND observed_at=?", (at,))}
        labels = con.execute(
            "SELECT labels_json FROM metrics_samples WHERE source='spawn-canary' AND subject='fleet' AND observed_at=? LIMIT 1", (at,)).fetchone()
        canary = {"observed_at_ms": at, "dims": dims,
                  "labels": json.loads(labels[0]) if labels else {}}
        out["canary"] = canary
        if dims.get("spawn_canary.known") != 1:
            out["reasons"].append("canary known!=1: " + str(canary["labels"].get("reason", "unknown")))
        elif now_ms - at > max_age_ms:
            out["reasons"].append(f"canary stale: age_ms={now_ms-at} > {max_age_ms}")
        else:
            need = ["window_sessions","external_count","external_rate","prompt_only_count",
                    "prompt_only_checked_count","prompt_only_unknown_count",
                    "spawn_cancelled_count","consecutive_zero_cancelled",
                    "pending_excluded_count","mature_count","window_short","partial"]
            missing = [k for k in need if f"spawn_canary.{k}" not in dims]
            if missing:
                out["reasons"].append("canary dims missing: " + ",".join(missing))
            elif dims["spawn_canary.mature_count"] + dims["spawn_canary.pending_excluded_count"] != dims["spawn_canary.window_sessions"]:
                out["reasons"].append("canary reconcile mismatch mature+pending!=window")
            elif dims["spawn_canary.partial"] == 1:
                out["reasons"].append("canary partial=1")
    # --- lanes 终局重算 ---
    rows = con.execute(
        f"""SELECT lane_id,state,external_id,transcript_path,heartbeat_bytes,failure_class,last_error,evidence_json,
            CASE WHEN finished_at>0 THEN finished_at WHEN settled_at>0 THEN settled_at ELSE updated_at END AS terminal_ms
            FROM lanes WHERE lower(state) IN ({','.join('?'*len(TERMINAL))}) AND terminal_ms>0
            ORDER BY terminal_ms DESC, lane_id DESC LIMIT ?""",
        (*TERMINAL, n)).fetchall()
    if not rows:
        out["reasons"].append("no terminal sessions")
        return out
    flags, checked, prompt_only = [], 0, 0
    for r in rows:
        ev = " ".join([r["failure_class"] or "", r["last_error"] or ""])
        try:
            ej = json.loads(r["evidence_json"] or "{}")
            ev += " " + " ".join(str(ej.get(k, "")) for k in
                    ("task_error_code","task_error","blocked_summary","settle_reason"))
        except Exception:
            ev += " " + (r["evidence_json"] or "")
        evidence = any(nd in ev.lower() for nd in NEEDLES)
        abandoned = (r["state"] or "").lower() in ("abandoned","cancelled","failed")
        if r["failure_class"] == "spawn_no_ext":
            cancelled = 1
        elif abandoned and evidence and not (r["external_id"] or "").strip() \
                and not (r["transcript_path"] or "") and not r["heartbeat_bytes"]:
            cancelled = 1
        elif abandoned and evidence and (r["transcript_path"] or ""):
            po = transcript_prompt_only(r["transcript_path"])
            if po is None:
                cancelled = None
            else:
                checked += 1; prompt_only += 1 if po else 0
                cancelled = 1 if po else 0
        else:
            cancelled = 0
        flags.append(cancelled)
    streak = 0
    for f in flags:
        if f == 0: streak += 1
        else: break
    ext = sum(1 for r in rows if (r["external_id"] or "").strip())
    term = {"n": len(rows), "zero_streak": streak,
            "external_count": ext, "external_rate": ext/len(rows),
            "cancelled_known": sum(1 for f in flags if f == 1),
            "cancelled_unknown": sum(1 for f in flags if f is None),
            "prompt_only_checked": checked, "prompt_only_count": prompt_only,
            "prompt_only_rate": (prompt_only/checked if checked else None),
            "window_short": len(rows) < n}
    out["terminal"] = term
    # --- 判定 ---
    canary_ok = out["canary"] and not out["reasons"]
    canary_streak = (out["canary"]["dims"].get("spawn_canary.consecutive_zero_cancelled")
                     if out["canary"] else None)
    if flags and flags[0] == 1:
        out["verdict"] = "FAIL"; out["reasons"].append("latest terminal session spawn-cancelled")
    elif term["window_short"]:
        out["reasons"].append(f"terminal window short: {len(rows)}<{n}")
    elif streak < n and flags[streak] == 1:
        out["verdict"] = "FAIL"; out["reasons"].append(f"zero_streak={streak}<{n}, cancelled in window")
    elif streak < n:
        out["reasons"].append("unknown in streak segment")
    elif canary_ok and canary_streak is not None and canary_streak >= n \
            and out["canary"]["dims"].get("spawn_canary.window_short") == 0:
        out["verdict"] = "PASS"
    elif canary_ok and canary_streak is not None and canary_streak < n:
        out["verdict"] = "FAIL"; out["reasons"].append(f"canary consecutive_zero_cancelled={canary_streak}<{n}")
    return out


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


def successor_rows(db_path):
    """successor 票→新 external 真行：lane_queue 票已派发且对应 session
    有 external_id 计真行；仅 queued=pending UNKNOWN；无票/无表 UNKNOWN。"""
    out = {"verdict": "UNKNOWN", "tickets": None, "queued": None,
           "with_external": None, "reasons": []}
    try:
        con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    except Exception as e:
        out["reasons"].append(f"db open failed: {e}"); return out
    tables = {r[0] for r in con.execute(
        "SELECT name FROM sqlite_master WHERE type='table'")}
    if "lane_queue" not in tables or "lanes" not in tables:
        out["reasons"].append("missing lane_queue/lanes table"); return out
    cols = {r[1] for r in con.execute("PRAGMA table_info(lane_queue)")}
    if not {"lane_id", "state"} <= cols:
        out["reasons"].append("lane_queue schema unknown"); return out
    total, queued, with_ext = con.execute(
        """SELECT COUNT(*),
                  SUM(CASE WHEN state='queued' THEN 1 ELSE 0 END),
                  SUM(CASE WHEN state<>'queued' AND EXISTS (
                      SELECT 1 FROM lanes l WHERE l.lane_id=lane_queue.lane_id
                      AND l.external_id IS NOT NULL AND l.external_id<>'')
                      THEN 1 ELSE 0 END)
           FROM lane_queue""").fetchone()
    out.update(tickets=total, queued=queued or 0, with_external=with_ext or 0)
    if total == 0:
        out["reasons"].append("no successor tickets yet")
    elif with_ext:
        out["verdict"] = "PASS"
        out["reasons"].append(f"successor ticket->external rows={with_ext}")
    else:
        out["reasons"].append(f"successor tickets pending queued={queued or 0}")
    return out

def guard(db_path, snap_a=None, snap_b=None, n=20):
    canary = probe(db_path, n)
    succ = successor_rows(db_path)
    live = judge(snap_a, snap_b) if (snap_a or snap_b) else None
    term = canary.get("terminal") or {}
    known = (term.get("cancelled_known") or 0) + max(
        0, (term.get("n") or 0) - (term.get("cancelled_known") or 0)
        - (term.get("cancelled_unknown") or 0))
    cancelled_rate = (term["cancelled_known"] / known
                      if known and term.get("cancelled_known") is not None else None)
    sections = {"canary20": canary, "successor": succ, "live": live,
                "cancelled_rate": cancelled_rate}
    verdicts = [canary["verdict"], succ["verdict"]] + ([live["verdict"]] if live else [])
    if "FAIL" in verdicts:
        verdict = "FAIL"
    elif all(v == "PASS" for v in verdicts):
        verdict = "PASS"
    else:
        verdict = "UNKNOWN"
    return {"verdict": verdict, "sections": sections}

def _fixture(path, mode):
    con = sqlite3.connect(path)
    con.execute("CREATE TABLE metrics_samples (sample_id INTEGER PRIMARY KEY, observed_at INTEGER, source TEXT, subject TEXT, metric TEXT, value REAL, unit TEXT, labels_json TEXT)")
    con.execute("CREATE TABLE lanes (lane_id TEXT, state TEXT, external_id TEXT, transcript_path TEXT, heartbeat_bytes INTEGER, failure_class TEXT, last_error TEXT, evidence_json TEXT, created_at INTEGER, queued_at INTEGER, dispatched_at INTEGER, finished_at INTEGER, settled_at INTEGER, updated_at INTEGER)")
    con.execute("CREATE TABLE lane_queue (lane_id TEXT, state TEXT, dispatch_id TEXT, prompt_ref TEXT)")
    now = int(time.time()*1000)
    if mode == "unknown":
        con.commit(); con.close(); return
    streak = 20 if mode == "pass" else 0
    dims = {"known":1,"window_sessions":20,"external_count":20,"external_rate":1.0,
            "prompt_only_count":0,"prompt_only_checked_count":0,"prompt_only_unknown_count":20,
            "spawn_cancelled_count":0 if mode=="pass" else 1,
            "consecutive_zero_cancelled":streak,"pending_excluded_count":0,
            "mature_count":20,"window_short":0,"partial":0}
    for k, v in dims.items():
        con.execute("INSERT INTO metrics_samples VALUES (NULL,?,?,?,?,?,?,?)",
                    (now, "spawn-canary", "fleet", f"spawn_canary.{k}", v, "", '{"window_n":20}'))
    for i in range(20):
        state, fc = "settled", ""
        if mode == "fail" and i == 19:
            state, fc = "abandoned", "spawn_no_ext"
        con.execute("INSERT INTO lanes VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (f"lane-{i}", state, f"ext-{i}", "", 0, fc, "", "{}",
                     now+i*1000, 0, 0, now+i*1000, 0, now+i*1000))
    if mode == "pass":
        con.execute("INSERT INTO lane_queue VALUES ('lane-0','dispatched','succ-1','taskbooks/x.txt')")
    con.commit(); con.close()

def selftest():
    now = int(time.time()*1000)
    a = {"observed_at_ms": now, "sessions": [{"id": "s1", "external_id": "e1",
         "transcript_bytes": 100, "tail_kind": "tool_call", "created_at_ms": now-600000}]}
    b = {"observed_at_ms": now+60000, "sessions": [{"id": "s1", "external_id": "e1",
         "transcript_bytes": 250, "tail_kind": "agent_message_chunk",
         "created_at_ms": now-600000}]}
    ok = True
    for mode, want in (("pass", "PASS"), ("fail", "FAIL"), ("unknown", "UNKNOWN")):
        with tempfile.TemporaryDirectory() as d:
            db = os.path.join(d, "bridge.db"); _fixture(db, mode)
            r = guard(db, a, b)
            print(f"selftest {mode}: want={want} got={r['verdict']} "
                  f"cancelled_rate={r['sections']['cancelled_rate']}")
            ok = ok and r["verdict"] == want
            if mode == "pass":
                ok = ok and r["sections"]["cancelled_rate"] == 0.0
            if mode == "unknown":
                ok = ok and r["sections"]["cancelled_rate"] is None
    print("selftest", "PASS" if ok else "FAIL")
    return 0 if ok else 1

if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--db"); ap.add_argument("--n", type=int, default=20)
    ap.add_argument("--snapshot-a"); ap.add_argument("--snapshot-b")
    ap.add_argument("--selftest", action="store_true")
    args = ap.parse_args()
    if args.selftest: sys.exit(selftest())
    if not args.db: ap.error("--db required")
    sa = json.load(open(args.snapshot_a)) if args.snapshot_a else None
    sb = json.load(open(args.snapshot_b)) if args.snapshot_b else None
    r = guard(args.db, sa, sb, args.n)
    print(json.dumps(r, ensure_ascii=False, indent=1))
    sys.exit({"PASS": 0, "FAIL": 1, "UNKNOWN": 3}[r["verdict"]])
