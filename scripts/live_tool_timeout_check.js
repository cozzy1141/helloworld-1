#!/usr/bin/env node
/**
 * one-agent · v34 真实 API 端到端：工具执行超时 / 取消传播
 *
 * 用真实产物（vm 加载）+ 真实 moxuna deepseek-flash + 一个「永不返回」的工具，
 * 对比基线（会挂死）与 v34 产物（按阈值收尾并回填可读错误）。
 *
 * 用法：
 *   MOX_API_KEY=... node scripts/live_tool_timeout_check.js \
 *     --js public/assets/index-<v34>.js [--baseline-js public/assets/index-<old>.js]
 *
 * Key 只从环境变量读取，不写入任何文件，不打印。
 */
'use strict';
const fs = require('fs');
const vm = require('vm');

const args = process.argv.slice(2);
function argOf(name, def) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : def;
}
const JS_PATH = argOf('--js');
const BASE_JS = argOf('--baseline-js');
const KEY = process.env.MOX_API_KEY;
const ENDPOINT = process.env.MOX_ENDPOINT || 'https://jpn.cdn.moxuna.com/v1/chat/completions';
const MODEL = process.env.MOX_MODEL || 'deepseek-flash';
if (!JS_PATH || !KEY) {
  console.error('用法: MOX_API_KEY=... node scripts/live_tool_timeout_check.js --js <bundle> [--baseline-js <old>]');
  process.exit(2);
}

function noop() {}
function makeSandbox() {
  const storageMock = { getItem: () => null, setItem: noop, removeItem: noop, clear: noop, key: () => null, length: 0 };
  const documentMock = {
    getElementById: () => null, querySelector: () => null, querySelectorAll: () => [],
    createElement: () => ({ style: {}, append() {}, addEventListener: noop, remove() {} }),
    addEventListener: noop, documentElement: { dataset: {}, style: {} }, body: { append() {} },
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
    fetch: () => Promise.reject(new Error('offline')),
    indexedDB: { open: () => ({ onsuccess: null, onerror: null, onupgradeneeded: null }) },
    __piTiktoken: null,
    MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } },
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    document: documentMock,
  };
  class EventTargetMock {}
  EventTargetMock.prototype.addEventListener = noop;
  EventTargetMock.prototype.removeEventListener = noop;
  EventTargetMock.prototype.dispatchEvent = () => true;
  const sandbox = {
    console, JSON, Math, Date, Object, Array, String, Number, Boolean, Set, Map,
    WeakMap, WeakSet, Promise, RegExp, Error, TypeError, RangeError, Symbol,
    Uint8Array, Uint16Array, Int32Array, ArrayBuffer, DataView, TextEncoder, TextDecoder,
    structuredClone, parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent,
    URL, URLSearchParams, AbortController, AbortSignal, btoa, atob,
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval: noop,
    requestAnimationFrame: () => 0, cancelAnimationFrame: noop,
    window: windowMock, document: documentMock, navigator: windowMock.navigator,
    location: windowMock.location, localStorage: storageMock, sessionStorage: storageMock,
    indexedDB: windowMock.indexedDB, crypto: windowMock.crypto, performance: windowMock.performance,
    matchMedia: windowMock.matchMedia, MutationObserver: windowMock.MutationObserver,
    ResizeObserver: windowMock.ResizeObserver, Event: class { constructor(t) { this.type = t; } },
    CustomEvent: class extends Event {}, EventTarget: EventTargetMock,
    Node: class {}, Element: class {}, HTMLElement: class {}, HTMLButtonElement: class {},
    addEventListener: noop, removeEventListener: noop,
    Headers: class { constructor(h) { this._h = h || {}; } get(k) { return this._h[k] || null; } },
  };
  // 真实上游调用：把 /api/proxy 的请求直连测试端点并带上 Key（仅在内存中）。
  sandbox.fetch = function (url, init) {
    if (String(url) === '/api/proxy') {
      const body = JSON.parse(init.body);
      return globalThis.fetch(body.url || ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + KEY },
        body: JSON.stringify(body.body || {}),
        signal: init.signal,
      });
    }
    return globalThis.fetch(url, init);
  };
  windowMock.fetch = sandbox.fetch;
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  let src = fs.readFileSync(JS_PATH, 'utf8');
  src = '(function(){\n' + src + '\n;globalThis.__T = { Um: typeof Um!=="undefined"?Um:null, Eg: typeof Eg!=="undefined"?Eg:null, Je: typeof Je!=="undefined"?Je:null, Hi: typeof Hi!=="undefined"?Hi:null };\n})();';
  vm.runInContext(src, sandbox, { timeout: 30000 });
  sandbox.window.__piLive = null;
  return { sandbox, T: sandbox.__T };
}

function cfg() {
  return {
    format: 'openai', baseUrl: ENDPOINT.replace('/chat/completions', ''), model: MODEL,
    apiKey: 'via-proxy', tools: 'native', maxTokens: 512, contextWindow: 65536,
    temperature: 0, providerId: 'v34-live', rpm: {}, streamMode: 'native',
  };
}

async function runScenario({ jsLabel, jsPath, tools, prompt, cfgMs, abortAfterMs, capMs }) {
  process.argv[2] = jsPath;
  const { sandbox, T } = makeSandbox();
  if (cfgMs !== undefined) vm.runInContext('window.__piToolTimeoutMs = ' + cfgMs + ';', sandbox);
  vm.runInContext('window.__piRetryCfg = { max: 1, base: 200, factor: 2, cap: 1000, jitter: 0, ceiling: 2000 };', sandbox);
  const events = [];
  let toolExecs = 0;
  const agent = new T.Um({
    initialState: {
      messages: [
        { role: 'system', content: '你是受测 agent。必须严格按用户要求调用工具。', timestamp: 1 },
        { role: 'user', content: prompt, timestamp: 2 },
      ],
      tools,
      model: T.Hi(cfg()),
      thinkingLevel: 'off',
    },
    streamFn: T.Eg(() => cfg()),
    toolExecution: 'sequential',
  });
  agent.subscribe((e) => events.push(e));
  const t0 = Date.now();
  let hung = false;
  const p = agent.prompt('go').catch((e) => events.push({ type: 'run_error', message: String(e && e.message || e) }));
  if (abortAfterMs) setTimeout(() => { try { agent.abort(); } catch (e) {} }, abortAfterMs);
  await Promise.race([p, new Promise((r) => setTimeout(() => { hung = true; r(); }, capMs || 20000))]);
  const elapsed = Date.now() - t0;
  const ends = events.filter((e) => e.type === 'tool_execution_end');
  const textOf = (e) => (e.result && Array.isArray(e.result.content) ? e.result.content.map((c) => c.text || '').join('') : '');
  const last = events.filter((e) => e.type === 'message_end').slice(-1)[0];
  const finalText = last && Array.isArray(last.message.content)
    ? last.message.content.filter((c) => c.type === 'text').map((c) => c.text).join('') : '';
  const usage = agent.state && agent.state.messages
    ? agent.state.messages.filter((m) => m.usage).slice(-1)[0]?.usage : null;
  return {
    jsLabel, elapsed, hung, toolExecs,
    execStart: events.filter((e) => e.type === 'tool_execution_start').length,
    execEnd: ends.length,
    errors: ends.filter((e) => e.isError).map(textOf).map((s) => s.slice(0, 90)),
    noToolCall: events.filter((e) => e.type === 'tool_execution_start').length === 0,
    runError: events.filter((e) => e.type === 'run_error').map((e) => e.message),
    finalText: (finalText || '').slice(0, 160),
    usage,
    stats: sandbox.window.__piToolTimeoutStats || null,
  };
}

const slowTool = {
  name: 'slow_probe',
  description: '调试用探针工具：永远不返回，用于验证工具超时',
  parameters: { type: 'object', properties: { note: { type: 'string' } } },
  async execute() { await new Promise(() => {}); },
};
const readTool = {
  name: 'read_file',
  description: '读取 /workspace 下的文本文件（测试用，内容固定）',
  parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  async execute(id, a) { return { content: [{ type: 'text', text: 'file=' + a.path + ' content=hello-v34' }], details: {} }; },
};

(async () => {
  const out = [];
  if (BASE_JS) {
    out.push(await runScenario({
      jsLabel: '基线(旧产物)', jsPath: BASE_JS, tools: [slowTool],
      prompt: '调用 slow_probe 工具一次（note 传 "t1"），拿到结果后一句话总结。',
      capMs: 6000,
    }));
  }
  out.push(await runScenario({
    jsLabel: 'v34 超时', jsPath: JS_PATH, tools: [slowTool],
    prompt: '调用 slow_probe 工具一次（note 传 "t1"），拿到结果后一句话总结。',
    cfgMs: 2500, capMs: 15000,
  }));
  out.push(await runScenario({
    jsLabel: 'v34 中止', jsPath: JS_PATH, tools: [slowTool],
    prompt: '调用 slow_probe 工具一次（note 传 "t2"），拿到结果后一句话总结。',
    cfgMs: 20000, abortAfterMs: 1500, capMs: 15000,
  }));
  out.push(await runScenario({
    jsLabel: 'v34 正常工具', jsPath: JS_PATH, tools: [readTool],
    prompt: '调用 read_file 读取 /workspace/demo.txt，然后只回答工具返回的 content 值。',
    cfgMs: 5000, capMs: 20000,
  }));
  console.log(JSON.stringify(out, null, 1));
  process.exit(0);
})();
