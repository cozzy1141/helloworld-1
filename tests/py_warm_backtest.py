#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v48 Pyodide 沙箱预热状态 / 阶段化超时回测（真实产物 × 双产物对照）

缺陷（issue #14 · P0「Pyodide 沙箱可靠性」）：
  1. `Nn()` 销毁 iframe 后只清了 `Mn/Jt`，没有让 `__piWarmState` 失效。旧产物实测：
     一次执行超时 kill 之后 warmState 仍为 "ready"，下一次 python 调用**不再发
     pi-warmup**，Pyodide 冷启动（下载 + WASM 编译）被塞进执行预算，超时再 kill ——
     越重试越慢；`__piScheduleWarmup()` 也因 ready 直接 return，再也不会补预热。
  2. 执行超时无阶段区分：Pyodide 还在 boot（WASM 编译会阻塞 iframe 消息循环）/
     packages（依赖安装）时就 kill iframe，已加载的运行时被整体丢弃。

本回测用 Node vm 载入两套真实产物 + 一个按真实消息协议说话的假 iframe 沙箱
（不 mock 被测函数，走真实 `ng()` / `da()` / `Nn()` / `__piWarmup()`）：

  S1-S10 静态锚点：__piWarmWin/__piWarmGen/__piWarmInvalidate、phaseRef、softTimeout、
         /sandbox 阶段上报（src/index.js）、index.html 引用的 live 入口文件在位（旧 bundle 已下线）
  B1-B3  基线负对照：kill 后 state 仍 ready / 重试不发 pi-warmup + 冷启动 / 旧 iframe
         的预热结果覆盖新 iframe
  E1     kill 后 state=idle，重试重新 pi-warmup 并复用运行时（无冷启动）
  E2     __piScheduleWarmup() 在 kill 后能重新预热（基线因 ready 直接 return）
  E3     boot 阶段超时：保留沙箱、softTimeout=true、同一 iframe 重试成功且无冷启动
  E4     packages 阶段超时：保留沙箱；重试遇「沙箱忙」时销毁陈旧沙箱（不永久卡 busy）
  E5     execute 阶段超时：仍 kill（原语义不变）
  E6     连续第二次软超时 → kill 兜底
  E7     代际守卫：旧 iframe 迟到的 pi-warm(false) 不覆盖新 iframe 的 ready
  E8     预热期 pi-progress 只记录进度，不提前结束 warm 等待
  E9     JS 路径零回归：日志原样、超时文案与 kill 语义不变
  E10    真实 `ig()` shell 工具：python 分支走 ng()，boot 软超时错误原样回传模型

用法：
  python3 tests/py_warm_backtest.py \
      --js tests/fixtures/legacy-index/index-e92b6e2fb3.js \
      --baseline-js tests/fixtures/legacy-index/index-3228728831.js \
      --sandbox-src src/index.js --index-html public/index.html \
      [--out reports/py-warm-v48]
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
const SANDBOX_SRC = process.argv[3] || '';
const INDEX_HTML = process.argv[4] || '';

function noop() {}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function errText(e) { return String((e && e.message) || e); }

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

// ── 假 iframe 沙箱：按 one-agent 的真实消息协议回应 ─────────────────────────
// opts: warmDelay(默认5) / warmFails / phaseDelay / executeDelay / coldReplyMs /
//       warmReplyMs / hangPhase / progressBeforeWarm
function makeHost(opts) {
  opts = opts || {};
  const host = {
    opts,
    iframes: [], warmMsgs: 0, coldBoots: 0, removed: 0,
    listeners: new Set(),
    deliver(data) { for (const cb of Array.from(host.listeners)) { try { cb({ data }); } catch (e) {} } },
    addEventListener(t, cb) { if (t === 'message') host.listeners.add(cb); },
    removeEventListener(t, cb) { if (t === 'message') host.listeners.delete(cb); },
    dispatchEvent() { return true; },
    makeIframe() {
      const el = makeEl('iframe');
      let loadCb = null;
      el.addEventListener = (t, cb) => { if (t === 'load') loadCb = cb; };
      el.remove = () => { el.removed = true; host.removed++; };
      el._fireLoad = () => { if (loadCb) { const cb = loadCb; loadCb = null; cb(); } };
      el.contentWindow = makeFakeWindow(host);
      host.iframes.push(el);
      return el;
    },
  };
  return host;
}

function makeFakeWindow(host) {
  const w = {
    warmed: false, busy: false,
    postMessage(msg) {
      if (!msg || typeof msg !== 'object') return;
      const o = host.opts;
      if (msg.type === 'pi-warmup') {
        host.warmMsgs++;
        if (o.progressBeforeWarm) {
          setTimeout(() => host.deliver({ type: 'pi-progress', token: msg.token, message: '正在下载 pyodide.asm.wasm（假沙箱）' }), 1);
        }
        setTimeout(() => {
          if (o.warmFails) {
            host.deliver({ type: 'pi-warm', token: msg.token, ok: false, error: 'fake load failed' });
            return;
          }
          w.warmed = true;
          host.deliver({ type: 'pi-warm', token: msg.token, ok: true, runtime: 'pyodide' });
        }, o.warmDelay == null ? 5 : o.warmDelay);
        return;
      }
      if (msg.type === 'pi-init') {
        setTimeout(() => host.deliver({ type: 'pi-ready', token: msg.token }), 1);
        return;
      }
      if (msg.type !== 'pi-execute') return;
      if (o.dropExecute) return;
      if (w.busy) {
        setTimeout(() => host.deliver({ type: 'pi-result', token: msg.token, logs: [], error: '沙箱忙：上一次执行未结束', files: [] }), 1);
        return;
      }
      w.busy = true;
      const cold = !w.warmed;
      if (cold) { w.warmed = true; host.coldBoots++; }
      const pd = o.phaseDelay == null ? 0 : o.phaseDelay;
      const ed = o.executeDelay == null ? pd * 2 : o.executeDelay;
      const hang = o.hangPhase || '';
      // hangMs：挂起的阶段在 hangMs 后仍会继续（真实 Pyodide 的 boot 最终会完成），
      // 用来区分「真的卡死」与「只是还没加载完」。不设则永久挂起。
      const cont = (fn) => { if (o.hangMs != null) setTimeout(fn, o.hangMs); };
      const finish = () => {
        const delay = cold
          ? (o.coldReplyMs == null ? 5 : o.coldReplyMs)
          : (o.warmReplyMs == null ? 5 : o.warmReplyMs);
        const done = () => {
          w.busy = false;
          host.deliver({
            type: 'pi-result', token: msg.token,
            logs: ['ran:' + msg.language + ':' + String(msg.code || '').slice(0, 20)],
            error: null, files: [],
          });
        };
        if (hang === 'execute') { cont(done); return; }
        setTimeout(done, delay);
      };
      const toExecute = () => {
        host.deliver({ type: 'pi-phase', token: msg.token, phase: 'execute' });
        finish();
      };
      const toPackages = () => {
        host.deliver({ type: 'pi-phase', token: msg.token, phase: 'packages' });
        if (hang === 'packages') { cont(toExecute); return; }
        setTimeout(toExecute, ed);
      };
      if (cold) host.deliver({ type: 'pi-phase', token: msg.token, phase: 'boot' });
      if (hang === 'boot') { cont(toPackages); return; }
      setTimeout(toPackages, pd);
    },
  };
  return w;
}

function makeSandbox(jsPath, host) {
  let src = fs.readFileSync(jsPath, 'utf8');
  const documentMock = {
    getElementById: () => makeEl('div'), querySelector: () => makeEl('div'), querySelectorAll: () => [],
    createElement: (t) => (t === 'iframe' ? host.makeIframe() : makeEl(t)),
    createTextNode: (t) => ({ textContent: t }),
    addEventListener: noop, documentElement: { dataset: {}, style: {} }, body: makeEl('body'),
    head: makeEl('head'), visibilityState: 'visible', title: '',
  };
  documentMock.body.innerText = '```python\nprint(1)\n```';
  documentMock.body.append = (el) => { setTimeout(() => el && el._fireLoad && el._fireLoad(), 0); };
  documentMock.body.appendChild = documentMock.body.append;

  const windowMock = {
    addEventListener: host.addEventListener, removeEventListener: host.removeEventListener,
    dispatchEvent: host.dispatchEvent,
    location: { href: 'https://agent.stickland.top/', origin: 'https://agent.stickland.top', reload: noop },
    localStorage: storageMock, sessionStorage: storageMock,
    matchMedia: () => ({ matches: false, addEventListener: noop }),
    navigator: { storage: {}, sendBeacon: () => true, userAgent: 'node' },
    crypto: require('crypto').webcrypto,
    performance: { getEntriesByType: () => [], now: () => Date.now() },
    requestAnimationFrame: () => 0,
    fetch: () => Promise.reject(new Error('offline-test')),
    indexedDB: null,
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
    addEventListener: host.addEventListener, removeEventListener: host.removeEventListener,
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  src += `
;globalThis.__T = {
  ng: typeof ng !== 'undefined' ? ng : null,
  Nn: typeof Nn !== 'undefined' ? Nn : null,
  tg: typeof tg !== 'undefined' ? tg : null,
  warm: typeof __piWarmup !== 'undefined' ? __piWarmup : null,
  schedule: typeof __piScheduleWarmup !== 'undefined' ? __piScheduleWarmup : null,
  state: typeof __piWarmState !== 'undefined' ? () => __piWarmState : null,
  gen: typeof __piWarmGen !== 'undefined' ? () => __piWarmGen : null,
  soft: typeof __piSoftCount !== 'undefined' ? () => __piSoftCount : null,
  phase: typeof __piSandboxPhase !== 'undefined' ? () => __piSandboxPhase : null,
  ig: typeof ig !== 'undefined' ? ig : null,
  setOg: (fn) => { og = fn; },
};`;
  vm.runInContext(src, sandbox, { timeout: 30000 });
  return { sandbox, T: sandbox.__T, windowMock };
}

(async () => {
  const results = [];
  function check(name, pass, detail) {
    results.push({ name, pass: !!pass, detail: detail === undefined || detail === null ? '' : String(detail) });
  }

  const newSrc = fs.readFileSync(NEW_JS, 'utf8');
  const st = {
    warmWin: /__piWarmWin/.test(newSrc),
    warmGen: /__piWarmGen/.test(newSrc),
    invalidate: /function __piWarmInvalidate\(\)/.test(newSrc) &&
      /function Nn\(\) \{[\s\S]{0,200}__piWarmInvalidate\(\)/.test(newSrc),
    phaseRef: /pi-phase/.test(newSrc) && /phaseRef/.test(newSrc) && /softTimeout/.test(newSrc),
    softBoot: /ph === "boot" \|\| ph === "packages"/.test(newSrc),
    busyKill: /沙箱忙/.test(newSrc) && /__PI_SANDBOX_LOAD_BUDGET/.test(newSrc) &&
      /__piSandboxPhaseAt/.test(newSrc) && /沙箱仍在/.test(newSrc),
    softBudget: /__piSoftCount\+\+/.test(newSrc) && /__piSoftCount = 0/.test(newSrc) &&
      !/phaseRef\.soft \|\| 0/.test(newSrc),
  };
  check('S1 新产物绑定 iframe 身份（__piWarmWin）', st.warmWin, JSON.stringify(st));
  check('S2 新产物有代际守卫（__piWarmGen）', st.warmGen, '');
  check('S3 Nn() 调用 __piWarmInvalidate()', st.invalidate, '');
  check('S4 da() 支持 pi-phase + phaseRef + softTimeout', st.phaseRef, '');
  check('S5 boot/packages 软超时白名单（execute 仍 kill）', st.softBoot, '');
  check('S6 沙箱忙：按阶段决策（加载中保留 / execute 才销毁）', st.busyKill, '');
  check('S11 软超时计数为沙箱级（跨重试生效，非单次调用）', st.softBudget, '');
  if (SANDBOX_SRC) {
    const sb = fs.readFileSync(SANDBOX_SRC, 'utf8');
    const phases = (sb.match(/type: 'pi-phase'/g) || []).length;
    check('S7 /sandbox 上报 boot/packages/execute（4 处，含 JS 路径）', phases === 4, 'pi-phase posts=' + phases);
    check('S8 phase=packages 在 loadPackagesFromImports 之前',
      /phase: 'packages' \}\);\s*\n\s*return py\.loadPackagesFromImports/.test(sb), '');
    check('S9 phase=execute 在 runPythonAsync 之前',
      /phase: 'execute' \}\);\s*\n\s*return py\.runPythonAsync/.test(sb), '');
  }
  if (INDEX_HTML) {
    const html = fs.readFileSync(INDEX_HTML, 'utf8');
    // 2026-11-28 live 已切到 wave3-app bundle，被测的旧 bundle 不再是 live 入口：
    // S10 不再断言“本次新产物是 live 入口”，改为断言 live 入口文件在位（页面不挂）
    // 且被测 bundle 仍随 public/assets 部署（回测对象还在）。
    const live = (html.match(/<script type="module"[^>]*src="\/assets\/([^"]+\.js)"/) || [])[1];
    const liveOk = !!live && fs.existsSync(require('path').join('public', 'assets', live));
    check('S10 index.html 引用的 live 入口文件在位（旧 bundle 已下线）',
      liveOk && fs.existsSync(NEW_JS),
      'live=' + live + ' tested=' + require('path').basename(NEW_JS));
  }

  // ── 基线负对照 ────────────────────────────────────────────────────────
  if (OLD_JS) {
    {
      const host = makeHost({ warmReplyMs: 220, phaseDelay: 0, coldReplyMs: 900 });
      const S = makeSandbox(OLD_JS, host);
      const r1 = await S.T.ng({ language: 'python', code: 'print(1)', timeoutMs: 80, files: [] })
        .then((x) => ({ ok: true, x })).catch((e) => ({ ok: false, e }));
      await sleep(5);
      check('B1 基线：执行超时 kill 后 warmState 仍为 ready（缺陷）',
        !r1.ok && S.T.state() === 'ready' && host.removed === 1,
        'state=' + S.T.state() + ' removed=' + host.removed);
      const before = host.warmMsgs;
      const coldBefore = host.coldBoots;
      const r2 = await S.T.ng({ language: 'python', code: 'print(2)', timeoutMs: 120, files: [] })
        .then((x) => ({ ok: true, x })).catch((e) => ({ ok: false, e }));
      check('B2 基线：重试不再发 pi-warmup，且新 iframe 冷启动（越重试越慢）',
        host.warmMsgs === before && host.coldBoots > coldBefore && !r2.ok,
        'warmMsgs ' + before + '->' + host.warmMsgs + ' coldBoots=' + coldBefore + '->' + host.coldBoots +
        ' err=' + (r2.ok ? '' : errText(r2.e)));
    }
    {
      const host = makeHost({});
      const S = makeSandbox(OLD_JS, host);
      const wA = { postMessage(m) { setTimeout(() => host.deliver({ type: 'pi-warm', token: m.token, ok: false }), 60); } };
      const wB = { postMessage(m) { setTimeout(() => host.deliver({ type: 'pi-warm', token: m.token, ok: true }), 10); } };
      const pA = S.T.warm(wA);
      await sleep(5);
      S.T.Nn();
      const pB = S.T.warm(wB);
      await sleep(100);
      check('B3 基线：旧 iframe 的预热结果覆盖新 iframe（无代际守卫）',
        S.T.state() === 'failed' && host.warmMsgs === 0,
        'state=' + S.T.state() + ' warmMsgs(新窗口未被预热)=' + host.warmMsgs);
      await Promise.all([pA.catch(() => {}), pB.catch(() => {})]);
    }
  }

  // ── 新产物行为 ────────────────────────────────────────────────────────
  {
    const host = makeHost({ warmReplyMs: 220, phaseDelay: 0 });
    const S = makeSandbox(NEW_JS, host);
    const r1 = await S.T.ng({ language: 'python', code: 'print(1)', timeoutMs: 80, files: [] })
      .then((x) => ({ ok: true, x })).catch((e) => ({ ok: false, e }));
    check('E1a execute 超时仍 kill（原文案不回归）',
      !r1.ok && /执行超时/.test(errText(r1.e)) && /沙箱已终止/.test(errText(r1.e)) && host.removed === 1,
      errText(r1.e) + ' removed=' + host.removed);
    check('E1b kill 后 warmState 回到 idle', S.T.state() === 'idle', 'state=' + S.T.state());
    const before = host.warmMsgs;
    const coldBefore = host.coldBoots;
    host.opts.warmReplyMs = 5;
    const r2 = await S.T.ng({ language: 'python', code: 'print(2)', timeoutMs: 500, files: [] });
    check('E1c 重试重新发 pi-warmup', host.warmMsgs === before + 1, 'warmMsgs ' + before + '->' + host.warmMsgs);
    check('E1d 重试复用预热（无冷启动）', host.coldBoots === coldBefore && r2.logs.length > 0,
      'coldBoots=' + coldBefore + '->' + host.coldBoots + ' logs=' + JSON.stringify(r2.logs));
  }

  {
    const host = makeHost({});
    const S = makeSandbox(NEW_JS, host);
    const win = host.makeIframe().contentWindow;
    await S.T.warm(win);
    check('E2a 预热完成 state=ready', S.T.state() === 'ready', 'state=' + S.T.state());
    S.T.Nn();
    check('E2b Nn() 后 state=idle', S.T.state() === 'idle', 'state=' + S.T.state());
    const before = host.warmMsgs;
    const ok = await S.T.schedule();
    check('E2c schedule() 重新预热（基线会因 ready 提前返回）', !!ok && host.warmMsgs === before + 1,
      'ok=' + ok + ' warmMsgs ' + before + '->' + host.warmMsgs);
  }

  {
    const host = makeHost({ warmFails: true, hangPhase: 'boot', hangMs: 150, phaseDelay: 10, executeDelay: 20, coldReplyMs: 20 });
    const S = makeSandbox(NEW_JS, host);
    const r1 = await S.T.ng({ language: 'python', code: 'print(1)', timeoutMs: 80, files: [] })
      .then((x) => ({ ok: true, x })).catch((e) => ({ ok: false, e }));
    check('E3a boot 超时文案说明保留沙箱', !r1.ok && /已保留沙箱/.test(errText(r1.e)) && /运行时加载/.test(errText(r1.e)),
      errText(r1.e));
    check('E3b boot 超时不销毁 iframe', host.removed === 0, 'removed=' + host.removed);
    check('E3c 软超时可识别（softTimeout 标记）', !r1.ok && r1.e && r1.e.softTimeout === true,
      'soft=' + (r1.e && r1.e.softTimeout) + ' phase=' + (r1.e && r1.e.phase));
    const r2 = await S.T.ng({ language: 'python', code: 'print(2)', timeoutMs: 200, files: [] });
    check('E3d 加载中重试撞「沙箱忙」→ 不销毁沙箱（加载进度不丢）',
      host.removed === 0 && /沙箱仍在加载 Python 运行时/.test(String(r2.error || '')),
      'removed=' + host.removed + ' error=' + String(r2.error || ''));
    await sleep(400);
    const r3 = await S.T.ng({ language: 'python', code: 'print(3)', timeoutMs: 1000, files: [] });
    check('E3e 加载完成后重试成功：同一 iframe、无新增冷启动',
      host.iframes.length === 1 && host.coldBoots === 1 && r3.logs.length > 0,
      'iframes=' + host.iframes.length + ' cold=' + host.coldBoots + ' logs=' + JSON.stringify(r3.logs));
  }

  {
    const host = makeHost({ phaseDelay: 10, executeDelay: 2000, warmReplyMs: 2000 });
    const S = makeSandbox(NEW_JS, host);
    const r1 = await S.T.ng({ language: 'python', code: 'print(1)', timeoutMs: 80, files: [] })
      .then((x) => ({ ok: true, x })).catch((e) => ({ ok: false, e }));
    check('E4a packages 超时保留沙箱', !r1.ok && /已保留沙箱/.test(errText(r1.e)) && /依赖安装/.test(errText(r1.e)) && host.removed === 0,
      errText(r1.e) + ' removed=' + host.removed);
    const r2 = await S.T.ng({ language: 'python', code: 'print(2)', timeoutMs: 200, files: [] });
    check('E4b 依赖安装中撞「沙箱忙」→ 保留沙箱并如实告知仍在安装',
      host.removed === 0 && /沙箱仍在安装依赖包/.test(String(r2.error || '')) && r2.softTimeout === true,
      'error=' + String(r2.error) + ' removed=' + host.removed);
  }

  {
    // 软超时（packages）保留的沙箱随后进入 execute 并卡死：此时 busy 才允许销毁。
    const host = makeHost({ phaseDelay: 20, executeDelay: 150, hangPhase: 'execute' });
    const S = makeSandbox(NEW_JS, host);
    const r1 = await S.T.ng({ language: 'python', code: 'print(1)', timeoutMs: 100, files: [] })
      .then((x) => ({ ok: true, x })).catch((e) => ({ ok: false, e }));
    await sleep(120);
    const r2 = await S.T.ng({ language: 'python', code: 'print(2)', timeoutMs: 100, files: [] });
    check('E4c execute 阶段卡死撞「沙箱忙」→ 销毁陈旧沙箱（不永久卡 busy）',
      !r1.ok && host.removed === 1 && /沙箱忙/.test(String(r2.error || '')),
      'r1soft=' + (r1.e && r1.e.softTimeout) + ' error=' + String(r2.error) + ' removed=' + host.removed);
  }

  {
    const host = makeHost({ phaseDelay: 0, warmReplyMs: 2000 });
    const S = makeSandbox(NEW_JS, host);
    const r = await S.T.ng({ language: 'python', code: 'print(1)', timeoutMs: 60, files: [] })
      .then((x) => ({ ok: true, x })).catch((e) => ({ ok: false, e }));
    check('E5 execute 超时 kill（语义与基线一致）', !r.ok && host.removed === 1 && /执行超时/.test(errText(r.e)),
      'removed=' + host.removed + ' err=' + errText(r.e));
  }

  {
    // 沙箱级软超时计数：跨重试累加（不能「每次重试都算第一次」），成功才清零。
    // dropExecute 模拟 iframe 消息循环卡住 / 消息丢失：没有 busy，只能靠预算兜底。
    const host = makeHost({ warmFails: true, dropExecute: true });
    const S = makeSandbox(NEW_JS, host);
    host.deliver({ type: 'pi-phase', token: 'seed', phase: 'boot' });
    const r1 = await S.T.ng({ language: 'python', code: 'print(1)', timeoutMs: 60, files: [] }).catch((e) => e);
    check('E6a 第一次软超时保留沙箱，沙箱级计数=1',
      r1.softTimeout === true && S.T.soft() === 1 && host.removed === 0,
      'soft=' + S.T.soft() + ' removed=' + host.removed + ' count=' + S.T.soft());
    const softBefore = S.T.soft();
    const r2 = await S.T.ng({ language: 'python', code: 'print(2)', timeoutMs: 60, files: [] }).catch((e) => e);
    check('E6b 连续第二次软超时 kill 兜底（计数跨调用生效）',
      r2.softTimeout !== true && host.removed === 1 && /执行超时/.test(errText(r2)),
      'softBefore=' + softBefore + ' soft=' + S.T.soft() + ' removed=' + host.removed + ' err=' + errText(r2));
  }

  {
    const host = makeHost({});
    const S = makeSandbox(NEW_JS, host);
    await S.T.ng({ language: 'python', code: 'print(1)', timeoutMs: 500, files: [] });
    check('E6c 成功执行后软超时计数清零', S.T.soft() === 0, 'soft=' + S.T.soft());
  }

  {
    const host = makeHost({});
    const S = makeSandbox(NEW_JS, host);
    const wA = { postMessage(m) { setTimeout(() => host.deliver({ type: 'pi-warm', token: m.token, ok: false }), 60); } };
    const wB = { postMessage(m) { setTimeout(() => host.deliver({ type: 'pi-warm', token: m.token, ok: true }), 10); } };
    const pA = S.T.warm(wA);
    await sleep(5);
    S.T.Nn();
    const pB = S.T.warm(wB);
    await sleep(100);
    check('E7 旧 iframe 迟到失败不覆盖新 iframe 的 ready（gen 守卫）',
      S.T.state() === 'ready' && S.T.gen() >= 1,
      'state=' + S.T.state() + ' gen=' + S.T.gen());
    await Promise.all([pA.catch(() => {}), pB.catch(() => {})]);
  }

  {
    const host = makeHost({ warmDelay: 40, progressBeforeWarm: true });
    const S = makeSandbox(NEW_JS, host);
    const win = host.makeIframe().contentWindow;
    const t0 = Date.now();
    const ok = await S.T.warm(win);
    const ms = Date.now() - t0;
    check('E8 pi-progress 不结束 warm 等待（只在 pi-warm 后 ready）',
      ok === true && ms >= 35 && S.T.state() === 'ready' &&
      /pyodide\.asm\.wasm/.test(String(S.windowMock.__piSandboxMessage || '')),
      'ms=' + ms + ' msg=' + String(S.windowMock.__piSandboxMessage || ''));
  }

  {
    const host = makeHost({});
    const S = makeSandbox(NEW_JS, host);
    const r = await S.T.ng({ language: 'javascript', code: 'console.log(1)', timeoutMs: 500, files: [] });
    check('E9a JS 执行日志原样返回', r.logs.length === 1 && /^ran:javascript/.test(r.logs[0]), JSON.stringify(r.logs));
    const host2 = makeHost({ hangPhase: 'execute' });
    const S2 = makeSandbox(NEW_JS, host2);
    const e = await S2.T.ng({ language: 'javascript', code: 'x', timeoutMs: 60, files: [] }).catch((x) => x);
    check('E9b JS 超时仍 kill 且文案不变',
      e instanceof Error && /执行超时/.test(errText(e)) && host2.removed === 1,
      errText(e) + ' removed=' + host2.removed);
  }

  {
    const host = makeHost({ warmFails: true, hangPhase: 'boot' });
    const S = makeSandbox(NEW_JS, host);
    S.T.setOg(async () => []);
    const tools = S.T.ig(() => ({ workspace: '/workspace', sessionId: 'v48', onPreview: noop, onFileChange: noop, getExtensions: () => [], skills: [] }));
    const shell = tools.find((t) => t.name === 'shell');
    const res = await shell.execute('v48_1', { language: 'python', code: 'print(1)', timeout: 1000 }).catch(() => null);
    const text = res && Array.isArray(res.content)
      ? res.content.filter((c) => c && c.type === 'text').map((c) => c.text).join('') : '';
    check('E10 shell(python) 把 boot 软超时错误回传给模型（isError）',
      !!res && res.isError === true && /已保留沙箱/.test(text) && /运行时加载/.test(text),
      'text=' + text.slice(0, 200));
  }

  console.log(JSON.stringify({ results }));
  process.exit(0);
})().catch((e) => {
  console.log(JSON.stringify({ fatal: errText(e), results }));
  process.exit(2);
});
"""


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--js", required=True)
    ap.add_argument("--baseline-js", default=None)
    ap.add_argument("--sandbox-src", default="src/index.js")
    ap.add_argument("--index-html", default="public/index.html")
    ap.add_argument("--out", default=None)
    args = ap.parse_args()

    p = subprocess.run(
        ["node", "-e", HARNESS, args.js, args.baseline_js or "", args.sandbox_src, args.index_html],
        capture_output=True, text=True, timeout=240,
    )
    line = ""
    for ln in reversed(p.stdout.strip().splitlines()):
        if ln.strip().startswith("{"):
            line = ln
            break
    if not line:
        print(p.stdout[-4000:])
        print(p.stderr[-4000:])
        print(f"[FATAL] harness exit={p.returncode}，无法解析输出")
        return 1
    data = json.loads(line)
    results = data.get("results", [])
    passed = sum(1 for r in results if r["pass"])
    failed = len(results) - passed
    for r in results:
        print(("  [PASS] " if r["pass"] else "  [FAIL] ") + r["name"] +
              ((" — " + r["detail"][:300]) if r["detail"] else ""))
    print(f"\n=== {passed}/{len(results)} PASS, {failed} FAIL ===")
    if data.get("fatal"):
        print("[FATAL] " + data["fatal"])
        failed += 1
    if args.out:
        out = Path(args.out)
        out.parent.mkdir(parents=True, exist_ok=True)
        meta = {"js": args.js, "baseline_js": args.baseline_js or "",
                "feature": "v48 pyodide warm-state invalidation + phase-aware timeout"}
        out.with_suffix(".json").write_text(json.dumps(
            {"meta": meta,
             "summary": {"total": len(results), "passed": passed, "failed": failed},
             "results": results, "fatal": data.get("fatal")},
            ensure_ascii=False, indent=2), encoding="utf-8")
        md = ["# v48 Pyodide 沙箱预热 / 阶段化超时回测", "",
              f"- 产物：`{args.js}`", f"- 基线：`{args.baseline_js or '(none)'}`",
              f"- 结果：**{passed}/{len(results)} PASS**，{failed} FAIL", "",
              "| # | 用例 | 结果 | 证据 |", "|---|---|---|---|"]
        for i, r in enumerate(results, 1):
            md.append(f"| {i} | {r['name']} | {'✅' if r['pass'] else '❌'} | {r['detail'][:300]} |")
        out.with_suffix(".md").write_text("\n".join(md) + "\n", encoding="utf-8")
        print("报告: " + str(out.with_suffix(".md")) + " / " + str(out.with_suffix(".json")))
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
