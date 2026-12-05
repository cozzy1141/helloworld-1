#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v38 检索工具升级回测（grep/find + 真实产物 + 最小 IndexedDB）

背景（真实产物静态证据 + tests/live_grep_e2e.py 真实端点基线）：
  grep 只回「路径:行号: 行」，无上下文行（Claude Code -A/-B/-C、Cline 先 file_pattern 过滤）；
  无 output_mode（files/count），只想定位文件也要灌整行；200 条硬截断且不可分页；
  命中行只 slice(0,300)，长行命中在 300 字符后时模型看不到值且无省略标记；
  正则直接在主线程 new RegExp 同步执行，`(a|a)*$` 在 29 字符行上实测 43 秒冻结 UI；
  find 无上限无分页，文件多时一次灌入数千行。

本回测加载线上产物，用真实 `ig()` 工具工厂 + 最小 IndexedDB 驱动真实 grep/find：
  T1  默认路径（content/0 上下文/200 上限）与旧产物逐字节一致（零回归）
  T2  context=1 上下文行格式（匹配 `path:line:` / 上下文 `path-line-` / 分组 `--`）
  T3  上下文区间合并：不重复、两处命中仍各自标 `:`
  T4  outputMode=files + glob 过滤 + 每文件命中数
  T5  outputMode=count + 合计行 + 非法 mode 报错
  T6  limit/offset 分页：第 201 条可见、total/nextOffset、offset 超界
  T7  长行按命中位置取窗口（前后 `…`/`…(+N 字符)`），不静默截断
  T8  非法正则降级字面量搜索（note/literal 标记）
  T9  回溯爆炸风险拒绝（嵌套量词/重叠分支/多个 .*），安全分组不误伤，allowComplexRegex 放行
  T10 find 分页 + 单结果与旧产物逐字节一致
  T11 schema/描述契约

T9 的旧产物基线在独立进程跑（8s 超时 = UI 冻结），新产物应在 2s 内拒绝。

用法：
  python3 tests/grep_backtest.py --js tests/fixtures/legacy-index/index-<new>.js \
      --baseline-js tests/fixtures/legacy-index/index-d174332543.js --out reports/grep-v38
"""
import argparse
import json
import os
import subprocess
import sys
import time
from pathlib import Path

HARNESS = r"""

'use strict';
const fs = require('fs');
const vm = require('vm');

const NEW_JS = process.argv[1];
const OLD_JS = process.argv[2] || '';
function noop() {}

// ── 最小 IndexedDB：只实现 one-agent 用到的 vfiles 存储语义 ──
function makeIDB() {
  const stores = new Map();
  const db = {
    objectStoreNames: { contains: (n) => stores.has(n) },
    createObjectStore(name, opts) {
      if (!stores.has(name)) {
        stores.set(name, { keyPath: opts && opts.keyPath, indexes: new Map(), rows: new Map() });
      }
      const st = stores.get(name);
      return { createIndex: (iname, kp) => { st.indexes.set(iname, kp); } };
    },
    transaction(name) {
      const st = stores.get(name);
      if (!st) throw new Error('missing store: ' + name);
      const tx = { oncomplete: null, onerror: null, onabort: null, _ops: 0, _done: false, objectStore: () => store };
      const schedule = (fn) => {
        tx._ops++;
        setTimeout(() => {
          try { fn(); } catch (e) { if (tx.onerror) tx.onerror(e); }
          if (--tx._ops === 0) setTimeout(() => { if (tx.oncomplete) tx.oncomplete(); }, 0);
        }, 0);
      };
      const req = (fn) => {
        const r = { onsuccess: null, onerror: null, result: undefined };
        schedule(() => {
          try { r.result = fn(); if (r.onsuccess) r.onsuccess(); }
          catch (e) { if (r.onerror) r.onerror(e); }
        });
        return r;
      };
      const keyOf = (obj) => Array.isArray(st.keyPath)
        ? JSON.stringify(st.keyPath.map((k) => obj[k]))
        : String(obj[st.keyPath]);
      const normKey = (k) => Array.isArray(k) ? JSON.stringify(k) : String(k);
      const store = {
        get: (k) => req(() => st.rows.get(normKey(k)) || undefined),
        put: (obj) => req(() => { st.rows.set(keyOf(obj), JSON.parse(JSON.stringify(obj))); return keyOf(obj); }),
        delete: (k) => req(() => { st.rows.delete(normKey(k)); }),
        getAll: () => req(() => Array.from(st.rows.values())),
        count: () => req(() => st.rows.size),
        index: (iname) => ({
          getAll: (v) => req(() => Array.from(st.rows.values()).filter((o) => String(o[st.indexes.get(iname)]) === String(v))),
        }),
      };
      return tx;
    },
    close() {},
  };
  return {
    open() {
      const r = { onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null, result: db };
      setTimeout(() => {
        try {
          if (r.onupgradeneeded) r.onupgradeneeded();
          if (r.onsuccess) r.onsuccess();
        } catch (e) { if (r.onerror) r.onerror(); }
      }, 0);
      return r;
    },
  };
}

const storageMock = { getItem: () => null, setItem: noop, removeItem: noop, clear: noop, key: () => null, length: 0 };
function makeEl(tag) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(), innerHTML: '', textContent: '', value: '',
    style: {}, dataset: {}, children: [], lastElementChild: null, checked: false, disabled: false,
    classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
    appendChild(c) { this.children.push(c); this.lastElementChild = c; return c; },
    insertBefore(c) { this.children.push(c); return c; },
    removeChild: noop, append: noop, remove: noop, replaceChildren: noop, focus: noop, click: noop, blur: noop,
    addEventListener: noop, removeEventListener: noop, setAttribute: noop, removeAttribute: noop,
    getAttribute: () => null, hasAttribute: () => false, querySelector: () => null, querySelectorAll: () => [],
    cloneNode() { return makeEl(tag); }, closest: () => null, contains: () => false,
    getBoundingClientRect: () => ({ top: 0, left: 0, width: 0, height: 0, bottom: 0, right: 0 }),
  };
  return el;
}
function makeSandbox(jsPath) {
  let src = fs.readFileSync(jsPath, 'utf8');
  const documentMock = {
    getElementById: () => makeEl('div'), querySelector: () => makeEl('div'), querySelectorAll: () => [],
    createElement: (t) => makeEl(t), createTextNode: (t) => ({ textContent: t }),
    addEventListener: noop, documentElement: { dataset: {}, style: {} }, body: makeEl('body'),
    head: makeEl('head'), visibilityState: 'visible', title: '',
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
    indexedDB: makeIDB(),
    __piTiktoken: null,
    MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } },
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  };
  class EventTargetMock {}
  EventTargetMock.prototype.addEventListener = function () {};
  EventTargetMock.prototype.removeEventListener = function () {};
  EventTargetMock.prototype.dispatchEvent = function () { return true; };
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
    ResizeObserver: windowMock.ResizeObserver, Event: class { constructor(t) { this.type = t; } },
    CustomEvent: class extends Event {}, EventTarget: EventTargetMock,
    Node: class {}, Element: class {}, HTMLElement: class {},
    addEventListener: noop, removeEventListener: noop,
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  src += `
;globalThis.__T = {
  ig: typeof ig !== 'undefined' ? ig : null,
  sg: typeof sg !== 'undefined' ? sg : null,
  Um: typeof Um !== 'undefined' ? Um : null,
  Eg: typeof Eg !== 'undefined' ? Eg : null,
  editV37: typeof __piEditV37 !== 'undefined' ? __piEditV37 : null,
};`;
  vm.runInContext(src, sandbox, { timeout: 30000 });
  return { sandbox, T: sandbox.__T, windowMock };
}

function toolCtx() {
  return {
    workspace: '/workspace',
    sessionId: 'v36-session',
    onPreview: noop,
    onFileChange: noop,
    getExtensions: () => [],
    skills: [],
  };
}

function makeCaller(ctx) {
  const tools = ctx.T.ig(() => toolCtx());
  let seq = 0;
  const byName = {};
  for (const t of tools) byName[t.name] = t;
  return {
    tools,
    names: tools.map((t) => t.name),
    readTool: byName.read,
    async call(name, args) {
      const t = byName[name];
      if (!t) throw new Error('tool not found: ' + name);
      return t.execute('v36_' + (++seq), args);
    },
  };
}

function textOf(res) {
  if (!res || !Array.isArray(res.content)) return '';
  return res.content.filter((c) => c && c.type === 'text').map((c) => c.text).join('');
}
function firstLine(text) { return String(text).split('\n')[0]; }
function stripNums(text) {
  return String(text)
    .split('\n')
    .filter((l) => !/^…\(/.test(l))
    .map((l) => l.replace(/^\s*\d+ \| /, ''))
    .join('\n');
}

const PRICING = `// pricing
function applyCoupon(cart) {
  const base = cart.total;
  const off = calculateDiscount(base, 0.1);
  return base - off;
}

function renderCart(cart) {
  const lines = cart.items;
  const total = calculateDiscount(lines, 0.2);
  return total;
}
`;
const KEYS_JS = "const apiKey = 'k1';\nconst apiKey2 = 'k2';\n";
const CONFIG_JSON = '{\n  "apiKey": "k3",\n  "region": "jp"\n}\n';
const LIT = "console.log('x');\nconsole.log(`y`);\n";
let BIG = '';
for (let i = 1; i <= 300; i++) BIG += 'ROW-' + String(i).padStart(4, '0') + ' TODO payload ' + i + '\n';
const LONG = 'x'.repeat(15000) + "SECRET_TOKEN='abc123' " + 'y'.repeat(4000);
const MD = ['# a\n', '# b\n', '# c\n'];

if (process.env.GREP_REDOS === '1') {
  (async () => {
    const C = makeCaller(makeSandbox(NEW_JS));
    // 32 个 a：(a|a)*$ 回溯量 2^32，相对 26 个 a（2^26）慢 64 倍。
    // 26 个 a 在快 runner 上只需 4.5s < 8s 超时，负向基线会误判通过（run 46009629186）；
    // 控制面实测 26 个 a 已 9.2s，32 个 a 在任何 runner 上都远超 8s，探针仍在 8s 被杀，CI 耗时不变。
    await C.call('write', { path: '/workspace/redos.txt', content: 'a'.repeat(32) + '!' });
    const t0 = Date.now();
    const r = await C.call('grep', { pattern: '(a|a)*$' });
    process.stdout.write(
      JSON.stringify({ ms: Date.now() - t0, isError: !!r.isError, text: textOf(r).slice(0, 200) }) + '\n',
      () => process.exit(0),
    );
  })();
} else {
(async () => {
  const results = [];
  function check(name, pass, detail) {
    results.push({ name, pass: !!pass, detail: detail === undefined || detail === null ? '' : String(detail) });
  }
  async function seed(C, path, content) {
    const r = await C.call('write', { path: path, content: content });
    if (r && r.isError) throw new Error('seed failed: ' + textOf(r));
  }
  const T = (r) => textOf(r);
  const count = (hay, needle) => hay.split(needle).length - 1;
  let N, O;
  try {
    N = makeCaller(makeSandbox(NEW_JS));
    if (OLD_JS) O = makeCaller(makeSandbox(OLD_JS));
  } catch (e) {
    console.log(JSON.stringify({ results: [{ name: '产物加载', pass: false, detail: String((e && e.stack) || e) }] }, null, 1));
    return;
  }

  try {
    for (const [p, c] of [
      ['/workspace/pricing.js', PRICING],
      ['/workspace/keys.js', KEYS_JS],
      ['/workspace/config.json', CONFIG_JSON],
      ['/workspace/lit.js', LIT],
      ['/workspace/big.txt', BIG],
      ['/workspace/min.js', LONG],
      ['/workspace/aa.md', MD[0]],
      ['/workspace/bb.md', MD[1]],
      ['/workspace/cc.md', MD[2]],
      ['/workspace/src/a.ts', 'export const a = 1;'],
      ['/workspace/pkg/src/b.ts', 'export const b = 2;'],
    ]) await seed(N, p, c);
    if (O) {
      await seed(O, '/workspace/pricing.js', PRICING);
      await seed(O, '/workspace/keys.js', KEYS_JS);
      await seed(O, '/workspace/config.json', CONFIG_JSON);
      await seed(O, '/workspace/lit.js', LIT);
      await seed(O, '/workspace/big.txt', BIG);
      await seed(O, '/workspace/min.js', LONG);
      for (const [i, p] of ['/workspace/aa.md', '/workspace/bb.md', '/workspace/cc.md'].entries())
        await seed(O, p, MD[i]);
    }

    // T1 默认路径：与旧产物逐字节一致（零回归）
    const n1 = await N.call('grep', { pattern: 'calculateDiscount' });
    check('T1 默认输出 2 条命中', !n1.isError && T(n1).split('\n').length === 2, JSON.stringify(T(n1)));
    check('T1 行格式 path:line: text', /^\/workspace\/pricing\.js:4: /.test(T(n1).split('\n')[0]), JSON.stringify(T(n1).split('\n')[0]));
    check('T1 默认无上下文/无 footer', T(n1).indexOf('--') < 0 && T(n1).indexOf('…(') < 0, JSON.stringify(T(n1)));
    check('T1 details total/count', n1.details && n1.details.total === 2 && n1.details.count === 2 && n1.details.nextOffset === null, JSON.stringify(n1.details || {}));
    if (O) {
      const o1 = await O.call('grep', { pattern: 'calculateDiscount' });
      check('T1 与旧产物输出逐字节一致', T(n1) === T(o1), JSON.stringify({ new: T(n1), old: T(o1) }));
    }

    // T2 context 上下文行（匹配 `:` / 上下文 `-`，分组 `--`）
    const n2 = await N.call('grep', { pattern: 'calculateDiscount', context: 1 });
    const t2 = T(n2);
    check('T2 含匹配行上下文', t2.indexOf('/workspace/pricing.js-3-   const base = cart.total;') >= 0, JSON.stringify(t2));
    check('T2 含匹配行本身（:4:）', t2.indexOf('/workspace/pricing.js:4:   const off = calculateDiscount(base, 0.1);') >= 0, '');
    check('T2 含第二处匹配与上下文', t2.indexOf('/workspace/pricing.js-11-   return total;') >= 0 && t2.indexOf(':10:') >= 0, '');
    check('T2 分组之间有 --', t2.split('\n').indexOf('--') >= 0, JSON.stringify(t2));
    check('T2 details.context=1', n2.details && n2.details.context === 1, JSON.stringify(n2.details || {}));
    if (O) {
      const o2 = await O.call('grep', { pattern: 'calculateDiscount', context: 1 });
      check('T2 负向基线：旧实现忽略 context，无上下文行', T(o2).indexOf('-3-') < 0 && T(o2).split('\n').length === 2, JSON.stringify(T(o2)));
    }

    // T3 context 区间合并：上下文不重复、命中行仍标 `:`
    const n3 = await N.call('grep', { pattern: 'calculateDiscount', context: 6 });
    const t3 = T(n3);
    check('T3 合并后上下文行只出现一次', count(t3, 'const base = cart.total;') === 1 && count(t3, 'function renderCart') === 1, JSON.stringify(t3));
    check('T3 两处命中行都保留', t3.indexOf(':4:') >= 0 && t3.indexOf(':10:') >= 0, '');
    check('T3 输出行不重复', new Set(t3.split('\n')).size === t3.split('\n').length, JSON.stringify(t3));

    // T4 files 模式 + glob
    const n4 = await N.call('grep', { pattern: 'apiKey', outputMode: 'files', path: '/workspace' });
    const t4 = T(n4);
    check('T4 files 模式只列文件', t4.indexOf('/workspace/keys.js') >= 0 && t4.indexOf('/workspace/config.json') >= 0 && t4.indexOf(':1:') < 0, JSON.stringify(t4));
    check('T4 files 模式带命中数', t4.indexOf('/workspace/keys.js  ·  2 处命中') >= 0, JSON.stringify(t4));
    check('T4 details.count=文件数 2 / total=命中数 3', n4.details.count === 2 && n4.details.total === 3 && n4.details.fileHits === 2, JSON.stringify(n4.details || {}));
    const n4b = await N.call('grep', { pattern: 'apiKey', outputMode: 'files', glob: '*.js', path: '/workspace' });
    check('T4 glob 过滤掉 config.json', T(n4b).indexOf('config.json') < 0 && T(n4b).indexOf('keys.js') >= 0, JSON.stringify(T(n4b)));
    check('T4 glob 逗号多模式', T(await N.call('grep', { pattern: 'apiKey', outputMode: 'files', glob: '*.json, *.md', path: '/workspace' })).indexOf('keys.js') < 0, '');

    // T5 count 模式
    const n5 = await N.call('grep', { pattern: 'apiKey', outputMode: 'count', path: '/workspace' });
    const t5 = T(n5);
    check('T5 count 每文件命中数', t5.indexOf('/workspace/keys.js: 2 处') >= 0 && t5.indexOf('/workspace/config.json: 1 处') >= 0, JSON.stringify(t5));
    check('T5 count 合计行', t5.indexOf('合计 3 处命中 / 2 个文件') >= 0, JSON.stringify(t5));
    check('T5 非法 outputMode 报错', !!(await N.call('grep', { pattern: 'x', outputMode: 'lines' })).isError, '');

    // T6 分页：offset/limit + total/nextOffset
    const n6 = await N.call('grep', { pattern: 'TODO', limit: 5, offset: 200, path: '/workspace' });
    const t6 = T(n6);
    check('T6 offset=200 命中第 201 条', t6.split('\n')[0].indexOf('ROW-0201 TODO') > 0, JSON.stringify(t6.slice(0, 200)));
    check('T6 limit=5 只回 5 条', t6.split('\n').filter((l) => /ROW-\d{4} TODO/.test(l)).length === 5, JSON.stringify(t6));
    check('T6 footer 给 total 与 nextOffset', t6.indexOf('共 300 处命中') >= 0 && t6.indexOf('offset=205') >= 0, JSON.stringify(t6));
    check('T6 details.nextOffset=205', n6.details && n6.details.total === 300 && n6.details.nextOffset === 205 && n6.details.truncated === true, JSON.stringify(n6.details || {}));
    const n6b = await N.call('grep', { pattern: 'TODO', path: '/workspace' });
    check('T6 默认 200 条 + 分页提示', T(n6b).indexOf('offset=200') >= 0 && n6b.details.nextOffset === 200, JSON.stringify(n6b.details || {}));
    check('T6 offset 超界给明确提示', T(await N.call('grep', { pattern: 'TODO', offset: 999, path: '/workspace' })).indexOf('(offset 超出命中范围)') >= 0, '');
    if (O) {
      const o6 = await O.call('grep', { pattern: 'TODO', limit: 5, offset: 200, path: '/workspace' });
      check('T6 负向基线：旧实现忽略 offset，拿不到第 201 条', T(o6).indexOf('ROW-0201') < 0, JSON.stringify(T(o6).slice(0, 120)));
    }

    // T7 长行命中窗口
    const n7 = await N.call('grep', { pattern: 'SECRET_TOKEN' });
    const t7 = T(n7);
    check('T7 长行能看到命中处的值', t7.indexOf("abc123") >= 0, JSON.stringify(t7.slice(0, 300)));
    check('T7 有前后省略标记', /^…/.test(t7.split(': ').slice(1).join(': ')) && /…\(\+\d+ 字符\)$/.test(t7), JSON.stringify(t7));
    check('T7 输出长度受控（<600）', t7.length < 600, 'len=' + t7.length);
    if (O) {
      const o7 = await O.call('grep', { pattern: 'SECRET_TOKEN' });
      check('T7 负向基线：旧实现只给行首 300 字，看不到值', T(o7).indexOf('abc123') < 0 && T(o7).indexOf('…') < 0, 'len=' + T(o7).length);
    }

    // T8 非法正则降级字面量
    const n8 = await N.call('grep', { pattern: 'console.log(' });
    const t8 = T(n8);
    check('T8 非法正则不报错、降级字面量', !n8.isError && t8.indexOf('已按字面量搜索') >= 0, JSON.stringify(t8));
    check('T8 字面量命中 2 行', t8.split('\n').filter((l) => l.indexOf(': console.log') >= 0).length === 2, JSON.stringify(t8));
    check('T8 details.literal=true', n8.details && n8.details.literal === true, JSON.stringify(n8.details || {}));
    check('T8 空 pattern 报错', !!(await N.call('grep', { pattern: '' })).isError, '');

    // T9 回溯爆炸防护
    for (const p of ['(a|a)*$', '^(a+)+$', '(foo|foobar)+$', '.*.*x']) {
      const t0 = Date.now();
      const r = await N.call('grep', { pattern: p });
      const ms = Date.now() - t0;
      check('T9 拒绝危险正则 ' + p, !!r.isError && T(r).indexOf('回溯爆炸') >= 0 && ms < 500, 'ms=' + ms + ' ' + T(r).slice(0, 160));
    }
    check('T9 安全分组不误伤 (foo|bar)+', !(await N.call('grep', { pattern: '(foo|bar)+' })).isError, '');
    check('T9 安全分组不误伤 console\\.(log|error)', !(await N.call('grep', { pattern: 'console\\.(log|error)' })).isError, '');
    check('T9 危险正则 allowComplexRegex=true 放行', !(await N.call('grep', { pattern: '(a|a)*$', allowComplexRegex: true })).isError, '');

    // T10 find 分页（默认 200，limit/offset + total/nextOffset）
    const n10 = await N.call('find', { pattern: '\\.md$', limit: 1, path: '/workspace' });
    const t10 = T(n10);
    check('T10 find limit=1 只回 1 个', t10.split('\n').filter((l) => /\.md\b/.test(l) && l.indexOf('·') > 0).length === 1, JSON.stringify(t10));
    check('T10 find footer 给总数与 offset', t10.indexOf('共 3 个匹配文件') >= 0 && t10.indexOf('offset=1') >= 0, JSON.stringify(t10));
    check('T10 find details total=3 nextOffset=1', n10.details.total === 3 && n10.details.nextOffset === 1, JSON.stringify(n10.details || {}));
    const n10b = await N.call('find', { pattern: '\\.md$', limit: 1, offset: 2, path: '/workspace' });
    check('T10 find offset=2 取到第 3 个', T(n10b).indexOf('cc.md') >= 0 && T(n10b).indexOf('aa.md') < 0, JSON.stringify(T(n10b)));
    const n10d = await N.call('find', { pattern: '^src/.*\\.ts$', path: '/workspace' });
    check('T10 find 相对搜索目录只匹配根目录下的 src', T(n10d).indexOf('/workspace/src/a.ts') >= 0 && T(n10d).indexOf('/workspace/pkg/src/b.ts') < 0, JSON.stringify(T(n10d)));
    const n10e = await N.call('find', { pattern: '^.*\\.ts$', path: '/workspace/src' });
    check('T10 find 搜索根目录边界正确', T(n10e).indexOf('/workspace/src/a.ts') >= 0 && T(n10e).indexOf('/workspace/pkg/src/b.ts') < 0, JSON.stringify(T(n10e)));
    if (O) {
      const o10 = await O.call('find', { pattern: '\\.md$', limit: 1, offset: 2, path: '/workspace' });
      check('T10 负向基线：旧 find 忽略 limit/offset', T(o10).split('\n').length >= 3, JSON.stringify(T(o10)));
      const n10c = await N.call('find', { pattern: 'pricing\\.js$' });
      const o10c = await O.call('find', { pattern: 'pricing\\.js$' });
      check('T10 find 单结果与旧产物逐字节一致', T(n10c) === T(o10c), JSON.stringify({ n: T(n10c), o: T(o10c) }));
    }

    // T11 schema / 描述 / 静态契约
    const grepTool = N.tools.find((t) => t.name === 'grep');
    const findTool = N.tools.find((t) => t.name === 'find');
    for (const k of ['context', 'outputMode', 'limit', 'offset', 'glob', 'allowComplexRegex'])
      check('T11 grep schema 含 ' + k, !!(grepTool.parameters.properties || {})[k], '');
    check('T11 grep 描述提示 files/count', /outputMode=files/.test(grepTool.description) && /count/.test(grepTool.description), '');
    check('T11 find schema 含 limit/offset', !!(findTool.parameters.properties || {}).limit && !!(findTool.parameters.properties || {}).offset, '');
    check('T11 find 描述提示翻页', /nextOffset|翻页/.test(findTool.description), '');
  } catch (e) {
    check('harness 执行', false, 'exception: ' + ((e && e.stack) || e));
  }
  console.log(JSON.stringify({ results }, null, 1));
})();
}

"""


def _size_ok(new_js: str, baseline: str) -> bool:
    """产物体积增幅 < 98KB。

    v38 当时的门槛是 16KB（只加检索 helper）。但基线固定在 v37 产物，后续轮次
    （v39 用量会计 +21KB、v40 预算护栏 +15KB、v41 预算账本 +3.5KB）都会叠加，
    16KB 会把正当轮次判成回归。改为累计 64KB 上限：仍能挡住异常膨胀（>64KB/轮），
    又不会因轮次叠加误杀。v41 相对该基线实测 +29.5KB。
    P0 基线 bundle 953,863B，相对该基线 +95,791B（__piV49 会话树 +
    Pi-faithful compaction），上限 64KB→98KB（实测值 +4KB 余量）。
    """
    try:
        a = len(Path(new_js).read_bytes())
        b = len(Path(baseline).read_bytes())
        return a - b < 100_352
    except Exception:
        return False


def _redos_probe(js_path: str, timeout: float) -> dict:
    """在独立进程里跑危险正则：旧产物会卡死，新产物应毫秒级拒绝。"""
    env = dict(os.environ, GREP_REDOS="1")
    t0 = time.time()
    try:
        p = subprocess.run(
            ["node", "-e", HARNESS, js_path, ""],
            capture_output=True,
            text=True,
            timeout=timeout,
            env=env,
        )
        ms = int((time.time() - t0) * 1000)
        out = None
        for line in reversed(p.stdout.strip().splitlines()):
            try:
                out = json.loads(line)
                break
            except Exception:
                continue
        return {"timeout": False, "ms": ms, "out": out, "exit": p.returncode, "stderr": p.stderr[-500:]}
    except subprocess.TimeoutExpired:
        return {"timeout": True, "ms": int((time.time() - t0) * 1000), "out": None}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--js", required=True)
    ap.add_argument("--baseline-js", default="")
    ap.add_argument("--out", default=None)
    ap.add_argument("--skip-redos", action="store_true", help="跳过旧产物卡死基线（默认会跑，8s 超时）")
    args = ap.parse_args()

    js_path = str(Path(args.js).resolve())
    baseline = str(Path(args.baseline_js).resolve()) if args.baseline_js else ""
    text = Path(js_path).read_text(encoding="utf-8")
    base_text = Path(baseline).read_text(encoding="utf-8") if baseline else ""

    static = [
        ("S1 v38 helper 齐全", all(k in text for k in ("__piGrepV38Compile", "__piGrepV38Collect", "__piGrepV38Render", "__piGrepV38Preview"))),
        ("S2 旧的 200 条硬截断已移除", "st[Ge].slice(0, 300)" not in text and "L.length >= 200" not in text),
        ("S3 grep schema 含 context/outputMode/limit/offset/glob/allowComplexRegex", all(
            k in text for k in ('context: { type: "number"', 'outputMode: {', 'limit: { type: "number"', 'offset: { type: "number"', 'glob: { type: "string"', 'allowComplexRegex: {')
        )),
        ("S4 上下文/长行窗口渲染存在", "path + (isMatch ? \":\" : \"-\")" in text and '"…(+"' in text),
        ("S5 回溯风险静态检查存在", "__piGrepV38Risk" in text and "回溯爆炸" in text),
        ("S6 补丁幂等标记唯一", text.count("__piGrepV38Compile") >= 1 and text.count("// ── v38: 检索工具") == 1),
        ("S7 find 支持 limit/offset/nextOffset", 'nextOffset: D.length > next ? next : null' in text and "本次显示第 ${offset + 1}-${next} 个" in text),
        ("S8 其它工具未被破坏", all(k in text for k in ('name: "write",', 'name: "read",', 'name: "list",', 'name: "shell",', 'name: "delete",'))),
        ("S9 v37 edit / v36 read 分页仍在", "__piEditV37" in text and "__piReadPagingV36" in text),
        ("S10 产物体积增幅受控（< 98KB，相对 v37 基线）", _size_ok(js_path, baseline) if baseline else True),
        ("S11 基线产物不含 v38 标记（负向基线有效）", (("__piGrepV38" not in base_text) if baseline else True)),
    ]

    p = subprocess.run(["node", "-e", HARNESS, js_path, baseline], capture_output=True, text=True, timeout=300)
    data = None
    if p.stdout.strip():
        try:
            data = json.loads(p.stdout)
        except Exception:
            data = None
    rows = list((data or {}).get("results") or [])

    redos = []
    if not args.skip_redos and baseline:
        old = _redos_probe(baseline, timeout=8)
        redos.append(("T9 负向基线：旧实现遇到 (a|a)*$ 8s 内不返回（UI 冻结）", old["timeout"], f"timeout={old['timeout']} ms={old['ms']}"))
        new = _redos_probe(js_path, timeout=20)
        # The subprocess wall time includes loading the 800KB browser bundle;
        # the probe's `ms` field measures the actual tool execution. Keep the
        # old implementation's process timeout check above, but use the inner
        # measurement for the new implementation's latency assertion.
        new_tool_ms = (new["out"] or {}).get("ms", new["ms"])
        ok_new = (not new["timeout"]) and new["out"] and new["out"].get("isError") and new_tool_ms < 2000
        redos.append(("T9 新实现毫秒级拒绝 (a|a)*$ 且给出原因", bool(ok_new), json.dumps(new["out"] or {}, ensure_ascii=False)[:300] + f" tool_ms={new_tool_ms} wall_ms={new['ms']}"))

    checks = [(s[0], bool(s[1]), "静态") for s in static] + [
        (r["name"], bool(r["pass"]), r.get("detail", "")) for r in rows
    ] + redos
    passed = sum(1 for _, ok, _ in checks if ok)
    total = len(checks)
    failed = [c for c in checks if not c[1]]

    print(f"grep v38: {passed}/{total} PASS")
    for name, ok, detail in checks:
        print(("PASS " if ok else "FAIL ") + name + ("" if ok else " | " + str(detail)[:300]))
    if p.stderr.strip():
        print("harness stderr:", p.stderr[:2000])

    if args.out:
        out = Path(args.out)
        out.mkdir(parents=True, exist_ok=True)
        payload = {
            "passed": passed,
            "total": total,
            "checks": [{"name": n, "pass": ok, "detail": d} for n, ok, d in checks],
        }
        (out / "report.json").write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        lines = [
            "# grep/find 检索工具升级回测（v38）",
            "",
            f"- 产物：`{Path(js_path).name}`",
            f"- 基线：`{Path(baseline).name if baseline else '-'}`",
            f"- 结果：**{passed}/{total} PASS**",
            "",
        ]
        for n, ok, d in checks:
            lines.append(f"- {'✅' if ok else '❌'} {n}" + ("" if ok else f" — `{str(d)[:200]}`"))
        (out / "report.md").write_text("\n".join(lines) + "\n", encoding="utf-8")

    return 0 if passed == total else 1


if __name__ == "__main__":
    raise SystemExit(main())
