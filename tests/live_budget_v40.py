#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v40 会话预算护栏真实端点 E2E（moxuna / deepseek-flash）

目的：证明护栏在「真实上游」下确实成立，而不是只靠本机 mock：
  L1 未设预算 → 请求 max_tokens 不被改写（零回归）
  L2 token 预算 → 本次 max_tokens 被压到剩余额度，且真实上游回报的计费 token 不超预算
  L3 预算连输入都不够 → 零网络请求 + 可读错误 + 无降级重发
  L4 历史已花掉预算 → 下一轮直接拦截（零网络），累计口径成立
  L5 USD 预算 + window.__piPricing → 数值路径成立（压缩或拦截）
  L6 拦截文案不含密钥、不含上游 URL 凭据
  L7 预算拦截后同一会话再发一次 → 仍零网络（不会「越拦越发」）

用法：
  export MOX_API_KEY=...
  python3 tests/live_budget_v40.py --js tests/fixtures/legacy-index/index-<hash>.js --out reports/live-budget-v40
"""
import argparse
import json
import os
import subprocess
import sys
from pathlib import Path

BASE = os.environ.get("MOX_BASE_URL", "https://jpn.cdn.moxuna.com/v1")
MODEL = os.environ.get("MOX_MODEL", "deepseek-flash")

HARNESS = r"""
'use strict';
const fs = require('fs');
const vm = require('vm');
const JS = process.argv[1];
const BASE = process.argv[2];
const MODEL = process.argv[3];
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
sb.__bridge = bridge;
sb.fetch = (...a) => bridge.impl ? bridge.impl(...a) : Promise.reject(new Error('offline'));
sb.self = sb; sb.globalThis = sb;
vm.createContext(sb);
src += `;globalThis.__T={
  Eg: typeof Eg !== 'undefined' ? Eg : null,
  Cg: typeof Cg !== 'undefined' ? Cg : null,
  __piUsageTotals: typeof __piUsageTotals !== 'undefined' ? __piUsageTotals : null,
  __piBudgetV40Guard: typeof __piBudgetV40Guard !== 'undefined' ? __piBudgetV40Guard : null,
};`;
try { vm.runInContext(src, sb, { timeout: 30000 }); } catch (e) { console.log(JSON.stringify({ fatal: 'load: ' + e.message })); process.exit(3); }
const T = sb.__T;

const results = [];
function check(name, pass, detail) { results.push({ name, pass: !!pass, detail: String(detail === undefined ? '' : detail).slice(0, 900) }); }
function num(x) { return typeof x === 'number' && isFinite(x) ? x : 0; }
function cfg(key) {
  return { format: 'openai', baseUrl: BASE, model: MODEL, apiKey: key || KEY, tools: 'native', maxTokens: 8192, contextWindow: 65536, temperature: 0, providerId: 'v40live', rpm: {}, streamMode: 'off' };
}
// 桥接：真实请求；记录每次请求体的 max_tokens 供断言
bridge.impl = async (url, init) => {
  sb.__called = (sb.__called || 0) + 1;
  let target = String(url), headers = { 'content-type': 'application/json', authorization: 'Bearer ' + (KEY || '') }, raw = init.body;
  if (target.indexOf('/api/proxy') >= 0) {
    const p = typeof raw === 'string' ? JSON.parse(raw) : raw;
    target = p.url;
    headers = {};
    for (const k of Object.keys(p.headers || {})) headers[String(k).toLowerCase()] = String(p.headers[k]);
    if (!headers['content-type']) headers['content-type'] = 'application/json';
    if (!headers.authorization) headers.authorization = 'Bearer ' + (KEY || '');
    raw = typeof p.body === 'string' ? p.body : JSON.stringify(p.body || {});
  }
  const body = typeof raw === 'string' ? raw : JSON.stringify(raw || {});
  sb.__lastMaxTokens = null;
  try { sb.__lastMaxTokens = JSON.parse(body).max_tokens; } catch (e) {}
  sb.__maxTokensSeen = (sb.__maxTokensSeen || []).concat([sb.__lastMaxTokens]);
  sb.__targets = (sb.__targets || []).concat([target]);
  const r = await fetch(target, { method: init.method || 'POST', headers, body, signal: init.signal });
  const txt = await r.text();
  sb.__lastStatus = r.status;
  sb.__rawBody = txt.slice(0, 400);
  let up = null;
  try { const j = JSON.parse(txt); if (j.usage) up = j.usage; } catch (e) {}
  if (!up) {
    for (const line of txt.split('\n')) {
      const t = line.trim();
      if (!t.startsWith('data:')) continue;
      const b = t.slice(5).trim();
      if (!b || b === '[DONE]') continue;
      try { const j = JSON.parse(b); if (j.usage) up = j.usage; } catch (e) {}
    }
  }
  sb.__lastUpstream = up;
  return new Response(txt, { status: r.status, headers: { 'content-type': r.headers.get('content-type') || 'application/json' } });
};

async function turn(messages, opts) {
  opts = opts || {};
  if (opts.budget) sb.__piBudget = opts.budget; else { try { delete sb.__piBudget; } catch (e) {} }
  if (opts.pricing) sb.window.__piPricing = opts.pricing; else { try { delete sb.window.__piPricing; } catch (e) {} }
  sb.__called = 0; sb.__maxTokensSeen = []; sb.__lastUpstream = null; sb.__lastMaxTokens = null;
  const streamFn = T.Eg(() => cfg(opts.key));
  const ac = new AbortController();
  const events = [];
  const t0 = Date.now();
  const timer = sb.__realSetTimeout(() => ac.abort(), 60000);
  try {
    for await (const ev of streamFn(null, { messages }, { signal: ac.signal, sessionId: 'v40live' })) events.push(ev);
  } catch (e) { events.push({ type: 'harness_error', error: String(e && e.message) }); }
  sb.__realClearTimeout(timer);
  const done = events.filter((e) => e.type === 'done').pop();
  const err = events.filter((e) => e.type === 'error').pop();
  await new Promise((res) => sb.__realSetTimeout(res, 60));
  return {
    events, dt: Date.now() - t0, called: sb.__called,
    message: (done && done.message) || null,
    errorText: (err && err.error && (err.error.errorMessage || err.error.message)) || null,
    errorEv: err ? { type: err.type, reason: err.reason, stopReason: err.error && err.error.stopReason, errorMessage: err.error && err.error.errorMessage } : null,
    upstream: sb.__lastUpstream, maxTokensSent: sb.__maxTokensSeen.slice(),
  };
}
const RAW = (u) => ({ input: num(u && u.prompt_tokens), output: num(u && u.completion_tokens), billed: num(u && u.total_tokens) });

(async () => {
  try {
    const base = [{ role: 'user', content: '请只回答两个字：收到。', timestamp: 1 }];

    // L1 零回归：未设预算
    const r1 = await turn(base);
    check('L1 无预算：请求成功且 max_tokens 保持配置值',
      !!r1.message && r1.called === 1 && r1.maxTokensSent[0] === 8192,
      JSON.stringify({ called: r1.called, maxTokens: r1.maxTokensSent, up: RAW(r1.upstream), content: String(r1.message && r1.message.content).slice(0, 40) }));

    // L2 token 预算压缩输出
    const r2 = await turn(base, { budget: { tokens: 120 } });
    const cap = r2.maxTokensSent[0], up2 = RAW(r2.upstream);
    check('L2 token 预算：max_tokens 被压缩且真实计费不超预算',
      !!r2.message && r2.called === 1 && num(cap) > 0 && num(cap) < 8192 && up2.billed > 0 && up2.billed <= 120,
      JSON.stringify({ called: r2.called, cap, up: up2, cost: r2.message && r2.message.usage }));

    // L3 预算连输入都不够：零网络
    const r3 = await turn(base, { budget: { tokens: 5 } });
    check('L3 预算不足：零网络 + 可读错误',
      r3.called === 0 && !!r3.errorText && /预算/.test(String(r3.errorText)),
      JSON.stringify({ called: r3.called, err: String(r3.errorText).slice(0, 300), events: r3.events.map((e) => e.type) }));

    // L4 历史已花掉预算：拿 L2 的真实 message 当历史
    const hist = base.concat([
      { role: 'assistant', content: String(r2.message && r2.message.content || 'ok'), timestamp: 2, usage: r2.message && r2.message.usage, model: MODEL },
      { role: 'user', content: '再来一句。', timestamp: 3 },
    ]);
    const used = r2.message && r2.message.usage ? num(r2.message.usage.billedTokens) : 0;
    const r4 = await turn(hist, { budget: { tokens: used + 1 } });
    check('L4 历史用尽预算：下一轮零网络拦截',
      r4.called === 0 && !!r4.errorText && /预算/.test(String(r4.errorText)),
      JSON.stringify({ used, called: r4.called, err: String(r4.errorText).slice(0, 300) }));

    // L5 USD 预算（配置单价）：要么压缩输出，要么拦截；都必须零/一请求且不超预算
    const price = { [MODEL]: { input: 0.14, output: 0.28 } };
    const r5 = await turn(base, { budget: { usd: 0.00002 }, pricing: price });
    const usdSpent = r5.message && r5.message.usage ? num(r5.message.usage.cost) : 0;
    check('L5 USD 预算：压缩或拦截，且不超预算',
      (r5.called <= 1) && (r5.called === 0 ? /预算/.test(String(r5.errorText)) : (usdSpent <= 0.00002)),
      JSON.stringify({ called: r5.called, cap: r5.maxTokensSent, spent: usdSpent, err: String(r5.errorText).slice(0, 200), up: RAW(r5.upstream) }));

    // L6 拦截文案不含密钥
    const leaked = [r3.errorText, r4.errorText].some((x) => KEY && String(x).indexOf(KEY) >= 0);
    check('L6 拦截文案不含密钥', !leaked, JSON.stringify({ keyLen: KEY.length, sample: String(r3.errorText).slice(0, 120) }));

    // L7 拦截后再发：仍零网络
    const r7 = await turn(base, { budget: { tokens: 5 } });
    check('L7 重复拦截稳定（不放大流量）', r7.called === 0 && /预算/.test(String(r7.errorText)),
      JSON.stringify({ called: r7.called, err: String(r7.errorText).slice(0, 200) }));
  } catch (e) {
    check('harness 执行', false, String(e && e.stack));
  }
  console.log(JSON.stringify({ results }));
})();
"""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--js", required=True)
    ap.add_argument("--out", default="")
    args = ap.parse_args()
    if not os.environ.get("MOX_API_KEY"):
        print("缺少 MOX_API_KEY（只允许环境变量传入）", file=sys.stderr)
        return 2
    js = Path(args.js)
    proc = subprocess.run(["node", "-e", HARNESS, str(js), BASE, MODEL], capture_output=True, text=True, timeout=300)
    if proc.returncode != 0:
        print(proc.stdout[-3000:])
        print(proc.stderr[-3000:], file=sys.stderr)
        return 3
    lines = [l for l in proc.stdout.strip().splitlines() if l.startswith("{")]
    if not lines:
        print(proc.stdout[-3000:], proc.stderr[-3000:], file=sys.stderr)
        return 3
    payload = json.loads(lines[-1])
    if payload.get("fatal"):
        print("产物加载失败：" + payload["fatal"], file=sys.stderr)
        return 3
    results = payload["results"]
    passed = sum(1 for r in results if r["pass"])
    text = f"# v40 会话预算护栏真实端点 E2E · {js.name}\n\n- 通过：{passed}/{len(results)}\n\n"
    text += "\n".join(
        f"- {'✅' if r['pass'] else '❌'} {r['name']}" + ("" if r["pass"] else f" — `{r['detail'][:600]}`")
        for r in results
    )
    print(text)
    if args.out:
        out = Path(args.out)
        out.mkdir(parents=True, exist_ok=True)
        (out / "live-budget-v40.md").write_text(text + "\n", encoding="utf-8")
        (out / "live-budget-v40.json").write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding="utf-8")
    return 0 if passed == len(results) else 1


if __name__ == "__main__":
    sys.exit(main())
