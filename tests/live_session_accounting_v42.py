#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v42 会话级归属真实端点回测（2 请求）

在真实流式请求进行中把全局 `__piActiveSessionId` 切到第三方会话，验证：
  - 两个并发会话的账本各记各的；
  - 第三方会话不被写入（旧产物会把两笔都记到最后改写的全局）；
  - 预算 guard 按请求自己的会话判定。

用法：
  export MOX_API_KEY=...   # 必需，不写入仓库
  python3 tests/live_session_accounting_v42.py --js tests/fixtures/legacy-index/index-a53b9e082d.js \
      [--base https://jpn.cdn.moxuna.com/v1] [--model deepseek-flash] [--out reports/session-accounting-v42]
"""
import argparse
import json
import os
import subprocess
import sys
from pathlib import Path

HARNESS = r"""
'use strict';
const fs = require('fs');
const vm = require('vm');
const JS = process.argv[1];
const BASE = process.env.MOX_BASE_URL || 'https://jpn.cdn.moxuna.com/v1';
const MODEL = process.env.MOX_MODEL || 'deepseek-flash';
const KEY = process.env.MOX_API_KEY || '';
let src = fs.readFileSync(JS, 'utf8');
function noop() {}
const storage = { getItem: () => null, setItem: noop, removeItem: noop, clear: noop, key: () => null, length: 0 };
const el = () => ({ style: {}, dataset: {}, classList: { add: noop, remove: noop, toggle: noop }, appendChild: noop, append: noop, remove: noop, addEventListener: noop, querySelector: () => null, querySelectorAll: () => [], innerHTML: '', textContent: '', children: [], setAttribute: noop, getAttribute: () => null, lastElementChild: null, removeChild: noop, insertBefore: noop });
const doc = { getElementById: () => el(), querySelector: () => el(), querySelectorAll: () => [], createElement: () => el(), createTextNode: (t) => ({ textContent: t }), addEventListener: noop, documentElement: { dataset: {}, style: {} }, body: el(), head: el(), visibilityState: 'visible' };
const win = { addEventListener: noop, removeEventListener: noop, location: { href: 'https://x/', origin: 'https://x' }, localStorage: storage, sessionStorage: storage, matchMedia: () => ({ matches: false, addEventListener: noop }), navigator: { storage: {}, userAgent: 'node' }, crypto: require('crypto').webcrypto, performance: { now: () => Date.now(), getEntriesByType: () => [] }, requestAnimationFrame: () => 0, indexedDB: { open: () => ({ onsuccess: null, onerror: null, onupgradeneeded: null }) }, MutationObserver: class { observe() {} disconnect() {} }, ResizeObserver: class { observe() {} unobserve() {} disconnect() {} } };
win.document = doc;
class ET {}
ET.prototype.addEventListener = noop; ET.prototype.removeEventListener = noop; ET.prototype.dispatchEvent = () => true;
const sb = { console, JSON, Math, Date, Object, Array, String, Number, Boolean, Set, Map, WeakMap, WeakSet, Promise, RegExp, Error, TypeError, RangeError, Symbol, Uint8Array, Int32Array, ArrayBuffer, DataView, TextEncoder, TextDecoder, structuredClone, parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent, URL, URLSearchParams, AbortController, AbortSignal, btoa, atob, setTimeout: () => 0, clearTimeout: noop, setInterval: () => 0, clearInterval: noop, __realSetTimeout: setTimeout, __realClearTimeout: clearTimeout, requestAnimationFrame: () => 0, cancelAnimationFrame: noop, DOMException, window: win, document: doc, navigator: win.navigator, location: win.location, localStorage: storage, sessionStorage: storage, indexedDB: win.indexedDB, crypto: win.crypto, performance: win.performance, matchMedia: win.matchMedia, MutationObserver: win.MutationObserver, ResizeObserver: win.ResizeObserver, Event: class { constructor(t) { this.type = t; } }, CustomEvent: class extends Event {}, EventTarget: ET, Node: class {}, Element: class {}, HTMLElement: class {}, addEventListener: noop, removeEventListener: noop };
const bridge = { impl: null };
bridge.impl = async (url, init) => {
  // 产物在浏览器里走 /api/proxy 同源转发（body 是 {url,headers,body}）；这里按同样协议转发到真实端点。
  let target = String(url), headers = { 'content-type': 'application/json', authorization: 'Bearer ' + KEY }, raw = init.body;
  if (target.indexOf('/api/proxy') >= 0) {
    const p = typeof raw === 'string' ? JSON.parse(raw) : raw;
    target = p.url;
    headers = {};
    for (const k of Object.keys(p.headers || {})) headers[String(k).toLowerCase()] = String(p.headers[k]);
    if (!headers['content-type']) headers['content-type'] = 'application/json';
    if (!headers.authorization) headers.authorization = 'Bearer ' + KEY;
    raw = typeof p.body === 'string' ? p.body : JSON.stringify(p.body || {});
  }
  const body = typeof raw === 'string' ? raw : JSON.stringify(raw || {});
  const r = await fetch(target, { method: init.method || 'POST', headers, body, signal: init.signal });
  const txt = await r.text();
  return new Response(txt, { status: r.status, headers: { 'content-type': r.headers.get('content-type') || 'application/json' } });
};
sb.__bridge = bridge;
sb.fetch = (...a) => bridge.impl ? bridge.impl(...a) : Promise.reject(new Error('offline'));
sb.self = sb; sb.globalThis = sb;
vm.createContext(sb);
src += `;globalThis.__T={
  Eg: typeof Eg !== 'undefined' ? Eg : null,
  __piUsageTotals: typeof __piUsageTotals !== 'undefined' ? __piUsageTotals : null,
  __piBudgetV40Guard: typeof __piBudgetV40Guard !== 'undefined' ? __piBudgetV40Guard : null,
  __piBudgetV41Book: typeof __piBudgetV41Book !== 'undefined' ? __piBudgetV41Book : null,
  __piBudgetV41Reset: typeof __piBudgetV41Reset !== 'undefined' ? __piBudgetV41Reset : null,
};`;
try { vm.runInContext(src, sb, { timeout: 30000 }); } catch (e) { console.log(JSON.stringify({ fatal: 'load: ' + e.message })); process.exit(3); }
const T = sb.__T;
sb.setTimeout = sb.__realSetTimeout;
sb.clearTimeout = sb.__realClearTimeout;
const results = [];
function check(name, pass, detail) { results.push({ name, pass: !!pass, detail: String(detail === undefined ? '' : detail).slice(0, 900) }); }
function cfg() { return { format: 'openai', baseUrl: BASE, model: MODEL, apiKey: KEY, tools: 'native', maxTokens: 64, contextWindow: 65536, temperature: 0, providerId: 'live-v42', rpm: {}, streamMode: 'off' }; }
async function run(sid, prompt) {
  const streamFn = T.Eg(() => cfg());
  const ac = new sb.AbortController();
  const killer = setTimeout(() => ac.abort(), 60000);
  let doneMsg = null, err = '';
  const t0 = Date.now();
  for await (const ev of streamFn(null, { messages: [{ role: 'user', content: prompt, timestamp: Date.now() }] }, { signal: ac.signal, sessionId: sid })) {
    if (ev.type === 'done' && ev.message) doneMsg = ev.message;
    if (ev.type === 'error') err = String((ev.error && (ev.error.errorMessage || ev.error.message)) || ev.reason || 'error');
  }
  clearTimeout(killer);
  return { sid, billed: doneMsg && doneMsg.usage ? Number(doneMsg.usage.billedTokens) || 0 : 0, usage: doneMsg && doneMsg.usage, ms: Date.now() - t0, err };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  try {
    if (!KEY) { console.log(JSON.stringify({ fatal: 'MOX_API_KEY 未设置' })); process.exit(3); }
    T.__piBudgetV41Reset('live-A'); T.__piBudgetV41Reset('live-B'); T.__piBudgetV41Reset('live-intruder');
    const pA = run('live-A', '只回复四个字：会话甲完成');
    await sleep(60);
    const pB = run('live-B', '只回复四个字：会话乙完成');
    await sleep(120);
    sb.__piActiveSessionId = 'live-intruder';
    const [ra, rb] = await Promise.all([pA, pB]);
    const bA = T.__piBudgetV41Book('live-A');
    const bB = T.__piBudgetV41Book('live-B');
    const bI = T.__piBudgetV41Book('live-intruder');
    check('R1 A 请求成功并拿到上游 usage', ra.billed > 0 && !!ra.usage && !ra.err, JSON.stringify(ra));
    check('R2 B 请求成功并拿到上游 usage', rb.billed > 0 && !!rb.usage && !rb.err, JSON.stringify(rb));
    check('R3 A 账本 = A 自己的 billed', bA.billed === ra.billed && bA.requests === 1, JSON.stringify({ bA, ra: ra.billed }));
    check('R4 B 账本 = B 自己的 billed', bB.billed === rb.billed && bB.requests === 1, JSON.stringify({ bB, rb: rb.billed }));
    check('R5 运行中切换的第三方会话不串账', bI.billed === 0 && bI.requests === 0, JSON.stringify({ bI }));
    sb.__piBudget = { tokens: 1000000000 };
    const gA = T.__piBudgetV40Guard(Object.assign(cfg(), { __piAccountSession: 'live-A' }), [], 10, 64);
    const gB = T.__piBudgetV40Guard(Object.assign(cfg(), { __piAccountSession: 'live-B' }), [], 10, 64);
    check('R6 预算 guard 读取各自会话的已用量', gA.used === ra.billed && gB.used === rb.billed,
      JSON.stringify({ gA: gA.used, gB: gB.used, ra: ra.billed, rb: rb.billed }));
  } catch (e) {
    check('harness', false, String(e && e.stack));
  }
  console.log(JSON.stringify({ results }));
  process.exit(0);
})();
"""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--js", required=True)
    ap.add_argument("--base", default="https://jpn.cdn.moxuna.com/v1")
    ap.add_argument("--model", default="deepseek-flash")
    ap.add_argument("--out", default="")
    args = ap.parse_args()
    if not os.environ.get("MOX_API_KEY"):
        print("MOX_API_KEY 未设置，跳过真实端点回测（不伪造结果）", file=sys.stderr)
        return 3
    env = dict(os.environ, MOX_BASE_URL=args.base, MOX_MODEL=args.model)
    proc = subprocess.run(["node", "-e", HARNESS, args.js], capture_output=True, text=True, timeout=180, env=env)
    lines = [l for l in proc.stdout.strip().splitlines() if l.startswith("{")]
    if not lines:
        print(proc.stdout[-2000:])
        print(proc.stderr[-2000:], file=sys.stderr)
        return 3
    payload = json.loads(lines[-1])
    if payload.get("fatal"):
        print("真实端点回测失败：" + payload["fatal"], file=sys.stderr)
        return 3
    results = payload["results"]
    passed = sum(1 for r in results if r["pass"])
    for r in results:
        print(("PASS  " if r["pass"] else "FAIL  ") + r["name"] + (("  | " + r["detail"]) if r["detail"] else ""))
    print(f"\nv42 真实端点: {passed}/{len(results)} PASS")
    if args.out:
        out = Path(args.out)
        out.mkdir(parents=True, exist_ok=True)
        (out / "live-session-accounting-v42.json").write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    return 0 if passed == len(results) else 1


if __name__ == "__main__":
    sys.exit(main())
