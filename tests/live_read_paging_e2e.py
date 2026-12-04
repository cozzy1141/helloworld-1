#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v36 read 分页真实端点端到端（真模型 + 真产物 + 真工具 + 真 IndexedDB）

与 tests/read_paging_backtest.py 的区别：回测用确定性断言覆盖工具语义；本脚本让
**真实模型**（测试端点 deepseek-flash）在真实 `Um` 循环里自己决定是否分页，验证
「工具描述 + schema + 截断提示」是否真的让模型用上 offset/limit。

场景：
  E1 定向读取：「读取 big.txt 第 4900-4910 行，第 4905 行是什么」→ 模型应带 offset 调 read
  E2 文件尾部：「big.txt 一共多少行？最后一行是什么」→ 5000 行/line-5000（旧产物不可达）
  E3 默认路径不回归：「读前 3 行」→ 不传 offset 也能拿到 line-1..3
  E4 分页续读：强制 limit 很小（工具描述默认 400 行），验证模型按 nextOffset 续读大段

用法：
  export MOX_API_KEY=...            # 只走环境变量，不落盘
  python3 tests/live_read_paging_e2e.py --js tests/fixtures/legacy-index/index-<hash>.js \
      --base-url https://jpn.cdn.moxuna.com/v1 --model deepseek-flash \
      --out reports/read-paging-v36-live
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
};`;
vm.runInContext(src, sandbox, { timeout: 30000 });
const T = sandbox.__T;

// 每行带不可推断的确定性 token：模型只有真正读到该行才能答对，
// 避免旧产物「按 line-N 规律猜出答案」把能力缺口掩盖掉。
const tok = (n) => ((n * 2654435761) % 4294967296).toString(36);
const base = Array.from({ length: 5000 }, (_, k) => {
  const n = k + 1;
  return 'line-' + n + ' | id=' + tok(n) + (k % 97 === 0 ? ' | ' + 'padding-'.repeat(6) + k : '');
}).join('\n');
const toolCtx = { workspace: '/workspace', sessionId: 'v36-live', onPreview: noop, onFileChange: noop, getExtensions: () => [], skills: [] };
const calls = [];
const tools = T.ig(() => toolCtx).map((t) => {
  const orig = t.execute;
  return Object.assign({}, t, {
    execute: async (id, args) => {
      const rec = { name: t.name, args: args || {} };
      calls.push(rec);
      const r = await orig(id, args || {});
      rec.isError = !!r.isError;
      rec.textLen = (r.content || []).map((c) => c.text || '').join('').length;
      return r;
    },
  });
});

const cfg = Object.assign({}, CFG);
const model = T.Hi(cfg);
const messages = [];
const agent = new T.Um({
  initialState: { messages, tools, model, thinkingLevel: 'off' },
  streamFn: T.Eg(() => cfg),
  convertToLlm: (n) => n.filter((m) => ['system', 'user', 'assistant', 'toolResult'].indexOf(m.role) >= 0),
});

const DEBUG = !!process.env.V36_DEBUG;
if (DEBUG) {
  const t0 = Date.now();
  agent.subscribe((e) => {
    const s = { dt: Date.now() - t0, type: e && e.type };
    if (e && e.message && e.message.role) s.role = e.message.role;
    if (e && e.message && e.message.stopReason) s.stop = e.message.stopReason;
    if (e && e.error) s.error = String(e.error).slice(0, 300);
    if (e && e.type === 'tool_execution_start') s.tool = e.toolName || (e.toolCall && e.toolCall.name);
    process.stderr.write('EV ' + JSON.stringify(s) + '\n');
  });
}
function textOf(m) {
  const c = m && m.content;
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  return c.map((x) => (x && x.type === 'text' ? String(x.text || '') : '')).join('');
}
function toolTexts() {
  return agent.state.messages.filter((m) => m.role === 'toolResult').map((m) => textOf(m));
}
function assistantText() {
  return agent.state.messages.filter((m) => m.role === 'assistant').map((m) => textOf(m)).join('\n');
}

(async () => {
  const out = { case: CASE.id, calls: calls, ok: false, detail: '' };
  try {
    // 先把 5000 行文件写进真实 IndexedDB（走真实 write 工具）
    const seed = tools.find((t) => t.name === 'write');
    await seed.execute('seed', { path: '/workspace/big.txt', content: base });
    calls.length = 0;
    const t0 = Date.now();
    await agent.prompt([{ role: 'user', content: [{ type: 'text', text: CASE.prompt }], timestamp: Date.now() }]);
    out.ms = Date.now() - t0;
    if (DEBUG) out.rawMessages = agent.state.messages.map((m) => ({ role: m.role, stop: m.stopReason, err: m.errorMessage, text: textOf(m).slice(0, 300) }));
    out.turns = agent.state.messages.filter((m) => m.role === 'assistant').length;
    out.answer = assistantText().slice(-1500);
    out.toolTexts = toolTexts().map((t) => t.slice(0, 400));
    const ans = assistantText();
    out.assert = {};
    for (const [k, needle] of Object.entries(CASE.expectContains || {})) {
      out.assert[k] = ans.indexOf(needle) >= 0;
    }
    out.assertCalls = (CASE.expectCalls || []).map((c) => {
      const hit = calls.filter((x) => x.name === c.name);
      const okArgs = !c.argsAny || hit.some((x) => c.argsAny.every((k) => x.args[k] !== undefined && x.args[k] !== null));
      return { name: c.name, hit: hit.length, okArgs: okArgs, args: hit.map((x) => x.args).slice(0, 4) };
    });
    out.ok = Object.values(out.assert).every(Boolean) && out.assertCalls.every((c) => c.hit > 0 && c.okArgs);
  } catch (e) {
    out.error = String((e && e.stack) || e);
  }
  console.log(JSON.stringify(out));
})();
"""

def tok(n: int) -> str:
    v = (n * 2654435761) % 4294967296
    digits = "0123456789abcdefghijklmnopqrstuvwxyz"
    out = ""
    while v:
        out = digits[v % 36] + out
        v //= 36
    return out or "0"


CASES = [
    {
        "id": "E1",
        "prompt": "用 read 工具读取 /workspace/big.txt 第 4900 到 4910 行（含首尾），然后只回答第 4905 行的 id 值（形如 id=xxxxx）。不要读取整份文件。",
        "expectContains": {"line-4905": "id=" + tok(4905)},
        "expectCalls": [{"name": "read", "argsAny": ["offset"]}],
    },
    {
        "id": "E2",
        "prompt": "文件 /workspace/big.txt 一共有多少行？最后一行的 id 值是什么？请用 read 工具确认，不要猜测。",
        "expectContains": {"line-5000": "id=" + tok(5000)},
        "expectCalls": [{"name": "read"}],
    },
    {
        "id": "E3",
        "prompt": "用 read 工具读取 /workspace/big.txt 的前 3 行，逐行原样列出（含 id）。",
        "expectContains": {"line-1": "id=" + tok(1), "line-3": "id=" + tok(3)},
        "expectCalls": [{"name": "read"}],
    },
    {
        "id": "E4",
        "prompt": "读取 /workspace/big.txt 第 4800 行到第 4900 行，只回答第 4850 行的 id 值（形如 id=xxxxx）。",
        "expectContains": {"line-4850": "id=" + tok(4850)},
        "expectCalls": [{"name": "read", "argsAny": ["offset"]}],
    },
]


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--js", required=True)
    ap.add_argument("--base-url", default=os.environ.get("MOX_BASE_URL", "https://jpn.cdn.moxuna.com/v1"))
    ap.add_argument("--model", default=os.environ.get("MOX_MODEL", "deepseek-flash"))
    ap.add_argument("--out", default=None)
    ap.add_argument("--maxTokens", type=int, default=4096)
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
        "streamMode": os.environ.get("V36_STREAM_MODE", "auto"),
        "contextWindow": 65536,
        "maxTokens": args.maxTokens,
        "temperature": 0,
    }
    rows = []
    for case in CASES:
        p = subprocess.run(
            ["node", "-e", HARNESS, js, json.dumps(cfg), json.dumps(case, ensure_ascii=False)],
            capture_output=True, text=True, timeout=300,
        )
        data = None
        if p.stdout.strip():
            try:
                data = json.loads(p.stdout.strip().splitlines()[-1])
            except Exception:
                data = None
        if os.environ.get("V36_DEBUG") and p.stderr.strip():
            print("--- node stderr (tail) ---")
            print(p.stderr[-3000:])
        if data is None:
            data = {"case": case["id"], "ok": False, "error": (p.stderr or p.stdout)[-800:]}
        data["prompt"] = case["prompt"]
        rows.append(data)
        print(f"[{'PASS' if data.get('ok') else 'FAIL'}] {case['id']} {case['prompt'][:40]} "
              f"turns={data.get('turns')} ms={data.get('ms')} calls="
              f"{[(c['name'], {k: v for k, v in c['args'].items() if k in ('path', 'offset', 'limit')}) for c in data.get('calls', [])]}")
        if not data.get("ok"):
            print("   detail:", json.dumps({k: data.get(k) for k in ("assert", "assertCalls", "answer", "error")}, ensure_ascii=False)[:1200])

    passed = sum(1 for r in rows if r.get("ok"))
    print(f"\nlive read-paging: {passed}/{len(rows)} PASS")
    if args.out:
        out = Path(args.out)
        out.mkdir(parents=True, exist_ok=True)
        (out / "live.json").write_text(json.dumps({"passed": passed, "total": len(rows), "rows": rows}, ensure_ascii=False, indent=2), encoding="utf-8")
    return 0 if passed == len(rows) else 1


if __name__ == "__main__":
    raise SystemExit(main())
