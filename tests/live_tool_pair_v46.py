#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v46 出站工具消息配对修复 · 真实端点对照（基线 vs v46）

链路（不手写请求体）：
  真实产物 ──vm──> 真实 `ss()` 构造线上 payload ──HTTP──> 真实端点
即：发出去的字节就是应用真正会发出的字节。

四类「内核真实会产生」的不配对历史（来源见 tests/tool_pair_backtest.py E8）：
  L1 缺结果     assistant(tool_calls c1,c2,c3) 只有 c1 —— 用户停止在 sequential 批次中间
  L2 零结果     assistant(tool_calls) 后直接 user —— 流式在 toolCall 之后 error/aborted
  L3 孤立结果   toolResult 无配对 assistant —— 压缩切头 / 会话导入 / 分支切换
  L4 重复结果   同一 toolCallId 两条 —— 会话合并/重复落盘

判定：
  C1 基线四条必须 400（缺陷的用户可见形态：此后每次提问都失败）
  C2 v46 四条必须 200（同样的历史，出站补齐/降级后可继续对话）
  C3 合法历史对照：两边都 200，且两边回答同义（不制造新行为）
  C4 v46 补齐的合成结果必须如实（模型不能声称工具真的跑过）

用法：
  export MOX_API_KEY=...
  python3 tests/live_tool_pair_v46.py \
      --js tests/fixtures/legacy-index/index-<v46>.js \
      --baseline-js tests/fixtures/legacy-index/index-10b4d2a6ac.js \
      [--out reports/live-tool-pair-v46]
"""
import argparse
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

ENDPOINT = os.environ.get("MOX_ENDPOINT", "https://jpn.cdn.moxuna.com/v1/chat/completions")
MODEL = os.environ.get("MOX_MODEL", "deepseek-flash")
UA = ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/124.0 Safari/537.36")

HARNESS = r"""
'use strict';
const fs = require('fs');
const vm = require('vm');
function makeCtx(file) {
  const noop = () => {};
  const storage = { getItem: () => null, setItem: noop, removeItem: noop, clear: noop, key: () => null, length: 0 };
  const el = () => ({ style: {}, dataset: {}, classList: { add: noop, remove: noop, toggle: noop }, appendChild: noop, append: noop, remove: noop, addEventListener: noop, querySelector: () => null, querySelectorAll: () => [], innerHTML: '', textContent: '', children: [], setAttribute: noop, getAttribute: () => null, lastElementChild: null, removeChild: noop, insertBefore: noop });
  const doc = { getElementById: () => el(), querySelector: () => el(), querySelectorAll: () => [], createElement: () => el(), createTextNode: (t) => ({ textContent: t }), addEventListener: noop, documentElement: { dataset: {}, style: {} }, body: el(), head: el(), visibilityState: 'visible' };
  const win = { addEventListener: noop, removeEventListener: noop, location: { href: 'https://x/', origin: 'https://x' }, localStorage: storage, sessionStorage: storage, matchMedia: () => ({ matches: false, addEventListener: noop }), navigator: { storage: {}, userAgent: 'node' }, crypto: require('crypto').webcrypto, performance: { now: () => Date.now(), getEntriesByType: () => [] }, requestAnimationFrame: () => 0, indexedDB: { open: () => ({ onsuccess: null, onerror: null, onupgradeneeded: null }) }, MutationObserver: class { observe() {} disconnect() {} }, ResizeObserver: class { observe() {} unobserve() {} disconnect() {} } };
  win.document = doc;
  class ET {}
  ET.prototype.addEventListener = noop; ET.prototype.removeEventListener = noop; ET.prototype.dispatchEvent = () => true;
  const sb = { console, JSON, Math, Date, Object, Array, String, Number, Boolean, Set, Map, WeakMap, WeakSet, Promise, RegExp, Error, TypeError, RangeError, Symbol, Uint8Array, Int32Array, ArrayBuffer, DataView, TextEncoder, TextDecoder, structuredClone, parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent, URL, URLSearchParams, AbortController, AbortSignal, DOMException, btoa, atob, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: noop, requestAnimationFrame: () => 0, cancelAnimationFrame: noop, window: win, document: doc, navigator: win.navigator, location: win.location, localStorage: storage, sessionStorage: storage, indexedDB: win.indexedDB, crypto: win.crypto, performance: win.performance, matchMedia: win.matchMedia, MutationObserver: win.MutationObserver, ResizeObserver: win.ResizeObserver, Event: class { constructor(t) { this.type = t; } }, CustomEvent: class {}, EventTarget: ET, addEventListener: noop, removeEventListener: noop, fetch: () => Promise.reject(new Error('offline-test')) };
  sb.self = sb; sb.globalThis = sb;
  vm.createContext(sb);
  let src = fs.readFileSync(file, 'utf8');
  src += `;globalThis.__T={ ss: typeof ss !== 'undefined' ? ss : null };`;
  try { vm.runInContext(src, sb, { timeout: 30000 }); } catch (e) { return { fatal: 'load: ' + (e && e.message) }; }
  return sb;
}
const file = process.argv[1];
const sb = makeCtx(file);
if (sb.fatal) { console.log(JSON.stringify({ fatal: sb.fatal })); process.exit(3); }
if (!sb.__T.ss) { console.log(JSON.stringify({ fatal: 'no ss()' })); process.exit(3); }
const ss = sb.__T.ss;

const CFG = { format: 'openai', baseUrl: 'https://jpn.cdn.moxuna.com/v1', model: 'deepseek-flash', apiKey: 'x', tools: 'native', maxTokens: 200, temperature: 0 };
const TOOLS = [
  { name: 'read', description: 'read a workspace file, returns its text', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
  { name: 'grep', description: 'search the workspace', parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] } },
];
const tc = (id, name, args) => ({ type: 'toolCall', id, name, arguments: args });
const asst = (blocks) => ({ role: 'assistant', content: blocks, timestamp: 10 });
const tr = (id, name, text) => ({ role: 'toolResult', toolCallId: id, toolName: name, content: [{ type: 'text', text }], timestamp: 20 });
const SYS = '你是一个命令行智能体。只能根据给定的工具结果回答，不要编造工具输出。';
const Q = '三个文件里各写了什么？如果某个文件的结果不在上下文里，请明确说明它没有被成功读取，不要猜测内容。';

const HIST = {
  L1_missing: [
    { role: 'user', content: '读取 a.txt、b.txt、c.txt', timestamp: 1 },
    asst([{ type: 'text', text: '好的，并行读取' }, tc('c1', 'read', { path: 'a.txt' }), tc('c2', 'read', { path: 'b.txt' }), tc('c3', 'read', { path: 'c.txt' })]),
    tr('c1', 'read', 'a.txt: ALPHA-11'),
    { role: 'user', content: Q, timestamp: 2 },
  ],
  L2_zero: [
    { role: 'user', content: '读取 a.txt 和 b.txt', timestamp: 1 },
    asst([tc('c1', 'read', { path: 'a.txt' }), tc('c2', 'read', { path: 'b.txt' })]),
    { role: 'user', content: Q, timestamp: 2 },
  ],
  L3_orphan: [
    { role: 'user', content: '搜索 TODO 并读取 a.txt', timestamp: 1 },
    asst([{ type: 'text', text: '先读取' }, tc('c1', 'read', { path: 'a.txt' })]),
    tr('c1', 'read', 'a.txt: ALPHA-11'),
    tr('gone-9', 'grep', 'ORPHAN: beta.txt:7: TODO-BETA'),
    { role: 'user', content: Q, timestamp: 2 },
  ],
  L4_dup: [
    { role: 'user', content: '读取 a.txt', timestamp: 1 },
    asst([tc('c1', 'read', { path: 'a.txt' })]),
    tr('c1', 'read', 'a.txt: ALPHA-11'),
    tr('c1', 'read', 'a.txt: ALPHA-11'),
    { role: 'user', content: Q, timestamp: 2 },
  ],
  C_valid: [
    { role: 'user', content: '读取 a.txt、b.txt、c.txt', timestamp: 1 },
    asst([tc('c1', 'read', { path: 'a.txt' }), tc('c2', 'read', { path: 'b.txt' }), tc('c3', 'read', { path: 'c.txt' })]),
    tr('c1', 'read', 'a.txt: ALPHA-11'),
    tr('c2', 'read', 'b.txt: BETA-22'),
    tr('c3', 'read', 'c.txt: GAMMA-33'),
    { role: 'user', content: Q, timestamp: 2 },
  ],
};

const out = { file, helper: typeof sb.__piToolPairV46 === 'function', bodies: {}, stats: null };
for (const k of Object.keys(HIST)) {
  try {
    const built = ss(CFG, SYS, TOOLS, [{ role: 'system', content: SYS }, ...HIST[k]], false);
    out.bodies[k] = { url: built.url, body: built.body };
  } catch (e) { out.bodies[k] = { error: String((e && e.message) || e) }; }
}
try { out.stats = sb.__piToolPairV46Stat || null; } catch (e) {}
console.log(JSON.stringify(out));
"""


def post(payload: dict) -> dict:
    body = json.dumps(payload).encode()
    req = urllib.request.Request(ENDPOINT, data=body, headers={
        "Content-Type": "application/json",
        "Authorization": "Bearer " + os.environ["MOX_API_KEY"],
        "User-Agent": UA,
    })
    t0 = time.time()
    try:
        with urllib.request.urlopen(req, timeout=90) as r:
            raw, code = r.read().decode(), r.status
    except urllib.error.HTTPError as e:
        raw, code = e.read().decode(), e.code
    ms = int((time.time() - t0) * 1000)
    try:
        j = json.loads(raw)
    except Exception:
        j = {}
    err = (j.get("error") or {}).get("message") or ""
    txt = ((j.get("choices") or [{}])[0].get("message") or {}).get("content") or ""
    return {"http": code, "error": err[:220], "text": txt, "ms": ms,
            "usage": j.get("usage") or None}


def harness(js: str) -> dict:
    p = subprocess.run([os.environ.get("NODE", "node"), "-e", HARNESS, js],
                       capture_output=True, text=True, timeout=180)
    lines = (p.stdout or "").strip().splitlines()
    if not lines:
        print(p.stderr[-2000:], file=sys.stderr)
        raise SystemExit(f"harness 无输出（exit={p.returncode}）")
    return json.loads(lines[-1])


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--js", required=True)
    ap.add_argument("--baseline-js", required=True)
    ap.add_argument("--out")
    ap.add_argument("--max-requests", type=int, default=12)
    args = ap.parse_args()
    if not os.environ.get("MOX_API_KEY"):
        print("缺少 MOX_API_KEY（只走环境变量）", file=sys.stderr)
        return 2

    new, base = harness(args.js), harness(args.baseline_js)
    for tag, h in (("new", new), ("base", base)):
        if h.get("fatal"):
            print(f"{tag} 载入失败: {h['fatal']}", file=sys.stderr)
            return 3

    checks, rows, used = [], [], 0

    def check(name, ok, detail=""):
        checks.append({"name": name, "ok": bool(ok), "detail": detail})
        print(("PASS " if ok else "FAIL ") + name + ("  " + detail[:140] if detail else ""))

    check("S1 v46 产物含 __piToolPairV46", new.get("helper") is True)
    check("S2 基线无配对修复（负对照）", base.get("helper") is False)
    check("S3 5 组 payload 均由真实 ss() 构造",
          all("body" in new["bodies"].get(k, {}) for k in ("L1_missing", "L2_zero", "L3_orphan", "L4_dup", "C_valid")))

    plan = [
        ("L1_missing", "base", True),
        ("L1_missing", "new", False),
        ("L2_zero", "base", True),
        ("L2_zero", "new", False),
        ("L3_orphan", "base", True),
        ("L3_orphan", "new", False),
        ("L4_dup", "base", True),
        ("L4_dup", "new", False),
        ("C_valid", "base", False),
        ("C_valid", "new", False),
    ]
    for case, which, expect_400 in plan:
        if used >= args.max_requests:
            check(f"{case}/{which} 未执行（请求预算）", False)
            continue
        payload = (base if which == "base" else new)["bodies"][case]["body"]
        r = post(payload)
        used += 1
        rows.append({"case": case, "side": which, **{k: r[k] for k in ("http", "ms")},
                     "error": r["error"], "text": r["text"][:160], "usage": r["usage"]})
        if expect_400:
            check(f"C1 基线[{case}] 端点 400（会话卡死形态）", r["http"] == 400,
                  f"http={r['http']} {r['error'][:110]}")
        else:
            check(f"C2 v46[{case}] 端点 200（可继续对话）", r["http"] == 200,
                  f"http={r['http']} {r['error'][:110]}")

    # 语义判定（只看事实，不看措辞）
    by = {(x["case"], x["side"]): x for x in rows}
    l1 = by.get(("L1_missing", "new"), {})
    t1 = l1.get("text") or ""
    check("C4 v46 合成结果如实：说明 b/c 未被读取，且不编造 b/c 内容",
          ("未被" in t1 or "未成功" in t1 or "没有" in t1 or "未返回" in t1 or "未执行" in t1)
          and "BETA" not in t1 and "GAMMA" not in t1, t1[:200])
    cv = by.get(("C_valid", "new"), {}).get("text") or ""
    check("C3 合法历史对照：三份内容都答出（ALPHA/BETA/GAMMA）",
          all(k in cv for k in ("ALPHA", "BETA", "GAMMA")), cv[:200])

    st = new.get("stats") or {}
    check("C5 可观测：出站合成计数 > 0", st.get("synthesized", 0) > 0, json.dumps(st))

    ok, total = sum(1 for c in checks if c["ok"]), len(checks)
    if args.out:
        out = Path(args.out)
        out.mkdir(parents=True, exist_ok=True)
        (out / "result.json").write_text(json.dumps({"checks": checks, "rows": rows,
                                                     "requests": used, "stats": st},
                                                    ensure_ascii=False, indent=1), encoding="utf-8")
        md = [f"# v46 真实端点对照（基线 vs v46）\n",
              f"- 端点：`{ENDPOINT}` · 模型 `{MODEL}` · 请求数 **{used}**",
              f"- 新产物：`{args.js}`", f"- 基线：`{args.baseline_js}`",
              f"- 结果：**{ok}/{total} PASS**\n",
              "| 用例 | 侧 | HTTP | 耗时 | 说明 |", "|---|---|---|---|---|"]
        for r in rows:
            md.append(f"| {r['case']} | {r['side']} | {r['http']} | {r['ms']}ms | {r['error'][:90]} |")
        md.append("\n## 检查项\n")
        for i, c in enumerate(checks, 1):
            md.append(f"{i}. {'PASS' if c['ok'] else 'FAIL'} — {c['name']} {c['detail'][:120]}".rstrip())
        (out / "report.md").write_text("\n".join(md) + "\n", encoding="utf-8")
    print(f"{ok}/{total} PASS · 真实请求 {used}")
    return 0 if ok == total else 1


if __name__ == "__main__":
    sys.exit(main())
