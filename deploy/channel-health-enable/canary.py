#!/usr/bin/env python3
"""channel-health 启用 canary 双快照验收（认领单真行判据的机器执行）。

两快照间隔 >=2 ticker 周期（默认 240s），每快照 verify 三态须 PASS(0)，
且 summary ts 与 DB tick finished 均严格递增——同一批旧行读两次不算真行。
shadow 期 --expect-mode shadow（cutover 已过=已 enforce，FAIL）；
cutover 后 --expect-mode enforce。退出码 PASS=0 FAIL=1 UNKNOWN=3，只读。
"""
import argparse, sys, time
import verify

def snapshot(decision_log, db, max_age_ms, expect_mode):
    now_ms = int(time.time() * 1000)
    results = [verify.check_log(decision_log, max_age_ms, now_ms, expect_mode),
               verify.check_db(db, max_age_ms, now_ms)]
    for (state, msg), label in zip(results, ["L3 decision-log", "L2 db-tick"]):
        print(f"  {label}: {state} {msg}")
    _, code = verify.verdict(results)
    return code, verify.last_summary_ts(decision_log), verify.last_tick_finished(db)

def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--decision-log", required=True)
    ap.add_argument("--db", required=True)
    ap.add_argument("--interval-s", type=float, default=240.0,
                    help="双快照间隔秒（默认 240=2 ticker 周期）")
    ap.add_argument("--max-age-min", type=float, default=10.0)
    ap.add_argument("--expect-mode", choices=["shadow", "enforce"], default="shadow")
    a = ap.parse_args(argv)
    max_age = int(a.max_age_min * 60 * 1000)
    print(f"canary 快照1 expect-mode={a.expect_mode}")
    c1, s1, t1 = snapshot(a.decision_log, a.db, max_age, a.expect_mode)
    if c1 != 0:
        print(f"OVERALL: {'UNKNOWN' if c1 == 3 else 'FAIL'} (快照1 未 PASS, 不等第二窗)")
        return c1
    if a.interval_s > 0:
        print(f"等 {a.interval_s}s 第二窗...")
        time.sleep(a.interval_s)
    print("canary 快照2")
    c2, s2, t2 = snapshot(a.decision_log, a.db, max_age, a.expect_mode)
    if c2 != 0:
        print(f"OVERALL: {'UNKNOWN' if c2 == 3 else 'FAIL'} (快照2 未 PASS)")
        return c2
    if not (s1 and s2 and s2 > s1 and t1 and t2 and t2 > t1):
        print(f"OVERALL: FAIL 双快照未递增 summary {s1}->{s2} tick {t1}->{t2}"
              "（旧行重读，非新真行）")
        return 1
    print(f"OVERALL: PASS 双快照递增 summary {s1}->{s2} tick {t1}->{t2}")
    return 0

if __name__ == "__main__":
    sys.exit(main())
