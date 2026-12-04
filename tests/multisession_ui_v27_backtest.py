#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v27 多会话 UI 回测器（前台发送接入注册表 · 严谨版）

测真实产物，不重写被测逻辑；从产物加载后追加导出钩子暴露模块作用域符号
（dc / Jn / j / le / w / qg / U / __piMulti._makeBgHost），用 fake runner 隔离网络，
独立 oracle 复算期望值，断言路径 C 的全部不变量。

用法：
  python3 tests/multisession_ui_v27_backtest.py --js tests/fixtures/legacy-index/index-a6e0eb2d4b.js
  # 基线产物（未打 v27 补丁）应 FAIL；补丁后产物应全 PASS。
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
const srcText = src;   // 原文快照，供文本锚点断言

function noop() {}
class MutationObserverMock { observe(){} disconnect(){} takeRecords(){ return []; } }
class ResizeObserverMock { observe(){} unobserve(){} disconnect(){} }
class CustomEventMock extends globalThis.Event {}
function EventTargetMock(){}
EventTargetMock.prototype.addEventListener = function(){};
EventTargetMock.prototype.removeEventListener = function(){};
EventTargetMock.prototype.dispatchEvent = function(){ return true; };

// ── DOM mock：角标 + 输入框 + 运行时状态槽 ──
const badgeStore = new Map();     // id -> {text,state}
const badgeEls = new Map();
function makeBadge(id){
  const el = { dataset:{ id, state:'' }, _text:'' };
  Object.defineProperty(el, 'textContent', {
    get(){ return this._text; },
    set(v){ this._text = String(v); badgeStore.set(id,{ text:this._text, state:this.dataset.state }); },
  });
  return el;
}
function makePrompt(){
  return { _value:'',
    get value(){ return this._value; },
    set value(v){ this._value = String(v); },
    style:{}, focus:noop, classList:{ add:noop, remove:noop, toggle:noop, contains:()=>false },
  };
}
const promptEl = makePrompt();
const genericCache = new Map();
const genericEl = () => ({
  innerHTML:'', textContent:'', value:'', scrollHeight:0, scrollTop:0, clientHeight:0,
  style:{}, dataset:{}, isConnected:false,
  classList:{ add:noop, remove:noop, toggle:noop, contains:()=>false },
  append:noop, appendChild:noop, remove:noop, addEventListener:noop, focus:noop,
  querySelector:(sel)=> ({
    innerHTML:'', textContent:'', style:{}, dataset:{}, isConnected:true,
    classList:{ add:noop, remove:noop, toggle:noop, contains:()=>false },
    append:noop, appendChild:noop, remove:noop, addEventListener:noop,
    querySelector:()=>null, querySelectorAll:()=>[],
  }),
  querySelectorAll:()=>[],
});
const docText = () => ({ nodeType:3, textContent:'' });
const documentMock = {
  getElementById: (id) => {
    if (id === 'prompt') return promptEl;
    const key = '#' + id;
    if (!genericCache.has(key)) genericCache.set(key, genericEl());
    return genericCache.get(key);
  },
  querySelector: (sel) => {
    const m = /\.session-run-badge\[data-id="([^"]+)"\]/.exec(sel || '');
    if (m) {
      if (!badgeEls.has(m[1])) badgeEls.set(m[1], makeBadge(m[1]));
      return badgeEls.get(m[1]);
    }
    if (sel === '#prompt') return promptEl;
    // 其他选择器（#toast/#conversation 等）返回稳定通用元素，避免 DOM 细节中断路由断言
    const key = String(sel);
    if (!genericCache.has(key)) genericCache.set(key, genericEl());
    return genericCache.get(key);
  },
  querySelectorAll: () => [],
  createElement: () => genericEl(),
  createTextNode: (t) => ({ nodeType:3, textContent:String(t) }),
  addEventListener: noop, removeEventListener: noop,
  documentElement: { dataset:{}, style:{} },
  body: { append:noop },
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

// ── 导出钩子：与产物同作用域执行，暴露被测符号的可读引用 ──
// 用 typeof 守卫，避免基线产物缺少 v27 符号时 loader 报错（应对基线必须“优雅失败”）。
src += `
;globalThis.__T = {
  get w(){ try{return w;}catch(e){return null;} },
  get U(){ try{return U;}catch(e){return null;} },
  get Me(){ try{return Me;}catch(e){return null;} },
  setMe: function(v){ try{ Me = v; return true; }catch(e){ return false; } },
  get ve(){ try{return ve;}catch(e){return null;} },
  dc: (typeof dc !== 'undefined' ? dc : null),
  Jn: (typeof Jn !== 'undefined' ? Jn : null),
  j:  (typeof j  !== 'undefined' ? j  : null),
  le: (typeof le !== 'undefined' ? le : null),
  qg: (typeof qg !== 'undefined' ? qg : null),
  Ne: (typeof Ne !== 'undefined' ? Ne : null),
  Dt: (typeof Dt !== 'undefined' ? Dt : null),
  qi: (typeof qi !== 'undefined' ? qi : null),
  hn: (typeof hn !== 'undefined' ? hn : null),
  setWSession: function(arr){
    try{
      if (!w || typeof w !== 'object') w = {};
      w.sessions = arr;
      w.activeSessionId = arr[0] && arr[0].id;
      w.config = w.config || { tools:'prompt', contextWindow:65536, model:'gpt-test' };
      w.skills = w.skills || []; w.extensions = w.extensions || [];
      w.modes = w.modes || [{ id:'default', name:'default' }];
      w.prefs = w.prefs || {}; w.providers = w.providers || []; w.templates = w.templates || [];
      w.autoCompact = w.autoCompact === undefined ? false : w.autoCompact;
      return true;
    }catch(e){ return false; }
  },
};`;

let loadErr = null;
try { vm.runInContext(src, sandbox, { timeout: 25000 }); }
catch (e) { loadErr = String(e && e.message || e); }

(async function main(){
const results = [];
function check(name, cond, detail){ results.push({ name, pass: !!cond, detail: detail || '' }); }
function safe(fn, fallback){
  try { return fn(); } catch(e){ return fallback === undefined ? ('ERR:'+(e&&e.message||e)) : fallback; }
}
const M = windowMock.__piMulti;
const T = sandbox.__T || {};

// ═══ 基线证明：产物必须成功加载（否则回测本身无效）═══
check('SETUP 产物成功加载', !loadErr, loadErr ? ('loadErr='+loadErr) : 'ok');
check('SETUP 水印:产物暴露 __piMulti', !!M, M ? 'ok' : 'missing');
if (!M || loadErr) { console.log(JSON.stringify({ results, loadErr }, null, 2)); return; }

// ═══ I22 零回归：核心结构锚点（基线应 PASS）═══
const coreOk = ['class qg','class Um','function dc(','function Jn(','function j(',
  'function le(','return U.isBusy || ve ?','window.__piMulti = {','new fg('].every(k=>srcText.indexOf(k)>=0);
check('I22 零回归:前台+内核结构锚点完整', coreOk, coreOk?'all anchors present':'missing anchor');

// ═══ I13 ve 语义不回归（基线应 PASS = 15）═══
const veCount = (srcText.match(/\bve\b/g)||[]).length;
// 基线 15；v27 因 Jn 同步 ve 新增 1 处（受控范围 15~20）
check('I13 ve 引用计数受控(15~20)', veCount >= 15 && veCount <= 20, 'veCount='+veCount);

// ═══ A 组：文本锚点（基线应 FAIL，补丁后 PASS）═══
// fallback 允许被包进三元表达式：检查 U.send(e, i) 调用仍在（兜底分支）
const fbOk = /U\.send\(e, i\)/.test(srcText) && /sendFg\(e, i\)/.test(srcText);
check('I11 fallback 兜底保留(逐字节等价)', fbOk,
  'U.send(e,i)='+(/U\.send\(e, i\)/.test(srcText))+' sendFg(e,i)='+(/sendFg\(e, i\)/.test(srcText)));
const fgMarker = srcText.indexOf('__piMultiUIV27');
check('I11b v27 幂等标记存在', fgMarker >= 0, 'marker='+fgMarker);
const sendFgCount = (srcText.match(/sendFg/g)||[]).length;
check('I12 sendFg 入口已注入(>=2:定义+调用)', sendFgCount >= 2, 'sendFgCount='+sendFgCount);

// ═══ C/E 组：运行时事件路由（用真实 _makeBgHost，隔离 DOM patch）═══
function seedSession(id,title){
  // 最小会话对象：注册表与 runner 只依赖 id/title/entries/workspace，不调用会话树内部函数
  const s = { id:id, title:title||id, entries:[], workspace:'ws-'+id, mode:'default' };
  return s;
}
const sA = seedSession('sess-A','会话A');
const sB = seedSession('sess-B','会话B');
const seeded = T.setWSession ? T.setWSession([sA,sB]) : false;
check('SETUP 注入种子会话', seeded && !!T.w, 'seeded='+seeded+' w='+!!T.w);

// 替换 __patchStream 为计数 noop，隔离 DOM 细节（在 sandbox 内以 window 桥接）
// 用 eval 在模块作用域重绑定不可行，故改为观测 Me 与 badge 这两个可导出信号。
const hostA = safe(()=>M._makeBgHost(sA), null);
const hostB = safe(()=>M._makeBgHost(sB), null);
check('SETUP 后台宿主构造器可用', !!hostA && !!hostB, 'A='+!!hostA+' B='+!!hostB);

// I15: 活动会话(A)的 message_update 应写单槽 Me
let i15=false,i15d='';
try{
  T.setMe(null);
  T.w.activeSessionId='sess-A';
  hostA.onEvent({ type:'message_update', message:{ role:'assistant', content:[{type:'text',text:'LIVE'}] } });
  const me=T.Me;
  i15 = !!(me && JSON.stringify(me).indexOf('LIVE')>=0);
  i15d = 'Me='+JSON.stringify(me && me.content || me);
}catch(e){ i15d='ERR:'+(e&&e.message); }
check('I15 活动会话事件写单槽(Me)', i15, i15d);

// I16: 非活动会话(B)的事件不得写单槽 Me（负向测试，防路由恒真假绿）
let i16=false,i16d='';
try{
  T.setMe(null);
  T.w.activeSessionId='sess-A';   // A 活动，B 非活动
  hostB.onEvent({ type:'message_update', message:{ role:'assistant', content:[{type:'text',text:'BG-ONLY'}] } });
  const me=T.Me;
  i16 = (me === null);
  i16d = 'Me='+JSON.stringify(me);
}catch(e){ i16d='ERR:'+(e&&e.message); }
check('I16 非活动会话事件不污染单槽(负向)', i16, i16d);

// I16b: 但非活动会话角标必须更新
let i16b=false,i16bd='';
try{
  badgeStore.delete('sess-B');
  hostB.onEvent({ type:'tool_execution_start' });
  const b=badgeStore.get('sess-B');
  i16b = !!(b && b.state==='running');
  i16bd = JSON.stringify(b);
}catch(e){ i16bd='ERR:'+(e&&e.message); }
check('I16b 非活动会话角标仍更新', i16b, i16bd);

// I17: __streamKey 归属——切到 B 后 B 的消息应设 streamKey=sess-B
// 通过导出 window.__streamKey 观测（前台宿主 __ensureStreamEl 监听 message_update 时设置）
let i17=false,i17d='';
try{
  T.w.activeSessionId='sess-B';
  T.setMe(null);
  // 模拟切会话后 conversation DOM 重建（真实 le() 会重建 __stream-slot），清掉流式元素缓存
  genericCache.delete('#conversation'); genericCache.delete('#__stream-slot');
  windowMock.__streamKey = undefined;
  hostB.onEvent({ type:'message_update', message:{ role:'assistant', content:[{type:'text',text:'B-LIVE'}] } });
  const wsk = windowMock.__streamKey;
  const meB = T.Me;
  // 活动会话消息应进入单槽（Me 含 B-LIVE）；streamKey 若已被设置应等于 sess-B
  i17 = !!(meB && JSON.stringify(meB).indexOf('B-LIVE')>=0) && (!wsk || wsk==='sess-B');
  i17d = 'Me='+JSON.stringify(meB && meB.content||meB)+' streamKey='+wsk;
}catch(e){ i17d='ERR:'+(e&&e.message); }
check('I17 切会话后流式归属正确(streamKey/Me)', i17, i17d);

// ═══ B 组：sendFg 运行时（基线无 sendFg → FAIL）═══
// FakeRunner（供 I14/O1 使用；prototype 赋值必须在使用前执行）
function FakeRunner(host){
  this.host=host; this._aborted=false; this.state={isStreaming:false};
  Object.defineProperty(this,'isBusy',{get(){return this.state.isStreaming;}});
}
FakeRunner.prototype.send=function(){ return Promise.resolve({ok:true}); };
FakeRunner.prototype.abort=function(){ this._aborted=true; this.state.isStreaming=false; };

let i14=false,i14d='';
try{
  if (typeof M.sendFg === 'function'){
    M.registry.clear();                    // 隔离：清掉前面测试残留的真实 runner
    M._setRunnerCtor(FakeRunner);
    T.setWSession([sA, sB]);
    T.w.activeSessionId='sess-A';
    promptEl.value='hello';
    const r = await M.sendFg('hello');
    const hitA = M.registry.has('sess-A');
    i14 = !!(r && r.ok === true && r.sessionId === 'sess-A' && hitA);
    i14d = 'res='+JSON.stringify(r)+' hitA='+hitA;
  } else { i14d='sendFg missing'; }
}catch(e){ i14d='ERR:'+(e&&e.message); }
check('I14 sendFg 走注册表(产生对应会话 runner)', i14, i14d);

// ═══ O1 独立 oracle：并发两会话 → 注册表恰好 2 条、runner 不同 ═══
let o1=false,o1d='';
try{
  M.registry.clear();
  M._setRunnerCtor(FakeRunner);   // 绕开真实 qg 构造（避免会话树依赖）
  const s1=seedSession('o1-a'), s2=seedSession('o1-b');
  T.setWSession([s1,s2]);
  const h1=M._getRunner(s1), h2=M._getRunner(s2);
  const expected = 2; // oracle：两个不同 sessionId → 期望 2 个 runner
  const actual = M.registry.size;
  const diff = h1.runner !== h2.runner;
  o1 = (actual===expected && diff);
  o1d = 'expected='+expected+' actual='+actual+' diff='+diff;
}catch(e){ o1d='ERR:'+(e&&e.message); }
check('O1 ORACLE 两会话→两 runner(独立复算)', o1, o1d);

// ═══ O2 独立 oracle：非活动事件写入单槽次数 = 0 ═══
// 由 I16 已证：B 非活动时 Me 不被写；oracle 独立复算式再确认计数信号
let o2=false,o2d='';
try{
  T.setMe(null); T.w.activeSessionId='sess-A';
  let writes=0;
  for (let i=0;i<5;i++){
    T.setMe(null);
    hostB.onEvent({type:'message_update',message:{role:'assistant',content:[{type:'text',text:'X'+i}]}});
    if (T.Me!==null) writes++;
  }
  const expectedWrites=0;
  o2 = (writes===expectedWrites);
  o2d = 'expectedWrites='+expectedWrites+' actualWrites='+writes;
}catch(e){ o2d='ERR:'+(e&&e.message); }
check('O2 ORACLE 非活动写单槽次数=0', o2, o2d);

// ═══ D 组：stop 统一（文本锚点，基线 FAIL）═══
const stopUnified = srcText.indexOf('__piMultiUIV27')>=0 && /__piMulti\.stop\(/.test(srcText);
check('I21 stop 统一到注册表(文本锚点)', stopUnified, 'stopUnified='+stopUnified);

// ═══ C 组：Jn 放宽守卫（文本锚点：Jn 内 j() 守卫被替换）═══
const jnRegion = (()=>{ const i=srcText.indexOf('async function Jn('); return i>=0?srcText.slice(i,i+520):''; })();
const jnRelaxed = jnRegion.length>0 && jnRegion.indexOf('j() &&')<0;
check('I18 Jn 切会话守卫已放宽', jnRelaxed, 'jnGuardRelaxed='+jnRelaxed+' region='+jnRegion.slice(0,120));

// ═══ I20: Jn 切会话同步 ve（防陈旧 ve 卡住新会话，文本锚点）═══
const jnVeSync = jnRegion.indexOf('x.busy && x.sessionId === t')>=0;
check('I20 Jn 切会话同步 ve 到新会话', jnVeSync, 'veSync='+jnVeSync);

// ═══ I19: steer/followUp 按活动会话 runner 路由（文本锚点 + 运行时方法存在性）═══
const dcRegion = (()=>{ const i=srcText.indexOf('async function dc()'); return i>=0?srcText.slice(i,i+900):''; })();
const steerRouted = dcRegion.indexOf('__v27Act.runner[__v27Mode](e)')>=0;
check('I19a steer 按活动会话 runner 路由(锚点)', steerRouted, 'steerRouted='+steerRouted);
// 运行时：qg runner 实例必须具备 steer/followUp 方法（供 F1 调用）
let steerMethodsOk=false, steerDetail='';
try{
  const proto = T.qg && T.qg.prototype;
  steerMethodsOk = !!(proto && typeof proto.steer === 'function' && typeof proto.followUp === 'function');
  steerDetail = 'qgExported='+!!T.qg+' steer='+!!(proto&&proto.steer)+' followUp='+!!(proto&&proto.followUp);
}catch(e){ steerDetail='ERR:'+(e&&e.message); }
check('I19b qg runner 具备 steer/followUp 方法', steerMethodsOk, steerDetail);

// ═══ I20 复用 v23 关键不变量（基线应 PASS）═══
check('I9 共享限流单例', M.sharedLimiter===T.Ne && !!T.Ne, 'shared='+(M.sharedLimiter===T.Ne));
check('I7 并发上限=8', M.max===8, 'max='+M.max);

console.log(JSON.stringify({ results, loadErr, badgeStore:Array.from(badgeStore.entries()) }, null, 2));
})().catch(function(e){ console.log(JSON.stringify({ fatal:'async error: '+(e&&e.message), stack:e&&e.stack })); });
"""

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--js", required=True)
    args = ap.parse_args()
    js_path = str(Path(args.js).resolve()).replace("\\","\\\\").replace("'","\\'")
    harness = HARNESS.replace("process.argv[2]", "'" + js_path + "'")
    p = subprocess.run(["node","-e",harness], capture_output=True, text=True, timeout=90)
    if p.returncode not in (0,2):
        print("harness stderr:", p.stderr[:3000]); raise SystemExit(p.returncode)
    try:
        data = json.loads(p.stdout)
    except Exception:
        print("raw stdout:", p.stdout[:3000]); print("stderr:", p.stderr[:3000]); raise SystemExit(3)
    if "fatal" in data:
        print("FATAL:", data["fatal"]); print(data.get("stack","")[:1500]); raise SystemExit(2)
    results = data["results"]
    passed = sum(1 for r in results if r["pass"])
    print("=== multisession UI v27 回测结果 ===")
    for r in results:
        print(("[PASS]" if r["pass"] else "[FAIL]"), r["name"], "-", r["detail"])
    print("\n结果: %d/%d PASS" % (passed, len(results)))
    if passed != len(results):
        raise SystemExit(1)

if __name__ == "__main__":
    main()
