#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v38 grep/find 检索工具真实端点端到端（真模型 deepseek-flash）

目的：验证检索工具在模型自然用法下是否解决真实问题，而不是只看静态输出。
  G1 上下文：问「每处调用在哪个函数」，grep 无 context 时模型必须再 read 整文件
  G2 计数：300 条命中被旧实现 200 条截断，模型无法答出总数；count 模式直接给 300
  G3 长行：命中在 15000 字符处，旧实现只回行首 300 字，模型看不到 SECRET 值
  G4 文件清单：只问哪些文件包含，旧实现仍灌全部命中行；files 模式只回文件名

断言只看最终回答 + 工具调用（name/关键参数/次数），不看措辞。
真实请求预算：4 case × 约 2-4 轮；G1/G2/G3/G4 串行。

用法：
  export MOX_API_KEY=...
  python3 tests/live_grep_e2e.py --js tests/fixtures/legacy-index/index-<hash>.js \
      --base-url https://jpn.cdn.moxuna.com/v1 --model deepseek-flash \
      --out reports/grep-v38-live [--only G1-context,G2-count]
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
const reqs = [];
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
      reqs.push({ url: payload.url, stream: !!payload.stream });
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


// v38 grep 真实端点端到端：只看「最终回答是否正确 + 用了哪些工具 + 请求数」
(async () => {
  const out = { case: CASE.id, calls: [], ok: false, detail: '' };
  try {
    const seed = tools.find((t) => t.name === 'write');
    for (const f of CASE.seed || []) await seed.execute('seed', { path: f.path, content: f.content });
    calls.length = 0;
    const t0 = Date.now();
    await agent.prompt([{ role: 'user', content: [{ type: 'text', text: CASE.prompt }], timestamp: Date.now() }]);
    out.ms = Date.now() - t0;
    out.turns = agent.state.messages.filter((m) => m.role === 'assistant').length;
    out.requests = reqs.length;
    out.usage = agent.state.messages
      .filter((m) => m && m.usage)
      .map((m) => ({ input: m.usage.input, output: m.usage.output, total: m.usage.totalTokens || m.usage.total, cost: m.usage.cost && m.usage.cost.total }));
    const last = agent.state.messages.filter((m) => m.role === 'assistant').pop();
    const answer = textOf(last);
    out.answer = answer.slice(-1500);
    out.calls = calls.map((c) => ({ name: c.name, args: c.args, isError: c.isError, text: (c.text || '').slice(0, 400) }));
    out.assert = {};
    for (const needle of CASE.expectAnswer || []) out.assert['answer:' + needle] = answer.indexOf(needle) >= 0;
    out.assertCalls = (CASE.expectCalls || []).map((c) => {
      const hit = calls.filter((x) => x.name === c.name);
      const okArgs = !c.argsAny || hit.some((x) => c.argsAny.every((k) => x.args[k] !== undefined && x.args[k] !== null));
      const okValue = !c.argsValue || hit.some((x) => Object.entries(c.argsValue).every(([k, v]) => String(x.args[k]) === String(v)));
      return { name: c.name, hit: hit.length, okArgs, okValue, min: c.min, max: c.max };
    });
    out.assertCallsOk = out.assertCalls.every(
      (c) => c.hit >= (c.min === undefined ? 1 : c.min) && c.okArgs && c.okValue && (c.max === undefined || c.hit <= c.max),
    );
    out.toolCalls = calls.length;
    out.maxCallsOk = !CASE.maxCalls || calls.length <= CASE.maxCalls;
    out.ok = Object.values(out.assert).every(Boolean) && out.assertCallsOk && out.maxCallsOk;
    if (!out.ok) {
      out.detail = JSON.stringify({ assert: out.assert, calls: out.assertCalls, toolCalls: calls.length, maxCalls: CASE.maxCalls });
    }
  } catch (e) {
    out.error = String((e && e.stack) || e);
  }
  console.log(JSON.stringify(out));
})();

"""

PRICING = """// pricing
function applyCoupon(cart) {
  const base = cart.total;
  const off = calculateDiscount(base, 0.1);
  return base - off;
}

function renderCart(cart) {
  const lines = cart.items;
  const total = calculateDiscount(lines, 0.2);
  return total;
}
"""
KEYS_JS = "const apiKey = 'k1';\nconst apiKey2 = 'k2';\n"
CONFIG_JSON = '{\n  "apiKey": "k3",\n  "region": "jp"\n}\n'
BIG = ''.join('ROW-%04d TODO payload %d\n' % (i, i) for i in range(1, 301))
LONG = 'x' * 15000 + "SECRET_TOKEN='abc123' " + 'y' * 4000

CASES = [
    {
        "id": "G1-context",
        "prompt": "用 grep 找出 /workspace/pricing.js 中所有调用 calculateDiscount 的位置，并告诉我每处所在的函数名。不要用 read，也不要修改文件。最后一行用「函数名1,函数名2」的格式回答。",
        "seed": [{"path": "/workspace/pricing.js", "content": PRICING}],
        "expectAnswer": ["applyCoupon", "renderCart"],
        "expectCalls": [{"name": "grep", "argsAny": ["pattern", "context"], "min": 1}],
        "maxCalls": 2,
    },
    {
        "id": "G2-count",
        "prompt": "用 grep 统计 /workspace/big.txt 中 TODO 一共出现多少处，只回一个数字。不要用 read 或 shell。",
        "seed": [{"path": "/workspace/big.txt", "content": BIG}],
        "expectAnswer": ["300"],
        "expectCalls": [{"name": "grep", "argsValue": {"outputMode": "count"}, "min": 1}],
        "maxCalls": 2,
    },
    {
        "id": "G3-longline",
        "prompt": "用 grep 在 /workspace/min.js 中找到 SECRET_TOKEN 的值，原样回给我（不要省略引号）。不要用 read 或 shell。",
        "seed": [{"path": "/workspace/min.js", "content": LONG}],
        "expectAnswer": ["abc123"],
        "expectCalls": [{"name": "grep", "min": 1}],
        "maxCalls": 2,
    },
    {
        "id": "G4-files",
        "prompt": "哪些文件包含 apiKey？只列文件名，不要读文件内容，也不要用 read。",
        "seed": [
            {"path": "/workspace/config.json", "content": CONFIG_JSON},
            {"path": "/workspace/keys.js", "content": KEYS_JS},
        ],
        "expectAnswer": ["keys.js", "config.json"],
        "expectCalls": [{"name": "grep", "argsValue": {"outputMode": "files"}, "min": 1}],
        "maxCalls": 2,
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
        if os.environ.get("GREP_DEBUG") and p.stderr.strip():
            print("--- node stderr (tail) ---")
            print(p.stderr[-2000:])
        if data is None:
            data = {"case": case["id"], "ok": False, "error": (p.stderr or p.stdout)[-800:]}
        data["prompt"] = case["prompt"]
        rows.append(data)
        tools_used = [(c["name"], {k: v for k, v in (c["args"] or {}).items() if k in ("context", "outputMode", "limit", "offset", "glob", "pattern")}) for c in data.get("calls", []) if c["name"] in ("grep", "find", "read")]
        print(f"[{'PASS' if data.get('ok') else 'FAIL'}] {case['id']} turns={data.get('turns')} "
              f"requests={data.get('requests')} toolCalls={data.get('toolCalls')} ms={data.get('ms')}")
        print("   tools:", json.dumps(tools_used, ensure_ascii=False)[:500])
        if data.get("usage"):
            print("   usage:", json.dumps(data.get("usage"), ensure_ascii=False)[:400])
        if not data.get("ok"):
            print("   detail:", json.dumps(data.get("detail"), ensure_ascii=False)[:800])
            print("   answer:", json.dumps(data.get("answer"), ensure_ascii=False)[:500])
            if data.get("error"):
                print("   error:", str(data.get("error"))[:600])

    passed = sum(1 for r in rows if r.get("ok"))
    print(f"\nlive grep: {passed}/{len(rows)} PASS")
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
