#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v33 工具循环熔断回测（真实产物 + 真实内核循环 + 本机 SSE）

覆盖：
  1. 同工具/同参数/同结果连续 6 轮 → 第 4 次跳过、第 5 次 terminate，请求从 7 降到 5
  2. 同工具/同参数但结果每次变化 → 合法迭代，不误熔断
  3. 同工具/参数交替 a/b → 不误熔断（只做连续判定）
  4. 3 次相同后换 write → 计数重置，后续 read 正常执行
  5. 同一轮并行 3 个相同调用 → 本轮全部执行，不误杀
  6. 并行重复两轮 → 第二轮被拦截，不执行工具
  7. 连续相同错误结果 → 同样熔断
  8. 参数键顺序不同但语义相同 → 归一化后仍能识别
  9. 阈值覆盖与夹取（maxSame=1 → 2；maxBlocks=0 → 1）
 10. 基线对照（可选 --baseline-js）：旧产物确实执行 6 次 / 7 次请求
 11. 静态检查：熔断检查在 beforeToolCall 之前、结果观察在 Xl 返回之前
 12. 跨回合重置：第一轮熔断过的同一调用，第二轮（新 prompt）必须从零计数、不被误杀
 13. 并行内核路径（生产默认 toolExecution='parallel'）：6 轮重复同样熔断；单轮 4 个相同调用不误杀

用法：
  python3 tests/loop_guard_backtest.py \
      --js public/assets/index-<new>.js \
      [--baseline-js public/assets/index-<old>.js] \
      [--out reports/loop-guard-v33]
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
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => body += c);
  req.on('end', () => {
    requestCount++;
    if (requestCount > 40) {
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
    maxTokens: 4096, contextWindow: 65536, temperature: 0, providerId: 'v33-test', rpm: {},
    streamMode: 'native' };
}
function makeTools(mode) {
  return [
    { name: 'read', description: 'read a file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      async execute(id, args) {
        toolCalls++;
        if (mode === 'changing') return T.Je('content-' + toolCalls);
        if (mode === 'error') throw new Error('read failed: ENOENT');
        return T.Je('same-content');
      } },
    { name: 'write', description: 'write a file', parameters: { type: 'object', properties: { path: { type: 'string' } } },
      async execute() { toolCalls++; return T.Je('written'); } },
  ];
}
async function run(opts) {
  scenario = opts;
  requestCount = 0;
  toolCalls = 0;
  vm.runInContext('delete window.__piLoopGuardCfg; delete window.__piLoopGuardStats;', sandbox);
  if (opts.cfg) vm.runInContext('window.__piLoopGuardCfg = ' + JSON.stringify(opts.cfg) + ';', sandbox);
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const events = [];
  const agent = new T.Um({
    initialState: {
      messages: [
        { role: 'system', content: opts.system || 'You are a test agent.', timestamp: 1 },
        { role: 'user', content: opts.prompt || 'loop', timestamp: 2 },
      ],
      tools: makeTools(opts.mode || 'same'),
      model: T.Hi(cfg(baseUrl)),
      thinkingLevel: 'off',
    },
    streamFn: T.Eg(() => cfg(baseUrl)),
    toolExecution: opts.toolExecution || 'sequential',
  });
  agent.subscribe(ev => events.push(ev));
  const t0 = Date.now();
  try {
    await Promise.race([
      agent.prompt('go'),
      new Promise((_, rej) => setTimeout(() => rej(new Error('harness timeout')), opts.timeout || 12000)),
    ]);
  } catch (e) {
    events.push({ type: 'harness_error', message: String(e && e.message || e) });
  }
  const ends = events.filter(e => e.type === 'tool_execution_end');
  const blocked = ends.filter(e => {
    const text = e.result && e.result.content && e.result.content[0] && e.result.content[0].text || '';
    return /检测到循环/.test(text);
  });
  const last = events.filter(e => e.type === 'message_end').slice(-1)[0];
  const finalText = last && last.message && Array.isArray(last.message.content)
    ? last.message.content.filter(c => c.type === 'text').map(c => c.text).join('') : '';
  return {
    elapsed: Date.now() - t0,
    requests: requestCount,
    execStart: events.filter(e => e.type === 'tool_execution_start').length,
    execEnd: ends.length,
    realExec: ends.length - blocked.length,
    blocked: blocked.length,
    blockedTerminate: blocked.filter(e => e.result && e.result.terminate === true).length,
    toolErrors: ends.filter(e => e.isError).length,
    agentEnd: events.filter(e => e.type === 'agent_end').length,
    harnessError: events.filter(e => e.type === 'harness_error').map(e => e.message),
    finalText,
    stats: sandbox.window.__piLoopGuardStats || null,
  };
}
// T11：同一个 agent 连发两次 prompt（两次独立 run）。熔断状态挂在「本轮上下文对象」上，
// 新回合必须从零开始计数；否则上一轮被熔断的同一调用会在新回合被立刻误杀。
async function runTwo(opts) {
  scenario = opts;
  requestCount = 0;
  toolCalls = 0;
  vm.runInContext('delete window.__piLoopGuardCfg; delete window.__piLoopGuardStats;', sandbox);
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const events = [];
  const agent = new T.Um({
    initialState: {
      messages: [
        { role: 'system', content: 'You are a test agent.', timestamp: 1 },
        { role: 'user', content: 'loop', timestamp: 2 },
      ],
      tools: makeTools(opts.mode || 'same'),
      model: T.Hi(cfg(baseUrl)),
      thinkingLevel: 'off',
    },
    streamFn: T.Eg(() => cfg(baseUrl)),
    toolExecution: opts.toolExecution || 'sequential',
  });
  agent.subscribe(ev => events.push(ev));
  const isBlocked = e => e.type === 'tool_execution_end' &&
    /检测到循环/.test((e.result && e.result.content && e.result.content[0] && e.result.content[0].text) || '');
  const snap = (from, requests) => {
    const evs = events.slice(from), ends = evs.filter(e => e.type === 'tool_execution_end');
    const blocked = ends.filter(isBlocked);
    return {
      requests, execEnd: ends.length, realExec: ends.length - blocked.length,
      blocked: blocked.length, agentEnd: evs.filter(e => e.type === 'agent_end').length,
    };
  };
  const fire = async (text) => {
    try {
      await Promise.race([
        agent.prompt(text),
        new Promise((_, rej) => setTimeout(() => rej(new Error('harness timeout')), opts.timeout || 12000)),
      ]);
    } catch (e) { events.push({ type: 'harness_error', message: String(e && e.message || e) }); }
  };
  await fire('first');
  const first = snap(0, requestCount);
  const mark = events.length;
  requestCount = 0;
  toolCalls = 0;
  scenario = opts.second;
  await fire('second');
  const second = snap(mark, requestCount);
  return { first, second, harnessError: events.filter(e => e.type === 'harness_error').map(e => e.message) };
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
  try {
    const same6 = { plan: Array.from({length: 6}, () => ({ name: 'read', args: { path: '/workspace/x.txt' } })), mode: 'same' };
    out.push(['T1 连续相同调用', await run(same6)]);

    const changing = { plan: Array.from({length: 6}, () => ({ name: 'read', args: { path: '/workspace/x.txt' } })), mode: 'changing' };
    out.push(['T2 结果持续变化', await run(changing)]);

    const alternating = { plan: [1,2,3,4,5,6].map(i => ({ name: 'read', args: { path: i % 2 ? '/workspace/a.txt' : '/workspace/b.txt' } })), mode: 'same' };
    out.push(['T3 参数交替', await run(alternating)]);

    const mixed = { plan: [
      ...Array.from({length: 3}, () => ({ name: 'read', args: { path: '/workspace/x.txt' } })),
      { name: 'write', args: { path: '/workspace/x.txt' } },
      ...Array.from({length: 3}, () => ({ name: 'read', args: { path: '/workspace/x.txt' } })),
    ], mode: 'same' };
    out.push(['T4 换工具后重置', await run(mixed)]);

    const parallel = { plan: [{ tools: Array.from({length: 3}, () => ({ name: 'read', args: { path: '/workspace/x.txt' } })) }], mode: 'same' };
    out.push(['T5 单轮并行相同调用', await run(parallel)]);

    const parallelLoop = { plan: [
      { tools: Array.from({length: 3}, () => ({ name: 'read', args: { path: '/workspace/x.txt' } })) },
      { tools: Array.from({length: 3}, () => ({ name: 'read', args: { path: '/workspace/x.txt' } })) },
    ], mode: 'same' };
    out.push(['T6 并行重复两轮', await run(parallelLoop)]);

    const errors = { plan: Array.from({length: 6}, () => ({ name: 'read', args: { path: '/workspace/x.txt' } })), mode: 'error' };
    out.push(['T7 连续相同错误', await run(errors)]);

    const reordered = { plan: [
      { name: 'read', args: { path: '/workspace/x.txt', extra: 1 } },
      { name: 'read', args: { extra: 1, path: '/workspace/x.txt' } },
      { name: 'read', args: { path: '/workspace/x.txt', extra: 1 } },
      { name: 'read', args: { extra: 1, path: '/workspace/x.txt' } },
    ], mode: 'same' };
    out.push(['T8 参数键顺序归一化', await run(reordered)]);

    const clamp = { plan: Array.from({length: 4}, () => ({ name: 'read', args: { path: '/workspace/x.txt' } })), mode: 'same', cfg: { maxSame: 1, maxBlocks: 0 } };
    out.push(['T9 阈值夹取', await run(clamp)]);

    const longLoop = { plan: Array.from({length: 30}, () => ({ name: 'read', args: { path: '/workspace/x.txt' } })), mode: 'same' };
    out.push(['T10 长循环 30 轮', await run(longLoop)]);

    const twoRounds = {
      ...same6,
      second: { plan: Array.from({length: 2}, () => ({ name: 'read', args: { path: '/workspace/x.txt' } })), mode: 'same' },
    };
    out.push(['T11 跨回合重置', await runTwo(twoRounds)]);

    // 生产默认走并行内核路径 Lm()（toolExecution 默认 'parallel'），与顺序路径 Om() 的
    // 检查/观察时序不同：并行路径先把本批全部 Yl() 检查完再执行，单轮内不会误杀。
    out.push(['T12 并行内核路径 6 轮重复', await run({ ...same6, toolExecution: 'parallel' })]);

    const parallelFour = { plan: [
      { tools: Array.from({length: 4}, () => ({ name: 'read', args: { path: '/workspace/x.txt' } })) },
      { tools: Array.from({length: 4}, () => ({ name: 'read', args: { path: '/workspace/x.txt' } })) },
    ], mode: 'same', toolExecution: 'parallel' };
    out.push(['T13 并行内核路径单轮 4 个相同调用', await run(parallelFour)]);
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
    add("S1 v33 版本标记存在", "__piLoopGuardV33" in text)
    add("S2 结果感知的状态机存在", "function __piLoopGuardObserve(" in text and "function __piLoopGuardCheck(" in text)
    add("S3 默认 maxSame=3", "maxSame: 3" in text)
    add("S4 默认 maxBlocks=2", "maxBlocks: 2" in text)
    yl = text.find("async function Yl(")
    check_pos = text.find("__piLoopGuardCheck(t, n, a)", yl)
    hook_pos = text.find("if (s.beforeToolCall) {", yl)
    add("S5 熔断检查位于 beforeToolCall 之前", 0 <= check_pos < hook_pos, f"check={check_pos} hook={hook_pos}")
    xl = text.find("async function Xl(")
    obs_pos = text.find("__piLoopGuardObserve(t, n.toolCall, n.args, o, l)", xl)
    ret_pos = text.find("return { toolCall: n.toolCall, result: o, isError: l, durationMs: s.durationMs };", xl)
    add("S6 结果观察位于 Xl 返回之前", 0 <= obs_pos < ret_pos, f"obs={obs_pos} ret={ret_pos}")
    add("S7 结果摘要包含 isError", "isError ? \"1\" : \"0\"" in text)
    add("S8 参数键排序（稳定签名）", "Object.keys(v).sort()" in text)
    add("S9 保留 80 轮总熔断", "requestCount >= 80" in text)
    add("S10 代理/限流/流式关键函数仍在", all(k in text for k in ["function Eg(", "async function Ps(", "function fn("]))
    return checks


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--js", required=True)
    ap.add_argument("--baseline-js")
    ap.add_argument("--out")
    args = ap.parse_args()

    js_path = Path(args.js)
    node = subprocess.run(["node", "-e", HARNESS, str(js_path)], capture_output=True, text=True, timeout=180)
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

    t1 = by_name.get("T1 连续相同调用", {})
    add("T1 只真实执行 3 次", t1.get("realExec") == 3, t1)
    add("T1 拦截 2 次（第 4 次跳过、第 5 次终止）", t1.get("blocked") == 2, t1)
    add("T1 最后一次带 terminate", t1.get("blockedTerminate") == 1, t1)
    add("T1 请求数从 7 降到 5", t1.get("requests") == 5, t1)
    add("T1 触发 agent_end", t1.get("agentEnd") == 1, t1)
    add("T1 熔断文案可读", "检测到循环" in (t1.get("finalText") or ""), t1.get("finalText"))

    t2 = by_name.get("T2 结果持续变化", {})
    add("T2 不误熔断（6 次全执行）", t2.get("realExec") == 6 and t2.get("blocked") == 0, t2)
    add("T2 正常拿到终答", (t2.get("finalText") or "") == "FINAL", t2.get("finalText"))

    t3 = by_name.get("T3 参数交替", {})
    add("T3 交替参数不误熔断", t3.get("realExec") == 6 and t3.get("blocked") == 0, t3)

    t4 = by_name.get("T4 换工具后重置", {})
    add("T4 换工具后计数重置（6 read + 1 write 全执行）", t4.get("realExec") == 7 and t4.get("blocked") == 0, t4)

    t5 = by_name.get("T5 单轮并行相同调用", {})
    add("T5 单轮并行全部执行，不误杀", t5.get("realExec") == 3 and t5.get("blocked") == 0, t5)

    t6 = by_name.get("T6 并行重复两轮", {})
    add("T6 第二轮相同并行被拦截", t6.get("realExec") == 3 and t6.get("blocked") == 3, t6)

    t7 = by_name.get("T7 连续相同错误", {})
    add("T7 连续相同错误也会熔断", t7.get("realExec") == 3 and t7.get("blocked") == 2, t7)

    t8 = by_name.get("T8 参数键顺序归一化", {})
    add("T8 键顺序不同仍识别为同一调用", t8.get("realExec") == 3 and t8.get("blocked") == 1, t8)

    t9 = by_name.get("T9 阈值夹取", {})
    add("T9 maxSame=1 被夹到 2，maxBlocks=0 被夹到 1", t9.get("realExec") == 2 and t9.get("blocked") == 1 and t9.get("blockedTerminate") == 1, t9)

    t10 = by_name.get("T10 长循环 30 轮", {})
    add("T10 30 轮重复只跑 5 次请求（不是 31 次）", t10.get("realExec") == 3 and t10.get("blocked") == 2 and t10.get("requests") == 5, t10)

    t11 = by_name.get("T11 跨回合重置", {}) or {}
    t11_first = t11.get("first") or {}
    t11_second = t11.get("second") or {}
    add("T11 第一轮同参同结果仍熔断（5 请求 / 3 执行 / 2 拦截）",
        t11_first.get("requests") == 5 and t11_first.get("realExec") == 3 and t11_first.get("blocked") == 2, t11)
    add("T11 第二轮同参同结果不被误熔断（3 请求 / 2 执行 / 0 拦截）",
        t11_second.get("requests") == 3 and t11_second.get("realExec") == 2 and t11_second.get("blocked") == 0, t11)

    t12 = by_name.get("T12 并行内核路径 6 轮重复", {}) or {}
    add("T12 并行内核路径同样熔断（5 请求 / 3 执行 / 2 拦截 / 1 terminate）",
        t12.get("requests") == 5 and t12.get("realExec") == 3 and t12.get("blocked") == 2
        and t12.get("blockedTerminate") == 1, t12)

    t13 = by_name.get("T13 并行内核路径单轮 4 个相同调用", {}) or {}
    add("T13 并行单轮 4 个相同调用首轮全执行（不误杀），第二轮全拦截并结束",
        t13.get("realExec") == 4 and t13.get("blocked") == 4 and t13.get("agentEnd") == 1, t13)

    baseline = None
    if args.baseline_js:
        base_path = Path(args.baseline_js)
        node_b = subprocess.run(["node", "-e", HARNESS, str(base_path)], capture_output=True, text=True, timeout=180)
        if node_b.returncode == 0:
            try:
                payload_b = json.loads(node_b.stdout)
                baseline = {name: data for name, data in payload_b.get("results", [])}.get("T1 连续相同调用")
            except Exception:
                baseline = None
        if baseline:
            add("B1 基线确实执行 6 次", baseline.get("realExec") == 6, baseline)
            add("B2 基线确实请求 7 次", baseline.get("requests") == 7, baseline)
            add("B3 基线没有熔断统计", baseline.get("stats") in (None, {}), baseline.get("stats"))
            add("B4 新产物比基线少 2 次请求", t1.get("requests", 99) < baseline.get("requests", 0), f"{t1.get('requests')} < {baseline.get('requests')}")
            baseline_long = {name: data for name, data in payload_b.get("results", [])}.get("T10 长循环 30 轮")
            if baseline_long:
                add("B5 30 轮基线确实请求 31 次", baseline_long.get("requests") == 31, baseline_long)
                add("B6 30 轮新产物省 26 次请求", t10.get("requests", 99) == 5 and baseline_long.get("requests", 0) == 31, f"{t10.get('requests')} vs {baseline_long.get('requests')}")
        else:
            add("B1 基线可运行", False, "baseline harness failed")

    passed = sum(1 for c in checks if c["pass"])
    total = len(checks)
    print("=== v33 工具循环熔断回测 ===")
    for c in checks:
        print(("[PASS] " if c["pass"] else "[FAIL] ") + c["name"] + ("" if c["pass"] else " - " + c["detail"]))
    print(f"\n结果: {passed}/{total} PASS")

    if args.out:
        out = Path(args.out)
        out.mkdir(parents=True, exist_ok=True)
        report = {"js": str(js_path), "baseline_js": args.baseline_js,
                  "passed": passed, "total": total, "checks": checks,
                  "results": results, "baseline": baseline,
                  "static": {"bytes": js_path.stat().st_size}}
        (out / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        lines = ["# v33 工具循环熔断回测", "",
                 f"- 产物：`{js_path}`",
                 f"- 基线：`{args.baseline_js or '未提供'}`",
                 f"- 结果：**{passed}/{total} PASS**", "",
                 "| 检查 | 结果 | 证据 |", "| --- | --- | --- |"]
        for c in checks:
            lines.append(f"| {c['name']} | {'PASS' if c['pass'] else 'FAIL'} | `{c['detail'][:180]}` |")
        (out / "report.md").write_text("\n".join(lines) + "\n", encoding="utf-8")
        print("报告:", out / "report.md")
    return 0 if passed == total else 1


if __name__ == "__main__":
    sys.exit(main())
