#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v35 流式实时渲染回调隔离回测

背景（真实产物静态证据 + 本轮复现）：
  ha() 的 push 回调里内联执行 `i && window.__piLive && window.__piLive(h)`。
  __piLive 是页面的实时渲染通道（__ensureStream/__pcText/...），其中
  `E("#conversation")` 是 `document.querySelector`，视图切换 / 会话切走 /
  页面卸载期间会返回 null，__ensureStream 直接 `t.querySelector(...)` 抛
  TypeError。该异常从 push 冒泡进 kg() → Ps() 的 catch，把已流出的内容判成
  error（非 terminal），随后 Eg() 走非流式降级再请求一次：同一轮两次上游
  请求、已流出文本被丢弃、token 双倍消耗，且错误对用户不可见。

用例（真实本机 HTTP/1.1 SSE + 真实产物 Eg()/ha()/kg()）：
  T1 无 __piLive（子代理/headless 路径）      → ok，1 请求
  T2 正常 __piLive                             → ok，1 请求，逐事件回调
  T3 __piLive 首个事件抛 TypeError             → ok，1 请求，文本完整（不降级）
  T4 __piLive 每个事件都抛                     → ok，1 请求，事件全量保留，熔断
  T5 __piLive 在 toolcall 事件抛               → toolcall_end 仍产生、参数完整
  T6 __piLive 是 truthy 非函数                 → 不抛，ok，1 请求
  T7 enabled=false（子代理路径）不调用 hook     → 0 次回调
  T8 抛错后 done 事件与 stopReason 正常
  T9 可观测：__piLiveGuard.dropped/trips 计数
  T10 阈值 maxErrors=1 → 只尝试 1 次；0 被夹到 1
  T11 抛错与不抛错的事件数量一致（不丢事件）

用法：
  python3 tests/stream_ui_isolation_backtest.py --js public/assets/index-<hash>.js
"""
import argparse
import json
import subprocess
from pathlib import Path

HARNESS = r"""
'use strict';
const fs = require('fs');
const vm = require('vm');
const http = require('http');

const JS_PATH = process.argv[1];
let src = fs.readFileSync(JS_PATH, 'utf8');

function noop() {}
const storageMock = {
  getItem: () => null, setItem: noop, removeItem: noop, clear: noop, key: () => null, length: 0,
};
const documentMock = {
  getElementById: () => null, querySelector: () => null, querySelectorAll: () => [],
  createElement: () => ({ style: {}, append(){}, addEventListener: noop, remove(){} }),
  addEventListener: noop, documentElement: { dataset: {}, style: {} }, body: { append(){} },
  visibilityState: 'visible',
};
const windowMock = {
  addEventListener: noop, removeEventListener: noop,
  location: { href: 'https://agent.stickland.top/', origin: 'https://agent.stickland.top', reload: noop },
  localStorage: storageMock, sessionStorage: storageMock,
  matchMedia: () => ({ matches: false, addEventListener: noop }),
  navigator: { storage: {}, sendBeacon: () => true, userAgent: 'node' },
  crypto: require('crypto').webcrypto,
  performance: { getEntriesByType: () => [], now: () => Date.now() },
  requestAnimationFrame: () => 0,
  fetch: () => Promise.reject(new Error('offline-test')),
  indexedDB: { open: () => ({ onsuccess: null, onerror: null, onupgradeneeded: null }) },
  __piTiktoken: null,
  MutationObserver: class { observe(){} disconnect(){} takeRecords(){ return []; } },
  ResizeObserver: class { observe(){} unobserve(){} disconnect(){} },
};
class EventTargetMock {}
EventTargetMock.prototype.addEventListener = function(){};
EventTargetMock.prototype.removeEventListener = function(){};
EventTargetMock.prototype.dispatchEvent = function(){ return true; };
windowMock.document = documentMock;

const sandbox = {
  console, JSON, Math, Date, Object, Array, String, Number, Boolean, Set, Map,
  WeakMap, WeakSet, Promise, RegExp, Error, TypeError, RangeError, Symbol,
  Uint8Array, Uint16Array, Int32Array, ArrayBuffer, DataView, TextEncoder, TextDecoder,
  parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent,
  URL, URLSearchParams, AbortController, AbortSignal, btoa, atob,
  setTimeout: () => 0, clearTimeout: noop, setInterval: () => 0, clearInterval: noop,
  __realSetTimeout: setTimeout, __realClearTimeout: clearTimeout,
  requestAnimationFrame: () => 0, cancelAnimationFrame: noop,
  fetch: windowMock.fetch,
  window: windowMock, document: documentMock, navigator: windowMock.navigator,
  location: windowMock.location, localStorage: storageMock, sessionStorage: storageMock,
  indexedDB: windowMock.indexedDB, crypto: windowMock.crypto, performance: windowMock.performance,
  matchMedia: windowMock.matchMedia, MutationObserver: windowMock.MutationObserver,
  ResizeObserver: windowMock.ResizeObserver, Event: class { constructor(t){ this.type=t; } },
  CustomEvent: class extends Event {}, EventTarget: EventTargetMock,
  Node: class {}, Element: class {}, HTMLElement: class {}, HTMLButtonElement: class {},
  addEventListener: noop, removeEventListener: noop,
  Headers: class { constructor(h){ this._h = h || {}; } get(k){ return this._h[k] || null; } },
};
const fetchBridge = { impl: function () { return Promise.reject(new Error('offline-test')); } };
sandbox.__fetchBridge = fetchBridge;
sandbox.fetch = function () { return fetchBridge.impl.apply(null, arguments); };
windowMock.fetch = sandbox.fetch;
sandbox.self = sandbox;
vm.createContext(sandbox);

src += `
;globalThis.__T = {
  Eg: typeof Eg !== 'undefined' ? Eg : null,
  ha: typeof ha !== 'undefined' ? ha : null,
  kg: typeof kg !== 'undefined' ? kg : null,
  Ps: typeof Ps !== 'undefined' ? Ps : null,
};
`;
try {
  vm.runInContext(src, sandbox, { timeout: 20000 });
} catch (e) {
  console.log(JSON.stringify({ fatal: 'vm load failed: ' + (e && e.message) }));
  process.exit(3);
}
const T = sandbox.__T;
windowMock.__piConsoleEnabled = false;
const requests = Object.create(null);
function count(path) { requests[path] = (requests[path] || 0) + 1; }

const server = http.createServer((req, res) => {
  const path = req.url.replace(/^\/v1/, '');
  count(path);
  req.resume();
  if (path === '/complete') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.write('data: {"choices":[{"delta":{"content":"hello "},"finish_reason":null}]}\n\n');
    res.write('data: {"choices":[{"delta":{"content":"world"},"finish_reason":null}]}\n\n');
    res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n');
    res.write('data: {"usage":{"prompt_tokens":11,"completion_tokens":2,"total_tokens":13}}\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }
  if (path === '/tool') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.write('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"read","arguments":"{\\"path\\":"}}]}}]}\n\n');
    res.write('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"a.txt\\"}"}}]}}]}\n\n');
    res.write('data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end('{"error":"not found"}');
});

const results = [];
globalThis.__unhandled = [];
process.on('unhandledRejection', (e) => {
  globalThis.__unhandled.push(String((e && e.message) || e));
});
function check(name, pass, detail) {
  results.push({ name, pass: !!pass, detail: detail === undefined || detail === null ? '' : String(detail) });
}

function cfg(baseUrl) {
  return {
    format: 'openai', baseUrl, model: 'deepseek-flash',
    apiKey: 'test-only', tools: 'native', maxTokens: 8192, contextWindow: 65536,
    temperature: 0, providerId: 'v35-test', rpm: {},
    streamMode: 'native',
  };
}
const msgs = () => [{ role: 'user', content: 'hi', timestamp: 1 }];

let scenario = '/complete';
const LIVE_NONE = 'delete window.__piLive;';
const LIVE_OK = `
  window.__hookCalls = 0; window.__hookTypes = [];
  window.__piLive = function (ev) { window.__hookCalls++; window.__hookTypes.push(ev && ev.type); };
`;
const LIVE_THROW_FIRST = `
  window.__hookCalls = 0; window.__hookTypes = [];
  window.__piLive = function (ev) {
    window.__hookCalls++; window.__hookTypes.push(ev && ev.type);
    if (window.__hookCalls === 1) throw new TypeError("Cannot read properties of null (reading 'querySelector')");
  };
`;
const LIVE_THROW_ALL = `
  window.__hookCalls = 0; window.__hookTypes = [];
  window.__piLive = function (ev) {
    window.__hookCalls++; window.__hookTypes.push(ev && ev.type);
    throw new TypeError("Cannot read properties of null (reading 'querySelector')");
  };
`;
const LIVE_THROW_TOOL = `
  window.__hookCalls = 0; window.__hookTypes = [];
  window.__piLive = function (ev) {
    window.__hookCalls++; window.__hookTypes.push(ev && ev.type);
    if (String(ev && ev.type).indexOf('toolcall') === 0) throw new Error('render failed');
  };
`;
const LIVE_NONFN = `window.__hookCalls = 0; window.__piLive = { not: 'a function' };`;

async function run(path, liveSetup, opts) {
  opts = opts || {};
  scenario = path;
  vm.runInContext(liveSetup || LIVE_NONE, sandbox);
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const controller = new AbortController();
  const streamFn = T.Eg(() => cfg(baseUrl));
  const it = streamFn(null, { messages: msgs() }, { signal: controller.signal, sessionId: 'v35' });
  const events = [];
  const started = Date.now();
  const timer = opts.harnessTimeout || 5000;
  let timerId, timedOut = false;
  const timeout = new Promise((resolve) => {
    timerId = setTimeout(() => { timedOut = true; resolve(); }, timer);
  });
  try {
    await Promise.race([
      (async () => { for await (const ev of it) events.push(ev); })(),
      timeout,
    ]);
  } catch (e) {
    timedOut = true;
    events.push({ type: '__harness_error', error: String((e && e.message) || e) });
  } finally {
    clearTimeout(timerId);
  }
  return {
    events,
    timedOut,
    elapsed: Date.now() - started,
    hookCalls: windowMock.__hookCalls || 0,
    hookTypes: (windowMock.__hookTypes || []).slice(),
    unhandled: (globalThis.__unhandled || []).slice(),
  };
}

function types(events) { return events.map(e => e.type); }
function lastPartial(events) {
  for (let i = events.length - 1; i >= 0; i--) if (events[i].partial) return events[i].partial;
  return null;
}
function textOf(events) {
  const p = lastPartial(events);
  return p && Array.isArray(p.content) ? p.content.filter(c => c.type === 'text').map(c => c.text).join('') : '';
}
function toolCallOf(events) {
  const p = lastPartial(events);
  if (!p || !Array.isArray(p.content)) return null;
  const t = p.content.find(c => c.type === 'toolCall');
  return t || null;
}
function doneEvent(events) {
  for (let i = events.length - 1; i >= 0; i--) if (events[i].type === 'done') return events[i];
  return null;
}
function guard() {
  const g = windowMock.__piLiveGuard || {};
  return {
    dropped: Number(g.dropped || 0), trips: Number(g.trips || 0),
    rounds: Number(g.rounds || 0), lastError: String(g.lastError || ''),
  };
}

(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const realFetch = globalThis.fetch;
    const proxyPort = server.address().port;
    fetchBridge.impl = (url, init) => {
      if (String(url) === '/api/proxy') {
        const p = JSON.parse(init.body);
        return realFetch(`http://127.0.0.1:${proxyPort}/v1${scenario}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(p.body || {}),
          signal: init.signal,
        });
      }
      return realFetch(url, init);
    };
    sandbox.setTimeout = sandbox.__realSetTimeout;
    sandbox.clearTimeout = sandbox.__realClearTimeout;
    vm.runInContext('window.__piRetryCfg = { max: 0, base: 1, factor: 1, cap: 1, jitter: 0, ceiling: 1 };', sandbox);
    vm.runInContext('window.__piStreamIdleMs = 5000;', sandbox);

    // T1 无 __piLive
    let r = await run('/complete', LIVE_NONE);
    const noHookEvents = r.events.length;
    check('T1 无 hook → 文本完整', textOf(r.events) === 'hello world', 'text=' + JSON.stringify(textOf(r.events)));
    check('T1 无 hook → 只 1 次请求', requests['/complete'] === 1, 'requests=' + requests['/complete']);
    check('T1 无 hook → 无 error 事件', !types(r.events).includes('error'), types(r.events).join(','));

    // T2 正常 hook
    let before = requests['/complete'] || 0;
    r = await run('/complete', LIVE_OK);
    check('T2 正常 hook → 文本完整', textOf(r.events) === 'hello world', 'text=' + JSON.stringify(textOf(r.events)));
    check('T2 正常 hook → 只 1 次请求', (requests['/complete'] - before) === 1, 'delta=' + (requests['/complete'] - before));
    check('T2 正常 hook → 逐事件回调', r.hookCalls === r.events.length && r.hookCalls > 0, 'calls=' + r.hookCalls + ' events=' + r.events.length);

    // T3 首个事件抛错
    before = requests['/complete'] || 0;
    r = await run('/complete', LIVE_THROW_FIRST);
    check('T3 首事件抛错 → 仍 ok 且文本完整', textOf(r.events) === 'hello world', 'text=' + JSON.stringify(textOf(r.events)));
    check('T3 首事件抛错 → 不降级非流式（只 1 次请求）', (requests['/complete'] - before) === 1, 'delta=' + (requests['/complete'] - before));
    check('T3 首事件抛错 → 无 error 事件', !types(r.events).includes('error'), types(r.events).join(','));
    check('T3 首事件抛错 → 无未捕获 rejection', r.unhandled.length === 0, JSON.stringify(r.unhandled));

    // T4 每个事件都抛错
    before = requests['/complete'] || 0;
    r = await run('/complete', LIVE_THROW_ALL);
    const throwAllEvents = r.events.length;
    check('T4 全抛错 → 仍 ok 且文本完整', textOf(r.events) === 'hello world', 'text=' + JSON.stringify(textOf(r.events)));
    check('T4 全抛错 → 只 1 次请求', (requests['/complete'] - before) === 1, 'delta=' + (requests['/complete'] - before));
    check('T4 全抛错 → 事件数量不丢（与无 hook 一致）', throwAllEvents === noHookEvents, 'throwAll=' + throwAllEvents + ' none=' + noHookEvents);
    const g4 = guard();
    check('T4 全抛错 → 有界重试（熔断）', r.hookCalls > 0 && r.hookCalls <= 3, 'hookCalls=' + r.hookCalls);
    check('T4 全抛错 → 可观测计数', g4.dropped >= 1 && g4.trips >= 1, JSON.stringify(g4));
    check('T4 全抛错 → 无未捕获 rejection', r.unhandled.length === 0, JSON.stringify(r.unhandled));

    // T5 toolcall 事件抛错
    before = requests['/tool'] || 0;
    r = await run('/tool', LIVE_THROW_TOOL);
    const tc = toolCallOf(r.events);
    check('T5 toolcall 事件抛错 → 仍产生 toolCall', !!tc, types(r.events).join(','));
    check('T5 工具名/参数完整', !!tc && tc.name === 'read' && JSON.stringify(tc.arguments) === '{"path":"a.txt"}', tc ? tc.name + ' ' + JSON.stringify(tc.arguments) : 'null');
    check('T5 toolcall 抛错 → 只 1 次请求', (requests['/tool'] - before) === 1, 'delta=' + (requests['/tool'] - before));

    // T6 truthy 非函数
    before = requests['/complete'] || 0;
    r = await run('/complete', LIVE_NONFN);
    check('T6 hook 非函数 → 不抛且文本完整', textOf(r.events) === 'hello world' && !types(r.events).includes('error'), types(r.events).join(','));
    check('T6 hook 非函数 → 只 1 次请求', (requests['/complete'] - before) === 1, 'delta=' + (requests['/complete'] - before));

    // T7 enabled=false：子代理路径不触发 hook
    vm.runInContext(LIVE_THROW_ALL, sandbox);
    scenario = '/complete';
    before = requests['/complete'] || 0;
    {
      const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
      const c = new AbortController();
      const R = await T.ha(cfg(baseUrl), '', [], msgs(), false, c.signal);
      check('T7 子代理路径（enabled=false）不调用 hook', (windowMock.__hookCalls || 0) === 0 && R.result.state === 'ok', 'calls=' + windowMock.__hookCalls + ' state=' + R.result.state);
      check('T7 子代理路径仍只 1 次请求', (requests['/complete'] - before) === 1, 'delta=' + (requests['/complete'] - before));
    }

    // T8 抛错后 done/stopReason 正常
    r = await run('/complete', LIVE_THROW_ALL);
    const d = doneEvent(r.events);
    check('T8 抛错后仍有 done 事件', !!d, types(r.events).join(','));
    check('T8 stopReason=stop', !!d && d.message && d.message.stopReason === 'stop', d && d.message && d.message.stopReason);
    check('T8 usage 未丢失', !!d && d.message && d.message.usage && d.message.usage.input === 11, d && d.message && JSON.stringify(d.message.usage));

    // T9/T10 阈值：maxErrors=1 → 只尝试 1 次
    vm.runInContext('window.__piLiveGuardCfg = { maxErrors: 1 };', sandbox);
    r = await run('/complete', LIVE_THROW_ALL);
    check('T10 maxErrors=1 → 只尝试 1 次', r.hookCalls === 1, 'calls=' + r.hookCalls);
    // 0 被夹到 1
    vm.runInContext('window.__piLiveGuardCfg = { maxErrors: 0 };', sandbox);
    r = await run('/complete', LIVE_THROW_ALL);
    check('T10 maxErrors=0 被夹到 1', r.hookCalls === 1, 'calls=' + r.hookCalls);
    // 正常 hook 不受熔断配置影响
    vm.runInContext('window.__piLiveGuardCfg = { maxErrors: 1 };', sandbox);
    r = await run('/complete', LIVE_OK);
    check('T10 正常 hook 不被阈值限制', r.hookCalls === r.events.length && r.hookCalls > 0, 'calls=' + r.hookCalls);

    // T11 抛错/不抛错事件序列一致
    const a = await run('/complete', LIVE_OK);
    const b = await run('/complete', LIVE_THROW_ALL);
    check('T11 事件类型序列一致', types(a.events).join(',') === types(b.events).join(','), types(a.events).join(',') + ' vs ' + types(b.events).join(','));

  } catch (e) {
    check('harness 执行', false, 'exception: ' + (e && e.stack || e));
  } finally {
    server.close();
  }
  console.log(JSON.stringify({ results }, null, 1));
})();
"""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--js", required=True)
    ap.add_argument("--out", default=None, help="报告输出目录（CI 用）")
    args = ap.parse_args()

    js_path = str(Path(args.js).resolve())
    text = Path(js_path).read_text(encoding="utf-8")

    static = []
    static.append(("S1 存在 v35 渲染回调隔离函数", "__piLiveSink" in text))
    static.append(("S2 push 不再内联直调 __piLive", "i && window.__piLive && window.__piLive(h)" not in text))
    static.append(("S3 事件快照在 hook 之后无条件执行", "__live(h);\n        l.push(__piSnapEvent(h));" in text))
    static.append(("S4 try/catch 包裹 hook", "catch (err)" in text and "__piLiveGuard.dropped++" in text))
    static.append(("S5 有界熔断 + 夹取配置", "__piLiveMaxErrors" in text and "Math.max(1, Math.min(v, 100))" in text))
    static.append(("S6 可观测导出", "window.__piLiveGuard = __piLiveGuard" in text))
    static.append(("S7 v35 版本标记", "__piLiveIsolationV35" in text))

    p = subprocess.run(["node", "-e", HARNESS, js_path], capture_output=True, text=True, timeout=180)
    if p.returncode not in (0, 2):
        print("harness stderr:", p.stderr[:4000])
    data = None
    if p.stdout.strip():
        try:
            data = json.loads(p.stdout)
        except Exception:
            pass
    if not data:
        print("raw stdout:", p.stdout[:2000])
        print("stderr:", p.stderr[:4000])
        print("FATAL: harness 未产出结果")
        return 3
    if "fatal" in data:
        print("FATAL:", data["fatal"])
        return 2

    rows = data["results"]
    for name, ok in static:
        rows.append({"name": name, "pass": ok, "detail": "static"})
    passed = sum(1 for r in rows if r["pass"])
    print("=== v35 流式渲染回调隔离回测 ===")
    for r in rows:
        print(("[PASS]" if r["pass"] else "[FAIL]"), r["name"], "-", r.get("detail", ""))
    print("\n结果: %d/%d PASS" % (passed, len(rows)))

    if args.out:
        out = Path(args.out)
        out.mkdir(parents=True, exist_ok=True)
        js_name = Path(js_path).name
        md = [
            "# one-agent v35 · 流式实时渲染回调隔离回测报告",
            "",
            "- 产物: `%s`" % js_name,
            "- 上游: 本机 HTTP/1.1 真实 SSE（文本流 / 工具调用流）",
            "- 结果: **%d/%d PASS**" % (passed, len(rows)),
            "",
            "| 用例 | 结果 | 明细 |",
            "| --- | --- | --- |",
        ]
        for r in rows:
            md.append("| %s | %s | %s |" % (r["name"], "PASS" if r["pass"] else "FAIL", str(r.get("detail", "")).replace("|", "\\|")))
        md += [
            "",
            "## 覆盖点",
            "",
            "1. `window.__piLive` 抛错不再冒泡进 `kg()/Ps()`，不会把已流出的内容判成 error。",
            "2. 不再触发 `Eg()` 的非流式降级：同一轮只发 1 次上游请求（旧产物 2 次）。",
            "3. 事件快照 `l.push(__piSnapEvent(h))` 无条件执行，抛错不丢事件、不丢文本/工具参数。",
            "4. 渲染回调失败有界熔断（默认 3 次，`window.__piLiveGuardCfg.maxErrors` 夹取 1..100），",
            "   `window.__piLiveGuard` 暴露 dropped/trips/rounds/lastError 供线上排查。",
            "5. `enabled=false` 的子代理路径完全不触碰渲染通道。",
            "",
        ]
        (out / "report.md").write_text("\n".join(md), encoding="utf-8")
        print("report:", out / "report.md")
    return 0 if passed == len(rows) else 1


if __name__ == "__main__":
    raise SystemExit(main())
