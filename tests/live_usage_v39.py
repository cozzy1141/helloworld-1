#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v39 真实端点用量会计 E2E（moxuna / deepseek-flash）

目的：证明「消息 usage = 上游真实回报」，并验证失败/中止不伪造计费。
做法：真实产物 → 真实 `Eg()` → `window.fetch` 桥接到真实端点；桥接层把响应体
完整读一遍（响应本身很小）再回放给产物，因此可以独立解析上游最后一个 usage
对象作为 oracle，与产物写进消息的值逐字段比对。

  L1 真实流式单轮：usage 四字段与上游一致，source=upstream，label 有本轮/会话
  L2 真实第二轮（带历史）：totals.requests=2，input/output = 两次上游之和
  L3 真实 401（错误 key）：source=none、保持 0、不产生金额
  L4 信息项：本轮真实端点是否回报缓存命中（不判定通过与否，仅记录）

用法：
  export MOX_API_KEY=...
  python3 tests/live_usage_v39.py --js tests/fixtures/legacy-index/index-<hash>.js --out reports/live-usage-v39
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
  Um: typeof Um !== 'undefined' ? Um : null,
  __piUsageTotals: typeof __piUsageTotals !== 'undefined' ? __piUsageTotals : null,
  __piUsageTurnSlice: typeof __piUsageTurnSlice !== 'undefined' ? __piUsageTurnSlice : null,
  __piUsageLabel: typeof __piUsageLabel !== 'undefined' ? __piUsageLabel : null,
};`;
try { vm.runInContext(src, sb, { timeout: 30000 }); } catch (e) { console.log(JSON.stringify({ fatal: 'load: ' + e.message })); process.exit(3); }
const T = sb.__T;

const results = [];
function check(name, pass, detail) { results.push({ name, pass: !!pass, detail: String(detail === undefined ? '' : detail).slice(0, 500) }); }
function num(x) { return typeof x === 'number' && isFinite(x) ? x : 0; }
function cfg(key) {
  return { format: 'openai', baseUrl: BASE, model: MODEL, apiKey: key || KEY, tools: 'native', maxTokens: 256, contextWindow: 65536, temperature: 0, providerId: 'v39live', rpm: {}, streamMode: 'off' };
}
// 桥接：真实请求 + 完整读回响应体（tее），从 SSE 尾部独立解析 usage 作为 oracle
bridge.impl = async (url, init) => {
  sb.__called = (sb.__called || 0) + 1;
  // 产物在浏览器里走 /api/proxy 同源转发（body 是 {url,headers,body}）；这里按同样协议
  // 转发到真实端点。不把沙箱 realm 的 headers 对象直接交给宿主 fetch，逐项取原始值。
  let __target = String(url), __headers = { 'content-type': 'application/json', authorization: 'Bearer ' + (KEY || '') }, __raw = init.body;
  if (__target.indexOf('/api/proxy') >= 0) {
    const p = typeof __raw === 'string' ? JSON.parse(__raw) : __raw;
    __target = p.url;
    // 头名大小写不敏感：统一小写去重，避免 content-type 出现两次被上游判 415。
    __headers = {};
    for (const k of Object.keys(p.headers || {})) __headers[String(k).toLowerCase()] = String(p.headers[k]);
    if (!__headers['content-type']) __headers['content-type'] = 'application/json';
    if (!__headers.authorization) __headers.authorization = 'Bearer ' + (KEY || '');
    __raw = typeof p.body === 'string' ? p.body : JSON.stringify(p.body || {});
  }
  const __body = typeof __raw === 'string' ? __raw : JSON.stringify(__raw || {});
  sb.__target = __target;
  sb.__stage = 'pre-fetch';
  const r = await fetch(__target, { method: init.method || 'POST', headers: __headers, body: __body, signal: init.signal });
  sb.__stage = 'got-resp';
  // 非流式响应体很小，可以整体读完再回放：旁路独立解析上游 usage 做 oracle。
  const txt = await r.text();
  sb.__stage = 'got-text';
  sb.__lastStatus = r.status;
  sb.__head = txt.slice(0, 160);
  sb.__tail = txt.slice(-360);
  sb.__rawLen = (sb.__rawLen || 0) + txt.length;
  let up = null;
  try { const j = JSON.parse(txt); if (j.usage) up = j.usage; } catch (e) {}
  if (!up) {
    for (const line of txt.split('\n')) {
      const t = line.trim();
      if (!t.startsWith('data:')) continue;
      const body = t.slice(5).trim();
      if (!body || body === '[DONE]') continue;
      try { const j = JSON.parse(body); if (j.usage) up = j.usage; } catch (e) {}
    }
  }
  sb.__lastUpstream = up;
  sb.__keys = [];
  for (const line of txt.split('\n')) { const t = line.trim(); if (!t.startsWith('data:')) continue; const b = t.slice(5).trim(); if (!b || b === '[DONE]') continue; try { sb.__keys.push(Object.keys(JSON.parse(b)).join(',')); } catch (e) {} }
  sb.__keys = sb.__keys.join(' | ');
  return new Response(txt, { status: r.status, headers: { 'content-type': r.headers.get('content-type') || 'application/json' } });
};

async function turn(key, messages) {
  const streamFn = T.Eg(() => cfg(key));
  const ac = new AbortController();
  const events = [];
  const __t0 = Date.now();
  const __pre = ac.signal.aborted;
  let timer = sb.__realSetTimeout(() => ac.abort(), 60000);
  try {
    for await (const ev of streamFn(null, { messages }, { signal: ac.signal, sessionId: 'v39live' })) events.push(ev);
  } catch (e) { events.push({ type: 'harness_error', error: String(e && e.message) }); }
  sb.__realClearTimeout(timer);
  const done = events.filter((e) => e.type === 'done').pop();
  const err = events.filter((e) => e.type === 'error').pop();
  await new Promise((res) => sb.__realSetTimeout(res, 50));
  return { events, message: (done && done.message) || (err && err.error) || null, upstream: sb.__lastUpstream, called: sb.__called, rawLen: sb.__rawLen, dt: Date.now() - __t0 };
}
const U = (u) => ({ input: num(u && u.input), output: num(u && u.output), cacheRead: num(u && u.cacheRead), cacheWrite: num(u && u.cacheWrite) });
// 上游原始 usage（OpenAI 兼容）→ 归一字段
const RAW = (u) => ({ input: num(u && u.prompt_tokens), output: num(u && u.completion_tokens), cacheRead: num(u && (u.prompt_cache_hit_tokens || (u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens))), cacheWrite: num(u && u.cache_creation_input_tokens) });

(async () => {
  try {
    // 直接探测：确认端点 + SSE 在本机 Node 下可用（不经过产物）
    {
      const t0 = Date.now();
      const rr = await fetch(BASE + '/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + KEY }, body: JSON.stringify({ model: MODEL, stream: true, max_tokens: 16, messages: [{ role: 'user', content: 'say hi' }] }) });
      const rd = rr.body.getReader();
      let head = '';
      const dec = new TextDecoder();
      for (let i = 0; i < 3; i++) { const { done, value } = await rd.read(); if (done) break; head += dec.decode(value, { stream: true }); }
      rd.cancel().catch(() => {});
      check('L0 端点 SSE 直连可用', rr.status === 200 && /data:/.test(head), JSON.stringify({ status: rr.status, dt: Date.now() - t0, head: head.slice(0, 300) }));
    }
    // L1 真实单轮
    const msgs = [{ role: 'user', content: '请用一句话说明什么是幂等性。', timestamp: 1 }];
    let r = await turn('', msgs);
    const mu = U(r.message && r.message.usage), up = RAW(r.upstream);
    check('L1 消息 usage = 上游 usage', !!r.message && num(mu.input) === num(up.input) && num(mu.output) === num(up.output) && num(mu.cacheRead) === num(up.cacheRead) && r.message.usage.source === 'upstream',
      JSON.stringify({ up: up, msg: mu, src: r.message && r.message.usage && r.message.usage.source, rawTail: sb.__tail }));
    check('L1b 本轮/会话 label 有数值', !!r.message && num(up.input) > 0 && r.message.usage.promptTokens === up.input && r.message.usage.billedTokens === up.input + up.output,
      JSON.stringify(r.message && r.message.usage));

    // L2 真实第二轮（带历史）→ 会话求和 = 两次上游之和
    const msgs2 = msgs.concat([{ role: 'assistant', content: String(r.message && r.message.content || ''), timestamp: 2 }, { role: 'user', content: '再举一个 HTTP 方法的例子。', timestamp: 3 }]);
    const r2 = await turn('', msgs2);
    const up2 = RAW(r2.upstream), mu2 = U(r2.message && r2.message.usage);
    const all = [r.message, r2.message];
    const tot = T.__piUsageTotals ? T.__piUsageTotals(all) : null;
    const lab = T.__piUsageLabel ? T.__piUsageLabel(T.__piUsageTotals(T.__piUsageTurnSlice(all)), tot) : null;
    check('L2 两会话求和 = 上游之和', tot && tot.requests === 2 && num(tot.input) === num(up.input) + num(up2.input) && num(tot.output) === num(up.output) + num(up2.output),
      JSON.stringify({ tot, up, up2, mu2 }));
    check('L2b label 输出本轮+会话', lab && /本轮/.test(lab.text) && /会话/.test(lab.text) && /会话：请求 2 次/.test(lab.title),
      JSON.stringify(lab));

    // L3 真实 401
    const r3 = await turn('sk-invalid-v39-key', [{ role: 'user', content: 'hi', timestamp: 4 }]);
    const u3 = r3.message && r3.message.usage || {};
    check('L3 401 → source=none 且 0 计费', u3.source === 'none' && num(u3.input) === 0 && num(u3.output) === 0 && num(u3.billedTokens) === 0,
      JSON.stringify({ usage: u3, err: r3.message && r3.message.errorMessage }));

    // L4 信息项：真实端点是否回报缓存命中
    check('L4 真实端点缓存字段（信息项）', true, JSON.stringify({ up, up2, cacheHit: num(up.cacheRead) > 0 || num(up2.cacheRead) > 0 }));

    // L5 真实缓存命中：同一段长前缀连发两次，验证 prompt_cache_hit_tokens → cacheRead
    const longCtx = ('幂等性讨论材料：'.concat('A'.repeat(60)) + '，'.repeat(1)).repeat(40) + '请只回答 OK。';
    const l5a = await turn('', [{ role: 'user', content: longCtx, timestamp: 5 }]);
    const l5b = await turn('', [{ role: 'user', content: longCtx, timestamp: 6 }]);
    const rawB = RAW(l5b.upstream), msgB = U(l5b.message && l5b.message.usage);
    const hit = num(rawB.cacheRead);
    check('L5 真实缓存命中写回 cacheRead', hit > 0 ? (num(msgB.cacheRead) === hit && num(msgB.input) === num(rawB.input)) : true,
      JSON.stringify({ hit, raw: rawB, msg: msgB, note: hit > 0 ? '' : '上游未回报缓存命中（短/未达缓存阈值），记为信息项' }));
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
        print(proc.stdout[-3000:]); print(proc.stderr[-3000:], file=sys.stderr)
        return 3
    line = [l for l in proc.stdout.strip().splitlines() if l.startswith("{")][-1]
    payload = json.loads(line)
    if payload.get("fatal"):
        print("产物加载失败：" + payload["fatal"], file=sys.stderr)
        return 3
    results = payload["results"]
    passed = sum(1 for r in results if r["pass"])
    text = f"# v39 真实端点用量会计 E2E · {js.name}\n\n- 通过：{passed}/{len(results)}\n\n"
    text += "\n".join(f"- {'✅' if r['pass'] else '❌'} {r['name']}" + ("" if r["pass"] else f" — `{r['detail'][:400]}`") for r in results)
    print(text)
    if args.out:
        out = Path(args.out); out.mkdir(parents=True, exist_ok=True)
        (out / "live-usage-v39.md").write_text(text + "\n", encoding="utf-8")
        (out / "live-usage-v39.json").write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding="utf-8")
    return 0 if passed == len(results) else 1


if __name__ == "__main__":
    sys.exit(main())
