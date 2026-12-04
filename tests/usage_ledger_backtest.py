#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v39 用量会计回测（真实产物 + 真实请求路径 + 本机 SSE 上游）

为什么测这个（真实产物静态证据）：
  v17 的 `__piTokenLedger` 只在内存里记两阶段数值，`__piTokenFinalize()` 的返回值无人读取；
  `usage.cost` 四项恒 0；UI 只有 `ht()` 估算的上下文占用 + 最后一次缓存命中率。
  上游省略 usage（中止 / 网关裁剪 / 错误终态）时 assistant 消息 usage 保持全 0，
  子代理 `errMsg()` 更是硬编码 0 —— 与 Codex `native_usage_usd_micros: Option<_>`
  「None means unknown, not zero」的口径相反。

本回测不 mock 业务函数：加载真实产物 → 真实 `Eg()` → 真实 `Ps()`/`ni()` →
本机 HTTP SSE 上游，断言消息上的 usage 与 UI 汇总文本。

  T1  上游回报 usage（含缓存）→ 消息 usage 全等于上游，source=upstream
  T2  会话求和：消息级求和 = 各轮之和，重复调用幂等
  T3  回合切片：只统计最后一条 user 之后（多轮工具调用合并）
  T4  label：本轮/会话文案 + title 明细 + 未配置单价提示 + 空输入不产出 NaN
  T5  上游不回报 usage（2xx 流正常结束）→ 按请求前估算回填，source=estimate
  T6  流中途 abort → 估算回填（含已产出文本的输出估算），source=estimate，事件为 error
  T7  HTTP 401 → source=none 且保持 0，不伪造计费
  T8  Anthropic 口径：input 不含缓存 → promptTokens 加回 cacheRead/cacheWrite
  T9  OpenAI 口径：prompt_tokens 已含缓存读 → 不重复计数
  T10 window.__piPricing 单价 → 费用按「非缓存输入/缓存读/缓存写/输出」分档计算
  T11 未配置单价 → costKnown=false、cost=0，且 label 明说「未配置」
  T12 __piUsageBook 请求级账本：requests/upstream/estimate/unknown 单调累加
  T13 持久化：消息 JSON round-trip 后 totals 不变（刷新/切会话仍成立）
  T14 静态门禁：终态结算同时挂在 finish 与 error 两条路径；旧产物无 helper（负基线）

用法：
  python3 tests/usage_ledger_backtest.py --js tests/fixtures/legacy-index/index-ae71dce928.js \
      [--baseline-js tests/fixtures/legacy-index/index-12fa006187.js] [--out reports/usage-ledger-v39]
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
const sb = { console, JSON, Math, Date, Object, Array, String, Number, Boolean, Set, Map, WeakMap, WeakSet, Promise, RegExp, Error, TypeError, RangeError, Symbol, Uint8Array, Int32Array, ArrayBuffer, DataView, TextEncoder, TextDecoder, structuredClone, parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent, URL, URLSearchParams, AbortController, AbortSignal, btoa, atob, setTimeout: () => 0, clearTimeout: noop, setInterval: () => 0, clearInterval: noop, __realSetTimeout: setTimeout, __realClearTimeout: clearTimeout, requestAnimationFrame: () => 0, cancelAnimationFrame: noop, window: win, document: doc, navigator: win.navigator, location: win.location, localStorage: storage, sessionStorage: storage, indexedDB: win.indexedDB, crypto: win.crypto, performance: win.performance, matchMedia: win.matchMedia, MutationObserver: win.MutationObserver, ResizeObserver: win.ResizeObserver, Event: class { constructor(t) { this.type = t; } }, CustomEvent: class extends Event {}, EventTarget: ET, Node: class {}, Element: class {}, HTMLElement: class {}, addEventListener: noop, removeEventListener: noop };
const bridge = { impl: null };
sb.__bridge = bridge;
sb.fetch = (...a) => bridge.impl ? bridge.impl(...a) : Promise.reject(new Error('offline'));
sb.self = sb; sb.globalThis = sb;
vm.createContext(sb);
src += `;globalThis.__T={
  Eg: typeof Eg !== 'undefined' ? Eg : null,
  __piUsageSettle: typeof __piUsageSettle !== 'undefined' ? __piUsageSettle : null,
  __piUsageTotals: typeof __piUsageTotals !== 'undefined' ? __piUsageTotals : null,
  __piUsageTurnSlice: typeof __piUsageTurnSlice !== 'undefined' ? __piUsageTurnSlice : null,
  __piUsageLabel: typeof __piUsageLabel !== 'undefined' ? __piUsageLabel : null,
  __piUsagePrompt: typeof __piUsagePrompt !== 'undefined' ? __piUsagePrompt : null,
  __piUsageCost: typeof __piUsageCost !== 'undefined' ? __piUsageCost : null,
  __piTokenLedger: typeof __piTokenLedger !== 'undefined' ? __piTokenLedger : null,
};`;
try { vm.runInContext(src, sb, { timeout: 30000 }); } catch (e) { console.log(JSON.stringify({ fatal: 'load: ' + e.message })); process.exit(3); }
const T = sb.__T;

// ── 本机上游：SSE / 401 ──────────────────────────────────────────────
function sse(res, chunks) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  for (const c of chunks) res.write('data: ' + JSON.stringify(c) + '\n\n');
  res.write('data: [DONE]\n\n');
  res.end();
}
const server = http.createServer((req, res) => {
  const p = req.url.split('?')[0];
  req.resume();
  req.on('end', () => {
    if (p === '/sse-usage') {
      return sse(res, [
        { id: 'c1', object: 'chat.completion.chunk', model: 'deepseek-flash', choices: [{ index: 0, delta: { role: 'assistant', content: '你好，' } }] },
        { id: 'c1', object: 'chat.completion.chunk', model: 'deepseek-flash', choices: [{ index: 0, delta: { content: '这是回答。' } }] },
        { id: 'c1', object: 'chat.completion.chunk', model: 'deepseek-flash', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1200, completion_tokens: 340, total_tokens: 1540, prompt_cache_hit_tokens: 800, prompt_cache_miss_tokens: 400 } },
      ]);
    }
    if (p === '/sse-nousage') {
      return sse(res, [
        { id: 'c2', object: 'chat.completion.chunk', model: 'deepseek-flash', choices: [{ index: 0, delta: { role: 'assistant', content: '无 usage 的回答内容。' } }] },
        { id: 'c2', object: 'chat.completion.chunk', model: 'deepseek-flash', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      ]);
    }
    if (p === '/sse-hold') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.write('data: ' + JSON.stringify({ id: 'c3', object: 'chat.completion.chunk', model: 'deepseek-flash', choices: [{ index: 0, delta: { role: 'assistant', content: '半句话' } }] }) + '\n\n');
      return; // 永不结束：等客户端 abort
    }
    if (p === '/err401') {
      res.writeHead(401, { 'content-type': 'application/json' });
      return res.end('{"error":{"message":"invalid api key"}}');
    }
    res.writeHead(404, { 'content-type': 'application/json' }); res.end('{}');
  });
});

function cfg(port, format) {
  return { format: format || 'openai', baseUrl: 'http://127.0.0.1:' + port + '/v1', model: 'deepseek-flash', apiKey: 'test-only', tools: 'native', maxTokens: 256, contextWindow: 65536, temperature: 0, providerId: 'v39', rpm: {}, streamMode: 'native' };
}
function checkout(ms) {
  let id = null;
  const promise = new Promise((_, rej) => { id = sb.__realSetTimeout(() => rej(new Error('harness timeout')), ms); });
  return { promise, cancel: () => sb.__realClearTimeout(id) };
}
const results = [];
function check(name, pass, detail) { results.push({ name, pass: !!pass, detail: String(detail === undefined ? '' : detail).slice(0, 500) }); }
async function run(path, opts) {
  opts = opts || {};
  const port = server.address().port;
  vm.runInContext('window.__piRetryCfg = ' + JSON.stringify(opts.retryCfg || { max: 0, base: 1, factor: 1, cap: 1, jitter: 0, ceiling: 1 }), sb);
  bridge.impl = (url, init) => {
    if (String(url) === '/api/proxy') {
      const p = JSON.parse(init.body || '{}');
      return fetch('http://127.0.0.1:' + port + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(p.body || {}), signal: init.signal });
    }
    return fetch(url, init);
  };
  const ac = new AbortController();
  if (opts.abortAfter) setTimeout(() => ac.abort(), opts.abortAfter);
  const streamFn = T.Eg(() => cfg(port, opts.format));
  const events = [];
  const t0 = Date.now();
  const timer = checkout(opts.timeout || 8000);
  try {
    await Promise.race([
      (async () => { for await (const ev of streamFn(null, { messages: [{ role: 'user', content: '写一句问候', timestamp: 1 }] }, { signal: ac.signal, sessionId: 'v39' })) events.push(ev); })(),
      timer.promise,
    ]);
  } catch (e) { events.push({ type: 'harness_error', error: String(e && e.message) }); } finally { timer.cancel(); }
  const done = events.filter((e) => e.type === 'done').pop();
  const err = events.filter((e) => e.type === 'error').pop();
  const partial = events.filter((e) => e.partial).pop();
  const text = partial && Array.isArray(partial.partial.content) ? partial.partial.content.filter((c) => c.type === 'text').map((c) => c.text).join('') : '';
  return {
    types: events.map((e) => e.type),
    dt: Date.now() - t0,
    text,
    message: (done && done.message) || (err && err.error) || null,
    doneUsage: done && done.message ? done.message.usage : null,
    errorUsage: err && err.error ? err.error.usage : null,
  };
}
function settle(msg) { return T.__piUsageSettle ? T.__piUsageSettle(msg, { model: 'deepseek-flash', format: 'openai' }) : null; }
function num(x) { return typeof x === 'number' && isFinite(x) ? x : 0; }

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  sb.setTimeout = sb.__realSetTimeout;
  sb.clearTimeout = sb.__realClearTimeout;
  try {
    // T1 上游 usage
    let r = await run('/sse-usage');
    const u1 = r.doneUsage || {};
    check('T1 上游 usage 写入消息', r.types.includes('done') && num(u1.input) === 1200 && num(u1.output) === 340 && num(u1.cacheRead) === 800 && u1.source === 'upstream',
      JSON.stringify({ types: r.types, usage: u1 }));
    check('T9 OpenAI 口径不重复计缓存', num(u1.promptTokens) === 1200 && num(u1.billedTokens) === 1540,
      JSON.stringify({ prompt: u1.promptTokens, billed: u1.billedTokens }));

    // T2/T3 消息级求和 + 回合切片
    const m1 = r.message;
    const m2 = { role: 'assistant', model: 'deepseek-flash', api: 'openai', content: 'x', usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 0 } };
    const sessList = [{ role: 'user', content: 'q1' }, m1, { role: 'user', content: 'q2' }, m2];
    const tot = T.__piUsageTotals ? T.__piUsageTotals(sessList) : null;
    const tot2 = T.__piUsageTotals ? T.__piUsageTotals(sessList) : null;
    check('T2 会话求和幂等', tot && tot.requests === 2 && num(tot.input) === 1300 && num(tot.output) === 360 && JSON.stringify(tot) === JSON.stringify(tot2),
      JSON.stringify(tot));
    const turn = T.__piUsageTurnSlice ? T.__piUsageTotals(T.__piUsageTurnSlice(sessList)) : null;
    check('T3 回合切片=最后一条 user 之后', turn && turn.requests === 1 && num(turn.input) === 100,
      JSON.stringify({ turn, slice: T.__piUsageTurnSlice ? T.__piUsageTurnSlice(sessList).length : -1 }));
    const multi = [{ role: 'user', content: 'q' }, m1, m2];
    const turn2 = T.__piUsageTurnSlice ? T.__piUsageTotals(T.__piUsageTurnSlice(multi)) : null;
    check('T3b 多轮工具合并统计', turn2 && turn2.requests === 2 && num(turn2.input) === 1300, JSON.stringify(turn2));

    // T4 label
    const lab = T.__piUsageLabel ? T.__piUsageLabel(turn2, tot) : null;
    check('T4 label 本轮/会话/title/未配置单价',
      lab && /本轮 1\.3k↑\/360↓/.test(lab.text) && /会话 1\.7k tok/.test(lab.text) && /未配置单价/.test(lab.title) && /本轮：请求 2 次/.test(lab.title),
      JSON.stringify(lab));
    const labEmpty = T.__piUsageLabel ? T.__piUsageLabel({}, {}) : null;
    check('T4b 空输入不产出 NaN/0 token', labEmpty && labEmpty.text === '' && labEmpty.title === '', JSON.stringify(labEmpty));

    // T5 2xx 但无 usage → 估算
    r = await run('/sse-nousage');
    const u5 = r.doneUsage || {};
    check('T5 无 usage 时按估算回填', r.types.includes('done') && u5.source === 'estimate' && num(u5.input) > 0 && num(u5.output) > 0 && r.text.indexOf('无 usage') >= 0,
      JSON.stringify({ types: r.types, usage: u5, text: r.text }));

    // T6 abort
    r = await run('/sse-hold', { abortAfter: 400, timeout: 8000 });
    const u6 = r.errorUsage || {};
    check('T6 abort → 估算回填且不伪造 upstream', (u6.source === 'estimate') && num(u6.input) > 0 && num(u6.output) > 0 && r.types.includes('error'),
      JSON.stringify({ types: r.types, usage: u6 }));

    // T7 401
    r = await run('/err401');
    const u7 = r.errorUsage || {};
    check('T7 401 → source=none 且保持 0', u7.source === 'none' && num(u7.input) === 0 && num(u7.output) === 0 && num(u7.billedTokens) === 0 && /invalid api key|401/.test(String(r.message && r.message.errorMessage || '')),
      JSON.stringify({ types: r.types, usage: u7, err: r.message && r.message.errorMessage }));

    // T8 Anthropic 口径（合成消息，直接走结算函数）
    const aMsg = { role: 'assistant', model: 'claude-sonnet-4', api: 'anthropic', content: 'ok', usage: { input: 100, output: 20, cacheRead: 900, cacheWrite: 50, reasoning: 0 } };
    const u8 = settle(aMsg) || {};
    check('T8 Anthropic 加回缓存读写', num(u8.promptTokens) === 1050 && num(u8.billedTokens) === 1070, JSON.stringify(u8));

    // T10/T11 费用
    vm.runInContext('window.__piPricing={"deepseek-flash":{"input":0.28,"output":0.42,"cacheRead":0.028}}', sb);
    const pMsg = { role: 'assistant', model: 'deepseek-flash', api: 'openai', content: 'ok', usage: { input: 1200, output: 340, cacheRead: 800, cacheWrite: 0, reasoning: 0 } };
    const u10 = settle(pMsg) || {};
    const want = (400 * 0.28 + 800 * 0.028 + 340 * 0.42) / 1e6;
    check('T10 分档单价计算', u10.costKnown === true && Math.abs(num(u10.cost) - want) < 1e-12, JSON.stringify({ got: u10.cost, want }));
    vm.runInContext('window.__piPricing={}', sb);
    const u11 = settle({ role: 'assistant', model: 'deepseek-flash', api: 'openai', content: 'ok', usage: { input: 10, output: 2 } }) || {};
    const lab11 = T.__piUsageLabel({}, T.__piUsageTotals([{ role: 'assistant', usage: u11 }])) || {};
    check('T11 未配置单价不显示 $0', u11.costKnown === false && num(u11.cost) === 0 && /未配置单价/.test(lab11.title), JSON.stringify({ usage: u11, title: lab11.title }));

    // T12 请求级账本
    const book = sb.__piUsageBook || {};
    check('T12 __piUsageBook 分类累计', book.requests >= 4 && book.upstream >= 1 && book.estimate >= 2 && book.unknown >= 1 && book.last && typeof book.last.at === 'number',
      JSON.stringify(book));

    // T13 持久化 round-trip
    const rt = T.__piUsageTotals ? T.__piUsageTotals(JSON.parse(JSON.stringify(sessList))) : null;
    check('T13 JSON round-trip 后 totals 不变', rt && JSON.stringify(rt) === JSON.stringify(tot), JSON.stringify(rt));

    // T14 静态门禁（由 Python 侧补齐，这里只回传源码位置计数）
    check('T14 结算函数可从产物导出', !!(T.__piUsageSettle && T.__piUsageTotals && T.__piUsageTurnSlice && T.__piUsageLabel), 'exported');
  } catch (e) {
    check('harness 执行', false, String(e && e.stack));
  }
  console.log(JSON.stringify({ results }));
  server.close();
})();
"""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--js", required=True)
    ap.add_argument("--baseline-js", default="")
    ap.add_argument("--out", default="")
    args = ap.parse_args()

    js = Path(args.js)
    if not js.exists():
        print(f"产物不存在：{js}", file=sys.stderr)
        return 2
    src = js.read_text(encoding="utf-8")

    static = []
    static.append(("S1 标记 __piUsageLedgerV39", "__piUsageLedgerV39" in src))
    static.append(("S2 终态结算挂在 finish 路径", "__piUsageSettle(n, t), e.push({ type: \"done\"" in src))
    static.append(("S3 终态结算挂在 error 路径", "__piUsageSettle(n, t),\n          (l = !0)" in src))
    static.append(("S4 预扣统一在 Ps（Eg 不再重复）", src.count("__piTokenPreflight(") == 2 and "预扣统一在 Ps()" in src))
    static.append(("S5 2xx 打 accepted 标记", "__piTokenAccepted();" in src))
    static.append(("S6 context-label 接回合/会话", "__piUsageTurnSlice(__msgs)" in src))
    if args.baseline_js:
        b = Path(args.baseline_js).read_text(encoding="utf-8")
        static.append(("S7 基线产物无 v39 helper（负基线）", "__piUsageSettle" not in b and "__piUsageTotals" not in b))

    proc = subprocess.run(
        ["node", "-e", HARNESS, str(js)],
        capture_output=True, text=True, timeout=180,
    )
    if proc.returncode != 0:
        print(proc.stdout[-3000:])
        print(proc.stderr[-3000:], file=sys.stderr)
        return 3
    line = [l for l in proc.stdout.strip().splitlines() if l.startswith("{")][-1]
    payload = json.loads(line)
    if payload.get("fatal"):
        print("产物加载失败：" + payload["fatal"], file=sys.stderr)
        return 3

    results = [{"name": n, "pass": ok, "detail": ""} for n, ok in static] + payload["results"]
    passed = sum(1 for r in results if r["pass"])

    lines = [f"# v39 用量会计回测 · {js.name}", "", f"- 通过：{passed}/{len(results)}", ""]
    for r in results:
        lines.append(f"- {'✅' if r['pass'] else '❌'} {r['name']}" + ("" if r["pass"] else f" — `{r['detail'][:400]}`"))
    text = "\n".join(lines)
    print(text)
    if args.out:
        out = Path(args.out)
        out.mkdir(parents=True, exist_ok=True)
        (out / "usage-ledger-v39.md").write_text(text + "\n", encoding="utf-8")
        (out / "usage-ledger-v39.json").write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding="utf-8")
    return 0 if passed == len(results) else 1


if __name__ == "__main__":
    sys.exit(main())
