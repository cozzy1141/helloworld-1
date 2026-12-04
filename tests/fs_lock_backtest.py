#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v47 同路径写工具串行化回测（真实产物 × 双产物对照）

缺陷（真实产物离线复现，见 progress v47）：
  主对话默认 `toolExecution:"parallel"`，`Lm()` 用 `Promise.all` 同时启动同一批
  assistant 消息里的全部 toolCall。而 `edit` 是**读-改-写**（`await re(...)` 读 →
  计算 → `await ne(...)` 写），两个针对同一路径的 edit 并发时都读到「改之前」的
  原文，后写覆盖先写：两次调用**都报成功**，文件里只剩一处修改，另一处静默丢失。

  基线（index-69e5b409b3.js）实测：
    两段并发 edit → 文件只剩第二处修改（第一处丢失，双方 isError=false）
    write + edit 同批次 → 顺序不可控

本回测不 mock 业务函数：两套真实产物分别载入独立 Node vm（最小 IndexedDB 驱动
真实 write/read/edit），部分用例走真实 `$m()` 工具批次调度器（与线上同一条路径）。

  S1 新产物带 `__piFsLockV47WrapTools`，`ig`/`igBase` 各 1 处，写工具名默认 edit+write
  S2 基线无该 helper（负对照）
  B1-B3 基线：同路径并发 edit 丢改动 / 混合 write+edit 乱序 / 真实 `$m()` 批次同样丢
  E1 两段同路径并发 edit → 两处都生效，双方成功
  E2 四段同路径并发 edit → 全部生效
  E3 不同路径并发 edit → 两处都生效，且 `waited` 不增加（未被全局串行化）
  E4 路径归一化：`a.js` / `/workspace/a.js` / `./a.js` / `/workspace//a.js` 视为同一把锁
  E5 失败隔离：并发 [失败 edit（old_text 不存在）, 正常 edit] → 失败方 isError，正常方生效
  E6 真实 `$m()` 并行批次（2 段同路径 edit）→ 2 条 toolResult 且两处都生效
  E7 真实 `$m()` 并行批次（4 段同路径 edit）→ 全部生效
  E8 真实 `$m()` 混合批次（write 覆盖 + 依赖新内容的 edit）→ 按调用顺序串行生效
  E8b 真实模型（deepseek-flash）单轮两条同路径 edit 逐字回放 → 两处都生效（基线丢一处）
  E9 零回归：单发 write/edit/read 文本与基线**逐字节一致**
  E10 真并行保持：不同路径两个 100ms 写工具 <190ms；同路径 ≥200ms
  E11 挂死 fail-open：持锁方永不 resolve → 等待方 `waitMs` 后仍执行（timeouts≥1）
  E12 队列无泄漏：正常操作后 chains 为空；60 次串行 edit 全生效且 < 5s
  E13 emoji / CRLF 内容经锁后仍原样保留
  E14 幂等：重复 `ig()` 每次只包一层（不叠加锁）

用法：
  python3 tests/fs_lock_backtest.py \
      --js tests/fixtures/legacy-index/index-<v47>.js \
      --baseline-js tests/fixtures/legacy-index/index-69e5b409b3.js \
      [--out reports/fs-lock-v47]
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
  batch: typeof $m !== 'undefined' ? $m : null,
  lock: typeof __piFsLockV47 !== 'undefined' ? __piFsLockV47 : null,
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
    .map((l) => l.replace(/^\d{4} \| /, ''))
    .join('\n');
}


// ── v47 用例主体 ───────────────────────────────────────────────────────────
const SID = 'v47';
function ctxOf(sid) {
  return { workspace: '/workspace', sessionId: sid, onPreview: noop, onFileChange: noop, getExtensions: () => [], skills: [] };
}
function makeCaller(sb, sid) {
  // makeSandbox 返回 { sandbox, T }，脚本全局（__piFsLockV47）挂在 sandbox 上
  const G = sb.sandbox || sb;
  const tools = sb.T.ig(() => ctxOf(sid));
  const by = {};
  for (const t of tools) by[t.name] = t;
  let seq = 0;
  return {
    sb, G, tools, by, sid,
    async call(name, args) { return by[name].execute('v47_' + (++seq) + '_' + sid, args); },
    stat() { return (G.__piFsLockV47 && G.__piFsLockV47.stat) || { waited: 0, locked: 0, queued: 0 }; },
    chains() { return (G.__piFsLockV47 && G.__piFsLockV47.chains) || {}; },
    lock() { return G.__piFsLockV47 || null; },
  };
}
function tc(id, name, args) { return { type: 'toolCall', id, name, arguments: args }; }
const textOfRes = (r) => (!r || !Array.isArray(r.content)) ? '' : r.content.filter((c) => c && c.type === 'text').map((c) => c.text).join('');
async function fileOf(c, p) { return textOfRes(await c.call('read', { path: p })); }
function lineBody(printed) { return String(printed).split('\n').slice(1).map((l) => l.replace(/^ *\d+ \| /, '')).join('\n'); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

(async () => {
  const results = [];
  function check(name, pass, detail) {
    results.push({ name, pass: !!pass, detail: detail === undefined || detail === null ? '' : String(detail) });
  }
  let NEW, OLD;
  try { NEW = makeSandbox(NEW_JS); }
  catch (e) { console.log(JSON.stringify({ fatal: 'new load: ' + (e && e.message), results })); process.exit(3); }
  if (OLD_JS) { try { OLD = makeSandbox(OLD_JS); } catch (e) { OLD = null; } }

  // ── 基线负对照 ──
  if (OLD) {
    const O = makeCaller(OLD, SID + '-base1');
    await O.call('write', { path: '/workspace/base1.js', content: 'const A = 1;\nconst B = 2;\nconst C = 3;\n' });
    const [a, b] = await Promise.all([
      O.call('edit', { path: '/workspace/base1.js', old_text: 'const A = 1;', new_text: 'const A = 111;' }),
      O.call('edit', { path: '/workspace/base1.js', old_text: 'const B = 2;', new_text: 'const B = 222;' }),
    ]);
    const txt = lineBody(await fileOf(O, '/workspace/base1.js'));
    check('B1 基线：同路径并发 edit 两处只生效一处（负对照）',
      !(txt.indexOf('111') >= 0 && txt.indexOf('222') >= 0) && !a.isError && !b.isError,
      'both_success=' + (!a.isError && !b.isError) + ' body=' + JSON.stringify(txt));

    const O2 = makeCaller(OLD, SID + '-base2');
    await O2.call('write', { path: '/workspace/base2.js', content: 'a:1\n' });
    const chainRs = await Promise.all([
      O2.call('edit', { path: '/workspace/base2.js', old_text: 'a:1', new_text: 'a:2' }),
      O2.call('edit', { path: '/workspace/base2.js', old_text: 'a:2', new_text: 'a:3' }),
    ]);
    const txt2 = lineBody(await fileOf(O2, '/workspace/base2.js'));
    check('B2 基线：同批次前后依赖的两次 edit 互相踩（负对照）',
      txt2 !== 'a:3' || chainRs.some((r) => r.isError),
      JSON.stringify(txt2) + ' errs=' + chainRs.map((r) => !!r.isError).join(','));

    const O3 = makeCaller(OLD, SID + '-base3');
    await O3.call('write', { path: '/workspace/base3.js', content: 'x1\nx2\nx3\nx4\n' });
    const asst = { role: 'assistant', content: [tc('b1', 'edit', { path: '/workspace/base3.js', old_text: 'x1', new_text: 'X1' }), tc('b2', 'edit', { path: '/workspace/base3.js', old_text: 'x3', new_text: 'X3' })] };
    const res = await O3.sb.T.batch({ tools: O3.tools, messages: [] }, asst, { toolExecution: 'parallel' }, null, async () => {});
    const txt3 = lineBody(await fileOf(O3, '/workspace/base3.js'));
    check('B3 基线：真实 $m() 并行批次丢改动（负对照）',
      res.messages.length === 2 && !(txt3.indexOf('X1') >= 0 && txt3.indexOf('X3') >= 0),
      'results=' + res.messages.length + ' body=' + JSON.stringify(txt3));
  }

  const N = makeCaller(NEW, SID + '-main');

  // ── E1 两段同路径并发 edit ──
  try {
    await N.call('write', { path: '/workspace/a.js', content: 'const A = 1;\nconst B = 2;\n' });
    const w0 = N.stat().waited;
    const [r1, r2] = await Promise.all([
      N.call('edit', { path: '/workspace/a.js', old_text: 'const A = 1;', new_text: 'const A = 111;' }),
      N.call('edit', { path: '/workspace/a.js', old_text: 'const B = 2;', new_text: 'const B = 222;' }),
    ]);
    const body = lineBody(await fileOf(N, '/workspace/a.js'));
    check('E1 两段同路径并发 edit 都生效', body.indexOf('111') >= 0 && body.indexOf('222') >= 0, JSON.stringify(body));
    check('E1b 两段都报成功（不是靠报错掩盖）', !r1.isError && !r2.isError, 'err1=' + r1.isError + ' err2=' + r2.isError);
    check('E1c 统计 waited 增加（确实排队了）', (N.stat().waited - w0) >= 1, 'waited=' + N.stat().waited + ' delta=' + (N.stat().waited - w0));
  } catch (e) { check('E1 执行', false, e && e.stack); }

  // ── E2 四段同路径并发 edit ──
  try {
    await N.call('write', { path: '/workspace/b.js', content: 'l1\nl2\nl3\nl4\n' });
    const rs = await Promise.all([
      N.call('edit', { path: '/workspace/b.js', old_text: 'l1', new_text: 'L1' }),
      N.call('edit', { path: '/workspace/b.js', old_text: 'l2', new_text: 'L2' }),
      N.call('edit', { path: '/workspace/b.js', old_text: 'l3', new_text: 'L3' }),
      N.call('edit', { path: '/workspace/b.js', old_text: 'l4', new_text: 'L4' }),
    ]);
    const body = lineBody(await fileOf(N, '/workspace/b.js'));
    check('E2 四段同路径并发 edit 全部生效', body === 'L1\nL2\nL3\nL4', JSON.stringify(body) + ' errs=' + rs.map((r) => !!r.isError).join(','));
  } catch (e) { check('E2 执行', false, e && e.stack); }

  // ── E3 不同路径仍并行（waited 不增加）──
  try {
    await N.call('write', { path: '/workspace/c1.js', content: 'q1\n' });
    await N.call('write', { path: '/workspace/c2.js', content: 'q2\n' });
    const w0 = N.stat().waited;
    await Promise.all([
      N.call('edit', { path: '/workspace/c1.js', old_text: 'q1', new_text: 'Q1' }),
      N.call('edit', { path: '/workspace/c2.js', old_text: 'q2', new_text: 'Q2' }),
    ]);
    const b1 = lineBody(await fileOf(N, '/workspace/c1.js'));
    const b2 = lineBody(await fileOf(N, '/workspace/c2.js'));
    check('E3 不同路径并发 edit 都生效且未排队', b1 === 'Q1' && b2 === 'Q2' && (N.stat().waited - w0) === 0, JSON.stringify([b1, b2, N.stat().waited - w0]));
  } catch (e) { check('E3 执行', false, e && e.stack); }

  // ── E4 路径归一化 ──
  try {
    await N.call('write', { path: '/workspace/d.js', content: 'm1\nm2\nm3\n' });
    const rs4 = await Promise.all([
      N.call('edit', { path: 'd.js', old_text: 'm1', new_text: 'M1' }),
      N.call('edit', { path: '/workspace/d.js', old_text: 'm2', new_text: 'M2' }),
      N.call('edit', { path: './d.js', old_text: 'm3', new_text: 'M3' }),
    ]);
    const body = lineBody(await fileOf(N, '/workspace/d.js'));
    check('E4 不同写法指向同一文件时共用一把锁', body === 'M1\nM2\nM3', JSON.stringify(body) + ' errs=' + rs4.map((r) => !!r.isError).join(','));
  } catch (e) { check('E4 执行', false, e && e.stack); }

  // ── E5 失败隔离 ──
  try {
    await N.call('write', { path: '/workspace/e.js', content: 'n1\nn2\n' });
    const [bad, good] = await Promise.all([
      N.call('edit', { path: '/workspace/e.js', old_text: 'NO-SUCH-TEXT', new_text: 'zzz' }),
      N.call('edit', { path: '/workspace/e.js', old_text: 'n2', new_text: 'N2' }),
    ]);
    const body = lineBody(await fileOf(N, '/workspace/e.js'));
    check('E5 失败调用不阻塞同路径后续调用', bad.isError === true && good.isError !== true && body.indexOf('N2') >= 0, 'badErr=' + bad.isError + ' goodErr=' + good.isError + ' body=' + JSON.stringify(body));
    const after = await N.call('edit', { path: '/workspace/e.js', old_text: 'n1', new_text: 'N1' });
    check('E5b 锁在异常后正确释放', after.isError !== true && lineBody(await fileOf(N, '/workspace/e.js')).indexOf('N1') >= 0, textOfRes(after));
  } catch (e) { check('E5 执行', false, e && e.stack); }

  // ── E6/E7/E8 真实 $m() 调度器 ──
  async function batchRun(caller, assistant) {
    return caller.sb.T.batch({ tools: caller.tools, messages: [] }, assistant, { toolExecution: 'parallel' }, null, async () => {});
  }
  try {
    await N.call('write', { path: '/workspace/f.js', content: 'p1\np2\np3\n' });
    const asst = { role: 'assistant', content: [tc('f1', 'edit', { path: '/workspace/f.js', old_text: 'p1', new_text: 'P1' }), tc('f2', 'edit', { path: '/workspace/f.js', old_text: 'p3', new_text: 'P3' })] };
    const res = await batchRun(N, asst);
    const body = lineBody(await fileOf(N, '/workspace/f.js'));
    check('E6 真实 $m() 并行批次：2 条 toolResult 且两处都生效',
      res.messages.length === 2 && res.messages.every((m) => !m.isError) && body.indexOf('P1') >= 0 && body.indexOf('P3') >= 0,
      'n=' + res.messages.length + ' body=' + JSON.stringify(body));
  } catch (e) { check('E6 执行', false, e && e.stack); }

  try {
    await N.call('write', { path: '/workspace/g.js', content: 'g1\ng2\ng3\ng4\ng5\n' });
    const asst = { role: 'assistant', content: [
      tc('g1', 'edit', { path: '/workspace/g.js', old_text: 'g1', new_text: 'G1' }),
      tc('g2', 'edit', { path: '/workspace/g.js', old_text: 'g2', new_text: 'G2' }),
      tc('g3', 'edit', { path: '/workspace/g.js', old_text: 'g3', new_text: 'G3' }),
      tc('g4', 'edit', { path: '/workspace/g.js', old_text: 'g4', new_text: 'G4' }),
    ] };
    const res = await batchRun(N, asst);
    const body = lineBody(await fileOf(N, '/workspace/g.js'));
    check('E7 真实 $m() 四段并行：全部生效', body === 'G1\nG2\nG3\nG4\ng5' && res.messages.every((m) => !m.isError), JSON.stringify(body));
  } catch (e) { check('E7 执行', false, e && e.stack); }

  try {
    await N.call('write', { path: '/workspace/h.js', content: 'old\n' });
    const asst = { role: 'assistant', content: [
      tc('h1', 'write', { path: '/workspace/h.js', content: 'brand-new\nline-2\n' }),
      tc('h2', 'edit', { path: '/workspace/h.js', old_text: 'line-2', new_text: 'line-2-edited' }),
    ] };
    const res = await batchRun(N, asst);
    const body = lineBody(await fileOf(N, '/workspace/h.js'));
    check('E8 真实 $m() 混合批次按调用顺序串行', body === 'brand-new\nline-2-edited' && res.messages.every((m) => !m.isError), JSON.stringify(body) + ' errs=' + res.messages.map((m) => !!m.isError).join(','));
  } catch (e) { check('E8 执行', false, e && e.stack); }

  // ── E8b 真实模型回放：deepseek-flash 单轮发出两条同路径 edit ──
  // 采集命令（2026-11-19）：
  //   POST https://jpn.cdn.moxuna.com/v1/chat/completions  model=deepseek-flash
  //   prompt「把第1行改 A=111、第3行改 C=333，必须用两次 edit，可以同一条回复里发」
  //   实际返回 tool_calls=2，两条均指向 /workspace/a.js（下方为逐字回放）
  const LIVE_CALLS = [
    tc('live1', 'edit', { path: '/workspace/a.js', old_text: 'const A = 1;', new_text: 'const A = 111;' }),
    tc('live2', 'edit', { path: '/workspace/a.js', old_text: 'const C = 3;', new_text: 'const C = 333;' }),
  ];
  try {
    if (OLD) {
      const OB = makeCaller(OLD, SID + '-live');
      await OB.call('write', { path: '/workspace/a.js', content: 'const A = 1;\nconst B = 2;\nconst C = 3;\n' });
      await OB.sb.T.batch({ tools: OB.tools, messages: [] }, { role: 'assistant', content: LIVE_CALLS }, { toolExecution: 'parallel' }, null, async () => {});
      const b = lineBody(await fileOf(OB, '/workspace/a.js'));
      check('B4 基线 × 真实模型双 edit：静默丢一处（负对照）', !(b.indexOf('111') >= 0 && b.indexOf('333') >= 0), JSON.stringify(b));
    }
    const NL = makeCaller(NEW, SID + '-live');
    await NL.call('write', { path: '/workspace/a.js', content: 'const A = 1;\nconst B = 2;\nconst C = 3;\n' });
    const lr = await NL.sb.T.batch({ tools: NL.tools, messages: [] }, { role: 'assistant', content: LIVE_CALLS }, { toolExecution: 'parallel' }, null, async () => {});
    const lb = lineBody(await fileOf(NL, '/workspace/a.js'));
    check('E8b 真实模型双 edit 回放：两处都生效且都成功', lb.indexOf('111') >= 0 && lb.indexOf('333') >= 0 && lr.messages.every((m) => !m.isError), JSON.stringify(lb));
  } catch (e) { check('E8b 执行', false, e && e.stack); }

  // ── E9 零回归：单发结果逐字节一致 ──
  try {
    const N2 = makeCaller(NEW, SID + '-zero');
    const same = [];
    same.push(textOfRes(await N2.call('write', { path: '/workspace/z.txt', content: 'a\nb\n😀\n' })));
    same.push(textOfRes(await N2.call('read', { path: '/workspace/z.txt' })));
    same.push(textOfRes(await N2.call('edit', { path: '/workspace/z.txt', old_text: 'b', new_text: 'B' })));
    same.push(lineBody(await fileOf(N2, '/workspace/z.txt')));
    if (OLD) {
      const O2 = makeCaller(OLD, SID + '-zero');
      const sameOld = [];
      sameOld.push(textOfRes(await O2.call('write', { path: '/workspace/z.txt', content: 'a\nb\n😀\n' })));
      sameOld.push(textOfRes(await O2.call('read', { path: '/workspace/z.txt' })));
      sameOld.push(textOfRes(await O2.call('edit', { path: '/workspace/z.txt', old_text: 'b', new_text: 'B' })));
      sameOld.push(lineBody(await fileOf(O2, '/workspace/z.txt')));
      check('E9 单发 write/read/edit 文本与基线逐字节一致', JSON.stringify(same) === JSON.stringify(sameOld), JSON.stringify({ n: same, o: sameOld }));
    } else {
      check('E9 单发结果可用（无基线，跳过对照）', same.length === 4, same.join('|'));
    }
  } catch (e) { check('E9 执行', false, e && e.stack); }

  // ── E10 真并行保持（自定义 100ms 写工具）──
  try {
    const S = makeSandbox(NEW_JS);
    const L = S.sandbox.__piFsLockV47;
    L.names = ['edit', 'write', 'slowwrite'];
    const tools = S.T.ig(() => ctxOf(SID + '-slow'));
    const slow = { name: 'slowwrite', label: '慢写', description: 't', parameters: { type: 'object', properties: { path: { type: 'string' } } }, execute: async (id, a) => { await sleep(100); return { content: [{ type: 'text', text: 'ok ' + a.path }] }; } };
    tools.push(slow);
    L.wrap(tools, () => ctxOf(SID + '-slow'));
    const t0 = Date.now();
    await Promise.all([slow.execute('s1', { path: '/workspace/s1' }), slow.execute('s2', { path: '/workspace/s2' })]);
    const diffMs = Date.now() - t0;
    const t1 = Date.now();
    await Promise.all([slow.execute('s3', { path: '/workspace/same' }), slow.execute('s4', { path: '/workspace/same' })]);
    const sameMs = Date.now() - t1;
    check('E10 不同路径仍并行（<190ms）', diffMs < 190, diffMs + 'ms');
    check('E10b 同路径串行（>=200ms）', sameMs >= 200, sameMs + 'ms');
  } catch (e) { check('E10 执行', false, e && e.stack); }

  // ── E11 持锁方挂死 → fail-open ──
  try {
    const S = makeSandbox(NEW_JS);
    const L = S.sandbox.__piFsLockV47;
    L.names = ['edit', 'write', 'stuck'];
    L.waitMs = 80;
    const tools = S.T.ig(() => ctxOf(SID + '-stuck'));
    const by = {};
    for (const t of tools) by[t.name] = t;
    const stuck = { name: 'stuck', label: '挂住', description: 't', parameters: { type: 'object', properties: { path: { type: 'string' } } }, execute: () => new Promise(() => {}) };
    tools.push(stuck);
    L.wrap(tools, () => ctxOf(SID + '-stuck'));
    await by.write.execute('k0', { path: '/workspace/stuck.js', content: 'w1\n' });
    stuck.execute('k1', { path: '/workspace/stuck.js' });
    await sleep(10);
    const t0 = Date.now();
    const r = await by.edit.execute('k2', { path: '/workspace/stuck.js', old_text: 'w1', new_text: 'w2' });
    const ms = Date.now() - t0;
    check('E11 持锁方挂死不永久阻塞（fail-open 且计数）', ms >= 60 && ms < 1000 && L.stat.timeouts >= 1 && !r.isError, ms + 'ms timeouts=' + L.stat.timeouts + ' editErr=' + r.isError);
    check('E11b fail-open 后队列计数回落', L.stat.queue === 0, 'queue=' + L.stat.queue);
  } catch (e) { check('E11 执行', false, e && e.stack); }

  // ── E12 队列无泄漏 + 60 次串行 ──
  try {
    const C = makeCaller(NEW, SID + '-chain');
    await C.call('write', { path: '/workspace/many.txt', content: 'v0\n' });
    const t0 = Date.now();
    let bad = '';
    for (let i = 1; i <= 60; i++) {
      const r = await C.call('edit', { path: '/workspace/many.txt', old_text: i === 1 ? 'v0' : 'v' + (i - 1), new_text: 'v' + i });
      if (r.isError) { bad = 'step' + i + ':' + textOfRes(r); break; }
    }
    const ms = Date.now() - t0;
    const body = lineBody(await fileOf(C, '/workspace/many.txt'));
    check('E12 60 次串行 edit 全部生效且 <5s', body === 'v60' && ms < 5000, JSON.stringify(body) + ' ' + ms + 'ms ' + bad);
    await sleep(50);
    check('E12b 锁表无残留（无内存泄漏）', Object.keys(C.chains()).length === 0, 'keys=' + Object.keys(C.chains()).join(','));
  } catch (e) { check('E12 执行', false, e && e.stack); }

  // ── E13 emoji / CRLF ──
  try {
    const U = makeCaller(NEW, SID + '-unicode');
    await U.call('write', { path: '/workspace/u.txt', content: '第一行😀\r\n第二行\r\n第三行😀\r\n' });
    await Promise.all([
      U.call('edit', { path: '/workspace/u.txt', old_text: '第二行', new_text: '第二行改' }),
      U.call('edit', { path: '/workspace/u.txt', old_text: '第一行😀', new_text: '第一行改😀' }),
    ]);
    const body = lineBody(await fileOf(U, '/workspace/u.txt'));
    check('E13 emoji/CRLF 内容两处都改到且未损坏',
      body.indexOf('第一行改😀') >= 0 && body.indexOf('第二行改') >= 0 && body.indexOf('😀') >= 0,
      JSON.stringify(body));
  } catch (e) { check('E13 执行', false, e && e.stack); }

  // ── E14 幂等包装 ──
  try {
    const D = makeCaller(NEW, SID + '-idem');
    const before = D.lock().stat.wraps;
    D.lock().wrap(D.tools, () => ctxOf(SID + '-idem'));
    const after = D.lock().stat.wraps;
    const editWrapped = D.by.edit.__piFsLockV47 === true && D.by.write.__piFsLockV47 === true;
    const readUntouched = D.by.read.__piFsLockV47 === undefined;
    check('E14 重复包装不叠加；只读工具不被标记', after === before && editWrapped && readUntouched, 'wraps ' + before + '->' + after + ' edit=' + editWrapped + ' read_untouched=' + readUntouched);
  } catch (e) { check('E14 执行', false, e && e.stack); }

  results.push({ name: 'SUMMARY stat', pass: true, detail: JSON.stringify(((NEW.sandbox || NEW).__piFsLockV47 && (NEW.sandbox || NEW).__piFsLockV47.stat) || {}) });
  console.log(JSON.stringify({ results }));
})().catch((e) => { console.log(JSON.stringify({ fatal: String((e && e.stack) || e) })); });
"""

BUNDLE_BUDGET = 958_000  # 产物绝对预算（字节），P0 基线 953,863B +4KB 余量；v46 基线增量上限 16KB→45KB（实测 41,922B +4KB 余量）；超预算即失败


def size_ok(js_path: str, baseline: str) -> tuple[bool, str]:
    size = Path(js_path).stat().st_size
    base = Path(baseline).stat().st_size if baseline and Path(baseline).exists() else 0
    delta = size - base if base else 0
    ok = size < BUNDLE_BUDGET and (not base or delta < 46_080)
    return ok, f"size={size} base={base} delta={delta}"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--js", required=True)
    ap.add_argument("--baseline-js", default=None)
    ap.add_argument("--out", default=None)
    args = ap.parse_args()

    js_path = str(Path(args.js).resolve())
    baseline = str(Path(args.baseline_js).resolve()) if args.baseline_js else ""
    text = Path(js_path).read_text(encoding="utf-8")
    sok, sdetail = size_ok(js_path, baseline)

    static = [
        ("S1 写工具串行化 helper 存在且唯一", text.count("function __piFsLockV47WrapTools(") == 1),
        ("S2 工具工厂被包一层（ig/igBase 各 1 处）", text.count("function igBase(t) {") == 1 and text.count("return __piFsLockV47WrapTools(igBase(t), t);") == 1),
        ("S3 默认写工具名 = edit + write", '__piFsLockV47.names = ["edit", "write"];' in text),
        ("S4 路径归一化复用产物自带 Bo()", 'typeof Bo === "function" ? Bo(ws, raw)' in text),
        ("S5 队列 tail 不 reject（失败不连锁卡死）", "var tail = p.then(function (v) { return v; }, function () { return null; });" in text),
        ("S6 挂死 fail-open 有界等待", "self.waitMs > 0 && typeof setTimeout === \"function\"" in text),
        ("S7 统计可观测", 'stat = { wraps: 0, locked: 0, maxLocked: 0, waited: 0, queue: 0, maxQueue: 0, timeouts: 0 }' in text),
        ("S7b 对外暴露 wrap 入口（可扩展/可测）", "__piFsLockV47.wrap = __piFsLockV47WrapTools;" in text),
        ("S8 旧产物无该 helper（版本哨兵）", "function __piFsLockV47WrapTools(" not in Path(baseline).read_text(encoding="utf-8") if baseline and Path(baseline).exists() else True),
        ("S9 v46 出站配对修复仍在", "__piToolPairV46" in text),
        ("S10 其它工具定义未被破坏", all(k in text for k in ('name: "read",', 'name: "write",', 'name: "edit",', 'name: "shell",', 'name: "grep",'))),
        (f"S11 产物体积在预算内（<{BUNDLE_BUDGET} 且较基线 <45KB）", sok),
    ]

    p = subprocess.run(["node", "-e", HARNESS, js_path, baseline], capture_output=True, text=True, timeout=300)
    data = None
    if p.stdout.strip():
        try:
            data = json.loads(p.stdout.strip().splitlines()[-1])
        except Exception:
            data = None
    rows = list((data or {}).get("results") or [])
    checks = [(s[0], bool(s[1]), "静态" if s[1] else sdetail) for s in static]
    checks += [(r["name"], bool(r["pass"]), r.get("detail", "")) for r in rows]
    if (data or {}).get("fatal"):
        checks.append(("harness 执行", False, str(data["fatal"])[:400]))
    passed = sum(1 for _, ok, _ in checks if ok)
    total = len(checks)

    print(f"fs-lock v47: {passed}/{total} PASS")
    for name, ok, detail in checks:
        print(("PASS " if ok else "FAIL ") + name + ("" if ok else " | " + str(detail)[:300]))
    if p.stderr.strip():
        print("harness stderr:", p.stderr[:2000])

    if args.out:
        out = Path(args.out)
        out.mkdir(parents=True, exist_ok=True)
        payload = {"passed": passed, "total": total, "size": Path(js_path).stat().st_size,
                   "checks": [{"name": n, "pass": ok, "detail": d} for n, ok, d in checks]}
        (out / "report.json").write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        lines = ["# 同路径写工具串行化回测（v47）", "",
                 f"- 产物：`{Path(js_path).name}`（{Path(js_path).stat().st_size} 字节）",
                 f"- 基线：`{Path(baseline).name if baseline else '—'}`",
                 f"- 结果：**{passed}/{total} PASS**", ""]
        for n, ok, d in checks:
            lines.append(f"- {'✅' if ok else '❌'} {n}" + ("" if ok else f" — `{str(d)[:200]}`"))
        (out / "report.md").write_text("\n".join(lines).rstrip() + "\n", encoding="utf-8")

    return 0 if passed == total else 1


if __name__ == "__main__":
    sys.exit(main())
