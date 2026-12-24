#!/usr/bin/env python3
"""spawn 20 连测探针：读 bridge.db metrics_samples source=spawn-canary 最新行集
+ lanes 终局独立重算，输出连续零 cancelled 计数/external 率/prompt-only 率
与判定 PASS|FAIL|UNKNOWN。缺数据 UNKNOWN 不填 0。
用法: spawn-20-canary-probe.py --db bridge.db [--n 20] [--max-age-ms 1800000]
      spawn-20-canary-probe.py --selftest   # fixture sqlite 自测
"""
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

def make_fixture(path, mode):
    con = sqlite3.connect(path)
    con.execute("CREATE TABLE metrics_samples (sample_id INTEGER PRIMARY KEY, observed_at INTEGER, source TEXT, subject TEXT, metric TEXT, value REAL, unit TEXT, labels_json TEXT)")
    con.execute("CREATE TABLE lanes (lane_id TEXT, state TEXT, external_id TEXT, transcript_path TEXT, heartbeat_bytes INTEGER, failure_class TEXT, last_error TEXT, evidence_json TEXT, created_at INTEGER, queued_at INTEGER, dispatched_at INTEGER, finished_at INTEGER, settled_at INTEGER, updated_at INTEGER)")
    now = int(time.time()*1000)
    if mode != "unknown":
        streak = 20 if mode == "pass" else 3
        dims = {"known":1,"window_sessions":20,"external_count":20,"external_rate":1.0,
                "prompt_only_count":0,"prompt_only_checked_count":0,"prompt_only_unknown_count":20,
                "spawn_cancelled_count":0 if mode=="pass" else 1,
                "consecutive_zero_cancelled":streak,"pending_excluded_count":0,
                "mature_count":20,"window_short":0,"partial":0}
        for k, v in dims.items():
            con.execute("INSERT INTO metrics_samples VALUES (NULL,?,?,?,?,?,?,?)",
                        (now, "spawn-canary", "fleet", f"spawn_canary.{k}", v, "", '{"window_n":20}'))
        for i in range(20):
            state, fc = ("settled", "")
            if mode == "fail" and i == 19:  # 最新一条 spawn-cancelled
                state, fc = ("abandoned", "spawn_no_ext")
            con.execute("INSERT INTO lanes VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                        (f"lane-{i}", state, f"ext-{i}", "", 0, fc, "", "{}",
                         now+i*1000, 0, 0, now+i*1000, 0, now+i*1000))
    con.commit(); con.close()

def selftest():
    ok = True
    for mode, want in (("pass","PASS"), ("fail","FAIL"), ("unknown","UNKNOWN")):
        with tempfile.TemporaryDirectory() as d:
            db = os.path.join(d, "bridge.db"); make_fixture(db, mode)
            got = probe(db)["verdict"]
            print(f"selftest {mode}: want={want} got={got}")
            ok = ok and got == want
    print("selftest", "PASS" if ok else "FAIL")
    return 0 if ok else 1

if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--db"); ap.add_argument("--n", type=int, default=20)
    ap.add_argument("--max-age-ms", type=int, default=1800000)
    ap.add_argument("--selftest", action="store_true")
    a = ap.parse_args()
    if a.selftest: sys.exit(selftest())
    if not a.db: ap.error("--db required")
    r = probe(a.db, a.n, a.max_age_ms)
    print(json.dumps(r, ensure_ascii=False, indent=1))
    sys.exit(0 if r["verdict"] == "PASS" else 1 if r["verdict"] == "FAIL" else 2)
