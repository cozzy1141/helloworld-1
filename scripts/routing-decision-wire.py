#!/usr/bin/env python3
"""routing decision 最小接线件：writer 核 / reader 采集 / 对账。

writer: 核 sched.json routing.dynamic_pools + 二进制含 DYN 字符串。
reader: 解析日志 DYN-APPLIED/DYN-ROUTE 行，计数+最近样本。
reconcile: single_pool_only（决策池成员 ⊆ dynamic_pools）+ replay rc + 双窗。
UNKNOWN 不填 0：无行=FAIL NOT_WRITTEN，无输入=UNKNOWN。
exit: PASS 0 / FAIL 1 / 输入错误 2 / UNKNOWN 3。术语 session。
"""
import argparse, json, re, sys

APPLIED = re.compile(r"DYN-APPLIED\b.*pools=\[([^\]]*)\]")
ROUTE = re.compile(r"DYN-ROUTE\b(.*)")


def parse_pools(s):
    return [p.strip().strip('"\'') for p in s.split(",") if p.strip()]


def writer(sched_path, binary_path=None):
    try:
        cfg = json.load(open(sched_path))
    except Exception as e:
        return {"verdict": "UNKNOWN", "reason": f"sched unreadable: {e}"}, 3
    pools = (cfg.get("routing") or {}).get("dynamic_pools")
    if not pools:
        return {"verdict": "FAIL", "reason": "dynamic_pools missing/empty",
                "sched_dynamic_pools": pools}, 1
    out = {"sched_dynamic_pools": pools}
    if binary_path:
        try:
            blob = open(binary_path, "rb").read()
        except Exception as e:
            out.update(verdict="UNKNOWN", reason=f"binary unreadable: {e}")
            return out, 3
        missing = [s for s in (b"dynamic_pools", b"DYN-APPLIED", b"DYN-ROUTE")
                   if s not in blob]
        out["binary_missing"] = [m.decode() for m in missing]
        if missing:
            out.update(verdict="FAIL", reason="writer strings absent in binary")
            return out, 1
    out["verdict"] = "PASS"
    return out, 0


def reader(log_path):
    try:
        lines = open(log_path, errors="replace").read().splitlines()
    except Exception as e:
        return {"verdict": "UNKNOWN", "reason": f"log unreadable: {e}"}, 3
    applied = [l for l in lines if APPLIED.search(l)]
    route = [l for l in lines if ROUTE.search(l)]
    out = {"dyn_applied_count": len(applied), "route_decision_count": len(route),
           "latest_applied": applied[-1] if applied else None,
           "latest_route": route[-1] if route else None}
    if not applied or not route:
        out.update(verdict="FAIL", reason="NOT_WRITTEN: DYN row missing")
        return out, 1
    out["verdict"] = "PASS"
    return out, 0


def reconcile(log_path, pools, replay_rc=None, windows=1):
    r, _ = reader(log_path)
    if r["verdict"] == "UNKNOWN":
        return r, 3
    lines = open(log_path, errors="replace").read().splitlines()
    seen = set()
    for l in lines:
        m = APPLIED.search(l)
        if m:
            seen.update(parse_pools(m.group(1)))
        m = ROUTE.search(l)
        if m:
            pm = re.search(r"pools=\[([^\]]*)\]", m.group(1))
            if pm:
                seen.update(parse_pools(pm.group(1)))
    overflow = sorted(seen - set(pools))
    out = {"pools_seen": sorted(seen), "dynamic_pools": pools,
           "single_pool_only": not overflow, "overflow": overflow,
           "replay_rc": replay_rc, "windows": windows,
           "dyn_applied_count": r["dyn_applied_count"],
           "route_decision_count": r["route_decision_count"]}
    if r["verdict"] == "FAIL":
        out.update(verdict="FAIL", reason="NOT_WRITTEN")
        return out, 1
    if overflow:
        out.update(verdict="FAIL", reason="pool overflow outside dynamic_pools")
        return out, 1
    if replay_rc is None:
        out.update(verdict="UNKNOWN", reason="replay rc not provided")
        return out, 3
    if replay_rc != 0:
        out.update(verdict="FAIL", reason="replay rc != 0")
        return out, 1
    if windows < 2:
        out.update(verdict="UNKNOWN", reason="single window only, need 2")
        return out, 3
    out["verdict"] = "PASS"
    return out, 0


def selftest():
    import os, tempfile
    cases = []
    def check(name, got, want):
        cases.append((name, got == want, got, want))
    with tempfile.TemporaryDirectory() as d:
        sched = os.path.join(d, "sched.json")
        json.dump({"routing": {"dynamic_pools": ["colab"]}}, open(sched, "w"))
        check("writer-ok", writer(sched)[1], 0)
        json.dump({"routing": {}}, open(sched, "w"))
        check("writer-missing", writer(sched)[1], 1)
        check("writer-unreadable", writer(os.path.join(d, "nope"))[1], 3)
        log = os.path.join(d, "bridge.log")
        open(log, "w").write("noise\n")
        check("reader-not-written", reader(log)[1], 1)
        open(log, "w").write(
            "DYN-APPLIED pools=[colab]\n"
            "DYN-ROUTE pools=[colab] session=s1 score=0.9\n")
        check("reader-ok", reader(log)[1], 0)
        check("reconcile-pass", reconcile(log, ["colab"], 0, 2)[1], 0)
        check("reconcile-1window", reconcile(log, ["colab"], 0, 1)[1], 3)
        check("reconcile-no-replay", reconcile(log, ["colab"], None, 2)[1], 3)
        check("reconcile-replay-fail", reconcile(log, ["colab"], 1, 2)[1], 1)
        open(log, "a").write("DYN-ROUTE pools=[kaggle] session=s2\n")
        check("reconcile-overflow", reconcile(log, ["colab"], 0, 2)[1], 1)
    bad = [c for c in cases if not c[1]]
    for name, ok, got, want in cases:
        print(f"{'PASS' if ok else 'FAIL'} {name} rc={got} want={want}")
    print(f"selftest {len(cases)-len(bad)}/{len(cases)} PASS")
    return 0 if not bad else 1


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--selftest", action="store_true")
    sub = ap.add_subparsers(dest="cmd")
    w = sub.add_parser("writer"); w.add_argument("--sched", required=True)
    w.add_argument("--binary")
    r = sub.add_parser("reader"); r.add_argument("--log", required=True)
    c = sub.add_parser("reconcile"); c.add_argument("--log", required=True)
    c.add_argument("--pools", default="colab"); c.add_argument("--replay-rc", type=int)
    c.add_argument("--windows", type=int, default=1)
    a = ap.parse_args()
    if a.selftest:
        return selftest()
    if a.cmd == "writer":
        out, rc = writer(a.sched, a.binary)
    elif a.cmd == "reader":
        out, rc = reader(a.log)
    elif a.cmd == "reconcile":
        out, rc = reconcile(a.log, parse_pools(a.pools), a.replay_rc, a.windows)
    else:
        ap.print_help(); return 2
    print(json.dumps(out, ensure_ascii=False))
    return rc


if __name__ == "__main__":
    sys.exit(main())
