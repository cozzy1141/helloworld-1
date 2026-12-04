#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v32 流式空闲看门狗回测（真实本机 TCP 半开连接 + 真实产物）

用 Node 起一个 HTTP/1.1 流式服务，向产物里的真实 Eg()/ha()/kg() 发请求：

  1. 正常完整 SSE                         → ok，不误报
  2. 分片间隔 < 空闲阈值                    → ok（证明每个 chunk 会重置计时）
  3. 首字节后上游静默（socket 不关）        → error + 「空闲超时」，保留已流出文本，
                                             只请求 1 次，不降级非流式
  4. 工具参数中途静默                       → error，不产生 toolcall_end（禁止执行残缺参数）
  5. 首字节前上游静默                       → error + 「响应超时」，不降级非流式
  6. 用户主动 abort                         → aborted，不误报超时
  7. 阈值夹取（100ms → 250ms）              → 看门狗仍生效
  8. 静态检查：TTFB 定时器已改为 per-chunk 重置，且超时走同一 ni() 状态

用法：
  python3 tests/stream_idle_backtest.py --js tests/fixtures/legacy-index/index-<hash>.js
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
  Qe: typeof Qe !== 'undefined' ? Qe : null,
  Kn: typeof Kn !== 'undefined' ? Kn : null,
};
`;
try {
  vm.runInContext(src, sandbox, { timeout: 20000 });
} catch (e) {
  console.log(JSON.stringify({ fatal: 'vm load failed: ' + (e && e.message) }));
  process.exit(3);
}
const T = sandbox.__T;
windowMock.__piLive = null;
windowMock.__piConsoleEnabled = false;
const enc = new TextEncoder();

const requests = Object.create(null);
function count(path) { requests[path] = (requests[path] || 0) + 1; }

const server = http.createServer((req, res) => {
  const path = req.url.replace(/^\/v1/, '');
  count(path);
  req.resume();
  if (path === '/complete') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.write('data: {"choices":[{"delta":{"content":"hello"},"finish_reason":null}]}\n\n');
    res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }
  if (path === '/drip') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const parts = ['a', 'b', 'c', 'd', 'e'];
    let i = 0;
    const tick = () => {
      if (i < parts.length) {
        res.write(`data: {"choices":[{"delta":{"content":"${parts[i]}"},"finish_reason":null}]}\n\n`);
        i++;
        setTimeout(tick, 60);
      } else {
        res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n');
        res.write('data: [DONE]\n\n');
        res.end();
      }
    };
    setTimeout(tick, 20);
    return;
  }
  if (path === '/stall-text') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.write('data: {"choices":[{"delta":{"content":"partial"},"finish_reason":null}]}\n\n');
    // 故意不 end / 不再写：模拟 NAT/代理半开，socket 保持打开但无数据
    return;
  }
  if (path === '/stall-tool') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.write('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_x","type":"function","function":{"name":"read","arguments":"{\\"path\\":\\""}}]}}]}\n\n');
    return;
  }
  if (path === '/stall-before') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end('{"error":"not found"}');
});

const results = [];
function check(name, pass, detail) {
  results.push({ name, pass: !!pass, detail: detail === undefined || detail === null ? '' : String(detail) });
}

function cfg(baseUrl) {
  return {
    format: 'openai', baseUrl, model: 'deepseek-flash',
    apiKey: 'test-only', tools: 'native', maxTokens: 8192, contextWindow: 65536,
    temperature: 0, providerId: 'v32-test', rpm: {},
    streamMode: 'native',
  };
}
const msgs = () => [{ role: 'user', content: 'hi', timestamp: 1 }];

let scenario = '/complete';
async function run(path, opts) {
  opts = opts || {};
  scenario = path;
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const controller = new AbortController();
  if (opts.userAbortAfter != null) {
    setTimeout(() => controller.abort(), opts.userAbortAfter);
  }
  const streamFn = T.Eg(() => cfg(baseUrl));
  const it = streamFn(null, { messages: msgs() }, { signal: controller.signal, sessionId: 'v32' });
  const events = [];
  const started = Date.now();
  const timer = opts.harnessTimeout || 5000;
  let timerId;
  const timeout = new Promise((_, reject) => {
    timerId = setTimeout(() => reject(new Error('harness timeout after ' + timer + 'ms')), timer);
  });
  try {
    await Promise.race([
      (async () => {
        for await (const ev of it) events.push(ev);
      })(),
      timeout,
    ]);
  } catch (e) {
    controller.abort();
    throw e;
  } finally {
    clearTimeout(timerId);
  }
  return { events, elapsed: Date.now() - started };
}

function types(events) { return events.map(e => e.type); }
function lastPartial(events) {
  for (let i = events.length - 1; i >= 0; i--) if (events[i].partial) return events[i].partial;
  return null;
}
function errorEvents(events) { return events.filter(e => e.type === 'error'); }
function textOf(events) {
  const p = lastPartial(events);
  return p && Array.isArray(p.content) ? p.content.filter(c => c.type === 'text').map(c => c.text).join('') : '';
}

(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const realFetch = globalThis.fetch;
    const proxyPort = server.address().port;
    fetchBridge.impl = (url, init) => {
      // 产物通过同源 /api/proxy 代取；回测把代理层的 payload 直接转发到本机
      // HTTP/1.1 流式服务，从而覆盖真实的半开 socket（而不是 mock reader）。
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
    vm.runInContext('window.__piStreamIdleMs = 700;', sandbox);

    // T1 正常完整流
    let r = await run('/complete');
    check('T1 完整流不误报', textOf(r.events) === 'hello' && !types(r.events).includes('error'), JSON.stringify(types(r.events)));
    check('T1 只请求 1 次', requests['/complete'] === 1, 'requests=' + requests['/complete']);

    // T2 分片间隔 60ms、阈值 700ms：每个 chunk 重置，正常完成
    r = await run('/drip');
    check('T2 分片间隔小于阈值 → 正常完成', textOf(r.events) === 'abcde' && !types(r.events).includes('error'), JSON.stringify(r.events.map(e => e.type)));
    check('T2 只请求 1 次', requests['/drip'] === 1, 'requests=' + requests['/drip']);

    // T3 首字节后静默
    r = await run('/stall-text', { harnessTimeout: 4000 });
    let errs = errorEvents(r.events);
    check('T3 静默 → error 事件', errs.length >= 1, 'types=' + types(r.events).join(','));
    check('T3 文案为「空闲超时」', errs.some(e => /空闲超时/.test(String((e.error && e.error.errorMessage) || e.reason || ''))), JSON.stringify(errs.map(e => e.error && e.error.errorMessage)));
    check('T3 保留已流出文本', textOf(r.events) === 'partial', 'text=' + textOf(r.events));
    check('T3 不产生 done', !types(r.events).includes('done'), 'has done');
    check('T3 不降级非流式（只 1 次请求）', requests['/stall-text'] === 1, 'requests=' + requests['/stall-text']);
    check('T3 在阈值附近结束（<4s）', r.elapsed < 4000, 'elapsed=' + r.elapsed);

    // T4 工具参数中途静默
    r = await run('/stall-tool', { harnessTimeout: 4000 });
    errs = errorEvents(r.events);
    check('T4 工具参数静默 → error', errs.length >= 1, 'types=' + types(r.events).join(','));
    check('T4 不产生 toolcall_end（禁止执行残缺参数）', !types(r.events).includes('toolcall_end'), types(r.events).join(','));
    check('T4 只请求 1 次', requests['/stall-tool'] === 1, 'requests=' + requests['/stall-tool']);

    // T5 首字节前静默
    r = await run('/stall-before', { harnessTimeout: 4000 });
    errs = errorEvents(r.events);
    check('T5 首字节前静默 → error', errs.length >= 1, 'types=' + types(r.events).join(','));
    check('T5 文案为「响应超时」', errs.some(e => /响应超时/.test(String((e.error && e.error.errorMessage) || e.reason || ''))), JSON.stringify(errs.map(e => e.error && e.error.errorMessage)));
    check('T5 不降级非流式（只 1 次请求）', requests['/stall-before'] === 1, 'requests=' + requests['/stall-before']);

    // T6 用户主动 abort
    r = await run('/stall-text', { userAbortAfter: 150, harnessTimeout: 4000 });
    errs = errorEvents(r.events);
    check('T6 用户 abort 仍为 aborted', errs.some(e => String(e.reason) === 'aborted') && !errs.some(e => /超时/.test(String((e.error && e.error.errorMessage) || ''))), JSON.stringify(errs.map(e => [e.reason, e.error && e.error.errorMessage])));

    // T7 低于下限的配置被夹到 250ms
    vm.runInContext('window.__piStreamIdleMs = 100;', sandbox);
    r = await run('/stall-before', { harnessTimeout: 4000 });
    check('T7 阈值 100ms 被夹到 250ms 后仍超时', errorEvents(r.events).length >= 1 && r.elapsed >= 200, 'elapsed=' + r.elapsed + ' types=' + types(r.events).join(','));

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
    static.append(("S1 存在空闲阈值函数", "function __piStreamIdleMs()" in text))
    static.append(("S2 默认仍为 45s", "return Number.isFinite(v) && v > 0 ? Math.max(250, Math.min(v, 300000)) : vg;" in text))
    static.append(("S3 进度回调改为重新计时（不再 clearTimeout）", "__arm" in text and "R = await ha(r, d, u, h, !0, k.signal, __arm);" in text))
    static.append(("S4 ha 返回同一个 ni() 的 emitError", "emitError: (m, k) => d.error(m, k)," in text))
    static.append(("S5 超时显式 error 终态", "响应流空闲超时" in text and "响应超时" in text))
    static.append(("S6 超时不再进入非流式降级（分支内 return）", text.find("if (_ && !o?.aborted)") >= 0 and text.find("Wi(i, R.events);\n              return;\n            }\n            if (R.result.state === \"aborted\"") >= 0))
    static.append(("S7 v32 版本标记", "__piStreamIdleV32" in text))
    static.append(("S8 旧的一次性 TTFB 回调已移除", "() => clearTimeout(P)" not in text))

    p = subprocess.run(["node", "-e", HARNESS, js_path], capture_output=True, text=True, timeout=120)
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
    print("=== v32 流式空闲看门狗回测 ===")
    for r in rows:
        print(("[PASS]" if r["pass"] else "[FAIL]"), r["name"], "-", r.get("detail", ""))
    print("\n结果: %d/%d PASS" % (passed, len(rows)))

    if args.out:
        out = Path(args.out)
        out.mkdir(parents=True, exist_ok=True)
        js_name = Path(js_path).name
        md = [
            "# one-agent v32 · 流式空闲看门狗回测报告",
            "",
            "- 产物: `%s`" % js_name,
            "- 上游: 本机 HTTP/1.1 真实 socket（正常/分片/半开静默/工具参数静默/首字节前静默）",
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
            "1. 完整流与正常分片流不误报；每个 chunk 都会重置空闲计时。",
            "2. 首字节后上游静默（socket 保持打开）→ `error`，文案含「空闲超时」，保留已流出文本，只请求 1 次。",
            "3. 工具参数中途静默 → `error`，不产生 `toolcall_end`，禁止带残缺参数执行工具。",
            "4. 首字节前静默 → `error`，文案含「响应超时」，不再降级非流式重复请求。",
            "5. 用户主动 abort 仍为 `aborted`，不误报超时；阈值下限 250ms 夹取生效。",
            "",
        ]
        (out / "report.md").write_text("\n".join(md), encoding="utf-8")
        print("report:", out / "report.md")
    return 0 if passed == len(rows) else 1


if __name__ == "__main__":
    raise SystemExit(main())
