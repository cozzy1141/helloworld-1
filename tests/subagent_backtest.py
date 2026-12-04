#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v26 subagent 增强回测器（测真实产物，不重写副本）

从补丁后的产物 JS 加载真实的 window.__piSub（run/runMany/status/get/cancel/
令牌作用域/可注入执行器），在 Node vm 里用最小浏览器 mock 加载，然后注入轻量
fake executor 隔离测试"编排逻辑"：
  - I1 单任务结构化返回、I2 任务隔离、I3 并发上限、I4 id 唯一递增、
  - I5 cancel 中止、I6 runMany 真并发、I7 状态机、I8 深度竞态修复
    (并行入口都看到 __piSubDepth===0)、I9 结果/错误透传、I10 默认执行器绑定,
  - I11 onUpdate 进度上限、I12 零回归内核锚点。
独立 oracle：测试侧按规范复算 activeCount / 上限拒绝数，与产物实测比对。

用法：
  python3 tests/subagent_backtest.py --js tests/fixtures/legacy-index/index-bae96fb698.js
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
class AbortControllerMock {
  constructor(){ this.signal = { aborted:false, _l:[], addEventListener:function(t,f){ if(t==='abort') this._l.push(f); }, removeEventListener:function(){} }; }
  abort(){ if(this.signal.aborted) return; this.signal.aborted = true; (this.signal._l||[]).forEach(f=>{ try{f();}catch(e){} }); }
}
const documentMock = {
  getElementById: () => null,
  querySelector: () => null,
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
  AbortController:AbortControllerMock, DOMException:globalThis.DOMException,
  globalThis:null,
};
sandbox.globalThis = sandbox;
sandbox.self = sandbox;
vm.createContext(sandbox);

let loadErr = null;
try { vm.runInContext(src, sandbox, { timeout: 20000 }); }
catch (e) { loadErr = String(e && e.message || e); }

(async function main(){
const results = [];
function check(name, cond, detail){ results.push({ name, pass: !!cond, detail: detail || '' }); }
const M = windowMock.__piSub;

check('SETUP 产物暴露 window.__piSub', !!M, loadErr ? ('loadErr=' + loadErr) : 'ok');
if (!M) { console.log(JSON.stringify({ results, loadErr }, null, 2)); return; }

// I12: 零回归内核锚点（真实产物文本）
const srcText = src;
const coreOk = ['const __piSubBase = {','window.__piSubRuntime = {',
                'async function __piSubRun(args, host, toolCtx, signal, onUpdate)',
                'function Rs(t, e)','return __piSubAttach(__base, t, e);',
                'window.__piMulti = {','class Um','class qg',
                'return U.isBusy || ve ?'].every(k => srcText.indexOf(k) >= 0);
check('I12 零回归:v6/v23/前台内核锚点完整', coreOk, coreOk ? 'all anchors present' : 'missing anchor');

// I10: 默认执行器绑定 v6 __piSubRuntime.run（顶层 IIFE 求值时 __piSubRuntime 已定义）
const defExec = M.defaultExecutor;
const rtRun = windowMock.__piSubRuntime && windowMock.__piSubRuntime.run;
check('I10 默认执行器绑定 __piSubRuntime.run', !!defExec && defExec === rtRun,
      'def=' + !!defExec + ' bound=' + (defExec === rtRun));
check('I10b _setExecutor 可替换', typeof M._setExecutor === 'function', 'setter=' + (typeof M._setExecutor === 'function'));
check('I3 并发上限 MAX=4', M.max === 4, 'max=' + M.max);

// ── 注入可控 fake executor ──────────────────────────────────────
let execMode = 'resolve';   // resolve | reject | hang | controlled
let inFlight = 0, maxInFlight = 0;
let seenDepths = [];
const controlled = new Map(); // task -> {resolve, reject}

function fakeExec(args, host, toolCtx, signal, onUpdate){
  inFlight++; if (inFlight > maxInFlight) maxInFlight = inFlight;
  seenDepths.push(windowMock.__piSubDepth); // I8: 入口深度快照
  const task = String(args && args.task || '');
  if (execMode === 'depthcheck') {
    return new Promise(r => setTimeout(()=>{ inFlight--; r({ content:[{type:'text',text:'D:'+task}] }); }, 10));
  }
  if (execMode === 'updates') {
    for (let i=0;i<60;i++) onUpdate({ content:[{ type:'text', text:'u'+i }] });
    inFlight--;
    return Promise.resolve({ content:[{type:'text',text:'done'}] });
  }
  if (execMode === 'reject') { inFlight--; return Promise.reject(new Error('boom-' + task)); }
  if (execMode === 'hang') {
    return new Promise((res, rej) => { controlled.set(task, { resolve:(v)=>{inFlight--; res(v);}, reject:(e)=>{inFlight--; rej(e);} }); });
  }
  // default resolve
  return new Promise(r => setTimeout(()=>{ inFlight--; r({ content:[{type:'text',text:'R:'+task}] }); }, 5));
}
M._setExecutor(fakeExec);
check('SETUP 注入 fake executor', M.executor() === fakeExec, 'exec===fake:' + (M.executor() === fakeExec));

// I1: 单任务结构化返回
M.clear(); execMode = 'resolve';
let r1 = await M.run({ task:'任务一' });
check('I1 单任务 ok 且结构化返回', r1.ok === true && r1.id && r1.status === 'done' && r1.result && r1.elapsedMs >= 0,
      JSON.stringify({ok:r1.ok,id:r1.id,status:r1.status,hasResult:!!r1.result}));

// I2: 任务隔离（并发两任务，task/result 各自独立）
M.clear(); execMode = 'hang';
const pA = M.run({ task:'ALPHA' });
const pB = M.run({ task:'BETA' });
const idA = M.status().tasks.find(t=>t.task==='ALPHA').id;
const idB = M.status().tasks.find(t=>t.task==='BETA').id;
controlled.get('ALPHA').resolve({ content:[{type:'text',text:'RA'}] });
controlled.get('BETA').resolve({ content:[{type:'text',text:'RB'}] });
const [rA, rB] = await Promise.all([pA, pB]);
const gA = M.get(idA), gB = M.get(idB);
check('I2 并发任务 id 独立', !!idA && !!idB && idA !== idB, 'idA=' + idA + ' idB=' + idB);
check('I2 任务结果不串', gA && gB && JSON.stringify(gA.result).indexOf('RA')>=0 && JSON.stringify(gB.result).indexOf('RB')>=0,
      'gA=' + JSON.stringify(gA && gA.result) + ' gB=' + JSON.stringify(gB && gB.result));

// I3: 并发上限（填 4 个 hang 任务，第 5 个被拒）
M.clear(); execMode = 'hang'; inFlight = 0; maxInFlight = 0;
const fills = [];
for (let i=0;i<4;i++) fills.push(M.run({ task:'fill'+i }));
await new Promise(r=>setTimeout(r, 20));
const rOver = await M.run({ task:'overflow' });
check('I3 活跃达 MAX 后拒绝(limit)', rOver.ok === false && rOver.reason === 'limit', JSON.stringify(rOver));
check('I3 ORACLE 上限计数=4', M.status().activeCount === 4, 'activeCount=' + M.status().activeCount);
// 释放
for (let i=0;i<4;i++) controlled.get('fill'+i).resolve({ content:[{type:'text',text:'ok'}] });
await Promise.all(fills);

// I4: id 唯一递增
M.clear(); execMode = 'resolve';
const ids = [];
for (let i=0;i<5;i++){ const rr = await M.run({ task:'seq'+i }); ids.push(rr.id); }
const uniq = new Set(ids);
check('I4 id 唯一递增', uniq.size === 5 && ids[0]==='sub-1' && ids[4]==='sub-5', ids.join(','));

// I5: cancel 中止（hang 任务 cancel 后 signal.aborted，状态 aborted）
M.clear(); execMode = 'hang';
const pc = M.run({ task:'cancelme' });
await new Promise(r=>setTimeout(r, 10));
const cId = M.status().tasks[0].id;
const cancelled = M.cancel(cId);
controlled.get('cancelme').reject(Object.assign(new Error('aborted'), { name:'AbortError' }));
const rc = await pc;
const gc = M.get(cId);
check('I5 cancel 返回 true 且状态 aborted', cancelled === true && rc.status === 'aborted' && gc.aborted === true,
      'cancelled=' + cancelled + ' rc.status=' + rc.status + ' signal.aborted=' + gc.aborted);

// I6 + I8: runMany 真并发 + 深度竞态修复（所有入口 depth===0）
M.clear(); execMode = 'depthcheck'; inFlight = 0; maxInFlight = 0; seenDepths = [];
const many = await M.runMany([{task:'m1'},{task:'m2'},{task:'m3'}]);
check('I6 runMany 全部成功', many.length === 3 && many.every(x=>x.ok), JSON.stringify(many.map(x=>x.ok)));
check('I6 真并发(maxInFlight>=2)', maxInFlight >= 2, 'maxInFlight=' + maxInFlight);
check('I8 并行入口深度均为 0(竞态修复)', seenDepths.length === 3 && seenDepths.every(d=>d===0),
      'depths=' + JSON.stringify(seenDepths));

// I7 + I9: 状态机 + 错误透传
M.clear(); execMode = 'reject';
const re = await M.run({ task:'failing' });
const st = M.status();
check('I9 执行器抛错 → error 透传', re.ok === false && re.status === 'error' && /boom-failing/.test(re.error), JSON.stringify(re));
check('I7 status 反映 error 状态', st.tasks.length === 1 && st.tasks[0].status === 'error' && st.activeCount === 0,
      JSON.stringify(st));
check('I7 ORACLE 结束后 activeCount=0', st.activeCount === 0, 'activeCount=' + st.activeCount);

// I11: onUpdate 进度上限 50
M.clear(); execMode = 'updates';
const ru = await M.run({ task:'updates-task' });
const gu = M.get(ru.id);
const updLen = Array.isArray(gu.updates) ? gu.updates.length : gu.updates;
check('I11 onUpdate 写入且有上限(<=50)', updLen === 50 || (updLen > 0 && updLen <= 50),
      'updates=' + updLen);

// I9b: 空任务拒绝
M.clear();
const empty = await M.run({ task:'   ' });
check('I9b 空任务拒绝(empty_task)', empty.ok === false && empty.reason === 'empty_task', JSON.stringify(empty));

console.log(JSON.stringify({ results, loadErr }, null, 2));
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
    print("=== subagent v26 回测结果 ===")
    for r in results:
        print(("[PASS]" if r["pass"] else "[FAIL]"), r["name"], "-", r["detail"])
    print("\n结果: %d/%d PASS" % (passed, len(results)))
    if passed != len(results):
        raise SystemExit(1)

if __name__ == "__main__":
    main()
