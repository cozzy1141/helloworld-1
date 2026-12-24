#!/usr/bin/env python3
"""channel-health 启用真行验收（L2+L3）：decision log 真行 + DB tick 真行。

判据（缺失≠0，UNKNOWN≠PASS）：
- L3 decision log: 存在新鲜 summary 行（checked>=1），deny/shadow_would_deny
  行若有须含 channel/classification/reason；文件缺失=UNKNOWN，过期/坏行=FAIL。
- L2 DB: channel_probe_ticks 最新 finished_at_ms 新鲜且 results 行数>=1；
  表/行缺失=UNKNOWN，过期=FAIL。
退出码 PASS=0 FAIL=1 UNKNOWN=3。只读，不写任何状态。
"""
import argparse, json, sqlite3, sys, time
from pathlib import Path

def check_log(path, max_age_ms, now_ms, expect_mode=""):
    p = Path(path)
    if not p.exists():
        return "UNKNOWN", f"decision log 不存在: {path}（未启用或路径错）"
    summaries, denies, bad = [], 0, 0
    for line in p.read_text(errors="replace").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            r = json.loads(line)
        except json.JSONDecodeError:
            bad += 1; continue
        if r.get("action") == "summary":
            summaries.append(r)
        elif r.get("action") in ("deny", "shadow_would_deny"):
            denies += 1
            if not all(r.get(k) for k in ("channel", "classification", "reason")):
                bad += 1
    if bad:
        return "FAIL", f"decision log 坏行 {bad}（JSON 坏或 deny 缺字段）"
    if not summaries:
        return "UNKNOWN", "decision log 无 summary 行（router 尚未真消费）"
    last = summaries[-1]
    # router logShadowSummary 把 g.err 写进 summary.reason: config_error/
    # state_error 时 summary 照写 checked>=1, 不查 reason 就是假 PASS。
    if str(last.get("reason") or "").strip():
        return "FAIL", f"summary reason={last.get('reason')} (gate 未真消费, UNKNOWN 放行中)"
    ts = int(last.get("generated_at_ms") or 0)
    if ts <= 0:
        return "FAIL", "summary generated_at_ms 缺失/0, 新鲜度不可证"
    if ts > now_ms + 60_000:
        return "FAIL", f"summary 时间戳在未来 {ts - now_ms}ms (时钟/伪造行)"
    if now_ms - ts > max_age_ms:
        return "FAIL", f"summary 行过期 {now_ms - ts}ms > {max_age_ms}ms"
    if expect_mode:
        mode = str(last.get("mode") or "")
        cutover = int(last.get("cutover_at_ms") or 0)
        if mode != expect_mode:
            return "FAIL", f"summary mode={mode!r} != 期望 {expect_mode}"
        if expect_mode == "shadow" and cutover and cutover <= now_ms:
            return "FAIL", "shadow cutover 已过, 实际已 enforce (canary 窗口已关)"
    if int(last.get("checked") or 0) < 1:
        return "FAIL", f"summary checked={last.get('checked')}，无候选被检"
    return "PASS", f"summary checked={last.get('checked')} denied={last.get('denied')} deny_rows={denies} ts_ms={ts or 'n/a'}"

def check_db(path, max_age_ms, now_ms):
    p = Path(path)
    if not p.exists():
        return "UNKNOWN", f"DB 不存在: {path}"
    con = sqlite3.connect(f"file:{p}?mode=ro", uri=True)
    try:
        tables = {r[0] for r in con.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name IN "
            "('channel_probe_ticks','channel_probe_results')")}
        if tables != {"channel_probe_ticks", "channel_probe_results"}:
            return "UNKNOWN", f"probe 表缺失 {sorted({'channel_probe_ticks', 'channel_probe_results'} - tables)} (迁移未跑/旧镜像)"
        row = con.execute("SELECT tick_id, finished_at_ms FROM channel_probe_ticks ORDER BY finished_at_ms DESC LIMIT 1").fetchone()
        if not row:
            return "UNKNOWN", "channel_probe_ticks 无行（ticker 未跑）"
        tick_id, finished = row
        n = con.execute("SELECT COUNT(*) FROM channel_probe_results WHERE tick_id=?", (tick_id,)).fetchone()[0]
        if n < 1:
            return "FAIL", f"tick {tick_id} 无 results 行"
        if int(finished) > now_ms + 60_000:
            return "FAIL", f"最新 tick 时间戳在未来 {int(finished) - now_ms}ms"
        if now_ms - int(finished) > max_age_ms:
            return "FAIL", f"最新 tick 过期 {now_ms - int(finished)}ms > {max_age_ms}ms（ticker 停）"
        return "PASS", f"tick={tick_id} finished_at_ms={finished} results={n}"
    except sqlite3.Error as e:
        return "UNKNOWN", f"DB 读取失败 {e}"
    finally:
        con.close()

def last_summary_ts(path):
    p = Path(path)
    if not p.exists():
        return None
    ts = None
    for line in p.read_text(errors="replace").splitlines():
        try:
            r = json.loads(line)
        except (json.JSONDecodeError, ValueError):
            continue
        if r.get("action") == "summary":
            ts = int(r.get("generated_at_ms") or 0) or None
    return ts

def last_tick_finished(path):
    p = Path(path)
    if not p.exists():
        return None
    try:
        con = sqlite3.connect(f"file:{p}?mode=ro", uri=True)
        try:
            row = con.execute("SELECT finished_at_ms FROM channel_probe_ticks "
                              "ORDER BY finished_at_ms DESC LIMIT 1").fetchone()
            return int(row[0]) if row else None
        finally:
            con.close()
    except sqlite3.Error:
        return None

def verdict(results):
    states = [s for s, _ in results]
    if "FAIL" in states: return "FAIL", 1
    if "UNKNOWN" in states: return "UNKNOWN", 3
    return "PASS", 0

def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--decision-log", required=True)
    ap.add_argument("--db", required=True)
    ap.add_argument("--max-age-min", type=float, default=10.0)
    ap.add_argument("--expect-mode", choices=["", "shadow", "enforce"], default="")
    a = ap.parse_args(argv)
    now_ms = int(time.time() * 1000)
    max_age = int(a.max_age_min * 60 * 1000)
    results = [check_log(a.decision_log, max_age, now_ms, a.expect_mode), check_db(a.db, max_age, now_ms)]
    for (state, msg), label in zip(results, ["L3 decision-log", "L2 db-tick"]):
        print(f"{label}: {state} {msg}")
    v, code = verdict(results)
    print(f"OVERALL: {v}")
    return code

if __name__ == "__main__":
    sys.exit(main())
