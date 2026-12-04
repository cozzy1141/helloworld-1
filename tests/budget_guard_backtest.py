#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v40 会话预算护栏回测（真实产物 + 真实 Eg/Ps + 本机 SSE 上游）

为什么测这个：
  v39 只把用量「显示」出来；请求路径唯一硬上限是 `requestCount >= 80`（轮数），
  单轮输入/输出和费用都不设限。Codex 在 `rollout_budget.rs` 用
  `SessionBudgetExceeded` 阻止新工作，OpenHands 在每次 step 前比较
  `max_budget_per_task`（USD），one-agent 缺少对应护栏。

覆盖：
  B1  默认 0/未设置 = 不限，maxTokens 不被改写，正常请求
  B2  token 预算充足但小于 maxTokens → 本次 max_tokens 压到剩余额度
  B3  token 预算连输入都不够 → 零网络请求，事件流 error 明确提示
  B4  历史消息已用掉预算 → 下一轮直接阻断（不再打上游）
  B5  USD 预算 + window.__piPricing → 预估输入费用并压缩输出额度
  B6  USD 预算不足 → 零网络请求
  B7  只配 USD 但未配单价 → 不误杀（无法计价时不伪造费用）
  B8  context-label 预算进度 + title + 用尽标记
  B9  静态门禁：Ps/Cg 都在构造请求前接 guard，拦截分支 terminal=true
  B10 摘要入口 Cg 预算不足 → 抛错（Fg 会退化为本地摘要，不烧 token）
  B11 剩余额度恰好等于预计输入 → 视为用尽
  B12 设置页字段与 prefs 持久化收集存在

用法：
  python3 tests/budget_guard_backtest.py --js tests/fixtures/legacy-index/index-bbd9bda7e6.js \
      [--baseline-js tests/fixtures/legacy-index/index-481e4c4e49.js] [--out reports/budget-guard-v40]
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
const http = require('http');
const JS = process.argv[1];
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
  __piBudgetV40Guard: typeof __piBudgetV40Guard !== 'undefined' ? __piBudgetV40Guard : null,
  __piBudgetV40Label: typeof __piBudgetV40Label !== 'undefined' ? __piBudgetV40Label : null,
  __piBudgetV40Cfg: typeof __piBudgetV40Cfg !== 'undefined' ? __piBudgetV40Cfg : null,
  __piUsageTotals: typeof __piUsageTotals !== 'undefined' ? __piUsageTotals : null,
  __piUsageLabel: typeof __piUsageLabel !== 'undefined' ? __piUsageLabel : null,
  __piTokenLedger: typeof __piTokenLedger !== 'undefined' ? __piTokenLedger : null,
  __piBudgetV41Reset: typeof __piBudgetV41Reset !== 'undefined' ? __piBudgetV41Reset : null,
};`;
try { vm.runInContext(src, sb, { timeout: 30000 }); } catch (e) { console.log(JSON.stringify({ fatal: 'load: ' + e.message })); process.exit(3); }
const T = sb.__T;

function sse(res, chunks) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  for (const c of chunks) res.write('data: ' + JSON.stringify(c) + '\n\n');
  res.write('data: [DONE]\n\n');
  res.end();
}
const server = http.createServer((req, res) => {
  const p = req.url.split('?')[0];
  let raw = '';
  req.on('data', (c) => raw += c);
  req.on('end', () => {
    let body = {};
    try { body = JSON.parse(raw || '{}'); } catch (e) {}
    sb.__lastBody = body;
    sb.__lastMaxTokens = body.max_tokens;
    const mt = Number.isFinite(body.max_tokens) ? body.max_tokens : 40;
    if (p === '/sse-usage') {
      return sse(res, [
        { id: 'b1', object: 'chat.completion.chunk', model: 'deepseek-flash', choices: [{ index: 0, delta: { role: 'assistant', content: '预算测试回答。' } }] },
        { id: 'b1', object: 'chat.completion.chunk', model: 'deepseek-flash', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 30, completion_tokens: Math.min(40, Math.max(1, mt)), total_tokens: 30 + Math.min(40, Math.max(1, mt)) } },
      ]);
    }
    if (p === '/sse-nousage') {
      return sse(res, [
        { id: 'b2', object: 'chat.completion.chunk', model: 'deepseek-flash', choices: [{ index: 0, delta: { role: 'assistant', content: '无 usage。' } }] },
        { id: 'b2', object: 'chat.completion.chunk', model: 'deepseek-flash', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      ]);
    }
    res.writeHead(404, { 'content-type': 'application/json' }); res.end('{}');
  });
});

function cfg(port, maxTokens) {
  return { format: 'openai', baseUrl: 'http://127.0.0.1:' + port + '/v1', model: 'deepseek-flash', apiKey: 'test-only', tools: 'native', maxTokens: maxTokens || 256, contextWindow: 65536, temperature: 0, providerId: 'v40', rpm: {}, streamMode: 'native' };
}
function checkout(ms) {
  let id = null;
  const promise = new Promise((_, rej) => { id = sb.__realSetTimeout(() => rej(new Error('harness timeout')), ms); });
  return { promise, cancel: () => sb.__realClearTimeout(id) };
}
const results = [];
function check(name, pass, detail) { results.push({ name, pass: !!pass, detail: String(detail === undefined ? '' : detail).slice(0, 700) }); }
function setBudget(b) { vm.runInContext('globalThis.__piBudget = ' + JSON.stringify(b), sb); }
function setPricing(p) { vm.runInContext('window.__piPricing = ' + JSON.stringify(p), sb); }
function guard(messages, budget, maxTokens, model) {
  // 单测口径：只看本条消息，不继承前面用例的会话账本（v41 起账本参与 used）。
  if (typeof T.__piBudgetV41Reset === 'function') T.__piBudgetV41Reset('v40');
  setBudget(budget);
  return T.__piBudgetV40Guard({ model: model || 'deepseek-flash' }, messages || [], 30, maxTokens || 256);
}
async function run(messages, opts) {
  opts = opts || {};
  // v41 起预算「已用」包含会话账本（压缩后不归零）。同一 sandbox 里的用例共用
  // 一个会话，若不重置，B1b 真实请求记下的 70 tok 会污染 B2/B7 的预算前提。
  // 旧产物没有该 helper，用 typeof 兜底，保证同一套回测仍能跑负向基线。
  if (typeof T.__piBudgetV41Reset === 'function') T.__piBudgetV41Reset(opts.sessionId || 'v40');
  setBudget(opts.budget || { tokens: 0, usd: 0 });
  setPricing(opts.pricing || null);
  sb.__calls = 0;
  const port = server.address().port;
  vm.runInContext('window.__piRetryCfg = ' + JSON.stringify({ max: 0, base: 1, factor: 1, cap: 1, jitter: 0, ceiling: 1 }), sb);
  bridge.impl = (url, init) => {
    sb.__calls += 1;
    if (String(url) === '/api/proxy') {
      const p = JSON.parse(init.body || '{}');
      return fetch('http://127.0.0.1:' + port + (opts.path || '/sse-usage'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(p.body || {}), signal: init.signal });
    }
    return fetch(url, init);
  };
  const ac = new AbortController();
  const streamFn = T.Eg(() => cfg(port, opts.maxTokens || 256));
  const events = [];
  const timer = checkout(opts.timeout || 8000);
  try {
    await Promise.race([
      (async () => { for await (const ev of streamFn(null, { messages }, { signal: ac.signal, sessionId: 'v40' })) events.push(ev); })(),
      timer.promise,
    ]);
  } catch (e) { events.push({ type: 'harness_error', error: String(e && e.message) }); } finally { timer.cancel(); }
  const done = events.filter((e) => e.type === 'done').pop();
  const err = events.filter((e) => e.type === 'error').pop();
  return { events, types: events.map((e) => e.type), message: (done && done.message) || (err && err.error) || null, calls: sb.__calls, body: sb.__lastBody, maxTokens: sb.__lastMaxTokens };
}

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  sb.setTimeout = sb.__realSetTimeout;
  sb.clearTimeout = sb.__realClearTimeout;
  try {
    // B1 默认不限
    let g = guard([{ role: 'user', content: 'hi' }], { tokens: 0, usd: 0 }, 256);
    check('B1 默认 0 = 不限且不改 maxTokens', g.ok && g.maxTokens === 256 && g.capped === undefined, JSON.stringify(g));
    let r = await run([{ role: 'user', content: '你好', timestamp: 1 }], { budget: { tokens: 0, usd: 0 } });
    check('B1b 默认预算不改变真实请求', r.types.includes('done') && r.calls === 1 && r.maxTokens === 256, JSON.stringify({ types: r.types, calls: r.calls, max: r.maxTokens }));

    // B2 token 预算压缩 max_tokens
    g = guard([{ role: 'user', content: '你好' }], { tokens: 100, usd: 0 }, 256);
    check('B2 token 预算压缩输出额度', g.ok && g.maxTokens > 0 && g.maxTokens < 256 && g.maxTokens <= 100, JSON.stringify(g));
    r = await run([{ role: 'user', content: '你好', timestamp: 1 }], { budget: { tokens: 100, usd: 0 }, maxTokens: 256 });
    check('B2b 真实请求 max_tokens 被压缩且不超预算', r.types.includes('done') && r.calls === 1 && r.maxTokens <= 100 && r.message && r.message.usage.billedTokens <= 100, JSON.stringify({ types: r.types, calls: r.calls, max: r.maxTokens, usage: r.message && r.message.usage }));

    // B3 token 预算连输入都不够 → 零网络
    g = guard([{ role: 'user', content: '这是一段很长的输入'.repeat(80) }], { tokens: 5, usd: 0 }, 256);
    check('B3 预算不足直接拦截（helper）', !g.ok && /预算护栏/.test(g.message) && g.tokenOver === true, JSON.stringify(g));
    r = await run([{ role: 'user', content: '这是一段很长的输入'.repeat(80), timestamp: 1 }], { budget: { tokens: 5, usd: 0 } });
    check('B3b 真实请求零网络 + error 文案', !r.types.includes('done') && r.types.includes('error') && r.calls === 0 && /预算护栏/.test(String(r.message && r.message.errorMessage || '')), JSON.stringify({ types: r.types, calls: r.calls, err: r.message && r.message.errorMessage }));

    // B4 历史已用尽
    const used = { role: 'assistant', model: 'deepseek-flash', api: 'openai', content: 'x', usage: { input: 60, output: 30, cacheRead: 0, cacheWrite: 0, reasoning: 0 } };
    g = guard([{ role: 'user', content: 'q' }, used], { tokens: 100, usd: 0 }, 256);
    check('B4 历史已用尽阻断下一轮', !g.ok && g.used >= 90 && /已用/.test(g.message), JSON.stringify(g));
    r = await run([{ role: 'user', content: 'q', timestamp: 1 }, used], { budget: { tokens: 100, usd: 0 } });
    check('B4b 真实请求零网络', r.calls === 0 && r.types.includes('error') && !r.types.includes('done'), JSON.stringify({ types: r.types, calls: r.calls }));

    // B5 USD 预算压缩
    g = guard([{ role: 'user', content: 'hi' }], { tokens: 0, usd: 0.0001 }, 256, 'deepseek-flash');
    // 需要先设 pricing，再重新算
    setPricing({ 'deepseek-flash': { input: 1, output: 2 } });
    g = T.__piBudgetV40Guard({ model: 'deepseek-flash' }, [{ role: 'user', content: 'hi' }], 30, 256);
    check('B5 USD 预算压缩输出额度', g.ok && g.maxTokens < 256 && g.maxTokens <= 35, JSON.stringify(g));
    r = await run([{ role: 'user', content: 'hi', timestamp: 1 }], { budget: { tokens: 0, usd: 0.0001 }, pricing: { 'deepseek-flash': { input: 1, output: 2 } } });
    check('B5b 真实请求按 USD 压缩 max_tokens', r.types.includes('done') && r.calls === 1 && r.maxTokens <= 34, JSON.stringify({ types: r.types, calls: r.calls, max: r.maxTokens }));

    // B6 USD 不足
    setPricing({ 'deepseek-flash': { input: 1, output: 2 } });
    g = T.__piBudgetV40Guard({ model: 'deepseek-flash' }, [{ role: 'user', content: 'hi' }], 30, 256);
    // 上面的 guard 读到的是 B5 的预算，重新设 B6
    setBudget({ tokens: 0, usd: 0.000001 });
    g = T.__piBudgetV40Guard({ model: 'deepseek-flash' }, [{ role: 'user', content: 'hi' }], 30, 256);
    check('B6 USD 不足拦截', !g.ok && g.costOver === true && /费用预算/.test(g.message), JSON.stringify(g));
    r = await run([{ role: 'user', content: 'hi', timestamp: 1 }], { budget: { tokens: 0, usd: 0.000001 }, pricing: { 'deepseek-flash': { input: 1, output: 2 } } });
    check('B6b 真实请求零网络', r.calls === 0 && r.types.includes('error') && !r.types.includes('done'), JSON.stringify({ types: r.types, calls: r.calls }));

    // B7 未配置单价不误杀
    r = await run([{ role: 'user', content: 'hi', timestamp: 1 }], { budget: { tokens: 0, usd: 0.000001 }, pricing: null });
    check('B7 未配置单价不误杀', r.types.includes('done') && r.calls === 1, JSON.stringify({ types: r.types, calls: r.calls, err: r.message && r.message.errorMessage }));

    // B8 label
    setBudget({ tokens: 1000, usd: 1 });
    const lab = T.__piBudgetV40Label({ requests: 2, billed: 500, cost: 0.002, costKnown: true });
    check('B8 label 预算进度/明细', lab && /预算 500\/1.0k tok/.test(lab.text) && /\$0\.0020\/\$1\.0000/.test(lab.text) && /预算：token 500 \/ 1,000/.test(lab.line) && lab.over === false, JSON.stringify(lab));
    const over = T.__piBudgetV40Label({ requests: 2, billed: 1200, cost: 1.2, costKnown: true });
    check('B8b 超预算标记', over && over.over === true && /已用尽/.test(over.text), JSON.stringify(over));

    // B9 静态门禁
    const s = src;
    const psAt = s.indexOf('const __bg = __piBudgetV40Guard(t, s, __piTokenLedger().preflight.input, t.maxTokens)');
    const ssAt = s.indexOf('const d = ss(t, e, n, s, i),', psAt);
    const cgAt = s.indexOf('const __bg = __piBudgetV40Guard(i, e, ht(e || []) + __piTextTokens(n), i.maxTokens)');
    const cgSsAt = s.indexOf('o = ss(i, n, r, e, !1);', cgAt);
    check('B9 Ps/Cg 均在构造请求前接 guard', psAt >= 0 && ssAt > psAt && cgAt >= 0 && cgSsAt > cgAt, JSON.stringify({ psAt, ssAt, cgAt, cgSsAt }));
    check('B9b 拦截分支 terminal=true', /terminal: !0, budgetExceeded: !0/.test(s), 'terminal branch');
    check('B9c 设置字段与持久化收集存在', s.includes('name="budgetTokens"') && s.includes('name="budgetUsd"') && s.includes('w.prefs.budgetTokens =') && s.includes('globalThis.__piPrefsRead'), 'settings');

    // B10 Cg 摘要入口预算不足
    setBudget({ tokens: 1, usd: 0 });
    let cgErr = '';
    try { await T.Cg(cfg(server.address().port, 256), [{ role: 'user', content: 'hi' }], 'sys', new AbortController().signal); }
    catch (e) { cgErr = String(e && e.message); }
    check('B10 Cg 预算不足抛错（Fg 可本地摘要兜底）', /预算护栏/.test(cgErr), cgErr);

    // B11 恰好用尽
    g = guard([{ role: 'user', content: 'q' }, { role: 'assistant', content: 'a', usage: { input: 70, output: 0 } }], { tokens: 100, usd: 0 }, 256);
    check('B11 剩余额度恰好等于预计输入视为用尽', !g.ok, JSON.stringify(g));

    // B12 prefs 默认字段
    check('B12 默认 prefs 含 0 预算字段', s.includes('budgetTokens: 0') && s.includes('budgetUsd: 0'), 'defaults');
  } catch (e) {
    check('harness 执行', false, String(e && e.stack));
  }
  server.close();
  console.log(JSON.stringify({ results }));
})();
"""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--js", required=True)
    ap.add_argument("--baseline-js", default="")
    ap.add_argument("--out", default="")
    args = ap.parse_args()
    js = Path(args.js)
    if args.baseline_js:
        baseline = Path(args.baseline_js)
        if baseline.exists():
            base = baseline.read_text(encoding="utf-8")
            if "__piBudgetV40Guard" in base:
                print("基线产物已包含 v40，不适用负基线", file=sys.stderr)
                return 2
    proc = subprocess.run(["node", "-e", HARNESS, str(js)], capture_output=True, text=True, timeout=300)
    if proc.returncode != 0:
        print(proc.stdout[-4000:]); print(proc.stderr[-4000:], file=sys.stderr)
        return 3
    line = [l for l in proc.stdout.strip().splitlines() if l.startswith("{")][-1]
    payload = json.loads(line)
    if payload.get("fatal"):
        print("产物加载失败：" + payload["fatal"], file=sys.stderr)
        return 3
    results = payload["results"]
    passed = sum(1 for r in results if r["pass"])
    text = f"# v40 会话预算护栏回测 · {js.name}\n\n- 通过：{passed}/{len(results)}\n\n"
    text += "\n".join(f"- {'✅' if r['pass'] else '❌'} {r['name']}" + ("" if r["pass"] else f" — `{r['detail'][:500]}`") for r in results)
    print(text)
    if args.out:
        out = Path(args.out); out.mkdir(parents=True, exist_ok=True)
        (out / "budget-guard-v40.md").write_text(text + "\n", encoding="utf-8")
        (out / "budget-guard-v40.json").write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding="utf-8")
    return 0 if passed == len(results) else 1


if __name__ == "__main__":
    sys.exit(main())
