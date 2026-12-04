#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v37 edit 工具容错/批量 真实端点端到端（真模型 + 真产物 + 真工具 + 真 IndexedDB）

目的：验证 edit 工具在**模型自然的编辑方式**下是否可用，而不是只验证精确匹配路径。
  E1 行号污染：read 输出带行号，模型若照抄一行喂给 old_text，旧实现必然失败
  E2 重复行：同一行出现两次时，旧实现只能要求「更长的上下文」重新来一遍
  E3 多改动：同一文件三处修改，旧实现只能一次一处（3 次工具调用 = 3 轮上游请求）

断言只看最终文件内容 + 工具调用次数，不看模型措辞。

用法：
  export MOX_API_KEY=...
  python3 tests/live_edit_e2e.py --js tests/fixtures/legacy-index/index-<hash>.js \
      --base-url https://jpn.cdn.moxuna.com/v1 --model deepseek-flash \
      --out reports/edit-v37-live [--only E1,E2]
"""
import argparse
import json
import os
import subprocess
import sys
from pathlib import Path

HARNESS = r"""

'use strict';
const fs = require('fs');
const vm = require('vm');
const JS_PATH = process.argv[1];
const CFG = JSON.parse(process.argv[2]);
const CASE = JSON.parse(process.argv[3]);
let src = fs.readFileSync(JS_PATH, 'utf8');
function noop() {}

const stores = new Map();
function makeIDB() {
  const db = {
    objectStoreNames: { contains: (n) => stores.has(n) },
    createObjectStore(name, opts) {
      if (!stores.has(name)) stores.set(name, { keyPath: opts && opts.keyPath, indexes: new Map(), rows: new Map() });
      const st = stores.get(name);
      return { createIndex: (i, kp) => { st.indexes.set(i, kp); } };
    },
    transaction(name) {
      const st = stores.get(name);
      if (!st) throw new Error('missing store ' + name);
      const tx = { oncomplete: null, onerror: null, _ops: 0, objectStore: () => store };
      const schedule = (fn) => {
        tx._ops++;
        setTimeout(() => {
          try { fn(); } catch (e) { if (tx.onerror) tx.onerror(e); }
          if (--tx._ops === 0) setTimeout(() => { if (tx.oncomplete) tx.oncomplete(); }, 0);
        }, 0);
      };
      const req = (fn) => {
        const r = { onsuccess: null, onerror: null, result: undefined };
        schedule(() => { try { r.result = fn(); if (r.onsuccess) r.onsuccess(); } catch (e) { if (r.onerror) r.onerror(e); } });
        return r;
      };
      const keyOf = (o) => Array.isArray(st.keyPath) ? JSON.stringify(st.keyPath.map((k) => o[k])) : String(o[st.keyPath]);
      const nk = (k) => Array.isArray(k) ? JSON.stringify(k) : String(k);
      const store = {
        get: (k) => req(() => st.rows.get(nk(k)) || undefined),
        put: (o) => req(() => { st.rows.set(keyOf(o), JSON.parse(JSON.stringify(o))); return keyOf(o); }),
        delete: (k) => req(() => { st.rows.delete(nk(k)); }),
        getAll: () => req(() => Array.from(st.rows.values())),
        count: () => req(() => st.rows.size),
        index: (i) => ({ getAll: (v) => req(() => Array.from(st.rows.values()).filter((o) => String(o[st.indexes.get(i)]) === String(v))) }),
      };
      return tx;
    },
    close() {},
  };
  return {
    open() {
      const r = { onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null, result: db };
      setTimeout(() => { try { if (r.onupgradeneeded) r.onupgradeneeded(); if (r.onsuccess) r.onsuccess(); } catch (e) { if (r.onerror) r.onerror(); } }, 0);
      return r;
    },
  };
}

const storageMock = { getItem: () => null, setItem: noop, removeItem: noop, clear: noop, key: () => null, length: 0 };
function makeEl(tag) {
  return {
    tagName: String(tag || 'div').toUpperCase(), innerHTML: '', textContent: '', value: '',
    style: {}, dataset: {}, children: [], lastElementChild: null,
    classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
    appendChild(c) { this.children.push(c); this.lastElementChild = c; return c; },
    insertBefore(c) { this.children.push(c); return c; },
    removeChild: noop, append: noop, remove: noop, replaceChildren: noop, focus: noop, click: noop, blur: noop,
    addEventListener: noop, removeEventListener: noop, setAttribute: noop, removeAttribute: noop,
    getAttribute: () => null, hasAttribute: () => false, querySelector: () => null, querySelectorAll: () => [],
    cloneNode() { return makeEl(tag); }, closest: () => null, contains: () => false,
    getBoundingClientRect: () => ({ top: 0, left: 0, width: 0, height: 0, bottom: 0, right: 0 }),
  };
}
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
  indexedDB: makeIDB(), __piTiktoken: null,
  __piStreamIdleMs: Number(process.env.V36_IDLE_MS || 0) || undefined,
  MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } },
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
};
class ET {}
ET.prototype.addEventListener = function () {};
ET.prototype.removeEventListener = function () {};
ET.prototype.dispatchEvent = function () { return true; };
windowMock.document = documentMock;
const sandbox = {
  console, JSON, Math, Date, Object, Array, String, Number, Boolean, Set, Map, WeakMap, WeakSet,
  Promise, RegExp, Error, TypeError, RangeError, Symbol,
  Uint8Array, Uint16Array, Int32Array, ArrayBuffer, DataView, TextEncoder, TextDecoder,
  structuredClone, parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent,
  URL, URLSearchParams, AbortController, AbortSignal, btoa, atob,
  setTimeout, clearTimeout, setInterval: () => 0, clearInterval: noop,
  requestAnimationFrame: () => 0, cancelAnimationFrame: noop,
  fetch: async (input, init) => {
    const dbg = !!process.env.V36_DEBUG;
    const t0 = Date.now();
    const target = String(input);
    // 产物把模型请求统一发到同源 /api/proxy（Worker 代取）。测试里用等价 shim
    // 转发到真实端点，保持「浏览器 → 同源代理 → 上游」的真实调用形态。
    if (target === '/api/proxy' || target.endsWith('/api/proxy')) {
      const payload = JSON.parse(String((init || {}).body || '{}'));
      const o = {
        method: 'POST',
        headers: payload.headers || {},
        body: typeof payload.body === 'string' ? payload.body : JSON.stringify(payload.body || {}),
        signal: (init || {}).signal,
      };
      if (payload.stream) o.headers = Object.assign({}, o.headers, { Accept: 'text/event-stream' });
      if (dbg) process.stderr.write('FETCH proxy-> ' + payload.url + ' stream=' + !!payload.stream + '\n');
      try {
        const r = await fetch(payload.url, o);
        if (dbg) process.stderr.write('FETCH head ' + r.status + ' ' + (Date.now() - t0) + 'ms ct=' + r.headers.get('content-type') + '\n');
        if (dbg && r.status >= 400) {
          const clone = r.clone();
          const txt = await clone.text();
          process.stderr.write('FETCH body ' + txt.slice(0, 600) + '\nREQ ' + o.body.slice(0, 700) + '\n');
        }
        return r;
      } catch (e) {
        if (dbg) process.stderr.write('FETCH err ' + (Date.now() - t0) + 'ms ' + (e && e.name) + ':' + (e && e.message) + '\n');
        throw e;
      }
    }
    if (dbg) process.stderr.write('FETCH direct ' + target.slice(0, 100) + '\n');
    return fetch(input, init);
  },
  window: windowMock, document: documentMock, navigator: windowMock.navigator,
  location: windowMock.location, localStorage: storageMock, sessionStorage: storageMock,
  indexedDB: windowMock.indexedDB, crypto: windowMock.crypto, performance: windowMock.performance,
  matchMedia: windowMock.matchMedia, MutationObserver: windowMock.MutationObserver,
  ResizeObserver: windowMock.ResizeObserver, Event: class { constructor(t) { this.type = t; } },
  CustomEvent: class extends Event {}, EventTarget: ET,
  Node: class {}, Element: class {}, HTMLElement: class {},
  addEventListener: noop, removeEventListener: noop,
};
sandbox.self = sandbox;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
src += `
;globalThis.__T = {
  ig: typeof ig !== 'undefined' ? ig : null,
  Um: typeof Um !== 'undefined' ? Um : null,
  Hi: typeof Hi !== 'undefined' ? Hi : null,
  Eg: typeof Eg !== 'undefined' ? Eg : null,
  __piEditV37: typeof __piEditV37 !== 'undefined' ? __piEditV37 : null,
};`;
vm.runInContext(src, sandbox, { timeout: 30000 });
const T = sandbox.__T;


const toolCtx = { workspace: '/workspace', sessionId: 'v37-live', onPreview: noop, onFileChange: noop, getExtensions: () => [], skills: [] };
const calls = [];
const tools = T.ig(() => toolCtx).map((t) => {
  const orig = t.execute;
  return Object.assign({}, t, {
    execute: async (id, args) => {
      const rec = { name: t.name, args: args || {} };
      calls.push(rec);
      const r = await orig(id, args || {});
      rec.isError = !!r.isError;
      rec.text = (r.content || []).map((c) => c.text || '').join('').slice(0, 1200);
      return r;
    },
  });
});

const cfg = Object.assign({}, CFG);
const model = T.Hi(cfg);
const agent = new T.Um({
  initialState: { messages: [], tools, model, thinkingLevel: 'off' },
  streamFn: T.Eg(() => cfg),
  convertToLlm: (n) => n.filter((m) => ['system', 'user', 'assistant', 'toolResult'].indexOf(m.role) >= 0),
});

function textOf(m) {
  const c = m && m.content;
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  return c.map((x) => (x && x.type === 'text' ? String(x.text || '') : '')).join('');
}
async function readRaw(path) {
  const r = await tools.find((t) => t.name === 'read').execute('rb', { path, offset: 1, limit: 2000 });
  const txt = (r.content || []).map((c) => c.text || '').join('');
  return txt.split('\n').map((l) => l.replace(/^\s*\d+ \| /, '')).join('\n');
}

(async () => {
  const out = { case: CASE.id, calls: calls, ok: false, detail: '' };
  try {
    const seed = tools.find((t) => t.name === 'write');
    for (const f of CASE.seed || []) await seed.execute('seed', { path: f.path, content: f.content });
    calls.length = 0;
    const t0 = Date.now();
    await agent.prompt([{ role: 'user', content: [{ type: 'text', text: CASE.prompt }], timestamp: Date.now() }]);
    out.ms = Date.now() - t0;
    out.turns = agent.state.messages.filter((m) => m.role === 'assistant').length;
    const last = agent.state.messages.filter((m) => m.role === 'assistant').pop();
    out.answer = textOf(last).slice(-1200);
    out.final = {};
    for (const f of CASE.seed || []) out.final[f.path] = (await readRaw(f.path)).slice(0, 4000);
    out.assert = {};
    for (const f of CASE.seed || []) {
      for (const [k, needle] of Object.entries(f.expectContains || {})) {
        out.assert[f.path + ':' + k] = out.final[f.path].indexOf(needle) >= 0;
      }
      for (const [k, needle] of Object.entries(f.expectNotContains || {})) {
        out.assert[f.path + ':!' + k] = out.final[f.path].indexOf(needle) < 0;
      }
      for (const [k, spec] of Object.entries(f.expectCount || {})) {
        const n = out.final[f.path].split(spec[0]).length - 1;
        out.assert[f.path + ':#' + k] = n === spec[1];
      }
    }
    out.assertCalls = (CASE.expectCalls || []).map((c) => {
      const hit = calls.filter((x) => x.name === c.name);
      const okArgs = !c.argsAny || hit.some((x) => c.argsAny.every((k) => x.args[k] !== undefined && x.args[k] !== null));
      return { name: c.name, hit: hit.length, okArgs: okArgs, max: c.max, min: c.min };
    });
    const callOk = out.assertCalls.every((c) => c.hit > 0 && c.okArgs && (c.max === undefined || c.hit <= c.max) && (c.min === undefined || c.hit >= c.min));
    out.editCalls = calls.filter((c) => c.name === 'edit').length;
    out.editErrors = calls.filter((c) => c.name === 'edit' && c.isError).length;
    out.ok = Object.values(out.assert).every(Boolean) && callOk;
  } catch (e) {
    out.error = String((e && e.stack) || e);
  }
  console.log(JSON.stringify(out));
})();
"""

APP = """// order service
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
  console.log('cancelled', id);
  return true;
}

async function auditOrder(id) {
  await flushQueued();
  console.log('audited', id);
  return true;
}
"""

CASES = [
    {
        "id": "E1",
        "prompt": "先用 read 读取 /workspace/app.js，然后把常量 MAX_RETRY 的值从 3 改成 5。old_text 直接用 read 输出里包含 MAX_RETRY 的那一行。改完只回一句 done。",
        "seed": [
            {
                "path": "/workspace/app.js",
                "content": APP,
                "expectContains": {"retry5": "const MAX_RETRY = 5;"},
                "expectNotContains": {"retry3": "const MAX_RETRY = 3;"},
            }
        ],
        "expectCalls": [{"name": "edit", "min": 1}],
    },
    {
        "id": "E2",
        "prompt": "读取 /workspace/app.js，把 auditOrder 函数里那一行 flushQueued() 调用改成 forceFlushQueued()。注意 cancelOrder 里也有一模一样的调用，不要动它。改完只回一句 done。",
        "seed": [
            {
                "path": "/workspace/app.js",
                "content": APP,
                "expectContains": {"force": "forceFlushQueued()"},
                "expectCount": {"flushOnce": ["await flushQueued();", 1], "audit": ["async function auditOrder", 1]},
            }
        ],
        "expectCalls": [{"name": "edit", "min": 1}],
    },
    {
        "id": "E3",
        "prompt": "读取 /workspace/app.js，然后一次完成三处修改：1) MAX_RETRY 改为 5；2) TIMEOUT_MS 改为 12000；3) 'bad status' 改为 'http error'。尽量用最少的工具调用，改完只回一句 done。",
        "seed": [
            {
                "path": "/workspace/app.js",
                "content": APP,
                "expectContains": {
                    "retry5": "const MAX_RETRY = 5;",
                    "timeout": "const TIMEOUT_MS = 12000;",
                    "http": "new Error('http error ' + res.status)",
                },
            }
        ],
        "expectCalls": [{"name": "edit", "min": 1, "max": 1}],
    },
]


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--js", required=True)
    ap.add_argument("--base-url", default=os.environ.get("MOX_BASE_URL", "https://jpn.cdn.moxuna.com/v1"))
    ap.add_argument("--model", default=os.environ.get("MOX_MODEL", "deepseek-flash"))
    ap.add_argument("--out", default=None)
    ap.add_argument("--maxTokens", type=int, default=3000)
    ap.add_argument("--only", default=None, help="只跑指定 case id（逗号分隔）")
    args = ap.parse_args()

    key = os.environ.get("MOX_API_KEY", "").strip()
    if not key:
        print("缺少 MOX_API_KEY 环境变量（真实端点测试必须显式提供）", file=sys.stderr)
        return 2
    js = str(Path(args.js).resolve())
    cfg = {
        "format": "openai",
        "baseUrl": args.base_url,
        "apiKey": key,
        "model": args.model,
        "tools": "prompt",
        "toolPreference": "auto",
        "streamMode": "off",
        "contextWindow": 65536,
        "maxTokens": args.maxTokens,
        "temperature": 0,
    }
    only = set(x.strip() for x in args.only.split(",")) if args.only else None
    rows = []
    for case in CASES:
        if only and case["id"] not in only:
            continue
        p = subprocess.run(
            ["node", "-e", HARNESS, js, json.dumps(cfg), json.dumps(case, ensure_ascii=False)],
            capture_output=True, text=True, timeout=420,
        )
        data = None
        if p.stdout.strip():
            try:
                data = json.loads(p.stdout.strip().splitlines()[-1])
            except Exception:
                data = None
        if os.environ.get("V37_DEBUG") and p.stderr.strip():
            print("--- node stderr (tail) ---")
            print(p.stderr[-2000:])
        if data is None:
            data = {"case": case["id"], "ok": False, "error": (p.stderr or p.stdout)[-800:]}
        data["prompt"] = case["prompt"]
        rows.append(data)
        edits = [(c["args"].get("path"), c["isError"]) for c in data.get("calls", []) if c["name"] == "edit"]
        print(f"[{'PASS' if data.get('ok') else 'FAIL'}] {case['id']} turns={data.get('turns')} "
              f"ms={data.get('ms')} editCalls={data.get('editCalls')} editErrors={data.get('editErrors')} {edits}")
        if not data.get("ok"):
            print("   assert:", json.dumps(data.get("assert"), ensure_ascii=False))
            errs = [c["text"][:200] for c in data.get("calls", []) if c["name"] == "edit" and c["isError"]]
            if errs:
                print("   edit errors:", json.dumps(errs, ensure_ascii=False)[:800])
            print("   detail:", json.dumps({k: data.get(k) for k in ("answer", "error")}, ensure_ascii=False)[:800])

    passed = sum(1 for r in rows if r.get("ok"))
    print(f"\nlive edit: {passed}/{len(rows)} PASS")
    if args.out:
        out = Path(args.out)
        out.mkdir(parents=True, exist_ok=True)
        (out / "live.json").write_text(
            json.dumps({"passed": passed, "total": len(rows), "rows": rows}, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
    return 0 if passed == len(rows) else 1


if __name__ == "__main__":
    raise SystemExit(main())
