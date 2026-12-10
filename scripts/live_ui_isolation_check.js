'use strict';
// v35 真实 API 冒烟（不进入 CI）：验证「页面实时渲染回调抛错」不再拖垮流式链路。
// 用法：MOX_API_KEY=... node scripts/live_ui_isolation_check.js public/assets/index-<hash>.js
const fs = require('fs'), vm = require('vm');
const JS_PATH = process.argv[2], BUNDLE = fs.readFileSync(JS_PATH, 'utf8');
const KEY = process.env.MOX_API_KEY;
if (!KEY) { console.log(JSON.stringify({ fatal: 'MOX_API_KEY missing' })); process.exit(2); }
const unhandled = [];
process.on('unhandledRejection', e => unhandled.push(String((e && e.message) || e)));
function noop() {}
const storage = { getItem: () => null, setItem: noop, removeItem: noop, clear: noop, key: () => null, length: 0 };
const documentMock = { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], createElement: () => ({ style: {}, append() {}, addEventListener: noop, remove() {} }), addEventListener: noop, documentElement: { dataset: {}, style: {} }, body: { append() {} }, visibilityState: 'visible' };
const windowMock = { addEventListener: noop, removeEventListener: noop, location: { href: 'https://agent.stickland.top/', origin: 'https://agent.stickland.top', reload: noop }, localStorage: storage, sessionStorage: storage, matchMedia: () => ({ matches: false, addEventListener: noop }), navigator: { storage: {}, sendBeacon: () => true, userAgent: 'node' }, crypto: require('crypto').webcrypto, performance: { getEntriesByType: () => [], now: () => Date.now() }, requestAnimationFrame: () => 0, fetch: () => Promise.reject(new Error('x')), indexedDB: { open: () => ({ onsuccess: null, onerror: null, onupgradeneeded: null }) }, __piTiktoken: null, MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } }, ResizeObserver: class { observe() {} unobserve() {} disconnect() {} } };
class ET {} ET.prototype.addEventListener = function () {}; ET.prototype.removeEventListener = function () {}; ET.prototype.dispatchEvent = function () { return true; };
windowMock.document = documentMock;
const sandbox = { console, JSON, Math, Date, Object, Array, String, Number, Boolean, Set, Map, WeakMap, WeakSet, Promise, RegExp, Error, TypeError, RangeError, Symbol, Uint8Array, Uint16Array, Int32Array, ArrayBuffer, DataView, TextEncoder, TextDecoder, structuredClone, parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent, URL, URLSearchParams, AbortController, AbortSignal, btoa, atob, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: noop, requestAnimationFrame: () => 0, cancelAnimationFrame: noop, fetch: windowMock.fetch, window: windowMock, document: documentMock, navigator: windowMock.navigator, location: windowMock.location, localStorage: storage, sessionStorage: storage, indexedDB: windowMock.indexedDB, crypto: windowMock.crypto, performance: windowMock.performance, matchMedia: windowMock.matchMedia, MutationObserver: windowMock.MutationObserver, ResizeObserver: windowMock.ResizeObserver, Event: class { constructor(t) { this.type = t; } }, CustomEvent: class extends Event {}, EventTarget: ET, Node: class {}, Element: class {}, HTMLElement: class {}, HTMLButtonElement: class {}, addEventListener: noop, removeEventListener: noop, Headers: class { constructor(h) { this._h = h || {}; } get(k) { return this._h[k] || null; } } };
const fetchBridge = { impl: () => Promise.reject(new Error('x')) };
sandbox.__fetchBridge = fetchBridge;
sandbox.fetch = function () { return fetchBridge.impl.apply(null, arguments); };
windowMock.fetch = sandbox.fetch;
sandbox.self = sandbox;
vm.createContext(sandbox);
const wrapped = '(function(){\n' + BUNDLE + '\n;globalThis.__T={Um:typeof Um!=="undefined"?Um:null,Eg:typeof Eg!=="undefined"?Eg:null,Hi:typeof Hi!=="undefined"?Hi:null};\n})();';
try { vm.runInContext(wrapped, sandbox, { timeout: 30000 }); } catch (e) { console.log(JSON.stringify({ fatal: 'vm: ' + (e && e.stack || e) })); process.exit(3); }
const T = sandbox.__T;

// 模拟真实页面里 __piLive 抛错：__ensureStream() -> E("#conversation") 返回 null
// -> t.querySelector 抛 TypeError（视图切换/会话切走/页面卸载时可达）。
const MODE = process.env.PI_LIVE_MODE || 'throw';
const hookSrc = MODE === 'throw'
  ? 'throw new TypeError("Cannot read properties of null (reading \'querySelector\')");'
  : '';
vm.runInContext(
  'window.__hookCalls = 0;\n' +
  'window.__piLive = function (ev) { window.__hookCalls++; ' + hookSrc + ' };',
  sandbox,
);
vm.runInContext('window.__piRetryCfg={max:1,base:1000,factor:1,cap:1000,jitter:0,ceiling:1000};', sandbox);

let proxyRequests = 0;
fetchBridge.impl = (url, init) => {
  if (String(url) !== '/api/proxy') return globalThis.fetch(url, init);
  proxyRequests++;
  const p = JSON.parse(init.body);
  const headers = Object.assign({}, p.headers || {}, { 'User-Agent': 'curl/8.5.0' });
  return globalThis.fetch(p.url, { method: 'POST', headers, body: JSON.stringify(p.body), signal: init.signal });
};

function cfg() { return { format: 'openai', baseUrl: 'https://jpn.cdn.moxuna.com/v1', model: 'deepseek-flash', apiKey: KEY, tools: 'native', maxTokens: 1024, contextWindow: 65536, temperature: 0, providerId: 'mox', rpm: {}, streamMode: 'native' }; }

(async () => {
  const events = [];
  const agent = new T.Um({
    initialState: {
      messages: [
        { role: 'system', content: 'You are a helpful assistant. Answer in one short sentence.', timestamp: 1 },
        { role: 'user', content: '用一句话说明你是谁。', timestamp: 2 },
      ],
      tools: [], model: T.Hi(cfg()), thinkingLevel: 'off',
    },
    streamFn: T.Eg(() => cfg()), toolExecution: 'sequential',
  });
  agent.subscribe(e => events.push(e));
  const t0 = Date.now();
  let hang = false, error = null;
  try {
    await Promise.race([
      agent.prompt('go'),
      new Promise((_, rej) => setTimeout(() => { hang = true; rej(new Error('agent hang > 20s')); }, 20000)),
    ]);
  } catch (e) { error = String((e && e.message) || e); }
  const last = events.filter(e => e.type === 'message_end').slice(-1)[0];
  const text = last && last.message && Array.isArray(last.message.content)
    ? last.message.content.filter(c => c.type === 'text').map(c => c.text).join('') : '';
  const out = {
    artifact: JS_PATH.split('/').pop(),
    mode: MODE,
    requests: proxyRequests,
    agentEnd: events.filter(e => e.type === 'agent_end').length,
    messageEnd: events.filter(e => e.type === 'message_end').length,
    hookCalls: sandbox.window.__hookCalls || 0,
    guard: sandbox.window.__piLiveGuard || null,
    stopReason: last && last.message && last.message.stopReason,
    usage: last && last.message && last.message.usage,
    text: String(text).slice(0, 200),
    unhandled, hang, error, elapsed: Date.now() - t0,
  };
  console.log(JSON.stringify(out, null, 2));
  process.exit(0);
})();
