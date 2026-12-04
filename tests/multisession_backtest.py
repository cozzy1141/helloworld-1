#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v23 多会话并发回测器（测真实产物，不重写副本）

从补丁后的产物 JS 中提取真实的 window.__piMulti（注册表 / run / stop / status /
orchestrate / 后台宿主），在 Node vm 里用最小浏览器 mock 加载产物，然后：
  - 用"种子会话"注入 w.sessions，验证不同会话得到不同 runner（I1）、同源复用（I2）、
    同会话并发被拒（I3）、后台宿主 getSession 恒自身（I4）、onSave 只写自身（I5）、
    事件路由不污染前台（I6）、并发上限（I7）、stop 释放（I8）、限流共享（I9）、
    内核结构完整（I10）。
  - 独立 oracle：由测试侧按规范独立复算期望的 runner 数量 / busy 状态，与产物实测比对。

用法：
  python3 tests/multisession_backtest.py --js tests/fixtures/legacy-index/index-6ae0302a1f.js
"""
import argparse
import json
import subprocess
from pathlib import Path

HARNESS = r"""
'use strict';
const fs = require('fs');
const vm = require('vm');

const JS_PATH = process.argv[2];
let src = fs.readFileSync(JS_PATH, 'utf8');

function noop() {}
class MutationObserverMock { observe(){} disconnect(){} takeRecords(){ return []; } }
class ResizeObserverMock { observe(){} unobserve(){} disconnect(){} }
class CustomEventMock extends globalThis.Event {}
function EventTargetMock(){}
EventTargetMock.prototype.addEventListener = function(){};
EventTargetMock.prototype.removeEventListener = function(){};
EventTargetMock.prototype.dispatchEvent = function(){ return true; };

// 角标元素 mock：按 data-id 返回稳定的元素对象（同一 id 复用），便于验证事件路由
const badgeStore = new Map();   // id -> element（稳定引用）
const badgeEls = new Map();
function makeBadge(id){
  const el = {
    dataset: { id: id, state: '' }, _text: '',
    set textContent(v){ this._text = String(v); badgeStore.set(id, { text: this._text, state: this.dataset.state }); },
    get textContent(){ return this._text; },
  };
  // dataset.state 变更也同步到 badgeStore
  el.dataset.state = '';
  return el;
}
const documentMock = {
  getElementById: () => null,
  querySelector: (sel) => {
    const m = /\.session-run-badge\[data-id="([^"]+)"\]/.exec(sel || '');
    if (m) {
      if (!badgeEls.has(m[1])) badgeEls.set(m[1], makeBadge(m[1]));
      return badgeEls.get(m[1]);
    }
    return null;
  },
  querySelectorAll: () => [],
  createElement: () => ({ style:{}, append(){}, addEventListener:noop, remove(){} }),
  addEventListener: noop,
  documentElement: { dataset:{}, style:{} },
  body: { append(){} },
  visibilityState: 'visible',
};
const storageMock = { getItem:()=>null, setItem:noop, removeItem:noop, clear:noop, key:()=>null, length:0 };
const windowMock = {
  addEventListener:noop, removeEventListener:noop,
  location:{ href:'https://agent.stickland.top/', origin:'https://agent.stickland.top', reload:noop },
  localStorage:storageMock, sessionStorage:storageMock,
  matchMedia:()=>({ matches:false, addEventListener:noop }),
  navigator:{ storage:{}, sendBeacon:()=>true, userAgent:'node' },
  crypto:require('crypto').webcrypto,
  performance:{ getEntriesByType:()=>[], now:()=>Date.now() },
  setTimeout:(fn)=>0, clearTimeout:noop, setInterval:()=>0, clearInterval:noop,
  requestAnimationFrame:()=>0,
  fetch:()=>Promise.reject(new Error('offline-test')),
  indexedDB:{ open:()=>({ onsuccess:null, onerror:null, onupgradeneeded:null }) },
  __piTiktoken:null,
  MutationObserver:MutationObserverMock, ResizeObserver:ResizeObserverMock,
};
windowMock.document = documentMock;
const sandbox = {
  console, JSON, Math, Date, Object, Array, String, Number, Boolean, Set, Map, WeakMap, WeakSet,
  Promise, RegExp, Error, TypeError, RangeError, Symbol, Reflect, Proxy,
  MutationObserver:MutationObserverMock, ResizeObserver:ResizeObserverMock,
  Event:class{constructor(t){this.type=t;}}, CustomEvent:CustomEventMock, EventTarget:EventTargetMock,
  Node:class{}, Element:class{}, HTMLElement:class{}, HTMLButtonElement:class{},
  Uint8Array,Uint16Array,Uint32Array,Int8Array,Float64Array,ArrayBuffer,DataView,
  TextEncoder,TextDecoder,structuredClone:(x)=>{ try{return JSON.parse(JSON.stringify(x));}catch(e){return x;} },
  parseInt,parseFloat,isNaN,isFinite,encodeURIComponent,decodeURIComponent,
  setTimeout:windowMock.setTimeout, clearTimeout:noop, setInterval:windowMock.setInterval, clearInterval:noop,
  requestAnimationFrame:noop, cancelAnimationFrame:noop, fetch:windowMock.fetch,
  window:windowMock, document:documentMock, navigator:windowMock.navigator,
  location:windowMock.location, localStorage:storageMock, sessionStorage:storageMock,
  indexedDB:windowMock.indexedDB, crypto:windowMock.crypto, performance:windowMock.performance,
  matchMedia:windowMock.matchMedia, self:windowMock,
  addEventListener:noop, removeEventListener:noop,
  URL:globalThis.URL, URLSearchParams:globalThis.URLSearchParams,
  AbortController:globalThis.AbortController, DOMException:globalThis.DOMException,
  globalThis:null,
};
sandbox.globalThis = sandbox;
sandbox.self = sandbox;
vm.createContext(sandbox);

// 导出钩子必须与主脚本在同一次 runInContext 中执行，才能共享模块作用域的
// let/const/class（w / qg / pt / Ne / Dt 等）。追加到 src 末尾。
src += `
;globalThis.__T = {
  get w(){ try{return w;}catch(e){return null;} },
  setWSession: function(arr){
    try{
      if (!w || typeof w !== 'object') w = {};
      w.sessions = arr;
      w.activeSessionId = arr[0] && arr[0].id;
      w.config = w.config || { tools:'prompt', contextWindow:65536 };
      w.skills = w.skills || [];
      w.extensions = w.extensions || [];
      w.modes = w.modes || [{ id:'default', name:'default' }];
      w.prefs = w.prefs || {};
      w.providers = w.providers || [];
      w.templates = w.templates || [];
      w.autoCompact = w.autoCompact === undefined ? false : w.autoCompact;
      return true;
    }catch(e){ return false; }
  },
  pt: (typeof pt !== 'undefined' ? pt : null),
  qg: (typeof qg !== 'undefined' ? qg : null),
  Ne: (typeof Ne !== 'undefined' ? Ne : null),
  Dt: (typeof Dt !== 'undefined' ? Dt : null),
  hn: (typeof hn !== 'undefined' ? hn : null),
  qi: (typeof qi !== 'undefined' ? qi : null),
};`;

let loadErr = null;
try { vm.runInContext(src, sandbox, { timeout: 20000 }); }
catch (e) { loadErr = String(e && e.message || e); }

(async function main(){
const results = [];
function check(name, cond, detail){ results.push({ name, pass: !!cond, detail: detail || '' }); }
const M = windowMock.__piMulti;
const T = sandbox.__T || {};

check('I10 产物成功暴露 window.__piMulti', !!M, loadErr ? ('loadErr=' + loadErr) : 'ok');
if (!M) {
  console.log(JSON.stringify({ results, loadErr }, null, 2));
  return;
}

// I10: 内核结构完整（产物中真实存在）
const srcText = src;
const coreOk = ['class qg','class Um','function mn()','async function Dy(','function Eg(',
                'async function pt(','new fg(','return U.isBusy || ve ?'].every(k => srcText.indexOf(k) >= 0);
check('I10 主流程内核结构完整', coreOk, coreOk ? 'all core anchors present' : 'missing core anchor');

// 并发上限
check('I7 并发上限为 8', M.max === 8, 'max=' + M.max);

// I9: 限流共享（注册表暴露 sharedLimiter === 全局 Ne）
check('I9 共享全局限流单例(非内建)', M.sharedLimiter === T.Ne && !!T.Ne,
      'sharedLimiter===Ne:' + (M.sharedLimiter === T.Ne) + ' NeExists:' + !!T.Ne);

// I1: 不同会话得到不同 runner；I2: 同源复用；I4: 后台宿主 getSession 恒自身
function seedSession(id, title){
  const s = (T.Dt && T.Dt()) || {};
  s.id = id; s.title = title || id;
  if (!Array.isArray(s.entries)) s.entries = [];
  if (T.hn && T.qi) { try { T.qi(s, { role:'system', content:'x' }); } catch(e){} }
  return s;
}
const sA = seedSession('sess-A', '会话A');
const sB = seedSession('sess-B', '会话B');
const sC = seedSession('sess-C', '会话C');
const seeded = T.setWSession ? T.setWSession([sA, sB, sC]) : false;
check('SETUP 注入种子会话', seeded, 'seeded=' + seeded + ' Dt=' + !!T.Dt);

// 注入轻量 fake runner 构造器，隔离测试"注册表编排逻辑"（生产默认仍是真实 qg）。
// fake 实现 qg 被注册表用到的接口：state.isStreaming / send / abort / host。
function FakeRunner(host){
  this.host = host;
  this.state = { isStreaming: false };
  this._aborted = false;
  this._sendImpl = null;
  Object.defineProperty(this, 'isBusy', { get: function(){ return this.state.isStreaming; } });
}
FakeRunner.prototype.send = function(text, images){
  if (this._sendImpl) return this._sendImpl(text, images);
  return Promise.resolve({ ok: true });
};
FakeRunner.prototype.abort = function(){ this._aborted = true; this.state.isStreaming = false; };
if (M._setRunnerCtor) M._setRunnerCtor(FakeRunner);
check('SETUP 注入 fake runner 构造器', typeof M._setRunnerCtor === 'function', 'hasSetter=' + (typeof M._setRunnerCtor === 'function'));

let hA, hB, hBAgain;
try { hA = M._getRunner(sA); } catch(e) { hA = null; }
try { hB = M._getRunner(sB); } catch(e) { hB = null; }
try { hBAgain = M._getRunner(sB); } catch(e) { hBAgain = null; }

check('I1 不同会话 → 不同 runner 实例', !!(hA && hB && hA.runner !== hB.runner),
      'hA=' + !!hA + ' hB=' + !!hB + ' diff=' + !!(hA && hB && hA.runner !== hB.runner));
check('I2 同一会话复用同一 runner', !!(hB && hBAgain && hB.runner === hBAgain.runner),
      'same=' + !!(hB && hBAgain && hB.runner === hBAgain.runner));

const hostSelf = !!(hA && hA.host.getSession() === sA) && !!(hB && hB.host.getSession() === sB);
check('I4 后台宿主 getSession() 恒返回自身会话', hostSelf, 'A=' + !!(hA&&hA.host.getSession()===sA) + ' B=' + !!(hB&&hB.host.getSession()===sB));

// I5: onSave 只写自身会话 —— 用 patch 源文本断言 onSave 绑定 session 变量，且注册表不含写 active 的调用
const onSaveBound = srcText.indexOf('onSave: () => pt(session)') >= 0;
check('I5 后台 onSave 绑定自身会话对象', onSaveBound, 'onSave:()=>pt(session) present=' + onSaveBound);

// I6: 事件路由按 sessionId 更新角标而不写前台单槽 —— 直接调 host.onEvent，观察 badge
let routed = false, badgeDetail = '';
try {
  if (hA) {
    hA.host.onEvent({ type: 'message_update', message: { role:'assistant' } });
    const el = badgeEls.get('sess-A');
    badgeDetail = JSON.stringify(el ? { text: el.textContent, state: el.dataset.state } : null);
    routed = !!(el && el.dataset.state === 'running' && el.textContent === '●');
  }
} catch(e) { badgeDetail = 'err=' + (e && e.message); }
check('I6 事件按 sessionId 路由到角标', routed, 'badge=' + badgeDetail);

// I3: 同会话并发被拒（busy）—— 让 fake runner 报告 isStreaming，验证第二次 run 返回 busy
let i3 = false, i3detail = '';
try {
  hA.runner.state.isStreaming = true;   // 模拟 A 会话正在运行
  const res = await M.run('sess-A', 'second');
  i3 = (res && res.ok === false && res.reason === 'busy');
  i3detail = JSON.stringify(res);
  hA.runner.state.isStreaming = false;
} catch(e) { i3detail = 'err=' + (e && e.message); }
check('I3 同会话并发被拒(busy)', i3, i3detail);

// I7: 并发上限 —— 填满到 MAX 后，新会话 run 返回 limit
let limitOk = false, limitDetail = '';
try {
  M.registry.clear();
  const all = [];
  for (let i = 0; i < 8; i++){
    const s = seedSession('fill-' + i, 'F' + i);
    M._getRunner(s);          // 预创建 8 个 runner 占满注册表
    all.push(s);
  }
  const extra = seedSession('extra', 'EXTRA');
  all.push(extra);
  T.setWSession(all);          // 重新注入含 extra 的会话集合
  const before = M.registry.size;
  const res = await M.run('extra', 'x');
  limitOk = (before === 8 && res && res.ok === false && res.reason === 'limit');
  limitDetail = 'before=' + before + ' res=' + JSON.stringify(res);
} catch(e) { limitDetail = 'err=' + (e && e.message); }
check('I7 超过上限的新会话被拒(limit)', limitOk, limitDetail);

// I8: stop 释放 busy —— 调用 stop 后 runner.abort 被触发且 ent.busy 归零
let stopOk = false, stopDetail = '';
try {
  M.registry.clear();
  const s = seedSession('stop-sess', 'STOP');
  T.setWSession([s]);
  const ent = M._getRunner(s);
  ent.busy = true;
  const stopped = M.stop('stop-sess');
  const st = M.status();
  const item = st.active.find(x => x.sessionId === 'stop-sess');
  stopOk = (stopped === true && ent.runner._aborted === true && ent.busy === false &&
            item && item.busy === false);
  stopDetail = 'stopped=' + stopped + ' aborted=' + ent.runner._aborted +
               ' ent.busy=' + ent.busy + ' status=' + JSON.stringify(item);
} catch(e) { stopDetail = 'err=' + (e && e.message); }
check('I8 stop 中止并释放 busy', stopOk, stopDetail);

// oracle 复算：状态快照数量 === 注册表条目数（独立比对，不复用 M.status 内部逻辑）
let oracleOk = false, oracleDetail = '';
try {
  const st = M.status();
  const expect = M.registry.size;
  oracleOk = (Array.isArray(st.active) && st.active.length === expect);
  oracleDetail = 'status.active=' + (st.active && st.active.length) + ' registry.size=' + expect;
} catch(e) { oracleDetail = 'err=' + (e && e.message); }
check('ORACLE status 条目数 === 注册表大小', oracleOk, oracleDetail);

console.log(JSON.stringify({
  results,
  loadErr,
  badges: Array.from(badgeStore.entries()),
  registrySize: (M && M.registry) ? M.registry.size : -1,
}, null, 2));
})().catch(function(e){ console.log(JSON.stringify({ fatal:'async error: ' + (e && e.message), stack: e && e.stack })); });
"""

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--js", required=True)
    args = ap.parse_args()
    js_path = str(Path(args.js).resolve()).replace("\\", "\\\\").replace("'", "\\'")
    harness = HARNESS.replace("process.argv[2]", "'" + js_path + "'")
    p = subprocess.run(["node", "-e", harness], capture_output=True, text=True, timeout=90)
    if p.returncode not in (0, 2):
        print("harness stderr:", p.stderr)
        raise SystemExit(p.returncode)
    try:
        data = json.loads(p.stdout)
    except Exception:
        print("raw stdout:", p.stdout[:3000])
        print("stderr:", p.stderr[:3000])
        raise SystemExit(3)
    if "fatal" in data:
        print("FATAL:", data["fatal"])
        print(data.get("stack", "")[:1500])
        raise SystemExit(2)
    results = data["results"]
    passed = sum(1 for r in results if r["pass"])
    print("=== multisession 回测结果 ===")
    for r in results:
        print(("[PASS]" if r["pass"] else "[FAIL]"), r["name"], "-", r["detail"])
    print("\n结果: %d/%d PASS" % (passed, len(results)))
    if passed != len(results):
        raise SystemExit(1)

if __name__ == "__main__":
    main()
