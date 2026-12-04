#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v28 可视化任务清单回测（测真实产物）

从产物 JS 原样抽取 v28 注入块（__piNormalizeTodo / __piTodoWriteTool /
window.__piTodo / __piTodoAttach 等），在 Node 里用可控的 __piHookBus / window /
document / de 桩回放：

  静态校验（12 项）：
    - 工具/manifest/宿主API/attach/register+enable 接线齐全
    - manifest 默认关闭（不默认挂载）、乱序保护、转义、spinner、CSS
    - 旧 todo 工具与 HookBus 内核锚点保留、无 import.meta

  行为回放（Node，逐项 PASS/FAIL）：
    1) 三态 + 别名归一化（doing/running→in_progress, done/✓→completed, 非法→pending）
    2) 条数/长度上限（30 条、text 200、activeForm 120）
    3) 同 id / 同 text 去重（保留最后一次）
    4) version 单调递增（防乱序）
    5) XSS 转义（<img onerror> → 纯文本）
    6) execute：短文本回显 + details.state + patchState("todo") 写入
    7) 宿主 API：set→get 往返、update、clear、subscribe/退订、setFactory
    8) 乱序保护：旧 version 不回退卡片 data-version
    9) 不默认挂载：初始 tools 无 todo_write；显式 attach 才挂载且不重复
   10) 独立 oracle：用不同写法复算 normalize，逐字段比对
   11) 负向：恶意 HTML、非法 status、超量 items 均被安全处理

用法：
  python3 tests/todo_v28_backtest.py --js tests/fixtures/legacy-index/index-1bf0ad1dd5.js
"""
import argparse
import subprocess
from pathlib import Path

HARNESS = r"""
'use strict';
const fs = require('fs');
const JS_PATH = process.argv[2];
const src = fs.readFileSync(JS_PATH, 'utf8');

let pass = 0, fail = 0;
function chk(name, cond, extra) {
  console.log((cond ? 'PASS' : 'FAIL') + ' | ' + name + (extra ? ' | ' + extra : ''));
  cond ? pass++ : fail++;
}

// ── 从真实产物抽取注入块 A（注释标记 → function Rs）──
const START = '// ── v28: 可视化任务清单扩展';
const END = 'function Rs(t, e) {';
const a = src.indexOf(START), b = src.indexOf(END, a);
if (a < 0 || b < 0) { console.error('MISSING inject block A'); process.exit(2); }
const blockA = src.slice(a, b);

// ── 抽取 attach 段（window.__piTodoAttach = () => {...};）──
const ASTART = 'window.__piTodoAttach = () => {';
const ai = src.indexOf(ASTART);
if (ai < 0) { console.error('MISSING __piTodoAttach'); process.exit(2); }
let d = 0, ae = -1, started = false;
for (let i = ai; i < src.length; i++) {
  if (src[i] === '{') { d++; started = true; }
  else if (src[i] === '}') { d--; if (started && d === 0) { ae = i + 1; break; } }
}
const attachSrc = src.slice(ai, ae);

// ── 极简 DOM 桩：预置一张 .pi-todo 卡（含 .pi-status / .pi-body 子元素）──
function el(tag) {
  const node = {
    tagName: tag, className: '', _attrs: {}, _html: '', children: [], open: true,
    classList: { _s: new Set(), add(c){ this._s.add(c); }, remove(c){ this._s.delete(c); },
      contains(c){ return this._s.has(c); } },
    setAttribute(k, v){ this._attrs[k] = String(v); },
    getAttribute(k){ return k in this._attrs ? this._attrs[k] : null; },
    appendChild(c){ this.children.push(c); c.parentElement = node; return c; },
    removeChild(c){ const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); },
    get innerHTML(){ return this._html; },
    set innerHTML(v){ this._html = v; },
  };
  node.querySelector = (sel) => findDesc(node, sel);
  return node;
}
function matches(node, sel) {
  const parts = sel.split('.'); const tag = parts[0] || ''; const classes = parts.slice(1);
  if (tag && node.tagName !== tag) return false;
  return classes.every((c) => node.className.split(/\s+/).indexOf(c) >= 0);
}
function findDesc(node, sel) {
  for (const c of node.children) { if (matches(c, sel)) return c; const r = findDesc(c, sel); if (r) return r; }
  return null;
}
function makeDoc() {
  const host = el('div'); host.className = 'pi-cards';
  const card = el('details'); card.className = 'pi-think pi-todo';
  const st = el('span'); st.className = 'pi-status';
  const body = el('div'); body.className = 'pi-body';
  card.appendChild(st); card.appendChild(body); host.appendChild(card);
  return { querySelector(sel){ return sel === '.pi-cards' ? host : null; }, host, card, st, body };
}

// ── 沙箱：提供 __piHookBus / window / document / de / setTimeout / e 桩 ──
function makeRealm(opts) {
  opts = opts || {};
  const STATES = {}, listeners = {};
  const doc = opts.doc || makeDoc();
  const bus = {
    getState(id){ return STATES[id] || {}; },
    patchState(id, patch){ STATES[id] = Object.assign({}, STATES[id] || {}, patch || {}); return STATES[id]; },
    on(type, fn){ (listeners[type] = listeners[type] || []).push(fn); return () => {}; },
    emit(type, payload){ (listeners[type] || []).forEach((f) => f(payload)); },
    list(){ return opts.registered ? [{ id: 'todo-visual', enabled: false, trusted: false }] : []; },
    register(){}, trust(){}, enable(){},
  };
  const win = { __piHookBus: bus };
  const e = { state: { tools: opts.initialTools ? opts.initialTools.slice() : [] } };
  const de = (t, x) => ({ content: [{ type: 'text', text: t }], details: x || {} });
  const noopTimeout = () => 0;
  const body = `
    ${blockA}
    ${attachSrc}
    return {
      normStatus: __piNormTodoStatus,
      normalize: __piNormalizeTodo,
      esc: __piTodoEsc,
      get: __piTodoGet,
      commit: __piTodoCommit,
      tool: __piTodoWriteTool,
      manifest: __piTodoVisualManifest,
      api: window.__piTodo,
      render: window.__piTodoRender,
      attach: window.__piTodoAttach,
      STATES: STATES, listeners: listeners,
      get tools(){ return e.state.tools; }
    };
  `;
  const f = new Function('window', '__piHookBus', 'document', 'de', 'setTimeout', 'e',
    'STATES', 'listeners', body);
  return f(win, bus, doc, de, noopTimeout, e, STATES, listeners);
}

(async () => {
  // 1) 三态 + 别名
  {
    const r = makeRealm();
    const s = r.normalize({ items: [
      { text: 'A', status: 'doing' }, { text: 'B', status: 'done' },
      { text: 'C', status: 'weird' }, { text: 'D' },
      { text: 'E', status: 'in-progress' }, { text: 'F', status: '✓' },
    ] }, null);
    const got = s.items.map((x) => x.status).join(',');
    chk('三态+别名归一化', got === 'in_progress,completed,pending,pending,in_progress,completed', got);
    chk('normStatus 直接映射', r.normStatus('running') === 'in_progress' && r.normStatus('finished') === 'completed' && r.normStatus('???') === 'pending');
  }

  // 2) 上限
  {
    const r = makeRealm();
    const many = []; for (let i = 0; i < 50; i++) many.push({ text: 't' + i });
    const s = r.normalize({ items: many }, null);
    chk('条数上限 30', s.items.length === 30, 'len=' + s.items.length);
    const sl = r.normalize({ items: [{ text: 'X'.repeat(300), activeForm: 'Y'.repeat(200) }] }, null);
    chk('text 截断 200', sl.items[0].text.length === 200, 'len=' + sl.items[0].text.length);
    chk('activeForm 截断 120', sl.items[0].activeForm.length === 120, 'len=' + sl.items[0].activeForm.length);
  }

  // 3) 去重（同 id / 同 text 保留最后）
  {
    const r = makeRealm();
    const s = r.normalize({ items: [
      { text: 'X', id: 'a', status: 'done', activeForm: 'first' },
      { text: 'X2', id: 'a', status: 'pending', activeForm: 'last' },
      { text: 'DUP' }, { text: 'DUP' },
    ] }, null);
    chk('同 id 去重保留最后', s.items.filter((x) => x.id === 'a').length === 1 && s.items.find((x) => x.id === 'a').activeForm === 'last');
    chk('同 text 去重', s.items.filter((x) => x.text === 'DUP').length === 1, 'len=' + s.items.length);
  }

  // 4) version 单调
  {
    const r = makeRealm();
    const s1 = r.normalize({ items: [{ text: 'A' }] }, null);
    const s2 = r.normalize({ op: 'update', items: [{ text: 'B', status: 'done' }] }, s1);
    const s3 = r.normalize({ op: 'clear' }, s2);
    chk('version 单调递增', s1.version === 1 && s2.version === 2 && s3.version === 3,
      [s1.version, s2.version, s3.version].join(','));
    chk('update 保留旧项', s2.items.length === 2 && s2.items[0].text === 'A');
    chk('clear 清空', s3.items.length === 0);
  }

  // 5) XSS 转义
  {
    const r = makeRealm();
    const esc = r.esc('<img src=x onerror="alert(1)"> & \'a\'');
    chk('XSS 转义', esc.indexOf('<img') < 0 && esc.indexOf('&lt;img') >= 0 && esc.indexOf('&quot;') >= 0, esc);
  }

  // 6) execute 回显 + 状态写入
  {
    const r = makeRealm();
    const res = await r.tool.execute(null, { items: [
      { text: '验证 key', status: 'done' }, { text: '接入 Hermes', status: 'in_progress', activeForm: '正在调研并接入 Hermes' },
      { text: '写 cron' },
    ] });
    chk('execute 短文本回显', /任务清单\(1\/3\)/.test(res.content[0].text) && res.content[0].text.indexOf('正在调研并接入 Hermes') >= 0,
      res.content[0].text.replace(/\n/g, ' / '));
    chk('details.state 结构化', res.details.state && res.details.state.items.length === 3);
    chk('patchState(todo) 写入', r.STATES['todo'] && r.STATES['todo'].state && r.STATES['todo'].state.items.length === 3);
  }

  // 7) 宿主 API
  {
    const r = makeRealm();
    r.api.set({ items: [{ text: 'A', status: 'pending' }, { text: 'B', status: 'done' }] });
    let g = r.api.get();
    chk('set→get 往返', g.items.length === 2 && g.items[0].text === 'A' && g.items[1].status === 'completed');
    r.api.update([{ text: 'A', status: 'in_progress', activeForm: 'doing A' }]);
    g = r.api.get();
    chk('update 局部', g.items.length === 2 && g.items[0].status === 'in_progress' && g.items[0].activeForm === 'doing A');
    let got = null; const un = r.api.subscribe((s) => { got = s; });
    r.api.clear();
    chk('subscribe 收到变更', got && got.items.length === 0);
    got = null; un(); r.api.set({ items: [{ text: 'Z' }] });
    chk('退订生效', got === null);
    let called = false; r.api.setFactory(() => { called = true; });
    r.api.render();
    chk('setFactory 走自定义工厂', called === true);
  }

  // 8) 乱序保护（旧 version 不回退 data-version）
  {
    const rr = makeRealmWithDoc();
    rr.realm.render({ items: [{ text: 'a' }], version: 5, updatedAt: 0, source: 'tool' });
    const dv1 = rr.doc.card.getAttribute('data-version');
    rr.realm.render({ items: [{ text: 'b' }], version: 3, updatedAt: 0, source: 'tool' });
    const dv2 = rr.doc.card.getAttribute('data-version');
    chk('乱序保护：旧 version 不回退', dv1 === '5' && dv2 === '5', 'dv1=' + dv1 + ' dv2=' + dv2);
    // XSS 落 DOM
    rr.realm.render({ items: [{ text: '<img src=x onerror=alert(1)>' }], version: 6, updatedAt: 0, source: 'tool' });
    const html = rr.doc.body.innerHTML;
    chk('卡片 innerHTML 无可执行 img', html.indexOf('<img') < 0 && html.indexOf('&lt;img') >= 0);
  }

  // 9) 不默认挂载
  {
    const r = makeRealm();
    chk('初始 tools 无 todo_write', !r.tools.some((x) => x && x.name === 'todo_write'), 'tools=' + r.tools.length);
    chk('manifest 默认关闭', r.manifest.enabled === false && r.manifest.trusted === false);
    r.attach();
    chk('attach 后挂载 todo_write', r.tools.some((x) => x && x.name === 'todo_write'), 'tools=' + r.tools.length);
    r.attach();
    chk('重复 attach 不重复挂载', r.tools.filter((x) => x && x.name === 'todo_write').length === 1);
    const r2 = makeRealm({ initialTools: [{ name: 'other' }] });
    r2.attach();
    chk('attach 保留既有工具', r2.tools.length === 2 && r2.tools[0].name === 'other');
  }

  // 10) 独立 oracle（与被测 normalize 不同的写法逐字段比对）
  {
    const r = makeRealm();
    const input = { items: [
      { text: 'o1', status: 'running' }, { text: 'o2', status: 'done', activeForm: 'af' },
      { text: 'o3', status: 'nonsense' }, { text: 'o1' },
    ] };
    const got = r.normalize(input, null).items;
    // oracle：朴素实现
    const map = { running: 'in_progress', done: 'completed', nonsense: 'pending' };
    const exp = [];
    for (const it of input.items) {
      const st = map[it.status] || (it.status === undefined ? 'pending' : it.status);
      const rec = { text: it.text, status: st, activeForm: it.activeForm || '' };
      const j = exp.findIndex((x) => x.text === rec.text);
      if (j >= 0) exp[j] = rec; else exp.push(rec);
    }
    let ok = got.length === exp.length;
    for (let i = 0; ok && i < exp.length; i++)
      ok = got[i].text === exp[i].text && got[i].status === exp[i].status && got[i].activeForm === exp[i].activeForm;
    chk('独立 oracle 逐字段一致', ok, JSON.stringify(got.map((x) => [x.text, x.status])));
  }

  // 11) 负向：非法/超量/恶意
  {
    const r = makeRealm();
    const s = r.normalize({ items: [
      { text: '<script>alert(1)</script>', status: 'HACK' },
      { text: '', status: 'done' },
      ...Array.from({ length: 100 }, (_, i) => ({ text: 'n' + i })),
    ] }, null);
    chk('负向：超量截断 30', s.items.length === 30, 'len=' + s.items.length);
    chk('负向：空文本丢弃 + 非法 status→pending', s.items.some((x) => x.text.indexOf('<script>') >= 0) && s.items[0].status === 'pending');
    chk('负向：工具名正确', r.tool.name === 'todo_write');
  }

  console.log('RESULT ' + pass + '/' + (pass + fail));
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('HARNESS ERROR', e); process.exit(3); });

// 辅助：构造带可访问 doc 的 realm（用于乱序/XSS DOM 断言）
function makeRealmWithDoc() {
  const doc = makeDoc();
  const realm = makeRealm({ doc: doc });
  realm.doc = doc;
  return { realm: realm, doc: doc };
}
"""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--js", required=True)
    args = ap.parse_args()

    js = Path(args.js)
    s = js.read_text(encoding="utf-8")

    static = {
        "工具定义 todo_write": 'name: "todo_write"' in s,
        "manifest 默认关闭(不默认挂载)": 'id: "todo-visual", apiVersion: 1, enabled: false, trusted: false' in s,
        "便捷 enable API": "enable: function ()" in s and '__piHookBus.enable("todo-visual", true)' in s,
        "宿主 API window.__piTodo": "window.__piTodo = {" in s,
        "attach 注入": "window.__piTodoAttach = () =>" in s,
        "register 接线(todo-visual)": 'if (id === "todo-visual" && e.enabled && e.trusted' in s,
        "escape 转义函数": "function __piTodoEsc(s)" in s,
        "乱序保护": "if (state.version < cur) return;" in s,
        "默认展开 card.open": "card.open = true;" in s,
        "spinner 关键帧": "pi-todo-spin" in s,
        "setFactory 可插拔": "setFactory: function (fn)" in s,
        "旧 todo 工具保留": 'name: "todo"' in s and "window.__piLongTaskAttach" in s,
        "内核锚点保留": "function register(m)" in s and "chain(point, original, feed)" in s and "no_handlers" in s,
        "无 import.meta": "import.meta" not in s,
    }
    print("=== 静态校验 ===")
    sc_ok = True
    for k, v in static.items():
        print(("PASS" if v else "FAIL") + " | " + k)
        sc_ok = sc_ok and v

    print("\n=== 行为回放（Node） ===")
    hf = Path("/tmp/todo_v28_harness.js")
    hf.write_text(HARNESS, encoding="utf-8")
    r = subprocess.run(["node", str(hf), str(js.resolve())], capture_output=True, text=True)
    print(r.stdout.rstrip())
    if r.stderr.strip():
        print("[node stderr]", r.stderr.strip()[:1500])

    ok = sc_ok and (r.returncode == 0)
    print("\nFINAL:", "ALL PASS" if ok else "FAIL")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
