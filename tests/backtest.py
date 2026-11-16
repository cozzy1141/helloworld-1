#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · pi-log v1 回测器

「回测」定义：把一段历史事件流（7 天、确定性生成）+ 一段真实 HTTP 请求流
**回放**到日志管道，用独立于被测代码的 oracle 复算期望值，逐项比对
采集完整性 → 脱敏 → 存储 → 查询 → 链路聚合 → 统计 → 告警 → 安全边界。

用法:
  python3 tests/backtest.py --base http://127.0.0.1:8787 --mode local
  python3 tests/backtest.py --base https://agent.stickland.top --mode online \
      --key "$LOG_QUERY_KEY" --out reports/backtest-online
"""
import argparse
import json
import math
import os
import random
import re
import subprocess
import sys
import time
from collections import Counter, defaultdict
from datetime import datetime, timezone

import requests

SENSITIVE_PATTERNS = [
    r"Bearer\s+[A-Za-z0-9._\-]{8,}", r"sk-[A-Za-z0-9_\-]{12,}",
    r"gh[pousr]_[A-Za-z0-9]{16,}", r"cfat_[A-Za-z0-9]{20,}",
]
SECRETS = [
    "Bearer sk-proj-9f3aC2dE7hK1mN5pQ8sT0vW4xY6zB",
    "sk-ant-api03-7QpLm2RtYv8KnBcXwZe4SdF6GhJk9",
    "ghp_1234567890abcdefghijklmnopqrstuv",
    "cfat_SYNTHETIC0000000000abcdefghijklmnopqrstuvwxyz",
    "hunter2-supersecret-password",
]
LEVELS = ["debug", "info", "warn", "error"]
KINDS_CLIENT = ["client", "access", "system"]


def iso(ms):
    return datetime.fromtimestamp(ms / 1000, timezone.utc).isoformat()


class Report:
    def __init__(self, meta):
        self.meta = meta
        self.checks = []
        self.sections = []

    def check(self, name, ok, detail=""):
        self.checks.append({"name": name, "ok": bool(ok), "detail": str(detail)[:400]})
        flag = "PASS" if ok else "FAIL"
        print(f"  [{flag}] {name}" + (f" — {detail}" if detail else ""))
        return ok

    def section(self, title):
        self.sections.append(title)
        print(f"\n=== {title} ===")

    def finish(self, outpath):
        passed = sum(1 for c in self.checks if c["ok"])
        failed = len(self.checks) - passed
        data = {
            "meta": self.meta, "summary": {"total": len(self.checks), "passed": passed,
                                           "failed": failed, "pass_rate": round(passed / max(1, len(self.checks)), 4)},
            "checks": self.checks,
        }
        os.makedirs(os.path.dirname(outpath) or ".", exist_ok=True)
        with open(outpath + ".json", "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
        lines = [f"# pi-log 回测报告", "", f"- 目标：`{self.meta['base']}`",
                 f"- 模式：`{self.meta['mode']}`", f"- 时间：{iso(int(time.time() * 1000))}",
                 f"- 用例：**{len(self.checks)}** 项，通过 **{passed}**，失败 **{failed}**",
                 f"- 通过率：**{data['summary']['pass_rate'] * 100:.1f}%**", "",
                 "| # | 检查项 | 结果 | 说明 |", "|---|---|---|---|"]
        for i, c in enumerate(self.checks, 1):
            d = c["detail"].replace("|", "\\|").replace("\n", " ")
            lines.append(f"| {i} | {c['name']} | {'✅' if c['ok'] else '❌'} | {d} |")
        with open(outpath + ".md", "w", encoding="utf-8") as f:
            f.write("\n".join(lines) + "\n")
        print(f"\n=== 汇总: {passed}/{len(self.checks)} 通过，{failed} 失败 ===")
        print(f"报告: {outpath}.md / {outpath}.json")
        return 0 if failed == 0 else 1


def gen_history(n, days, now_ms, seed):
    """确定性生成历史事件流；返回 (events, oracle)。"""
    rnd = random.Random(seed)
    start = now_ms - days * 86400000
    events, oracle = [], {
        "level": Counter(), "kind": Counter(), "status": Counter(),
        "dur": [], "traces": defaultdict(list), "secret_events": 0,
        "secret_literals": [], "n": 0,
    }
    # 先造若干多 span 链路，用于 trace 校验
    multi_traces = ["%016x" % rnd.getrandbits(64) for _ in range(8)]
    for tid in multi_traces:
        for j in range(rnd.randint(3, 5)):
            ev = _one_event(rnd, start, now_ms, tid, j)
            events.append(ev)
    # 其余独立事件
    while len(events) < n:
        tid = "%016x" % rnd.getrandbits(64)
        ev = _one_event(rnd, start, now_ms, tid, 0)
        events.append(ev)

    for e in events:
        # ingest 会把 kind 收敛到 client/access/system，oracle 按收敛后口径计算
        kind = e["kind"] if e.get("kind") in KINDS_CLIENT else "client"
        lvl = e["level"]
        oracle["level"][lvl] += 1
        oracle["kind"][kind] += 1
        st = e.get("status")
        if st is not None:
            oracle["status"]["5xx" if st >= 500 else "4xx" if st >= 400 else "2xx3xx"] += 1
        if isinstance(e.get("durMs"), (int, float)):
            oracle["dur"].append(int(e["durMs"]))
        oracle["traces"][e["traceId"]].append(e)
        if e.get("__has_secret"):
            oracle["secret_events"] += 1
            oracle["secret_literals"].extend(e["__literals"])
        oracle["n"] += 1
    oracle["dur"].sort()
    return events, oracle


def _one_event(rnd, start, now_ms, tid, idx):
    ts = rnd.randint(start, now_ms - 1000)
    r = rnd.random()
    if r < 0.55:
        level, kind, status = "info", "access", 200
        dur = rnd.randint(15, 480)
    elif r < 0.68:
        level, kind, status = "warn", "access", rnd.choice([400, 401, 404, 429])
        dur = rnd.randint(20, 900)
    elif r < 0.78:
        level, kind, status = "error", "access", rnd.choice([500, 502, 503])
        dur = rnd.randint(50, 1500)
    elif r < 0.86:
        level, kind, status = "info", "proxy", 200
        dur = rnd.randint(80, 1200)
    elif r < 0.91:
        level, kind, status = "warn", "client", None
        dur = rnd.randint(1, 300)
    elif r < 0.96:
        level, kind, status = "error", "client", None
        dur = None
    else:
        level, kind, status = "info", "system", 200
        dur = rnd.randint(2000, 9000)   # 慢请求，拉高 P95
    ev = {
        "tsMs": ts, "level": level, "kind": kind,
        "msg": f"backtest {kind} step{idx} status={status}",
        "traceId": tid, "spanId": "%08x" % rnd.getrandbits(32),
        "route": rnd.choice(["/", "/api/proxy", "/api/github", "/sandbox", "/assets/index.js"]),
        "status": status, "durMs": dur,
        "attrs": {"step": idx, "route_kind": kind, "attempt": rnd.randint(1, 3)},
    }
    # 25% 事件注入敏感明文，验证零泄露
    if rnd.random() < 0.25:
        lits = rnd.sample(SECRETS, rnd.randint(1, 3))
        ev["attrs"].update({
            "Authorization": lits[0],
            "api_key": lits[0],
            "password": lits[-1],
            "note": "request failed with " + lits[0],
        })
        ev["msg"] += " auth=" + lits[0]
        ev["err"] = {"name": "UpstreamError", "message": "credential rejected: " + lits[-1]}
        ev["__has_secret"] = True
        ev["__literals"] = lits
    return ev


def pct(sorted_vals, p):
    if not sorted_vals:
        return None
    return sorted_vals[min(len(sorted_vals) - 1, max(0, math.ceil(p / 100 * len(sorted_vals)) - 1))]


def oracle_alerts(o, total):
    """与 log-api.js computeAlerts 等价的独立实现。"""
    alerts = set()
    e5 = o["status"]["5xx"]
    if total >= 20 and e5 / total > 0.05:
        alerts.add("error_rate_high")
    p95 = pct(o["dur"], 95)
    if p95 is not None and p95 > 3000:
        alerts.add("slow_p95")
    if o["kind"].get("system", 0) > 0:
        alerts.add("log_pipeline_issue")
    if o["status"]["4xx"] > 20:
        alerts.add("client_error_burst")
    return alerts


def fetch_all(sess, base, key, params):
    out, offset, total = [], 0, None
    while True:
        p = dict(params)
        p.update({"limit": 200, "offset": offset})
        r = sess.get(base + "/api/logs/query", params=p, headers={"X-Log-Key": key}, timeout=30)
        if r.status_code != 200:
            return None, r.status_code, r.text[:200]
        d = r.json()
        total = d.get("total", 0)
        out.extend(d.get("events", []))
        offset += 200
        if offset >= total or not d.get("events"):
            break
    return out, 200, total


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", default="http://127.0.0.1:8787")
    ap.add_argument("--mode", choices=["local", "online"], default="local")
    ap.add_argument("--key", default="local-backtest-key-0123456789")
    ap.add_argument("--seed", type=int, default=20261115)
    ap.add_argument("--events", type=int, default=400)
    ap.add_argument("--days", type=int, default=7)
    ap.add_argument("--out", default="reports/backtest-local")
    ap.add_argument("--settle", type=float, default=1.5, help="等待 waitUntil 异步落库的秒数")
    args = ap.parse_args()

    base = args.base.rstrip("/")
    key = args.key
    sess = requests.Session()
    R = Report({"base": base, "mode": args.mode, "seed": args.seed,
                "events": args.events, "days": args.days,
                "started": iso(int(time.time() * 1000))})

    # ── 0. 环境自检 ──
    R.section("0 · 环境自检")
    r = sess.get(base + "/api/logs/health", timeout=30)
    R.check("health 200 且 D1 可用", r.status_code == 200 and r.json().get("d1") is True,
            f"status={r.status_code} rows={r.json().get('rows')}")
    R.check("health 反映查询密钥开关", r.json().get("query_key_required") is True,
            f"query_key_required={r.json().get('query_key_required')}")
    r = sess.get(base + "/api/logs/query", params={"limit": 1}, timeout=30)
    R.check("查询接口无 key 时拒绝", r.status_code == 401, f"status={r.status_code}")

    # 本地模式清空本地 D1，保证 oracle 计算不受残留数据影响（生产模式绝不清理）
    if args.mode == "local":
        try:
            subprocess.run(["./node_modules/.bin/wrangler", "d1", "execute", "one-agent-logs",
                            "--local", "--command", "DELETE FROM logs", "-y"],
                           cwd="/workspace", capture_output=True, timeout=90, check=True)
            R.check("本地 D1 清空（仅 local 模式）", True)
        except Exception as e:
            R.check("本地 D1 清空（仅 local 模式）", False, str(e)[:150])

    # ── A. 历史事件流回放 ──
    now_ms = int(time.time() * 1000)
    if args.mode == "local":
        events, oracle = gen_history(args.events, args.days, now_ms, args.seed)
        t_from = now_ms - args.days * 86400000 - 60000
        t_to = now_ms + 60000
        R.section(f"A · 历史事件流回放（{len(events)} 条 / {args.days} 天）")
        ok_batches, written_total = 0, 0
        for i in range(0, len(events), 50):
            batch = [{k: v for k, v in e.items() if not k.startswith("__")} for e in events[i:i + 50]]
            rr = sess.post(base + "/api/logs/ingest",
                           json={"events": batch, "ingestSrc": "backtest"},
                           headers={"Origin": base}, timeout=30)
            if rr.status_code == 200 and rr.json().get("ok"):
                ok_batches += 1
                written_total += rr.json().get("written", 0)
        R.check("回放批次全部被接受", ok_batches == math.ceil(len(events) / 50),
                f"batches={ok_batches} written={written_total}")

        got, code, total = fetch_all(sess, base, key, {"from": t_from, "to": t_to, "src": "backtest"})
        R.check("查询接口可分页取回全部历史事件", got is not None and len(got) == len(events),
                f"count={len(got) if got else code} expected={len(events)} total={total}")
        if got is None:
            print("!! 无法取回数据，后续 oracle 校验跳过")
            return R.finish(args.out)
        R.check("事件不重不丢（trace+span 唯一）",
                len({(e["trace_id"], e["span_id"]) for e in got}) == len(events),
                f"unique={len({(e['trace_id'], e['span_id']) for e in got})}")
        R.check("全部事件 ingest_src 正确", all(e["ingest_src"] == "backtest" for e in got))

        # 脱敏：扫描所有返回文本，敏感明文一个都不能出现
        blob = json.dumps(got, ensure_ascii=False)
        leaked = [s for s in oracle["secret_literals"] if s in blob]
        leaked += [p for p in SENSITIVE_PATTERNS if re.search(p, blob)]
        R.check("零敏感明文泄露（含 attrs/msg/err）", not leaked,
                f"注入 {oracle['secret_events']} 条含密事件，泄露 {len(leaked)} 处；样本={leaked[:3]}")
        R.check("脱敏占位符确实生效", "***" in blob, f"redaction markers={blob.count('***')}")

        # 字段归一化
        R.check("level 全在白名单", all(e["level"] in LEVELS for e in got))
        R.check("kind 收敛到客户端白名单", all(e["kind"] in KINDS_CLIENT for e in got),
                f"kinds={dict(Counter(e['kind'] for e in got))}")
        R.check("ts_ms 落在回放窗口内", all(t_from - 86400000 <= e["ts_ms"] <= t_to for e in got))

        # 分布 oracle
        got_level = Counter(e["level"] for e in got)
        R.check("level 分布与 oracle 一致", dict(got_level) == dict(oracle["level"]),
                f"got={dict(got_level)} oracle={dict(oracle['level'])}")
        got_kind = Counter(e["kind"] for e in got)
        R.check("kind 分布与 oracle 一致", dict(got_kind) == dict(oracle["kind"]),
                f"got={dict(got_kind)} oracle={dict(oracle['kind'])}")

        # 统计与告警 oracle
        st = sess.get(base + "/api/logs/stats", params={"window": f"{args.days}d"},
                      headers={"X-Log-Key": key}, timeout=30)
        R.check("stats 200", st.status_code == 200)
        if st.status_code == 200:
            s = st.json()
            R.check("stats.total 与回放量一致", s["total"] == len(events),
                    f"stats={s['total']} oracle={len(events)}")
            R.check("stats.by_level 与 oracle 一致",
                    {k: v for k, v in s["by_level"].items() if v} == dict(oracle["level"]),
                    f"stats={s['by_level']} oracle={dict(oracle['level'])}")
            R.check("stats P50/P95/P99 与 oracle 一致",
                    (s["p50_ms"], s["p95_ms"], s["p99_ms"]) ==
                    (pct(oracle["dur"], 50), pct(oracle["dur"], 95), pct(oracle["dur"], 99)),
                    f"stats=({s['p50_ms']},{s['p95_ms']},{s['p99_ms']}) oracle=({pct(oracle['dur'],50)},{pct(oracle['dur'],95)},{pct(oracle['dur'],99)})")
            R.check("stats 5xx/4xx 与 oracle 一致",
                    (s["status_5xx"], s["status_4xx"]) == (oracle["status"]["5xx"], oracle["status"]["4xx"]),
                    f"stats=({s['status_5xx']},{s['status_4xx']}) oracle=({oracle['status']['5xx']},{oracle['status']['4xx']})")
            got_alerts = {a["rule"] for a in s["alerts"]}
            exp_alerts = oracle_alerts(oracle, len(events))
            R.check("告警规则触发集合与 oracle 一致", got_alerts == exp_alerts,
                    f"got={sorted(got_alerts)} oracle={sorted(exp_alerts)}")

        # 过滤查询
        for lvl in ["error", "warn"]:
            g, _, _ = fetch_all(sess, base, key, {"from": t_from, "to": t_to, "src": "backtest", "level": lvl})
            R.check(f"level={lvl} 过滤与 oracle 一致", len(g) == oracle["level"][lvl],
                    f"got={len(g)} oracle={oracle['level'][lvl]}")
        q, _, _ = fetch_all(sess, base, key, {"from": t_from, "to": t_to, "src": "backtest", "q": "backtest access"})
        exp_q = sum(1 for e in events if "backtest access" in e["msg"])
        R.check("全文 q 过滤与 oracle 一致", len(q) == exp_q, f"got={len(q)} oracle={exp_q}")

        # trace 链路
        multi = [t for t, evs in oracle["traces"].items() if len(evs) >= 3][:5]
        trace_ok = 0
        for tid in multi:
            tr = sess.get(base + "/api/logs/trace", params={"traceId": tid},
                          headers={"X-Log-Key": key}, timeout=30)
            if tr.status_code == 200:
                d = tr.json()
                if d["count"] == len(oracle["traces"][tid]):
                    trace_ok += 1
        R.check("多 span 链路可完整聚合", trace_ok == len(multi) and len(multi) >= 3,
                f"verified={trace_ok}/{len(multi)} traces")
    else:
        R.section("A · 历史事件流回放（online 模式跳过批量注入，避免污染生产库）")
        R.check("online 模式仅做冒烟回放", True, "见 B/C 段")

    # ── B. 真实 HTTP 请求流回放：回归 + 埋点 + traceId ──
    R.section("B · 真实请求流回放（业务回归与采集埋点）")
    tid = "%016x" % random.Random(args.seed).getrandbits(64)
    hdr = {"X-Trace-Id": tid}
    cases = [
        ("GET", "/", {}, 200, "首页"),
        ("GET", "/assets/index-f1ffd22c6f.js", {}, 200, "主 JS"),
        ("GET", "/assets/index-7282b95bd7.css", {}, 200, "主 CSS"),
        ("GET", "/assets/pi-logger-c5fd8d090d.js", {}, 200, "日志 SDK"),
        ("GET", "/assets/pi-tiktoken.js", {}, 200, "tiktoken"),
        ("GET", "/favicon.1e6bda1f.ico", {}, 200, "favicon"),
        ("GET", "/robots.txt", {}, 200, "robots"),
        ("GET", "/sandbox", {}, 200, "Pyodide 沙箱"),
        ("GET", "/preview", {}, 200, "预览页"),
        ("GET", "/container", {}, 200, "WebContainer 页"),
        ("GET", "/api/unknown", {}, 404, "未知 API"),
    ]
    for method, path, extra, expect, label in cases:
        rr = sess.get(base + path, headers={**hdr, **extra}, timeout=45)
        R.check(f"{label} {path} → {expect}", rr.status_code == expect,
                f"actual={rr.status_code} bytes={len(rr.content)}")

    # 首页安全头与 traceId 回写
    home = sess.get(base + "/", headers=hdr, timeout=30)
    R.check("响应回写 X-Trace-Id 且可透传自定义 trace", home.headers.get("X-Trace-Id") == tid,
            f"got={home.headers.get('X-Trace-Id')}")
    R.check("首页 CSP 头保持原样", "default-src 'none'" in home.headers.get("Content-Security-Policy", ""),
            home.headers.get("Content-Security-Policy", "")[:60])
    R.check("首页引用 pi-logger.js", "/assets/pi-logger-c5fd8d090d.js" in home.text)

    # /api/proxy 契约回归（均不产生外部请求）
    proxy_cases = [
        ("缺 url", {"headers": {"Origin": base}, "json": {}}, 400),
        ("非法 JSON", {"headers": {"Origin": base, "Content-Type": "application/json"}, "data": "{bad"}, 400),
        ("SSRF 私网拦截", {"headers": {"Origin": base}, "json": {"url": "http://127.0.0.1/admin"}}, 400),
        ("URL 携带密钥拦截", {"headers": {"Origin": base}, "json": {"url": "https://example.com/x?token=abc"}}, 400),
        ("跨源拒绝", {"headers": {"Origin": "https://evil.example"}, "json": {"url": "https://example.com"}}, 403),
    ]
    for label, kw, expect in proxy_cases:
        kw = dict(kw)
        extra_headers = kw.pop("headers", {})
        rr = sess.post(base + "/api/proxy", headers={**hdr, **extra_headers}, timeout=30, **kw)
        R.check(f"/api/proxy {label} → {expect}", rr.status_code == expect, f"actual={rr.status_code}")

    # GitHub 白名单回归
    rr = sess.post(base + "/api/github", headers={"Origin": base, **hdr},
                   json={"url": "https://evil.example/repos/a/b"}, timeout=30)
    R.check("/api/github 非白名单拒绝", rr.status_code == 400, f"actual={rr.status_code}")

    # 等待 waitUntil 落库（线上跨区域写入稍慢，用 --settle 调整）
    time.sleep(args.settle)
    tr = sess.get(base + "/api/logs/trace", params={"traceId": tid},
                  headers={"X-Log-Key": key}, timeout=30)
    R.check("同一 traceId 的请求流聚合成链路",
            tr.status_code == 200 and tr.json().get("count", 0) >= 8,
            f"events={tr.json().get('count') if tr.status_code == 200 else tr.status_code}")
    if tr.status_code == 200:
        kinds = Counter(e["kind"] for e in tr.json()["events"])
        R.check("链路含 access/proxy 埋点事件", kinds.get("access", 0) >= 5 and kinds.get("proxy", 0) >= 1,
                f"kinds={dict(kinds)}")
        blob = json.dumps(tr.json()["events"], ensure_ascii=False)
        R.check("拒绝类日志不含密钥明文", "token=abc" not in blob and "127.0.0.1" not in blob,
                "SSRF/密钥参数场景已被脱敏或仅记录原因")

    # ── C. 安全与边界 ──
    R.section("C · 安全与边界")
    r = sess.post(base + "/api/logs/ingest", json={"events": [{"msg": "x"}]},
                  headers={"Origin": "https://evil.example"}, timeout=30)
    R.check("跨源上报被拒绝", r.status_code == 403, f"status={r.status_code}")
    r = sess.post(base + "/api/logs/ingest", data="{bad", headers={"Origin": base}, timeout=30)
    R.check("非法 JSON 被拒绝", r.status_code == 400, f"status={r.status_code}")
    r = sess.post(base + "/api/logs/ingest", json={"events": [{"msg": "x"} for _ in range(51)]},
                  headers={"Origin": base}, timeout=30)
    R.check("超批量上限被拒绝", r.status_code == 400, f"status={r.status_code}")
    r = sess.get(base + "/api/logs/trace", params={"traceId": "'; DROP TABLE logs; --"},
                 headers={"X-Log-Key": key}, timeout=30)
    R.check("非法 traceId 被拒绝（SQL 参数化）", r.status_code == 400, f"status={r.status_code}")
    r = sess.get(base + "/api/logs/query", params={"route": "' OR 1=1 --", "limit": 99999},
                 headers={"X-Log-Key": key}, timeout=30)
    R.check("注入参数不破坏查询", r.status_code == 200 and r.json().get("ok") is True,
            f"status={r.status_code} total={r.json().get('total') if r.status_code == 200 else '-'}")
    r = sess.get(base + "/api/logs/health", timeout=30)
    R.check("日志表未被注入破坏", r.status_code == 200 and (r.json().get("rows") or 0) > 0,
            f"rows={r.json().get('rows')}")

    return R.finish(args.out)


if __name__ == "__main__":
    sys.exit(main())
