#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v49 会话 entry 类型 / 分支摘要 / fork-clone-tree 命令回测

对照基线：tests/fixtures/legacy-index/index-96f833cf00.js（v48）

覆盖：
  S1 静态门禁：新产物带 v49 helper / 11 种 entry 的导入导出分支 / 命令入口；
     基线不应有 branch_summary 等标记（负对照）。
  E1 hn() 透传 9 种新增 entry 的字段
  E2 or() 投影：custom_message / branch_summary / context_edit（替换 + 省略）；
     model_change / thinking_level_change / usage / custom / label / session_info
     不进入上下文
  E3 collectEntriesForBranchSummary 语义（旧 leaf → 公共祖先）
  E4 navigate：用户消息回到 parent / 普通节点走到自身；
     summarize 生成 branch_summary（fromId=旧 leaf、token 数、文件清单、可投影）
  E5 token 预算：只保留最近的消息，旧消息被裁掉
  E6 forkAt：只复制 root→leaf 路径、保留 entry id、parentSession；根 fork 为空
  E7 clone（Wm + parentSession）：复制当前分支、标题带「副本」
  E8 Pi JSONL 导出/导入：11 种 entry 字段名、header.parentSession、round-trip 幂等
  E9 Pi 的 message(role=custom) 导入为 custom_message
  E10 旧会话零回归：v48/v49 对 message/compaction 的 or() 与 Gm() 逐字节一致
  E11 /tree /fork /clone 命令解析

用法：
  python3 tests/session_entries_v49_backtest.py \
      --js tests/fixtures/legacy-index/index-<v49>.js \
      --baseline-js tests/fixtures/legacy-index/index-96f833cf00.js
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
      const tx = { oncomplete: null, onerror: null, onabort: null, _ops: 0, objectStore: () => store };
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
  hn: typeof hn !== 'undefined' ? hn : null,
  zm: typeof zm !== 'undefined' ? zm : null,
  mt: typeof mt !== 'undefined' ? mt : null,
  or: typeof or !== 'undefined' ? or : null,
  $r: typeof $r !== 'undefined' ? $r : null,
  qm: typeof qm !== 'undefined' ? qm : null,
  Wm: typeof Wm !== 'undefined' ? Wm : null,
  Gm: typeof Gm !== 'undefined' ? Gm : null,
  Km: typeof Km !== 'undefined' ? Km : null,
  Dt: typeof Dt !== 'undefined' ? Dt : null,
  ht: typeof ht !== 'undefined' ? ht : null,
  V49: typeof __piV49ProjectEntry !== 'undefined' ? {
    project: __piV49ProjectEntry,
    toPiEntry: __piV49ToPiEntry,
    clone: __piV49Clone,
    forkAt: __piV49ForkAt,
    collect: __piV49Collect,
    prepare: __piV49Prepare,
    summarize: __piV49Summarize,
    navigate: __piV49Navigate,
    append: __piV49Append,
    cmd: __piV49Cmd,
    resolve: __piV49Resolve,
    treeText: __piV49TreeText,
    contextEdit: __piV49ContextEdit,
    labels: __piV49Labels,
    branchText: __piV49BranchText,
    userText: __piV49UserText,
  } : null,
};`;
  vm.runInContext(src, sandbox, { timeout: 30000 });
  return { sandbox, T: sandbox.__T };
}

const results = [];
function check(name, pass, detail) {
  results.push({ name, pass: !!pass, detail: detail === undefined || detail === null ? '' : String(detail) });
}
function msg(role, content, extra) { return Object.assign({ role, content, timestamp: Date.now() }, extra || {}); }
function text(role, t) { return msg(role, t); }
function tc(name, args) { return { type: 'toolCall', id: 'tc_' + Math.random().toString(36).slice(2, 8), name, arguments: args }; }
function typesOf(list) { return list.map((x) => x.type); }
function piLines(text) {
  return String(text).split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

(async () => {
  let NEW, OLD;
  try { NEW = makeSandbox(NEW_JS); }
  catch (e) { console.log(JSON.stringify({ fatal: 'new load: ' + (e && e.stack || e), results })); process.exit(3); }
  if (OLD_JS) { try { OLD = makeSandbox(OLD_JS); } catch (e) { OLD = null; } }

  // ── S1 静态门禁 ───────────────────────────────────────────────────────
  try {
    const newSrc = fs.readFileSync(NEW_JS, 'utf8');
    const oldSrc = OLD_JS ? fs.readFileSync(OLD_JS, 'utf8') : '';
    const musts = [
      'function __piV49ProjectEntry(',
      'function __piV49ToPiEntry(',
      'function __piV49Navigate(',
      'function __piV49Collect(',
      'function __piV49RunCmd(',
      'window.__piSessionV49 = {',
      'if (__v49cmd) {',
      '__piV49RecordModelChange($(), pid || w.activeProviderId, t);',
    ];
    check('S1 新产物包含 v49 helper / 命令入口', musts.every((m) => newSrc.indexOf(m) >= 0),
      musts.filter((m) => newSrc.indexOf(m) < 0).join(','));
    const typeNames = ['branch_summary', 'model_change', 'thinking_level_change', 'usage',
      'custom_message', 'context_edit', 'session_info'];
    check('S1b 新产物导出/导入覆盖全部 entry 类型',
      typeNames.every((t) => (newSrc.match(new RegExp('"' + t + '"', 'g')) || []).length >= 2),
      typeNames.map((t) => t + '=' + (newSrc.match(new RegExp('"' + t + '"', 'g')) || []).length).join(','));
    if (OLD_JS) {
      check('S1c 基线不含 branch_summary / v49（负对照）',
        oldSrc.indexOf('branch_summary') < 0 && oldSrc.indexOf('__piV49') < 0,
        'branch=' + oldSrc.indexOf('branch_summary'));
    }
  } catch (e) { check('S1 静态', false, e && e.stack); }

  const T = NEW.T, V = T.V49;

  // ── E1 hn 透传 9 种 entry 字段 ─────────────────────────────────────────
  try {
    const s = T.Dt();
    const cases = [
      { type: 'model_change', provider: 'p', modelId: 'm' },
      { type: 'thinking_level_change', thinkingLevel: 'high' },
      { type: 'usage', kind: 'cache_warm', provider: 'p', model: 'm', usage: { input: 1, output: 2 }, note: 'n' },
      { type: 'custom', customType: 'ext', data: { a: 1 } },
      { type: 'custom_message', customType: 'ext', content: 'hi', display: true, details: { d: 1 } },
      { type: 'context_edit', targetId: 'x', replacement: { content: 'r' } },
      { type: 'label', targetId: 'x', label: 'L' },
      { type: 'session_info', name: '名字' },
      { type: 'branch_summary', fromId: 'root', summary: 'sum', details: { readFiles: [] }, fromHook: false },
    ];
    const out = cases.map((c) => T.hn(s, c));
    check('E1 hn 写入 9 种 entry', out.length === 9, out.length);
    check('E1b model_change 字段', out[0].provider === 'p' && out[0].modelId === 'm', JSON.stringify(out[0]));
    check('E1c thinking_level_change 字段', out[1].thinkingLevel === 'high', JSON.stringify(out[1]));
    check('E1d usage 字段（含 note/对象 usage）',
      out[2].kind === 'cache_warm' && out[2].usage.input === 1 && out[2].note === 'n', JSON.stringify(out[2]));
    check('E1e custom 字段', out[3].customType === 'ext' && out[3].data.a === 1, JSON.stringify(out[3]));
    check('E1f custom_message 字段', out[4].content === 'hi' && out[4].display === true && out[4].details.d === 1, JSON.stringify(out[4]));
    check('E1g context_edit replacement', out[5].targetId === 'x' && out[5].replacement.content === 'r', JSON.stringify(out[5]));
    check('E1h label 字段', out[6].targetId === 'x' && out[6].label === 'L', JSON.stringify(out[6]));
    check('E1i session_info 字段', out[7].name === '名字', JSON.stringify(out[7]));
    check('E1j branch_summary 字段', out[8].fromId === 'root' && out[8].summary === 'sum' && out[8].fromHook === false, JSON.stringify(out[8]));
  } catch (e) { check('E1 执行', false, e && e.stack); }

  // ── E2 or() 投影 ──────────────────────────────────────────────────────
  try {
    const s = T.Dt();
    const u = T.zm(s, text('user', 'hello'));
    const a = T.zm(s, msg('assistant', [ { type: 'text', text: 'orig' }, tc('read', { path: '/workspace/a.js' }) ]));
    T.hn(s, { type: 'custom_message', customType: 'ext', content: 'custom says hi', display: true });
    T.hn(s, { type: 'model_change', provider: 'p', modelId: 'm' });
    T.hn(s, { type: 'thinking_level_change', thinkingLevel: 'high' });
    T.hn(s, { type: 'usage', kind: 'cache_warm', provider: 'p', model: 'm', usage: {} });
    T.hn(s, { type: 'custom', customType: 'ext', data: {} });
    T.hn(s, { type: 'label', targetId: u.id, label: 'L' });
    T.hn(s, { type: 'session_info', name: 'N' });
    T.hn(s, { type: 'branch_summary', fromId: 'root', summary: 'BSUM' });
    T.hn(s, { type: 'context_edit', targetId: a.id, replacement: { content: [{ type: 'text', text: 'REPLACED' }] } });
    const out = T.or(s);
    const msgs = out.map((x) => x.message);
    check('E2 投影消息数量（message 2 + custom_message 1 + branch_summary 1）', msgs.length === 4, JSON.stringify(msgs.map((m) => m.role)));
    check('E2b context_edit 替换 assistant 内容', JSON.stringify(msgs[1]).indexOf('REPLACED') >= 0 && JSON.stringify(msgs[1]).indexOf('"orig"') < 0, JSON.stringify(msgs[1]));
    check('E2c custom_message 进入上下文', msgs[2].role === 'user' && msgs[2].content === 'custom says hi', JSON.stringify(msgs[2]));
    check('E2d branch_summary 进入上下文（Pi 前缀/后缀）',
      msgs[3].role === 'user' && msgs[3].content.indexOf('<summary>\nBSUM</summary>') >= 0, JSON.stringify(msgs[3]));
    check('E2e 元数据 entry 不进入上下文',
      JSON.stringify(msgs).indexOf('cache_warm') < 0 && JSON.stringify(out).indexOf('thinking_level_change') < 0,
      JSON.stringify(out).slice(0, 200));

    const s2 = T.Dt();
    const u2 = T.zm(s2, text('user', 'u'));
    const a2 = T.zm(s2, text('assistant', 'a'));
    T.hn(s2, { type: 'context_edit', targetId: a2.id, replacement: null });
    const m2 = T.or(s2).map((x) => x.message);
    check('E2f context_edit=null 省略目标 entry', m2.length === 1 && m2[0].content === 'u', JSON.stringify(m2));
  } catch (e) { check('E2 执行', false, e && e.stack); }

  // ── E3 collect ────────────────────────────────────────────────────────
  let S, u1, a1, u2, b1;
  try {
    S = T.Dt();
    u1 = T.zm(S, text('user', 'root task'));
    a1 = T.zm(S, msg('assistant', [ { type: 'text', text: 'done root' }, tc('write', { path: '/workspace/x.js' }), tc('read', { path: '/workspace/y.js' }) ]));
    u2 = T.zm(S, text('user', 'second'));
    T.$r(S, a1.id);
    b1 = T.zm(S, msg('assistant', [ { type: 'text', text: 'branch only' } ]));
    const c = V.collect(S, b1.id, u2.id);
    check('E3 collect 公共祖先 = a1', c.commonAncestorId === a1.id, c.commonAncestorId);
    check('E3b collect 只含被放弃的分支 [b1]', c.entries.length === 1 && c.entries[0].id === b1.id, typesOf(c.entries).join(','));
  } catch (e) { check('E3 执行', false, e && e.stack); }

  // ── E4 navigate（无摘要 / 有摘要）──────────────────────────────────────
  try {
    const S4 = T.Dt();
    const x1 = T.zm(S4, text('user', 'first question'));
    const xa = T.zm(S4, msg('assistant', [ { type: 'text', text: 'answer' }, tc('write', { path: '/workspace/m.js' }), tc('read', { path: '/workspace/r.js' }) ]));
    const x2 = T.zm(S4, text('user', 'second question'));
    T.$r(S4, xa.id);
    const xb = T.zm(S4, msg('assistant', [ { type: 'text', text: 'branch work' }, tc('write', { path: '/workspace/m.js' }), tc('read', { path: '/workspace/r.js' }) ]));

    const r1 = await V.navigate(S4, x2.id, { summarize: false });
    check('E4 用户消息目标：leaf = parent', S4.leafId === xa.id, S4.leafId);
    check('E4b 用户消息回到输入框', r1.editorText === 'second question', r1.editorText);

    T.$r(S4, xb.id);
    const r2 = await V.navigate(S4, x2.id, { summarize: true, generate: false, config: null });
    const summaryEntry = r2.summaryEntry;
    check('E4c 生成 branch_summary entry', !!summaryEntry && summaryEntry.type === 'branch_summary', JSON.stringify(summaryEntry && summaryEntry.type));
    check('E4d fromId = 旧 leaf', summaryEntry && summaryEntry.fromId === xb.id, summaryEntry && summaryEntry.fromId);
    check('E4e parentId = 导航目标位置（a1）', summaryEntry && summaryEntry.parentId === xa.id, summaryEntry && summaryEntry.parentId);
    check('E4f token 数 > 0', summaryEntry && summaryEntry.details && summaryEntry.details.tokensBefore > 0, summaryEntry && JSON.stringify(summaryEntry.details));
    check('E4g 文件清单：modified/read',
      summaryEntry && summaryEntry.details.modifiedFiles.indexOf('/workspace/m.js') >= 0 && summaryEntry.details.readFiles.indexOf('/workspace/r.js') >= 0,
      summaryEntry && JSON.stringify(summaryEntry.details));
    check('E4h 本地兜底摘要含六段与标记',
      summaryEntry && ['## Goal', '## Constraints & Preferences', '## Progress', '## Key Decisions', '## Next Steps'].every((k) => summaryEntry.summary.indexOf(k) >= 0),
      summaryEntry && summaryEntry.summary.slice(0, 160));
    check('E4i 摘要 entry 成为新 leaf', S4.leafId === summaryEntry.id, S4.leafId);
    const proj = T.or(S4).map((x) => x.message);
    check('E4j 摘要进入投影（user + 分支前缀）', proj.some((m) => m.role === 'user' && String(m.content).indexOf('branch that this conversation came back from') >= 0),
      JSON.stringify(proj.map((m) => String(m.content).slice(0, 30))));
  } catch (e) { check('E4 执行', false, e && e.stack); }

  // ── E5 token 预算 ─────────────────────────────────────────────────────
  try {
    const S5 = T.Dt();
    const entries = [];
    for (let i = 0; i < 6; i++) entries.push(T.zm(S5, text('user', 'MESSAGE_' + i + '_' + 'x'.repeat(400))));
    const prep = V.prepare(entries, 120);
    check('E5 token 预算裁剪：保留最近消息', prep.messages.length >= 1 && prep.messages.length < entries.length,
      prep.messages.length + '/' + entries.length);
    const lastText = JSON.stringify(prep.messages[prep.messages.length - 1]);
    check('E5b 保留的是最新消息', lastText.indexOf('MESSAGE_5_') >= 0, lastText.slice(0, 60));
  } catch (e) { check('E5 执行', false, e && e.stack); }

  // ── E6 forkAt ─────────────────────────────────────────────────────────
  try {
    const S6 = T.Dt();
    S6.title = '源会话';
    const f1 = T.zm(S6, text('user', 'one'));
    const f2 = T.zm(S6, text('assistant', 'two'));
    const f3 = T.zm(S6, text('user', 'three'));
    const fork = V.forkAt(S6, f2.id, 'fork title');
    check('E6 fork 只复制 root→leaf 路径', fork.entries.length === 2 && fork.entries[1].id === f2.id, typesOf(fork.entries).join(','));
    check('E6b fork 保留 entry id', fork.entries[0].id === f1.id, fork.entries[0].id);
    check('E6c fork 的 leaf = 目标', fork.leafId === f2.id, fork.leafId);
    check('E6d fork 有 parentSession 头', fork.parentSession === S6.id, fork.parentSession);
    check('E6e fork 是新 session id', fork.id !== S6.id, fork.id);
    const rootFork = V.forkAt(S6, null, 'root fork');
    check('E6f 根 fork 为空会话', rootFork.entries.length === 0 && rootFork.leafId === null, JSON.stringify(rootFork.entries));
  } catch (e) { check('E6 执行', false, e && e.stack); }

  // ── E7 clone ──────────────────────────────────────────────────────────
  try {
    const S7 = T.Dt();
    S7.title = '原始';
    T.zm(S7, text('user', 'a'));
    T.zm(S7, text('assistant', 'b'));
    const clone = V.clone(S7);
    check('E7 clone 复制当前分支', clone.entries.length === 2, clone.entries.length);
    check('E7b clone 有 parentSession', clone.parentSession === S7.id, clone.parentSession);
    check('E7c clone 标题带副本', String(clone.title).indexOf('副本') >= 0, clone.title);
    check('E7d clone 的 entry id 重新生成（Wm 语义）', clone.entries[0].id !== S7.entries[0].id, clone.entries[0].id);
    const S7b = T.Dt();
    const c1 = T.zm(S7b, text('user', 'u'));
    T.zm(S7b, text('assistant', 'a'));
    T.hn(S7b, { type: 'context_edit', targetId: c1.id, replacement: { content: 'r' } });
    const clone2 = V.clone(S7b);
    const ce = clone2.entries.find((e) => e.type === 'context_edit');
    const clonedUser = clone2.entries.find((e) => e.type === 'message' && e.message.role === 'user');
    check('E7e clone 重映射 context_edit.targetId', !!ce && ce.targetId === clonedUser.id && ce.targetId !== c1.id, ce && ce.targetId);
  } catch (e) { check('E7 执行', false, e && e.stack); }

  // ── E8 Pi JSONL 导出/导入 ─────────────────────────────────────────────
  try {
    const S8 = T.Dt();
    S8.title = '导出测试';
    S8.parentSession = 's_parent';
    const m1 = T.zm(S8, text('user', 'hi'));
    T.hn(S8, { type: 'thinking_level_change', thinkingLevel: 'medium' });
    T.hn(S8, { type: 'model_change', provider: 'deepseek', modelId: 'deepseek-chat' });
    T.hn(S8, { type: 'usage', kind: 'cache_warm', provider: 'deepseek', model: 'deepseek-chat', usage: { input: 12, output: 3 } });
    T.hn(S8, { type: 'custom', customType: 'ext.state', data: { k: 'v' } });
    T.hn(S8, { type: 'custom_message', customType: 'ext.note', content: 'note', display: true, details: { x: 1 } });
    const target = T.zm(S8, text('assistant', 'answer'));
    T.hn(S8, { type: 'context_edit', targetId: target.id, replacement: { content: 'edited' } });
    T.hn(S8, { type: 'label', targetId: m1.id, label: '起点' });
    T.hn(S8, { type: 'branch_summary', fromId: 'root', summary: 'branch sum', details: { readFiles: ['/a'], modifiedFiles: ['/b'] }, fromHook: false });
    T.hn(S8, { type: 'session_info', name: '导出测试-名字' });
    T.hn(S8, { type: 'compaction', summary: 'comp', firstKeptId: m1.id, tokensBefore: 99, details: { d: 1 }, fromHook: false });

    const textOut = T.Gm(S8);
    const lines = piLines(textOut);
    const header = lines[0];
    check('E8 header 含 parentSession', header.parentSession === 's_parent', JSON.stringify(header));
    const byType = {};
    for (const e of lines.slice(1)) byType[e.type] = e;
    check('E8b 11 种 entry 全部导出',
      ['message', 'thinking_level_change', 'model_change', 'usage', 'custom', 'custom_message',
       'context_edit', 'label', 'branch_summary', 'session_info', 'compaction'].every((t) => byType[t]),
      Object.keys(byType).join(','));
    check('E8c model_change 字段名 provider/modelId', byType.model_change.provider === 'deepseek' && byType.model_change.modelId === 'deepseek-chat', JSON.stringify(byType.model_change));
    check('E8d compaction 字段名 firstKeptEntryId/tokensBefore', byType.compaction.firstKeptEntryId === m1.id && byType.compaction.tokensBefore === 99, JSON.stringify(byType.compaction));
    check('E8e branch_summary fromId/details', byType.branch_summary.fromId === 'root' && byType.branch_summary.details.modifiedFiles[0] === '/b', JSON.stringify(byType.branch_summary));
    check('E8f context_edit targetId/replacement', byType.context_edit.targetId === target.id && byType.context_edit.replacement.content === 'edited', JSON.stringify(byType.context_edit));
    check('E8g label/name 字段', byType.label.label === '起点' && byType.session_info.name === '导出测试-名字', JSON.stringify([byType.label, byType.session_info]));

    const back = T.Km(textOut, header, '导入名');
    check('E8h 导入 parentSession', back.parentSession === 's_parent', back.parentSession);
    check('E8i 导入 session_info 设置标题', back.title === '导出测试-名字', back.title);
    const backTypes = {};
    for (const e of back.entries) backTypes[e.type] = e;
    check('E8j 导入 11 种 entry', ['message', 'thinking_level_change', 'model_change', 'usage', 'custom', 'custom_message', 'context_edit', 'label', 'branch_summary', 'session_info', 'compaction'].every((t) => backTypes[t]), Object.keys(backTypes).join(','));
    check('E8k 导入字段保留', backTypes.model_change.provider === 'deepseek' && backTypes.usage.usage.input === 12 && backTypes.custom_message.content === 'note' && backTypes.branch_summary.summary === 'branch sum', JSON.stringify(backTypes));
    const textOut2 = T.Gm(back);
    check('E8l 导出→导入→导出字节级幂等', textOut2 === textOut, textOut2 === textOut ? '' : 'length ' + textOut.length + '/' + textOut2.length);
  } catch (e) { check('E8 执行', false, e && e.stack); }

  // ── E9 Pi message(role=custom) 导入 ───────────────────────────────────
  try {
    const header = { type: 'session', version: 3, id: 's_custom', timestamp: new Date().toISOString(), cwd: '/workspace' };
    const lines = [
      JSON.stringify(header),
      JSON.stringify({ id: 'e1', parentId: null, timestamp: new Date().toISOString(), type: 'message', message: { role: 'custom', customType: 'ext', content: 'hello', display: true, details: { d: 2 } } }),
    ];
    const s = T.Km(lines.join('\n') + '\n', header, 'x');
    check('E9 role=custom 导入为 custom_message', s.entries[0].type === 'custom_message' && s.entries[0].content === 'hello' && s.entries[0].details.d === 2, JSON.stringify(s.entries[0]));
    const outText = T.Gm(s);
    const out = piLines(outText)[1];
    check('E9b 再导出为 custom_message entry', out.type === 'custom_message' && out.customType === 'ext', JSON.stringify(out));
    const bad = JSON.stringify(header) + '\n' + JSON.stringify({ id: 'e9b', parentId: null, timestamp: new Date().toISOString(), type: 'context_edit', targetId: 'x', replacement: { nope: 1 } }) + '\n';
    const sb = T.Km(bad, header, 'x');
    check('E9c 非法 context_edit replacement 导入时跳过', sb.entries.length === 0, JSON.stringify(sb.entries));
  } catch (e) { check('E9 执行', false, e && e.stack); }

  // ── E10 旧会话零回归 ──────────────────────────────────────────────────
  if (OLD) {
    try {
      function build(TT) {
        const s = TT.Dt();
        TT.zm(s, text('user', 'q'));
        TT.zm(s, msg('assistant', [ { type: 'text', text: 'a' }, tc('read', { path: '/workspace/x' }) ]));
        TT.zm(s, text('user', 'q2'));
        return s;
      }
      const so = build(OLD.T), sn = build(NEW.T);
      so.id = sn.id = 's_same';
      so.title = sn.title = 'T';
      so.created = sn.created = 1700000000000;
      for (const e of so.entries) { e.time = 1700000000000; if (e.message) e.message.timestamp = 1700000000000; }
      for (const e of sn.entries) { e.time = 1700000000000; if (e.message) e.message.timestamp = 1700000000000; }
      so.entries.forEach((e, i) => { e.id = 'e' + i; e.parentId = i ? 'e' + (i - 1) : null; });
      sn.entries.forEach((e, i) => { e.id = 'e' + i; e.parentId = i ? 'e' + (i - 1) : null; });
      so.leafId = sn.leafId = 'e' + (so.entries.length - 1);
      for (const e of [...so.entries, ...sn.entries]) {
        if (!e.message || !Array.isArray(e.message.content)) continue;
        e.message.content.forEach((b, i) => { if (b && b.type === 'toolCall') b.id = 'tc' + i; });
      }
      const oo = JSON.stringify(OLD.T.or(so)), nn = JSON.stringify(NEW.T.or(sn));
      const go = OLD.T.Gm(so), gn = NEW.T.Gm(sn);
      let di = 0; while (di < oo.length && di < nn.length && oo[di] === nn[di]) di++;
      let dg = 0; while (dg < go.length && dg < gn.length && go[dg] === gn[dg]) dg++;
      check('E10 旧会话 or() 投影逐字节一致', oo === nn, 'at ' + di + ' old=' + oo.slice(Math.max(0, di - 60), di + 120) + ' new=' + nn.slice(Math.max(0, di - 60), di + 120));
      check('E10b 旧会话 Gm() 导出逐字节一致', go === gn, 'at ' + dg + ' old=' + go.slice(Math.max(0, dg - 60), dg + 120) + ' new=' + gn.slice(Math.max(0, dg - 60), dg + 120));
    } catch (e) { check('E10 执行', false, e && e.stack); }
  }

  // ── E11 命令解析 ──────────────────────────────────────────────────────
  try {
    const cases = [
      ['/tree', 'tree', ''],
      ['/tree 2', 'tree', '2'],
      ['/tree summary 2', 'tree', 'summary 2'],
      ['/tree #3', 'tree', '#3'],
      ['/fork', 'fork', ''],
      ['/fork #3', 'fork', '#3'],
      ['/clone', 'clone', ''],
    ];
    const ok = cases.every(([input, name, args]) => {
      const c = V.cmd(input);
      return c && c.name === name && c.args === args;
    });
    check('E11 命令解析 /tree /fork /clone', ok, JSON.stringify(cases.map((c) => V.cmd(c[0]))));
    check('E11b 非命令不拦截', V.cmd('/compact') === null && V.cmd('/template:x hi') === null && V.cmd('hello') === null, '');
    const s = T.Dt();
    const a = T.zm(s, text('user', 'u1'));
    const b = T.zm(s, text('assistant', 'a1'));
    check('E11c 序号/ID 解析（1 起）', V.resolve(s, '1') === a && V.resolve(s, b.id) === b && V.resolve(s, '#2') === b, '');
    check('E11d 越界序号为 null', V.resolve(s, '99') === null, '');
  } catch (e) { check('E11 执行', false, e && e.stack); }

  // ── E12 树文本 ────────────────────────────────────────────────────────
  try {
    const s = T.Dt();
    const seen = [
      V.treeText({ type: 'message', message: { role: 'user', content: 'hello' } }),
      V.treeText({ type: 'model_change', provider: 'p', modelId: 'm' }),
      V.treeText({ type: 'thinking_level_change', thinkingLevel: 'high' }),
      V.treeText({ type: 'usage', kind: 'cache_warm', model: 'm' }),
      V.treeText({ type: 'custom', customType: 'ext' }),
      V.treeText({ type: 'custom_message', customType: 'ext', content: 'hi' }),
      V.treeText({ type: 'context_edit', targetId: 'x', replacement: null }),
      V.treeText({ type: 'label', label: 'L' }),
      V.treeText({ type: 'session_info', name: 'N' }),
      V.treeText({ type: 'branch_summary', fromId: 'root', summary: 'S' }),
    ];
    check('E12 树面板可读文本覆盖全部类型', seen.every((x) => typeof x === 'string' && x.length > 0), JSON.stringify(seen));
    check('E12b context_edit=null 标注省略', seen[6].indexOf('省略') >= 0, seen[6]);
  } catch (e) { check('E12 执行', false, e && e.stack); }

  // ── 汇总 ──────────────────────────────────────────────────────────────
  const pass = results.filter((r) => r.pass).length;
  console.log(JSON.stringify({ results, pass, total: results.length }));
})();
"""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--js", required=True)
    ap.add_argument("--baseline-js", default="")
    ap.add_argument("--out", default="")
    args = ap.parse_args()

    js = Path(args.js)
    if not js.is_file():
        print(f"[fail] 产物不存在: {js}", file=sys.stderr)
        return 2
    baseline = Path(args.baseline_js) if args.baseline_js else None
    if baseline and not baseline.is_file():
        print(f"[fail] 基线不存在: {baseline}", file=sys.stderr)
        return 2

    cmd = ["node", "-e", HARNESS, str(js)]
    if baseline:
        cmd.append(str(baseline))
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=180)
    if proc.returncode != 0 and not proc.stdout.strip():
        print(proc.stderr, file=sys.stderr)
        return proc.returncode
    try:
        data = json.loads(proc.stdout.strip().splitlines()[-1])
    except Exception:
        print(proc.stdout, file=sys.stderr)
        print(proc.stderr, file=sys.stderr)
        return 3
    if data.get("fatal"):
        print("[fatal]", data["fatal"], file=sys.stderr)
        return 3
    results = data["results"]
    for r in results:
        mark = "PASS" if r["pass"] else "FAIL"
        print(f"[{mark}] {r['name']}" + (f" :: {r['detail']}" if not r["pass"] and r["detail"] else ""))
    print(f"\n{data['pass']}/{data['total']} PASS")
    if args.out:
        out = Path(args.out)
        out.mkdir(parents=True, exist_ok=True)
        (out / "report.json").write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    return 0 if data["pass"] == data["total"] else 1


if __name__ == "__main__":
    sys.exit(main())
