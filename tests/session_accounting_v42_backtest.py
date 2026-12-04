#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v42 会话级用量归属回测（真实产物 + 并发流式交错）

为什么测这个：
  v41 的账本在 `__piUsageSettle()` 里读全局 `__piActiveSessionId` 分桶。请求是
  并发流式执行的，后启动的会话会改写全局，导致先启动的会话结算到别人的桶：
    - 会话 A 的已用额度为 0 → 预算护栏对它形同虚设；
    - 会话 B 的已用额度被叠加 A 的消耗 → 可能提前拦截。
  本回测用真实产物、真实 `Eg()` 流式路径 + 可控延迟，制造确定性交错；再覆盖
  预算 guard / UI label / 压缩 Cg / 子代理 / 重试 / 显式空 sessionId。

覆盖：
  S1-S9 静态门禁（sid 固定在配置、settle/guard/label/压缩/子代理/UI 接线）
  T1 双会话并发交错：各自账本只含自己的 billed，全局切换到第三方也不串账
  T2 5 会话并发：每桶 = 自己的 billed
  T3 预算隔离：A 未超、B 超，guard 按各自桶判定
  T4 显式空 sessionId：落 default 桶，不继承全局
  T5 流式 429/503 重试：账本仍归属发起会话，且只记最终成功请求
  T6 压缩请求 Cg：归属传入会话，不受全局影响
  T7 子代理：继承父会话桶，不受运行期间全局切换影响
  T8 label：指定 sid 只展示该会话额度
  T9 旧产物负向基线（--baseline-js）：复现 A=0 / B=两会话之和

用法：
  python3 tests/session_accounting_v42_backtest.py --js tests/fixtures/legacy-index/index-a53b9e082d.js \
      [--baseline-js tests/fixtures/legacy-index/index-bf013bef6d.js] [--out reports/session-accounting-v42]
"""
import argparse
import json
import subprocess
import sys
from pathlib import Path

HARNESS = r"""
'use strict';
const fs = require('fs');
const vm = require('vm');
const JS = process.argv[1];
const MODE = process.env.V42_MODE || 'full';
let src = fs.readFileSync(JS, 'utf8');
function noop() {}
const lsStore = new Map();
const storage = {
  getItem: (k) => (lsStore.has(String(k)) ? lsStore.get(String(k)) : null),
  setItem: (k, v) => { lsStore.set(String(k), String(v)); },
  removeItem: (k) => { lsStore.delete(String(k)); },
  clear: () => lsStore.clear(),
  key: (i) => Array.from(lsStore.keys())[i] || null,
  get length() { return lsStore.size; },
};
const el = () => ({ style: {}, dataset: {}, classList: { add: noop, remove: noop, toggle: noop }, appendChild: noop, append: noop, remove: noop, addEventListener: noop, querySelector: () => null, querySelectorAll: () => [], innerHTML: '', textContent: '', children: [], setAttribute: noop, getAttribute: () => null, lastElementChild: null, removeChild: noop, insertBefore: noop });
const doc = { getElementById: () => el(), querySelector: () => el(), querySelectorAll: () => [], createElement: () => el(), createTextNode: (t) => ({ textContent: t }), addEventListener: noop, documentElement: { dataset: {}, style: {} }, body: el(), head: el(), visibilityState: 'visible' };
const win = { addEventListener: noop, removeEventListener: noop, location: { href: 'https://x/', origin: 'https://x' }, localStorage: storage, sessionStorage: storage, matchMedia: () => ({ matches: false, addEventListener: noop }), navigator: { storage: {}, userAgent: 'node' }, crypto: require('crypto').webcrypto, performance: { now: () => Date.now(), getEntriesByType: () => [] }, requestAnimationFrame: () => 0, indexedDB: { open: () => ({ onsuccess: null, onerror: null, onupgradeneeded: null }) }, MutationObserver: class { observe() {} disconnect() {} }, ResizeObserver: class { observe() {} unobserve() {} disconnect() {} } };
win.document = doc;
class ET {}
ET.prototype.addEventListener = noop; ET.prototype.removeEventListener = noop; ET.prototype.dispatchEvent = () => true;
const sb = { console, JSON, Math, Date, Object, Array, String, Number, Boolean, Set, Map, WeakMap, WeakSet, Promise, RegExp, Error, TypeError, RangeError, Symbol, Uint8Array, Int32Array, ArrayBuffer, DataView, TextEncoder, TextDecoder, structuredClone, parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent, URL, URLSearchParams, AbortController, AbortSignal, btoa, atob, setTimeout: () => 0, clearTimeout: noop, setInterval: () => 0, clearInterval: noop, __realSetTimeout: setTimeout, __realClearTimeout: clearTimeout, requestAnimationFrame: () => 0, cancelAnimationFrame: noop, DOMException, window: win, document: doc, navigator: win.navigator, location: win.location, localStorage: storage, sessionStorage: storage, indexedDB: win.indexedDB, crypto: win.crypto, performance: win.performance, matchMedia: win.matchMedia, MutationObserver: win.MutationObserver, ResizeObserver: win.ResizeObserver, Event: class { constructor(t) { this.type = t; } }, CustomEvent: class extends Event {}, EventTarget: ET, Node: class {}, Element: class {}, HTMLElement: class {}, addEventListener: noop, removeEventListener: noop };
const bridge = { impl: null };
sb.__bridge = bridge;
sb.fetch = (...a) => bridge.impl ? bridge.impl(...a) : Promise.reject(new Error('offline'));
sb.self = sb; sb.globalThis = sb;
vm.createContext(sb);
src += `;globalThis.__T={
  Eg: typeof Eg !== 'undefined' ? Eg : null,
  Cg: typeof Cg !== 'undefined' ? Cg : null,
  __piSubRun: typeof __piSubRun !== 'undefined' ? __piSubRun : null,
  __piUsageTotals: typeof __piUsageTotals !== 'undefined' ? __piUsageTotals : null,
  __piUsageSettle: typeof __piUsageSettle !== 'undefined' ? __piUsageSettle : null,
  __piBudgetV40Guard: typeof __piBudgetV40Guard !== 'undefined' ? __piBudgetV40Guard : null,
  __piBudgetV40Label: typeof __piBudgetV40Label !== 'undefined' ? __piBudgetV40Label : null,
  __piUsageLabel: typeof __piUsageLabel !== 'undefined' ? __piUsageLabel : null,
  __piBudgetV41Book: typeof __piBudgetV41Book !== 'undefined' ? __piBudgetV41Book : null,
  __piBudgetV41Merge: typeof __piBudgetV41Merge !== 'undefined' ? __piBudgetV41Merge : null,
  __piBudgetV41Accrue: typeof __piBudgetV41Accrue !== 'undefined' ? __piBudgetV41Accrue : null,
  __piBudgetV41Reset: typeof __piBudgetV41Reset !== 'undefined' ? __piBudgetV41Reset : null,
  __piAccountV42Sid: typeof __piAccountV42Sid !== 'undefined' ? __piAccountV42Sid : null,
};`;
try { vm.runInContext(src, sb, { timeout: 30000 }); } catch (e) { console.log(JSON.stringify({ fatal: 'load: ' + e.message })); process.exit(3); }
const T = sb.__T;
sb.setTimeout = sb.__realSetTimeout;
sb.clearTimeout = sb.__realClearTimeout;
const results = [];
function check(name, pass, detail) { results.push({ name, pass: !!pass, detail: String(detail === undefined ? '' : detail).slice(0, 900) }); }
const cfgBase = () => ({ format: 'openai', baseUrl: 'http://127.0.0.1:1/v1', model: 'deepseek-flash', apiKey: 'test-key', tools: 'native', maxTokens: 128, contextWindow: 65536, temperature: 0, providerId: 'v42', rpm: {}, streamMode: 'native' });
function cfgWith(sid, extra) { const c = Object.assign(cfgBase(), extra || {}); if (sid !== undefined) c.__piAccountSession = sid; return c; }

function sseBody(pt, ct, text) {
  const u = { prompt_tokens: pt, completion_tokens: ct, total_tokens: pt + ct, prompt_tokens_details: { cached_tokens: 0 } };
  return [
    'data: ' + JSON.stringify({ id: 'x', object: 'chat.completion.chunk', model: 'deepseek-flash', choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] }),
    'data: ' + JSON.stringify({ id: 'x', object: 'chat.completion.chunk', model: 'deepseek-flash', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: u }),
    'data: [DONE]', '', '',
  ].join('\n');
}
function jsonBody(pt, ct, text) {
  return JSON.stringify({ id: 'x', object: 'chat.completion', model: 'deepseek-flash', choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: pt, completion_tokens: ct, total_tokens: pt + ct } });
}
const plan = {}; // prompt 关键字 -> { pt, ct, delay, fail }
function pick(prompt) {
  for (const k of Object.keys(plan)) if (prompt.indexOf(k) >= 0) {
    const q = plan[k];
    if (q.pt === undefined) q.pt = 100;
    if (q.ct === undefined) q.ct = 10;
    if (q.delay === undefined) q.delay = 0;
    if (q.fail === undefined) q.fail = 0;
    return q;
  }
  return { pt: 50, ct: 5, delay: 0, fail: 0 };
}
bridge.impl = async (url, init) => {
  let target = String(url), raw = init && init.body;
  if (target.indexOf('/api/proxy') >= 0) {
    const p = typeof raw === 'string' ? JSON.parse(raw) : raw;
    target = p.url; raw = p.body;
  }
  let body = typeof raw === 'string' ? raw : JSON.stringify(raw || {});
  let prompt = '', stream = true;
  try { const j = JSON.parse(body); prompt = JSON.stringify(j.messages || []); stream = !!j.stream; } catch (e) {}
  const q = pick(prompt);
  if (q.fail > 0) { q.fail--; await new Promise((r) => setTimeout(r, q.delay || 1)); return new Response('{"error":{"message":"rate limited"}}', { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '0' } }); }
  await new Promise((r) => setTimeout(r, q.delay || 1));
  if (!stream) return new Response(jsonBody(q.pt, q.ct, '摘要内容'), { status: 200, headers: { 'content-type': 'application/json' } });
  return new Response(sseBody(q.pt, q.ct, '回答'), { status: 200, headers: { 'content-type': 'text/event-stream' } });
};

async function run(sid, prompt) {
  const streamFn = T.Eg(() => cfgBase());
  const ac = new sb.AbortController();
  let doneMsg = null, errMsg = '';
  for await (const ev of streamFn(null, { messages: [{ role: 'user', content: prompt, timestamp: 1 }] }, { signal: ac.signal, sessionId: sid })) {
    if (ev.type === 'done' && ev.message) doneMsg = ev.message;
    if (ev.type === 'error') errMsg = String((ev.error && (ev.error.errorMessage || ev.error.message)) || ev.reason || 'error');
  }
  return { sid, billed: doneMsg && doneMsg.usage ? Number(doneMsg.usage.billedTokens) || 0 : 0, stop: doneMsg && doneMsg.stopReason, err: errMsg };
}
async function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function full() {
  try {
    const text = src;
    // S 静态门禁
    check('S1 sid 解析 helper', /function __piAccountV42Sid\(/.test(text) && /function __piAccountV42Cfg\(/.test(text));
    check('S2 Key 接受显式 sid', /function __piBudgetV41Key\(sid\) \{/.test(text) && /String\(sid\) \|\| "default"/.test(text));
    check('S3 settle 用配置 sid', /__piBudgetV41Accrue\(msg, u, __piAccountV42Sid\(cfg\)\)/.test(text));
    check('S4 guard 用配置 sid', /__piBudgetV41Merge\(__piUsageTotals\(messages \|\| \[\]\), __piAccountV42Sid\(cfg\)\)/.test(text));
    check('S5 Eg 创建时固定 sid', /__sid = \(s && s\.sessionId\) \|\| "";\s*r\.__piAccountSession = __sid;/.test(text));
    check('S6 压缩继承会话', /Cg\(__piAccountV42Cfg\(n, e\)/.test(text));
    check('S7 子代理继承父会话', /hostCfg\.__piAccountSession = __sid;/.test(text));
    check('S8 UI label 指定会话', /__piUsageLabel\(__turn, __sess, w\.activeSessionId\)/.test(text));
    check('S9 v42 标记', /MARK __piSessionAccountingV42/.test(text));

    T.__piBudgetV41Reset();
    // T1 双会话交错：A 后完成、B 先完成；中途把全局切成 intruder
    plan['AAA'] = { pt: 100, ct: 10, delay: 260 };
    plan['BBB'] = { pt: 200, ct: 20, delay: 30 };
    const pA = run('session-A', 'AAA 回答我');
    await sleep(10);
    const pB = run('session-B', 'BBB 回答我');
    await sleep(50);
    sb.__piActiveSessionId = 'intruder-C';
    const [ra, rb] = await Promise.all([pA, pB]);
    const bookA = T.__piBudgetV41Book('session-A');
    const bookB = T.__piBudgetV41Book('session-B');
    const bookC = T.__piBudgetV41Book('intruder-C');
    check('T1a A 只记自己的用量', ra.billed > 0 && bookA.billed === ra.billed && bookA.requests === 1,
      JSON.stringify({ ra, bookA }));
    check('T1b B 只记自己的用量', rb.billed > 0 && bookB.billed === rb.billed && bookB.requests === 1,
      JSON.stringify({ rb, bookB }));
    check('T1c 第三方会话不被串账', bookC.billed === 0 && bookC.requests === 0, JSON.stringify({ bookC }));
    check('T1d 总账 = 两会话之和', bookA.billed + bookB.billed === ra.billed + rb.billed,
      JSON.stringify({ a: bookA.billed, b: bookB.billed, ra: ra.billed, rb: rb.billed }));

    // T2 5 路并发
    T.__piBudgetV41Reset();
    const ids = ['m1', 'm2', 'm3', 'm4', 'm5'];
    ids.forEach((id, i) => { plan['P' + id] = { pt: 10 + i * 10, ct: 1 + i, delay: 80 - i * 10 }; });
    const rs = await Promise.all(ids.map((id) => run(id, 'P' + id + ' 并行')));
    const ok2 = rs.every((r) => r.billed > 0 && T.__piBudgetV41Book(r.sid).billed === r.billed && T.__piBudgetV41Book(r.sid).requests === 1);
    check('T2 5 会话并发各自成桶', ok2, JSON.stringify({ rs, books: ids.map((id) => T.__piBudgetV41Book(id)) }));

    // T3 预算隔离：A 未超、B 超
    sb.__piBudget = { tokens: Math.max(bookA.billed, bookB.billed) - 1 > bookA.billed ? bookB.billed - 1 : bookA.billed + 1 };
    const gA = T.__piBudgetV40Guard(cfgWith('session-A'), [], 10, 128);
    const gB = T.__piBudgetV40Guard(cfgWith('session-B'), [], 10, 128);
    check('T3a 未超会话放行', gA.ok === true && gA.used === bookA.billed, JSON.stringify({ gA }));
    check('T3b 超限会话拦截且只算自己', gB.ok === false && gB.used === bookB.billed, JSON.stringify({ gB }));
    sb.__piBudget = null;

    // T4 显式空 sid：落 default，不继承全局
    sb.__piActiveSessionId = 'global-X';
    const beforeX = T.__piBudgetV41Book('global-X').billed;
    const beforeD = T.__piBudgetV41Book('default').billed;
    T.__piUsageSettle({ role: 'assistant', content: 'e', usage: { input: 7, output: 3, cacheRead: 0, cacheWrite: 0 } }, cfgWith(''));
    check('T4 显式空 sid 落 default 桶', T.__piBudgetV41Book('default').billed === beforeD + 10 && T.__piBudgetV41Book('global-X').billed === beforeX,
      JSON.stringify({ d: T.__piBudgetV41Book('default').billed, x: T.__piBudgetV41Book('global-X').billed }));

    // T5 重试：429 一次后成功，只记最终请求，仍归 A（缩短退避，避免测试等 31s）
    T.__piBudgetV41Reset();
    win.__piRetryCfg = { max: 1, base: 0, factor: 1, cap: 0, jitter: 0 };
    plan['RETRY-A'] = { pt: 40, ct: 4, delay: 20, fail: 1 };
    const rr = await run('retry-A', 'RETRY-A 请回答');
    const br = T.__piBudgetV41Book('retry-A');
    win.__piRetryCfg = null;
    check('T5 重试后仅记成功请求且归属发起会话', rr.billed > 0 && br.billed === rr.billed && br.requests === 1,
      JSON.stringify({ rr, br }));

    // T6 Cg 压缩：全局为 B，配置为 A
    T.__piBudgetV41Reset();
    sb.__piActiveSessionId = 'session-B';
    const beforeA6 = T.__piBudgetV41Book('session-A').billed;
    const beforeB6 = T.__piBudgetV41Book('session-B').billed;
    const sum = await T.Cg(cfgWith('session-A'), [{ role: 'user', content: '请总结这段对话', timestamp: 1 }], '你是会话压缩器，只输出摘要。', { aborted: false, addEventListener() {}, removeEventListener() {} });
    check('T6 压缩请求归属传入会话', !!sum && T.__piBudgetV41Book('session-A').billed > beforeA6 && T.__piBudgetV41Book('session-B').billed === beforeB6,
      JSON.stringify({ sum: String(sum).slice(0, 80), a: T.__piBudgetV41Book('session-A'), b: T.__piBudgetV41Book('session-B') }));

    // T7 子代理：父会话 A，全局切到 B
    T.__piBudgetV41Reset();
    sb.__piActiveSessionId = 'session-B';
    plan['子代理任务'] = { pt: 30, ct: 3, delay: 20 };
    const host = { getConfig: () => cfgBase(), getSession: () => ({ id: 'parent-A' }) };
    const toolCtx = { workspace: {}, sessionId: 'parent-A' };
    const sub = await T.__piSubRun({ task: '子代理任务：读取并总结' }, host, toolCtx, { aborted: false, addEventListener() {}, removeEventListener() {} }, () => {});
    const subA = T.__piBudgetV41Book('parent-A');
    const subB = T.__piBudgetV41Book('session-B');
    check('T7 子代理用量归属父会话', !!sub && subA.requests >= 1 && subA.billed > 0 && subB.billed === 0,
      JSON.stringify({ sub: sub && sub.details, a: subA, b: subB }));

    // T8 label 按 sid：显式造两个桶（A=100, B=200），预算 150
    T.__piBudgetV41Reset();
    T.__piBudgetV41Accrue({ role: 'assistant', content: 'a', usage: { input: 60, output: 40, billedTokens: 100, cacheRead: 0, cacheWrite: 0 } }, null, 'lab-A');
    T.__piBudgetV41Accrue({ role: 'assistant', content: 'b', usage: { input: 120, output: 80, billedTokens: 200, cacheRead: 0, cacheWrite: 0 } }, null, 'lab-B');
    sb.__piBudget = { tokens: 150 };
    const labA = T.__piBudgetV40Label(T.__piUsageTotals([]), 'lab-A');
    const labB = T.__piBudgetV40Label(T.__piUsageTotals([]), 'lab-B');
    check('T8a label A 只显示 A', !!labA && labA.text.indexOf('100') >= 0 && !labA.over, JSON.stringify(labA));
    check('T8b label B 显示 B 且超限', !!labB && labB.text.indexOf('200') >= 0 && labB.over, JSON.stringify(labB));
    sb.__piBudget = null;
  } catch (e) {
    check('harness 执行', false, String(e && e.stack));
  }
  console.log(JSON.stringify({ results }));
  process.exit(0);
}

async function baseline() {
  // 负向基线：旧产物没有 v42 字段，settle 读全局；这里只复现 T1 的串账
  try {
    T.__piBudgetV41Reset();
    plan['AAA'] = { pt: 100, ct: 10, delay: 260 };
    plan['BBB'] = { pt: 200, ct: 20, delay: 30 };
    const pA = run('session-A', 'AAA 回答我');
    await sleep(10);
    const pB = run('session-B', 'BBB 回答我');
    await sleep(15);
    sb.__piActiveSessionId = 'intruder-C';
    const [ra, rb] = await Promise.all([pA, pB]);
    // 旧 Book() 只读全局，按当前全局逐个切换才能看到桶
    sb.__piActiveSessionId = 'session-A'; const a = T.__piBudgetV41Book().billed;
    sb.__piActiveSessionId = 'session-B'; const b = T.__piBudgetV41Book().billed;
    sb.__piActiveSessionId = 'intruder-C'; const c = T.__piBudgetV41Book().billed;
    check('B1 旧产物 A 的账本被清零', a === 0, JSON.stringify({ a, b, c, ra, rb }));
    check('B2 旧产物把两笔用量都记到最后改写的全局会话', c === ra.billed + rb.billed && a === 0 && b === 0,
      JSON.stringify({ a, b, c, ra: ra.billed, rb: rb.billed }));
  } catch (e) {
    check('baseline 执行', false, String(e && e.stack));
  }
  console.log(JSON.stringify({ results }));
  process.exit(0);
}

(MODE === 'baseline' ? baseline() : full());
"""


def run(js: Path, mode: str = "full") -> dict:
    env = {"V42_MODE": mode, "PATH": "/usr/local/bin:/usr/bin:/bin"}
    proc = subprocess.run(["node", "-e", HARNESS, str(js)], capture_output=True, text=True, timeout=240, env=env)
    lines = [l for l in proc.stdout.strip().splitlines() if l.startswith("{")]
    if not lines:
        print(proc.stdout[-3000:])
        print(proc.stderr[-3000:], file=sys.stderr)
        return {"fatal": f"no output (rc={proc.returncode})"}
    return json.loads(lines[-1])


def summarize(payload: dict, title: str) -> int:
    if payload.get("fatal"):
        print(f"{title} 加载失败：" + payload["fatal"], file=sys.stderr)
        return 3
    results = payload["results"]
    passed = sum(1 for r in results if r["pass"])
    for r in results:
        print(("PASS  " if r["pass"] else "FAIL  ") + r["name"] + (("  | " + r["detail"]) if r["detail"] and not r["pass"] else ""))
    print(f"\n{title}: {passed}/{len(results)} PASS")
    return 0 if passed == len(results) else 1


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--js", required=True)
    ap.add_argument("--baseline-js", default="")
    ap.add_argument("--out", default="")
    args = ap.parse_args()

    js = Path(args.js)
    payload = run(js)
    rc = summarize(payload, "v42 会话归属")
    if args.baseline_js:
        base = run(Path(args.baseline_js), "baseline")
        rc = max(rc, summarize(base, "v41 负向基线"))
    if args.out:
        out = Path(args.out)
        out.mkdir(parents=True, exist_ok=True)
        (out / "session-accounting-v42.json").write_text(json.dumps({"v42": payload, "baseline": None}, ensure_ascii=False, indent=2), encoding="utf-8")
    return rc


if __name__ == "__main__":
    sys.exit(main())
