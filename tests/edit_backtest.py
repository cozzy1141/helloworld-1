#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v37 edit 工具升级回测（真实产物 + 真实 edit 工具 + 最小 IndexedDB）

背景（真实产物静态证据 + tests/live_edit_e2e.py 真实端点基线）：
  edit 工具只做「唯一精确子串」一次替换：
    T.content.indexOf(old_text) → 找不到就「未找到 old_text，请先用 read 确认内容」
  而 read 输出的每一行都带 `  12 | ` 行号前缀；同一行出现两次就拒绝；一次只能改一处；
  缩进/CRLF 不一致直接失败。真实端点实测（deepseek-flash）3 处常量修改：5 轮请求 / 18.2s，
  且模型先尝试 shell + fs.writeFileSync 整文件重写（绕过工具层）。
  对标 Cline replace_in_file（多 SEARCH/REPLACE 块）、Aider editblock（缩进归一化模糊匹配）、
  Claude Code Edit（replace_all + 最近似片段提示）。

本回测加载线上产物，用真实 `ig()` 工具工厂 + 最小 IndexedDB 驱动真实 edit 工具：
  基线 B1-B7  旧产物在同一批场景下的行为（负向基线，证明缺口真实存在）
  T1   默认路径精确唯一替换：文本/内容与旧产物逐字节一致（零回归）
  T2   未找到 → 可读错误 + 最近似片段 + 行号/缩进/CRLF 提示
  T3   重复出现 → 默认拒绝，并告知 replace_all
  T4   replace_all 全部替换
  T5   一次调用三段批量修改
  T6   批量原子性：任一失败整体不写
  T7   read 行号前缀容错（不把行号写进文件）
  T8   CRLF 文件 + LF old_text
  T9   缩进不一致 → 归一行级匹配并按文件缩进写回
  T10  归一化后多义 → 失败且给行号（不猜）
  T11  嵌套插入保持相对缩进
  T12  no-op 不写盘、不报错
  T13  参数校验（空 old_text / 缺参 / 不存在 / 超 20 段 / edits 空数组回退）
  T14  链式批量（先全量重命名，再改赋值）
  T15  5000 行 replace_all 正确性与耗时
  T16  emoji/中文、单行 9000 字符
  T17  批量中某段多义 → 整体失败且无部分写入
  T18  schema/描述/工具清单

用法：
  python3 tests/edit_backtest.py --js tests/fixtures/legacy-index/index-<new>.js \
      [--baseline-js tests/fixtures/legacy-index/index-62d421990d.js] \
      [--out reports/edit-v37]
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

const SRC = `// order service
const MAX_RETRY = 3;
const TIMEOUT_MS = 8000;

async function fetchOrder(id) {
  for (let i = 0; i < MAX_RETRY; i++) {
    try {
      const res = await request('/api/order/' + id);
      if (!res.ok) throw new Error('bad status ' + res.status);
      return await res.json();
    } catch (err) {
      console.warn('retry', i, err.message);
    }
  }
  return null;
}

async function cancelOrder(id) {
  await flushQueued();
  await request('/api/cancel/' + id);
  return true;
}

async function auditOrder(id) {
  await flushQueued();
  return true;
}
`;

// read 工具真实输出的一行：`  12 |     const x = 1;`
const readLine = (n, line) => String(n).padStart(4) + ' | ' + line;

(async () => {
  const results = [];
  function check(name, pass, detail) {
    results.push({ name, pass: !!pass, detail: detail === undefined || detail === null ? '' : String(detail) });
  }
  async function seed(C, path, content) {
    const r = await C.call('write', { path: path, content: content });
    if (r && r.isError) throw new Error('seed failed: ' + textOf(r));
  }
  async function raw(C, path) {
    const r = await C.call('read', { path: path, offset: 1, limit: 2000 });
    return stripNums(textOf(r)).split('\n').filter((l, i) => !(i === 0 && /^文件 /.test(l))).join('\n');
  }
  function count(hay, needle) { return hay.split(needle).length - 1; }
  const APP = SRC.replace(/\n$/, '');

  let N, O;
  try {
    N = makeCaller(makeSandbox(NEW_JS));
    if (OLD_JS) O = makeCaller(makeSandbox(OLD_JS));
  } catch (e) {
    check('产物加载', false, String((e && e.stack) || e));
    console.log(JSON.stringify({ results }, null, 1));
    return;
  }

  try {
    // ── 基线：旧实现的行为（同一套断言，用来证明缺口真实存在）──
    if (O) {
      await seed(O, '/workspace/app.js', SRC);
      const o1 = await O.call('edit', { path: '/workspace/app.js', old_text: readLine(2, 'const MAX_RETRY = 3;'), new_text: readLine(2, 'const MAX_RETRY = 5;') });
      check('B1 负向基线：old_text 带 read 行号前缀 → 旧实现失败', !!o1.isError, textOf(o1));
      const o2 = await O.call('edit', { path: '/workspace/app.js', old_text: '  await flushQueued();', new_text: '  await flushQueuedNow();' });
      check('B2 负向基线：重复片段 → 旧实现拒绝', !!o2.isError && textOf(o2).indexOf('出现多次') >= 0, textOf(o2));
      const o3 = await O.call('edit', { path: '/workspace/app.js', edits: [{ old_text: 'const MAX_RETRY = 3;', new_text: 'const MAX_RETRY = 5;' }] });
      check('B3 负向基线：edits 批量参数不被旧实现识别', !!o3.isError, textOf(o3));
      const o4 = await O.call('edit', { path: '/workspace/app.js', old_text: 'const MAX_RETRY = 3;\nconst TIMEOUT_MS = 8000;', new_text: 'const MAX_RETRY = 5;\nconst TIMEOUT_MS = 12000;' });
      check('B4 负向基线：LF old_text 精确匹配（基线用于对比）', !o4.isError, textOf(o4));
      await seed(O, '/workspace/crlf.js', SRC.replace(/\n/g, '\r\n'));
      const o5 = await O.call('edit', { path: '/workspace/crlf.js', old_text: 'const MAX_RETRY = 3;\nconst TIMEOUT_MS = 8000;', new_text: 'const MAX_RETRY = 5;\nconst TIMEOUT_MS = 12000;' });
      check('B5 负向基线：CRLF 文件 + LF old_text → 旧实现失败', !!o5.isError, textOf(o5));
      const o6 = await O.call('edit', { path: '/workspace/app.js', old_text: '        const res = await request(\'/api/order/\' + id);\n        if (!res.ok) throw new Error(\'bad status \' + res.status);', new_text: '        const res = await request2(\'/api/order/\' + id);' });
      check('B6 负向基线：缩进不符 → 旧实现失败', !!o6.isError, textOf(o6));
      await seed(O, '/workspace/rep.js', 'a();\nb();\na();\nc();\na();');
      const o7 = await O.call('edit', { path: '/workspace/rep.js', old_text: 'a();', new_text: 'z();', replace_all: true });
      check('B7 负向基线：replace_all 不被识别 → 旧实现拒绝', !!o7.isError, textOf(o7));
    }

    // ── T1 默认路径（精确唯一）与旧实现逐字节一致 ──
    await seed(N, '/workspace/app.js', SRC);
    const t1 = await N.call('edit', { path: '/workspace/app.js', old_text: 'const MAX_RETRY = 3;', new_text: 'const MAX_RETRY = 5;' });
    check('T1 精确唯一替换成功', !t1.isError, textOf(t1));
    check('T1 结果文本与旧实现一致（已编辑 <path>）', textOf(t1) === '已编辑 /workspace/app.js', JSON.stringify(textOf(t1)));
    check('T1 文件内容正确', (await raw(N, '/workspace/app.js')).indexOf('const MAX_RETRY = 5;') >= 0, '');
    check('T1 details 保留 path/action/oldText/newText', t1.details && t1.details.path === '/workspace/app.js' && t1.details.action === 'edit' && t1.details.oldText === 'const MAX_RETRY = 3;' && t1.details.newText === 'const MAX_RETRY = 5;', JSON.stringify(t1.details || {}));
    check('T1 details 新增 count/modes', t1.details && t1.details.count === 1 && Array.isArray(t1.details.modes) && t1.details.modes[0] === 'exact', JSON.stringify(t1.details || {}));
    if (O) {
      await seed(O, '/workspace/app.js', SRC);
      await O.call('edit', { path: '/workspace/app.js', old_text: 'const MAX_RETRY = 3;', new_text: 'const MAX_RETRY = 5;' });
      check('T1 与旧产物写入结果逐字节一致', (await raw(O, '/workspace/app.js')) === (await raw(N, '/workspace/app.js')), '');
    }

    // ── T2 未找到：可读错误 + 诊断 ──
    await seed(N, '/workspace/app.js', SRC);
    const t2 = await N.call('edit', { path: '/workspace/app.js', old_text: 'function notExist() {', new_text: 'function notExist2() {' });
    check('T2 未找到 → isError', !!t2.isError, textOf(t2));
    check('T2 错误含「未找到」与行号提示', textOf(t2).indexOf('未找到 old_text') >= 0 && textOf(t2).indexOf('行号') >= 0, JSON.stringify(textOf(t2)));
    check('T2 给最近似片段', /最接近的(片段|行)/.test(textOf(t2)), JSON.stringify(textOf(t2).slice(0, 400)));
    check('T2 未写入文件', (await raw(N, '/workspace/app.js')) === APP, '');

    // ── T3 重复出现：默认仍拒绝（不擅自改多处）──
    await seed(N, '/workspace/rep.js', 'a();\nb();\na();\nc();\na();');
    const t3 = await N.call('edit', { path: '/workspace/rep.js', old_text: 'a();', new_text: 'z();' });
    check('T3 默认拒绝多处替换', !!t3.isError && textOf(t3).indexOf('出现 3 处') >= 0, textOf(t3));
    check('T3 错误给出 replace_all 选项', textOf(t3).indexOf('replace_all=true') >= 0, textOf(t3));
    check('T3 文件未变', (await raw(N, '/workspace/rep.js')) === 'a();\nb();\na();\nc();\na();', '');

    // ── T4 replace_all ──
    const t4 = await N.call('edit', { path: '/workspace/rep.js', old_text: 'a();', new_text: 'z();', replace_all: true });
    check('T4 replace_all 全部替换', !t4.isError, textOf(t4));
    check('T4 文件内容正确', (await raw(N, '/workspace/rep.js')) === 'z();\nb();\nz();\nc();\nz();', JSON.stringify(await raw(N, '/workspace/rep.js')));
    check('T4 details.count=3 且 mode=exact-all', t4.details.count === 3 && t4.details.modes[0] === 'exact-all', JSON.stringify(t4.details || {}));

    // ── T5 多段批量（一次调用三处）──
    await seed(N, '/workspace/app.js', SRC);
    const t5 = await N.call('edit', {
      path: '/workspace/app.js',
      edits: [
        { old_text: 'const MAX_RETRY = 3;', new_text: 'const MAX_RETRY = 5;' },
        { old_text: 'const TIMEOUT_MS = 8000;', new_text: 'const TIMEOUT_MS = 12000;' },
        { old_text: "'bad status '", new_text: "'http error '" },
      ],
    });
    check('T5 批量三处成功', !t5.isError, textOf(t5));
    const f5 = await raw(N, '/workspace/app.js');
    check('T5 三处都生效', f5.indexOf('const MAX_RETRY = 5;') >= 0 && f5.indexOf('const TIMEOUT_MS = 12000;') >= 0 && f5.indexOf("'http error '") >= 0, '');
    check('T5 其余内容不受影响', f5.indexOf("console.warn('retry', i, err.message);") >= 0, '');
    check('T5 结果文本含处数', /（3 处，\+0\/-0 行）/.test(textOf(t5)), JSON.stringify(textOf(t5)));
    check('T5 details.count=3', t5.details.count === 3 && t5.details.edits.length === 3, JSON.stringify(t5.details || {}));

    // ── T6 批量原子性：第 2 段失败 → 整份不写 ──
    await seed(N, '/workspace/app.js', SRC);
    const t6 = await N.call('edit', {
      path: '/workspace/app.js',
      edits: [
        { old_text: 'const MAX_RETRY = 3;', new_text: 'const MAX_RETRY = 5;' },
        { old_text: 'not exist at all', new_text: 'x' },
      ],
    });
    check('T6 原子性：第 2 段失败报错', !!t6.isError && textOf(t6).indexOf('第 2 段修改失败') >= 0, textOf(t6));
    check('T6 原子性：第 1 段未落盘', (await raw(N, '/workspace/app.js')) === APP, '');

    // ── T7 read 行号前缀容错 ──
    await seed(N, '/workspace/app.js', SRC);
    const t7 = await N.call('edit', {
      path: '/workspace/app.js',
      old_text: readLine(1, 'async function cancelOrder(id) {') + '\n' + readLine(2, '  await flushQueued();'),
      new_text: readLine(1, 'async function cancelOrder(id) {') + '\n' + readLine(2, '  await flushQueued(true);'),
    });
    check('T7 行号前缀容错成功', !t7.isError, textOf(t7));
    const f7 = await raw(N, '/workspace/app.js');
    check('T7 不把行号写进文件', f7.indexOf(' | ') === -1 && f7.indexOf('await flushQueued(true);') >= 0, JSON.stringify({hasPipe: f7.indexOf(' | ') >= 0, hasTrue: f7.indexOf('await flushQueued(true);') >= 0, len: f7.length, tail: f7.slice(-200)}));
    check('T7 mode=line-number', t7.details.modes[0] === 'line-number', JSON.stringify(t7.details || {}));
    check('T7 只改 cancelOrder 那一处', count(f7, 'await flushQueued();') === 1 && count(f7, 'await flushQueued(true);') === 1, '');

    // ── T8 CRLF 文件 + LF old_text ──
    const crlf = SRC.replace(/\n/g, '\r\n');
    await seed(N, '/workspace/crlf.js', crlf);
    const t8 = await N.call('edit', { path: '/workspace/crlf.js', old_text: 'const MAX_RETRY = 3;\nconst TIMEOUT_MS = 8000;', new_text: 'const MAX_RETRY = 5;\nconst TIMEOUT_MS = 12000;' });
    check('T8 CRLF 容错成功', !t8.isError, textOf(t8));
    const f8 = await raw(N, '/workspace/crlf.js');
    check('T8 内容正确', f8.indexOf('const MAX_RETRY = 5;') >= 0 && f8.indexOf('const TIMEOUT_MS = 12000;') >= 0, '');
    check('T8 文本行尾统一（无混合 EOL）', count(f8, '\r\n') === count(f8, '\n') && count(f8, '\n') > 0, 'crlf=' + count(f8, '\r\n') + ' lf=' + count(f8, '\n'));

    // ── T9 缩进不一致容错 ──
    await seed(N, '/workspace/app.js', SRC);
    const t9 = await N.call('edit', {
      path: '/workspace/app.js',
      old_text: 'const res = await request(\'/api/order/\' + id);\nif (!res.ok) throw new Error(\'bad status \' + res.status);',
      new_text: 'const res = await request(\'/api/order/\' + id, { timeout: 1000 });\nif (!res.ok) throw new Error(\'bad status \' + res.status);',
    });
    check('T9 缩进不符仍命中', !t9.isError, textOf(t9));
    const f9 = await raw(N, '/workspace/app.js');
    check('T9 mode=fuzzy', t9.details.modes[0] === 'fuzzy', JSON.stringify(t9.details || {}));
    check('T9 按文件缩进写入', f9.indexOf("      const res = await request('/api/order/' + id, { timeout: 1000 });") >= 0, JSON.stringify(f9.split('\n').slice(7, 11)));

    // ── T10 归一化多义必须失败（不猜）──
    await seed(N, '/workspace/dup.js', 'if (a) {\n  go();\n}\nif (b) {\n  go();\n}');
    const t10 = await N.call('edit', { path: '/workspace/dup.js', old_text: 'go();', new_text: 'stop();' });
    check('T10 归一化多义 → 失败', !!t10.isError && /(出现 2 处|归一化后仍有 2 处)/.test(textOf(t10)), textOf(t10));
    check('T10 文件未变', (await raw(N, '/workspace/dup.js')) === 'if (a) {\n  go();\n}\nif (b) {\n  go();\n}', '');

    // ── T11 new_text 相对缩进保留（批量 + 嵌套块）──
    await seed(N, '/workspace/app.js', SRC);
    const t11 = await N.call('edit', {
      path: '/workspace/app.js',
      old_text: 'for (let i = 0; i < MAX_RETRY; i++) {\n  try {',
      new_text: 'for (let i = 0; i < MAX_RETRY; i++) {\n  try {\n    hits++;',
    });
    check('T11 嵌套插入成功', !t11.isError, textOf(t11));
    const f11 = await raw(N, '/workspace/app.js');
    check('T11 新增行沿用相对缩进', f11.indexOf('    try {\n      hits++;') >= 0, JSON.stringify(f11.split('\n').slice(4, 10)));

    // ── T12 no-op（old_text === new_text）不写盘、不报错 ──
    await seed(N, '/workspace/app.js', SRC);
    const t12 = await N.call('edit', { path: '/workspace/app.js', old_text: 'const MAX_RETRY = 3;', new_text: 'const MAX_RETRY = 3;' });
    check('T12 no-op 不是错误', !t12.isError, textOf(t12));
    check('T12 no-op 明确提示未修改', textOf(t12).indexOf('未修改') >= 0 && t12.details.changed === false, textOf(t12));

    // ── T13 参数校验 ──
    const t13a = await N.call('edit', { path: '/workspace/app.js', old_text: '', new_text: 'x' });
    check('T13 空 old_text → isError', !!t13a.isError && textOf(t13a).indexOf('old_text 不能为空') >= 0, textOf(t13a));
    const t13b = await N.call('edit', { path: '/workspace/app.js', replace_all: true });
    check('T13 缺 old_text/edits → isError', !!t13b.isError, textOf(t13b));
    const t13c = await N.call('edit', { path: '/workspace/nope.js', old_text: 'a', new_text: 'b' });
    check('T13 文件不存在 → isError', !!t13c.isError && textOf(t13c).indexOf('文件不存在') >= 0, textOf(t13c));
    const t13d = await N.call('edit', { path: '/workspace/app.js', edits: new Array(21).fill({ old_text: 'a', new_text: 'b' }) });
    check('T13 超过 20 段 → isError', !!t13d.isError && textOf(t13d).indexOf('最多 20 段') >= 0, textOf(t13d));
    const t13e = await N.call('edit', { path: '/workspace/app.js', edits: [] , old_text: 'const MAX_RETRY = 3;', new_text: 'const MAX_RETRY = 6;' });
    check('T13 edits 空数组回退单段参数', !t13e.isError && (await raw(N, '/workspace/app.js')).indexOf('const MAX_RETRY = 6;') >= 0, textOf(t13e));

    // ── T14 链式批量：后一段基于前一段结果（rename 后仍在）──
    await seed(N, '/workspace/rename.js', 'const MAX_RETRY = 3;\nfunction f() { return MAX_RETRY; }\n');
    const t14 = await N.call('edit', {
      path: '/workspace/rename.js',
      edits: [
        { old_text: 'MAX_RETRY', new_text: 'MAX_ATTEMPTS', replace_all: true },
        { old_text: 'MAX_ATTEMPTS = 3', new_text: 'MAX_ATTEMPTS = 5' },
      ],
    });
    check('T14 链式批量成功', !t14.isError, textOf(t14));
    const f14 = await raw(N, '/workspace/rename.js');
    check('T14 全部重命名 + 赋值更新', count(f14, 'MAX_ATTEMPTS') === 2 && f14.indexOf('MAX_ATTEMPTS = 5') >= 0 && f14.indexOf('MAX_RETRY') === -1, JSON.stringify(f14));

    // ── T15 大文件 replace_all 性能与正确性 ──
    const bigRep = Array.from({ length: 5000 }, (_, k) => 'line-' + (k + 1) + ' tick();').join('\n');
    await seed(N, '/workspace/big.js', bigRep);
    const t15start = Date.now();
    const t15 = await N.call('edit', { path: '/workspace/big.js', old_text: 'tick();', new_text: 'tock();', replace_all: true });
    const t15ms = Date.now() - t15start;
    const f15 = await raw(N, '/workspace/big.js');
    check('T15 5000 行 replace_all 正确（本页 2000 行全部替换）', !t15.isError && count(f15, 'tock();') === 2000 && count(f15, 'tick();') === 0, 'count=' + count(f15, 'tock();'));
    check('T15 details.count=5000', t15.details.count === 5000, JSON.stringify(t15.details || {}));
    check('T15 耗时受控（< 3s）', t15ms < 3000, t15ms + 'ms');

    // ── T16 unicode / emoji / 单行超长 ──
    await seed(N, '/workspace/u.js', 'const 名字 = "😀";\nconsole.log(名字);\n');
    const t16 = await N.call('edit', { path: '/workspace/u.js', old_text: 'const 名字 = "😀";', new_text: 'const 名字 = "🚀";' });
    check('T16 emoji/中文编辑成功', !t16.isError && (await raw(N, '/workspace/u.js')).indexOf('"🚀"') >= 0, textOf(t16));
    const longLine = 'x'.repeat(9000) + 'END';
    await seed(N, '/workspace/long.js', longLine + '\ntail');
    const t16b = await N.call('edit', { path: '/workspace/long.js', old_text: 'END', new_text: 'DONE' });
    check('T16 超长单行仍可编辑', !t16b.isError && (await raw(N, '/workspace/long.js')).indexOf('DONE') >= 0, textOf(t16b));

    // ── T17 批量内单段失败不产生部分写入 + 后续段落不被静默跳过 ──
    await seed(N, '/workspace/app.js', SRC);
    const t17 = await N.call('edit', {
      path: '/workspace/app.js',
      edits: [
        { old_text: 'const MAX_RETRY = 3;', new_text: 'const MAX_RETRY = 5;' },
        { old_text: 'await flushQueued();', new_text: 'await flushQueuedNow();' },
      ],
    });
    check('T17 第 2 段多义 → 整体失败', !!t17.isError && textOf(t17).indexOf('第 2 段修改失败') >= 0, textOf(t17));
    check('T17 无部分写入', (await raw(N, '/workspace/app.js')) === APP, '');

    // ── T18 其它工具与事件回调未受影响 ──
    check('T18 工具清单完整', ['read', 'write', 'edit', 'list', 'delete', 'preview', 'grep', 'find', 'extract', 'crawl', 'shell'].every((n) => N.names.indexOf(n) >= 0), N.names.join(','));
    const schema = (N.tools.find((t) => t.name === 'edit') || {}).parameters;
    const props = schema && schema.properties ? Object.keys(schema.properties) : [];
    check('T18 edit schema 暴露 edits/replace_all', props.indexOf('edits') >= 0 && props.indexOf('replace_all') >= 0 && props.indexOf('old_text') >= 0, JSON.stringify(props));
    check('T18 required 仅 path（兼容批量）', JSON.stringify(schema.required) === JSON.stringify(['path']), JSON.stringify(schema.required));
    check('T18 描述提示不要用 shell 重写整文件', /shell\/fs\.writeFileSync/.test((N.tools.find((t) => t.name === 'edit') || {}).description || ''), '');
  } catch (e) {
    check('harness 执行', false, 'exception: ' + ((e && e.stack) || e));
  }
  console.log(JSON.stringify({ results }, null, 1));
})();
"""



def _size_ok(new_js: str, baseline: str) -> bool:
    """产物体积增幅 < 98KB（相对 --size-baseline-js 固定的 v35 产物）。

    v37 当时门槛 12KB（只加 edit 工具）。后续轮次（v38 检索、v39 用量会计、
    v40 预算护栏、v41 预算账本）都会在同一基线上叠加，12KB 必然误杀。
    改为 64KB 累计上限，仍可拦截异常膨胀。v41 相对该基线实测 +32.5KB。
    P0 基线 bundle 953,863B，相对该基线 +95,791B（__piV49 会话树 +
    Pi-faithful compaction），上限 64KB→98KB（实测值 +4KB 余量）。
    """
    try:
        a = len(Path(new_js).read_bytes())
        b = len(Path(baseline).read_bytes())
        return a - b < 100_352
    except Exception:
        return False


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--js", required=True)
    ap.add_argument("--baseline-js", default="")
    ap.add_argument(
        "--size-baseline-js",
        default="",
        help="体积增量基线（应传上一个已合入产物；缺省用 --baseline-js，负向基线可能更旧）",
    )
    ap.add_argument("--out", default=None)
    args = ap.parse_args()

    js_path = str(Path(args.js).resolve())
    baseline = str(Path(args.baseline_js).resolve()) if args.baseline_js else ""
    size_baseline = str(Path(args.size_baseline_js).resolve()) if args.size_baseline_js else baseline
    text = Path(js_path).read_text(encoding="utf-8")

    static = [
        ("S1 edit schema 含 edits/replace_all", "edits: {" in text and "replace_all: {" in text),
        ("S2 v37 helper 存在且唯一", text.count("const __piEditV37 = {") == 1 and text.count("function __piEditApplyV37(") == 1),
        ("S3 匹配阶梯齐全（精确/行号/归一化）", all(k in text for k in ('"line-number"', '"fuzzy"', '"exact-all"'))),
        ("S4 失败诊断含行号前缀提示", "old_text 不要带行号" in text),
        ("S5 批量上限 20", "maxEdits: 20" in text),
        ("S6 未破坏其它工具", all(k in text for k in ('name: "write",', 'name: "grep",', 'name: "list",', 'name: "shell",'))),
        ("S7 v36 read 分页仍在", "__piReadPagingV36" in text and "function __piReadPageV36(" in text),
        ("S8 v32 流式空闲看门狗仍在", "__piStreamIdleMs" in text),
        ("S9 v29 代理超时/断连仍在", "__piProxyTimeout" in text or "AbortSignal.timeout" in text or "signal: " in text),
        ("S10 产物体积增幅受控（< 98KB，相对 v35 基线）", _size_ok(js_path, size_baseline) if size_baseline else True),
        ("S11 描述明确禁止 shell 整文件重写", "不要用 shell/fs.writeFileSync 重写整份文件" in text),
    ]

    p = subprocess.run(["node", "-e", HARNESS, js_path, baseline], capture_output=True, text=True, timeout=300)
    data = None
    if p.stdout.strip():
        try:
            data = json.loads(p.stdout)
        except Exception:
            data = None
    rows = list((data or {}).get("results") or [])
    checks = [(s[0], bool(s[1]), "静态") for s in static] + [
        (r["name"], bool(r["pass"]), r.get("detail", "")) for r in rows
    ]
    passed = sum(1 for _, ok, _ in checks if ok)
    total = len(checks)
    failed = [c for c in checks if not c[1]]

    print(f"edit v37: {passed}/{total} PASS")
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
            "# edit 工具升级回测（v37）",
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
