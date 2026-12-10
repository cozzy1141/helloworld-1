#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v34 工具执行超时与取消传播回测（真实产物 + 真实内核循环 + 本机 SSE）

覆盖：
  1. 工具永不 resolve → 不再挂死，按超时收尾并回填可读错误
  2. 工具执行中 agent.abort() → 立即收尾为「已中止」，且信号传播到工具
  3. 快工具在超时阈值内 → 正常成功，不误杀
  4. 慢工具超过阈值 → 超时错误 + 工具侧收到 abort 信号
  5. tool.timeoutMs 逐工具覆盖 → 长工具不被默认阈值误杀
  6. 并行批次中一个工具挂死 → 其余工具不受影响，批次按时收尾
  7. 超时后模型能拿到错误结果并继续下一轮（请求数从 1 变 2）
  8. 阈值夹取（window.__piToolTimeoutMs 过小 → 抬到下限）
  9. 超时后被放弃的工具后续抛错 → 不产生 unhandledRejection
 10. tool.timeoutMs = 0 → 该工具关闭超时（长任务可显式豁免）
 11. 静态检查：超时判定在真实 execute 之外、信号合并在 execute 之内
 12. 放弃等待时进度回填 promise 抛错（订阅者炸）→ 不产生 unhandledRejection

用法：
  python3 tests/tool_timeout_backtest.py \
      --js public/assets/index-<new>.js \
      [--baseline-js public/assets/index-<old>.js] \
      [--out reports/tool-timeout-v34]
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

const JS_PATH = process.argv[1];
let src = fs.readFileSync(JS_PATH, 'utf8');
function noop() {}
const storageMock = { getItem: () => null, setItem: noop, removeItem: noop, clear: noop, key: () => null, length: 0 };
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
  structuredClone, parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent,
  URL, URLSearchParams, AbortController, AbortSignal, btoa, atob,
  setTimeout, clearTimeout, setInterval: () => 0, clearInterval: noop,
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

// 被放弃的工具若在超时后抛错，必须被内部吞掉；这里记录是否有未处理拒绝。
const unhandled = [];
process.on('unhandledRejection', (e) => unhandled.push(String(e && e.message || e)));

src = `(function(){\n` + src + `\n;globalThis.__T = {
  Um: typeof Um !== 'undefined' ? Um : null,
  Eg: typeof Eg !== 'undefined' ? Eg : null,
  Je: typeof Je !== 'undefined' ? Je : null,
  Hi: typeof Hi !== 'undefined' ? Hi : null,
};\n})();`;
try { vm.runInContext(src, sandbox, { timeout: 30000 }); }
catch (e) { console.log(JSON.stringify({ fatal: 'vm load failed: ' + (e && e.stack || e) })); process.exit(3); }
const T = sandbox.__T;
sandbox.window.__piLive = null;
vm.runInContext('window.__piRetryCfg = { max: 0, base: 1, factor: 1, cap: 1, jitter: 0, ceiling: 1 };', sandbox);

let scenario = null;
let requestCount = 0;
let toolCalls = 0;
const observed = { sigAborted: false, sigAbortedAt: 0, startedAt: 0 };
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => body += c);
  req.on('end', () => {
    requestCount++;
    if (requestCount > 30) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end('{"error":"request cap"}');
      return;
    }
    const plan = scenario.plan || [];
    const step = plan[requestCount - 1];
    if (!step) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"FINAL"},"finish_reason":null}]}\n\n');
      res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n');
      res.write('data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":1,"total_tokens":11}}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    const calls = step.tools || [step];
    const deltas = calls.map((c, i) => ({ index: i, id: 'call_' + requestCount + '_' + i, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args || {}) } }));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: deltas }, finish_reason: null }] }) + '\n\n');
    res.write('data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n');
    res.write('data: {"choices":[],"usage":{"prompt_tokens":50,"completion_tokens":10,"total_tokens":60}}\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
  });
});

function cfg(baseUrl) {
  return { format: 'openai', baseUrl, model: 'deepseek-flash', apiKey: 'test-only', tools: 'native',
    maxTokens: 4096, contextWindow: 65536, temperature: 0, providerId: 'v34-test', rpm: {},
    streamMode: 'native' };
}
function watchSignal(sig) {
  if (sig && typeof sig.addEventListener === 'function') {
    if (sig.aborted) { observed.sigAborted = true; observed.sigAbortedAt = Date.now() - observed.startedAt; }
    else sig.addEventListener('abort', () => {
      observed.sigAborted = true; observed.sigAbortedAt = Date.now() - observed.startedAt;
    });
  }
}
function makeTools(mode, toolTimeoutMs) {
  const tools = [];
  const base = { name: 'read', description: 'read a file',
    parameters: { type: 'object', properties: { path: { type: 'string' } } },
    async execute(id, args) { toolCalls++; return T.Je('same-content'); } };
  if (mode === 'fast') {
    tools.push({ ...base, name: 'read' });
  } else if (mode === 'hang') {
    tools.push({ ...base, name: 'read', async execute(id, args, sig) {
      toolCalls++; watchSignal(sig); await new Promise(() => {}); } });
  } else if (mode === 'hangEmit') {
    tools.push({ ...base, name: 'read', async execute(id, args, sig, onUpdate) {
      toolCalls++; watchSignal(sig);
      onUpdate({ partial: 'partial-before-hang' });
      await new Promise(() => {}); } });
  } else if (mode === 'hangReject') {
    tools.push({ ...base, name: 'read', async execute(id, args, sig) {
      toolCalls++; watchSignal(sig);
      await new Promise(r => setTimeout(r, 900));
      throw new Error('late failure after timeout');
    } });
  } else if (mode === 'slow') {
    const delay = scenario.delayMs || 1500;
    tools.push({ ...base, name: 'read', async execute(id, args, sig) {
      toolCalls++; watchSignal(sig);
      await new Promise(r => setTimeout(r, delay));
      return T.Je('slow-done');
    } });
  }
  if (mode === 'parallelHang') {
    tools.length = 0;
    tools.push({ ...base, name: 'read', async execute() { toolCalls++; return T.Je('fast-a'); } });
    tools.push({ ...base, name: 'search', parameters: { type: 'object', properties: {} },
      async execute(id, args, sig) { toolCalls++; watchSignal(sig); await new Promise(() => {}); } });
    tools.push({ ...base, name: 'list', parameters: { type: 'object', properties: {} },
      async execute() { toolCalls++; return T.Je('fast-b'); } });
  }
  if (toolTimeoutMs !== undefined) tools[0].timeoutMs = toolTimeoutMs;
  return tools;
}
async function run(opts) {
  scenario = opts;
  requestCount = 0;
  toolCalls = 0;
  observed.sigAborted = false;
  observed.sigAbortedAt = 0;
  observed.startedAt = Date.now();
  unhandled.length = 0;
  vm.runInContext('delete window.__piToolTimeoutMs; delete window.__piToolTimeoutStats;', sandbox);
  if (opts.cfgMs !== undefined) vm.runInContext('window.__piToolTimeoutMs = ' + JSON.stringify(opts.cfgMs) + ';', sandbox);
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const events = [];
  const agent = new T.Um({
    initialState: {
      messages: [
        { role: 'system', content: opts.system || 'You are a test agent.', timestamp: 1 },
        { role: 'user', content: opts.prompt || 'go', timestamp: 2 },
      ],
      tools: makeTools(opts.mode || 'fast', opts.toolTimeoutMs),
      model: T.Hi(cfg(baseUrl)),
      thinkingLevel: 'off',
    },
    streamFn: T.Eg(() => cfg(baseUrl)),
    toolExecution: opts.toolExecution || 'sequential',
  });
  agent.subscribe(ev => events.push(ev));
  // 订阅者抛错会让「进度回填」promise 迟到 reject，必须被内核收口。
  if (opts.throwOnUpdate)
    agent.subscribe(ev => { if (ev.type === 'tool_execution_update') throw new Error('subscriber boom'); });
  const t0 = Date.now();
  let hung = false;
  const limit = opts.harnessTimeout || 3000;
  const p = agent.prompt('go').catch(() => {});
  if (opts.abortAfter) setTimeout(() => { try { agent.abort(); } catch (e) {} }, opts.abortAfter);
  await Promise.race([p, new Promise(r => setTimeout(() => { hung = true; r(); }, limit))]);
  const elapsed = Date.now() - t0;
  const ends = events.filter(e => e.type === 'tool_execution_end');
  const textOf = (e) => e.result && e.result.content && Array.isArray(e.result.content)
    ? e.result.content.map(c => c.text || '').join('') : '';
  const timeoutEnds = ends.filter(e => /执行超时/.test(textOf(e)));
  const abortEnds = ends.filter(e => /中止|Operation aborted/.test(textOf(e)));
  const last = events.filter(e => e.type === 'message_end').slice(-1)[0];
  const finalText = last && last.message && Array.isArray(last.message.content)
    ? last.message.content.filter(c => c.type === 'text').map(c => c.text).join('') : '';
  let stats = null;
  try { stats = sandbox.window.__piToolTimeoutStats || null; } catch (e) {}
  // 迟到 reject 的 unhandledRejection 在下一个事件轮次才上报，先放一拍再取证。
  await new Promise(r => setTimeout(r, 60));
  return {
    elapsed, requests: requestCount, toolCalls,
    execStart: events.filter(e => e.type === 'tool_execution_start').length,
    execEnd: ends.length,
    toolErrors: ends.filter(e => e.isError).length,
    timeoutEnds: timeoutEnds.length,
    abortEnds: abortEnds.length,
    terminateFlags: ends.filter(e => e.result && e.result.terminate === true).length,
    okEnds: ends.filter(e => !e.isError).length,
    agentEnd: events.filter(e => e.type === 'agent_end').length,
    hung, finalText, stats,
    sigAborted: observed.sigAborted, sigAbortedAt: observed.sigAbortedAt,
    unhandled: unhandled.slice(),
    timeoutText: timeoutEnds.map(textOf)[0] || '',
  };
}

(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  fetchBridge.impl = (url, init) => {
    if (String(url) === '/api/proxy') {
      const p = JSON.parse(init.body);
      return globalThis.fetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(p.body || {}), signal: init.signal,
      });
    }
    return globalThis.fetch(url, init);
  };
  const out = [];
  const one = (name, args) => ({ name: 'read', args: { path: '/workspace/x.txt' } });
  try {
    out.push(['T1 工具挂死', await run({ plan: [one()], mode: 'hang', cfgMs: 400 })]);
    out.push(['T2 执行中中止', await run({ plan: [one()], mode: 'hang', cfgMs: 3000, abortAfter: 300 })]);
    out.push(['T3 快工具', await run({ plan: [one()], mode: 'fast', cfgMs: 400 })]);
    out.push(['T4 慢工具超时', await run({ plan: [one()], mode: 'slow', delayMs: 1500, cfgMs: 400 })]);
    out.push(['T5 逐工具覆盖', await run({ plan: [one()], mode: 'slow', delayMs: 800, cfgMs: 400, toolTimeoutMs: 2000 })]);
    out.push(['T6 并行含挂死', await run({ plan: [{ tools: [
      { name: 'read', args: {} }, { name: 'search', args: {} }, { name: 'list', args: {} },
    ] }], mode: 'parallelHang', cfgMs: 400, toolExecution: 'parallel', harnessTimeout: 3000 })]);
    out.push(['T7 超时后继续', await run({ plan: [one()], mode: 'hang', cfgMs: 400 })]);
    out.push(['T8 阈值夹取', await run({ plan: [one()], mode: 'slow', delayMs: 60, cfgMs: 1 })]);
    out.push(['T9 迟到抛错', await run({ plan: [one()], mode: 'hangReject', cfgMs: 400, harnessTimeout: 2500 })]);
    out.push(['T10 显式豁免', await run({ plan: [one()], mode: 'slow', delayMs: 700, cfgMs: 300, toolTimeoutMs: 0 })]);
    out.push(['T11 进度回填迟到抛错', await run({ plan: [one()], mode: 'hangEmit', cfgMs: 400,
      throwOnUpdate: true, harnessTimeout: 2500 })]);
  } catch (e) {
    out.push(['harness', { harnessError: [String(e && e.stack || e)] }]);
  }
  server.close();
  console.log(JSON.stringify({ results: out }, null, 1));
  process.exit(0);
})();
"""


def static_checks(js_path: Path):
    text = js_path.read_text(encoding="utf-8")
    checks = []

    def add(name, ok, detail=""):
        checks.append({"name": name, "pass": bool(ok), "detail": str(detail)[:300]})

    add("S1 v34 版本标记存在", "__piToolTimeoutV34" in text)
    add("S2 存在超时阈值读取函数", "function __piToolTimeoutMs(" in text)
    add("S3 默认阈值 300s", "300000" in text)
    ql = text.find("async function Ql(")
    add("S4 Ql 存在", ql > 0)
    exe = text.find("t.tool.execute(", ql) if ql > 0 else -1
    race = text.find("__piToolRace(", ql) if ql > 0 else -1
    add("S5 Ql 用竞争包装真实执行（不再直接 await execute）",
        race > 0 and "const l = await t.tool.execute(" not in text[ql:ql + 2000],
        f"race={race}")
    add("S6 传给工具的是合并信号", "__piToolSignal(e, __ms)" in text and "__sig.signal" in text)
    add("S7 迟到拒绝被吞掉", "__exec.catch(() => {});" in text[ql:ql + 2000])
    add("S7b 进度回填在放弃等待时也收口", "Promise.all(s).catch(() => {})" in text[ql:ql + 2000])
    add("S8 逐工具 timeouts 覆盖",
        all(k in text for k in ["timeoutMs: 900000", "timeoutMs: 1800000", "timeoutMs: 0"]))
    add("S9 允许 0 表示关闭（不夹取）", "if (v <= 0) return 0;" in text)
    add("S10 关键函数未被破坏", all(k in text for k in ["function Eg(", "async function Ps(", "function ha(", "async function Yl(", "async function Xl(", "__piLoopGuardCheck"]))
    return checks


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--js", required=True)
    ap.add_argument("--baseline-js")
    ap.add_argument("--out")
    args = ap.parse_args()

    js_path = Path(args.js)
    node = subprocess.run(["node", "-e", HARNESS, str(js_path)], capture_output=True, text=True, timeout=240)
    if node.returncode != 0:
        print(node.stdout)
        print(node.stderr)
        return 2
    try:
        payload = json.loads(node.stdout)
    except Exception:
        print(node.stdout[:4000])
        print(node.stderr[:2000])
        return 2
    if payload.get("fatal"):
        print(payload["fatal"])
        return 2
    results = payload.get("results", [])
    by_name = {name: data for name, data in results}
    checks = static_checks(js_path)

    def add(name, ok, detail=""):
        checks.append({"name": name, "pass": bool(ok), "detail": str(detail)[:500]})

    t1 = by_name.get("T1 工具挂死", {})
    add("T1 不再挂死（harness 未触发上限）", t1.get("hung") is False, t1.get("hung"))
    add("T1 超时收尾 1 次", t1.get("timeoutEnds") == 1, t1)
    add("T1 结果为错误", t1.get("toolErrors") == 1, t1.get("toolErrors"))
    add("T1 错误文案含「执行超时」", "执行超时" in (t1.get("timeoutText") or ""), t1.get("timeoutText"))
    add("T1 不设 terminate（允许自我纠正）", t1.get("terminateFlags") == 0, t1.get("terminateFlags"))
    add("T1 超时后继续请求（2 次）", t1.get("requests") == 2, t1.get("requests"))
    add("T1 在 2s 内结束", (t1.get("elapsed") or 9999) < 2000, t1.get("elapsed"))
    add("T1 统计可观测", (t1.get("stats") or {}).get("count", 0) >= 1, t1.get("stats"))

    t2 = by_name.get("T2 执行中中止", {})
    add("T2 中止后 1.5s 内收尾", (t2.get("elapsed") or 9999) < 1500 and t2.get("hung") is False, t2.get("elapsed"))
    add("T2 结果为「已中止」", t2.get("abortEnds") == 1, t2)
    add("T2 中止信号传播到工具", t2.get("sigAborted") is True, t2.get("sigAborted"))
    add("T2 不产生超时误报", t2.get("timeoutEnds") == 0, t2.get("timeoutEnds"))

    t3 = by_name.get("T3 快工具", {})
    add("T3 快工具正常成功", t3.get("okEnds") == 1 and t3.get("toolErrors") == 0, t3)
    add("T3 正常拿到终答", (t3.get("finalText") or "") == "FINAL", t3.get("finalText"))
    add("T3 未误记超时", (t3.get("stats") or {}).get("count", 0) == 0, t3.get("stats"))

    t4 = by_name.get("T4 慢工具超时", {})
    add("T4 慢工具按阈值超时", t4.get("timeoutEnds") == 1, t4)
    add("T4 超时生效时间接近阈值（<1.2s）", (t4.get("elapsed") or 9999) < 1200, t4.get("elapsed"))
    add("T4 工具侧收到 abort 信号", t4.get("sigAborted") is True, t4.get("sigAbortedAt"))
    add("T4 记录实际阈值", (t4.get("stats") or {}).get("lastMs") == 400, t4.get("stats"))

    t5 = by_name.get("T5 逐工具覆盖", {})
    add("T5 逐工具 timeoutMs 生效（不被误杀）", t5.get("okEnds") == 1 and t5.get("timeoutEnds") == 0, t5)

    t6 = by_name.get("T6 并行含挂死", {})
    add("T6 并行批次完整收尾（3 个结果）", t6.get("execEnd") == 3, t6)
    add("T6 只有挂死那个超时", t6.get("timeoutEnds") == 1 and t6.get("okEnds") == 2, t6)
    add("T6 批次不挂死", t6.get("hung") is False and (t6.get("elapsed") or 9999) < 2500, t6.get("elapsed"))

    t7 = by_name.get("T7 超时后继续", {})
    add("T7 错误结果回填给模型（请求 2 次）", t7.get("requests") == 2, t7.get("requests"))
    add("T7 模型仍能给出终答", (t7.get("finalText") or "") == "FINAL", t7.get("finalText"))

    t8 = by_name.get("T8 阈值夹取", {})
    add("T8 过小阈值被抬到下限(100ms)", t8.get("okEnds") == 1 and t8.get("timeoutEnds") == 0, t8)

    t9 = by_name.get("T9 迟到抛错", {})
    add("T9 迟到抛错不产生 unhandledRejection", (t9.get("unhandled") or []) == [], t9.get("unhandled"))
    add("T9 超时结果仍然只报一次", t9.get("execEnd") == 1 and t9.get("timeoutEnds") == 1, t9)

    t10 = by_name.get("T10 显式豁免", {})
    add("T10 timeoutMs=0 关闭超时", t10.get("okEnds") == 1 and t10.get("timeoutEnds") == 0, t10)

    t11 = by_name.get("T11 进度回填迟到抛错", {})
    add("T11 进度回调抛错不产生 unhandledRejection", (t11.get("unhandled") or []) == [], t11.get("unhandled"))
    add("T11 挂死工具仍按时超时收尾", t11.get("hung") is False and t11.get("timeoutEnds") == 1
        and t11.get("toolErrors") == 1, t11)

    baseline = {}
    if args.baseline_js:
        node_b = subprocess.run(["node", "-e", HARNESS, str(Path(args.baseline_js))], capture_output=True, text=True, timeout=240)
        if node_b.returncode == 0:
            try:
                payload_b = json.loads(node_b.stdout)
                baseline = {name: data for name, data in payload_b.get("results", [])}
            except Exception:
                baseline = {}
        b1 = baseline.get("T1 工具挂死", {})
        b2 = baseline.get("T2 执行中中止", {})
        b4 = baseline.get("T4 慢工具超时", {})
        b6 = baseline.get("T6 并行含挂死", {})
        add("B1 基线 T1 确实挂死", b1.get("hung") is True and b1.get("execEnd") == 0, b1)
        add("B2 基线 T2 中止无效", b2.get("hung") is True and b2.get("abortEnds") == 0, b2)
        add("B3 基线 T4 无视阈值、等满 1.5s", b4.get("timeoutEnds") == 0 and (b4.get("elapsed") or 0) >= 1400, b4.get("elapsed"))
        add("B4 基线 T6 并行批次被挂死拖住", b6.get("hung") is True, b6.get("execEnd"))

    passed = sum(1 for c in checks if c["pass"])
    total = len(checks)
    print("=== v34 工具执行超时与取消传播回测 ===")
    for c in checks:
        print(("[PASS] " if c["pass"] else "[FAIL] ") + c["name"] + ("" if c["pass"] else " - " + c["detail"]))
    print(f"\n结果: {passed}/{total} PASS")

    if args.out:
        out = Path(args.out)
        out.mkdir(parents=True, exist_ok=True)
        report = {"js": str(js_path), "baseline_js": args.baseline_js,
                  "passed": passed, "total": total, "checks": checks,
                  "results": results, "baseline": baseline}
        (out / "backtest.json").write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
        lines = ["# v34 工具执行超时与取消传播回测\n",
                 f"- 产物：`{js_path}`",
                 f"- 基线：`{args.baseline_js or '(未提供)'}`",
                 f"- 结果：**{passed}/{total} PASS**\n",
                 "| 检查项 | 结果 | 细节 |", "|---|---|---|"]
        for c in checks:
            lines.append(f"| {c['name']} | {'PASS' if c['pass'] else 'FAIL'} | {c['detail'].replace('|', '/')[:200]} |")
        (out / "report.md").write_text("\n".join(lines) + "\n", encoding="utf-8")
        print(f"报告: {out}/report.md")
    return 0 if passed == total else 1


if __name__ == "__main__":
    sys.exit(main())
