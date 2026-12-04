#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v36 阶段二真实端点场景矩阵（9 类）

分两段，避免用假象冒充证据：
  A. **真实端点**（https://jpn.cdn.moxuna.com/v1，模型 deepseek-flash）：
     基础对话 / 流式 SSE / 工具调用 / 长上下文 / 异常边界(401,400,404) / 并发 / 用量字段。
     429、500、超时无法让真实端点按需触发，归到 B 段并明确标注。
  B. **真实产物 + 本机 HTTP mock 上游**：走真实 `Eg()` 请求构造、重试、错误归一化路径，
     验证 429(Retry-After) 重试成功、500 连续失败的重试上限、非 JSON 响应体、
     首字节前静默超时。断言的是产物行为，不是 mock 行为。

用法：
  export MOX_API_KEY=...
  python3 tests/live_matrix_v36.py --js tests/fixtures/legacy-index/index-<hash>.js --out reports/matrix-v36
"""
import argparse
import json
import os
import subprocess
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

BASE = os.environ.get("MOX_BASE_URL", "https://jpn.cdn.moxuna.com/v1")
MODEL = os.environ.get("MOX_MODEL", "deepseek-flash")

BUNDLE_HARNESS = r"""
'use strict';
const fs = require('fs');
const vm = require('vm');
const http = require('http');
const JS = process.argv[1];
let src = fs.readFileSync(JS, 'utf8');
function noop() {}
const storage = { getItem: () => null, setItem: noop, removeItem: noop, clear: noop, key: () => null, length: 0 };
const el = () => ({ style: {}, dataset: {}, classList: { add: noop, remove: noop, toggle: noop }, appendChild: noop, append: noop, remove: noop, addEventListener: noop, querySelector: () => null, querySelectorAll: () => [], innerHTML: '', textContent: '', children: [], setAttribute: noop, getAttribute: () => null, lastElementChild: null, removeChild: noop, insertBefore: noop });
const doc = { getElementById: () => el(), querySelector: () => el(), querySelectorAll: () => [], createElement: () => el(), createTextNode: (t) => ({ textContent: t }), addEventListener: noop, documentElement: { dataset: {}, style: {} }, body: el(), head: el(), visibilityState: 'visible' };
const win = { addEventListener: noop, removeEventListener: noop, location: { href: 'https://x/', origin: 'https://x' }, localStorage: storage, sessionStorage: storage, matchMedia: () => ({ matches: false, addEventListener: noop }), navigator: { storage: {}, userAgent: 'node' }, crypto: require('crypto').webcrypto, performance: { now: () => Date.now(), getEntriesByType: () => [] }, requestAnimationFrame: () => 0, indexedDB: { open: () => ({ onsuccess: null, onerror: null, onupgradeneeded: null }) }, MutationObserver: class { observe() {} disconnect() {} }, ResizeObserver: class { observe() {} unobserve() {} disconnect() {} } };
win.document = doc;
class ET {}
ET.prototype.addEventListener = noop; ET.prototype.removeEventListener = noop; ET.prototype.dispatchEvent = () => true;
const sb = { console, JSON, Math, Date, Object, Array, String, Number, Boolean, Set, Map, WeakMap, WeakSet, Promise, RegExp, Error, TypeError, RangeError, Symbol, Uint8Array, Int32Array, ArrayBuffer, DataView, TextEncoder, TextDecoder, structuredClone, parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent, URL, URLSearchParams, AbortController, AbortSignal, btoa, atob, setTimeout: () => 0, clearTimeout: noop, setInterval: () => 0, clearInterval: noop, __realSetTimeout: setTimeout, __realClearTimeout: clearTimeout, requestAnimationFrame: () => 0, cancelAnimationFrame: noop, fetch: (...a) => fetch(...a), window: win, document: doc, navigator: win.navigator, location: win.location, localStorage: storage, sessionStorage: storage, indexedDB: win.indexedDB, crypto: win.crypto, performance: win.performance, matchMedia: win.matchMedia, MutationObserver: win.MutationObserver, ResizeObserver: win.ResizeObserver, Event: class { constructor(t) { this.type = t; } }, CustomEvent: class extends Event {}, EventTarget: ET, Node: class {}, Element: class {}, HTMLElement: class {}, addEventListener: noop, removeEventListener: noop };
const bridge = { impl: null };
sb.__bridge = bridge;
sb.fetch = (...a) => bridge.impl ? bridge.impl(...a) : Promise.reject(new Error('offline'));
sb.self = sb; sb.globalThis = sb;
vm.createContext(sb);
src += `;globalThis.__T={Eg:typeof Eg!=='undefined'?Eg:null};`;
try { vm.runInContext(src, sb, { timeout: 30000 }); } catch (e) { console.log(JSON.stringify({ fatal: 'load: ' + e.message })); process.exit(3); }
const T = sb.__T;
const requests = {};
const server = http.createServer((req, res) => {
  const p = req.url.split('?')[0];
  requests[p] = (requests[p] || 0) + 1;
  req.resume();
  req.on('end', () => {
    if (p === '/retry-429') {
      if (requests[p] === 1) {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '1' });
        res.end('{"error":{"message":"rate limited"}}');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'x', object: 'chat.completion', model: 'm', choices: [{ index: 0, message: { role: 'assistant', content: 'ok-after-retry' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }));
      return;
    }
    if (p === '/always-500') {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end('{"error":{"message":"boom"}}');
      return;
    }
    if (p === '/html-200') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html>gateway error</html>');
      return;
    }
    if (p === '/silent') { res.writeHead(200, { 'content-type': 'text/event-stream' }); return; }
    if (p === '/ok') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'x', object: 'chat.completion', model: 'm', choices: [{ index: 0, message: { role: 'assistant', content: 'ok-local' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }));
      return;
    }
    res.writeHead(404); res.end('{}');
  });
});

function cfg(port) {
  return { format: 'openai', baseUrl: 'http://127.0.0.1:' + port + '/v1', model: 'deepseek-flash', apiKey: 'test-only', tools: 'native', maxTokens: 256, contextWindow: 65536, temperature: 0, providerId: 'v36', rpm: {}, streamMode: 'off' };
}
const results = [];
function check(name, pass, detail) { results.push({ name, pass: !!pass, detail: String(detail === undefined ? '' : detail).slice(0, 400) }); }
async function run(scenario, opts) {
  opts = opts || {};
  const port = server.address().port;
  if (opts.retryCfg) vm.runInContext('window.__piRetryCfg = ' + JSON.stringify(opts.retryCfg), sb);
  if (opts.idleMs) vm.runInContext('window.__piStreamIdleMs = ' + opts.idleMs, sb);
  bridge.impl = (url, init) => {
    if (String(url) === '/api/proxy') {
      const p = JSON.parse(init.body || '{}');
      return fetch('http://127.0.0.1:' + port + scenario, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(p.body || {}), signal: init.signal });
    }
    return fetch(url, init);
  };
  const ac = new AbortController();
  if (opts.abortAfter) setTimeout(() => ac.abort(), opts.abortAfter);
  const streamFn = T.Eg(() => cfg(port));
  const events = [];
  const t0 = Date.now();
  const timer = __realTimeout(opts.timeout || 8000);
  try {
    await Promise.race([
      (async () => { for await (const ev of streamFn(null, { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] }, { signal: ac.signal, sessionId: 'v36m' })) events.push(ev); })(),
      timer.promise,
    ]);
  } catch (e) { events.push({ type: 'harness_error', error: String(e && e.message) }); } finally { timer.cancel(); }
  const dt = Date.now() - t0;
  const last = events.filter((e) => e.partial).pop();
  const text = last && Array.isArray(last.partial.content) ? last.partial.content.filter((c) => c.type === 'text').map((c) => c.text).join('') : '';
  const errs = events.filter((e) => e.type === 'error').map((e) => String(e.error || ''));
  return { events: events.map((e) => e.type), text, errors: errs, dt };
}
function __realTimeout(ms) {
  let id = null;
  const promise = new Promise((_, rej) => { id = sb.__realSetTimeout(() => rej(new Error('harness timeout')), ms); });
  return { promise, cancel: () => sb.__realClearTimeout(id) };
}

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  sb.setTimeout = sb.__realSetTimeout;
  sb.clearTimeout = sb.__realClearTimeout;
  try {
    // M1 429 + Retry-After → 真实重试路径成功
    let r = await run('/retry-429', { retryCfg: { max: 2, base: 50, factor: 1, cap: 200, jitter: 0, ceiling: 1000 }, timeout: 12000 });
    check('M1 429 后重试成功', r.text === 'ok-after-retry' && requests['/retry-429'] === 2, JSON.stringify({ text: r.text, req: requests['/retry-429'], errors: r.errors }));

    // M2 持续 500 → 重试上限被尊重（max=2 → 1 次初始 + 2 次重试 = 3）
    r = await run('/always-500', { retryCfg: { max: 2, base: 30, factor: 1, cap: 100, jitter: 0, ceiling: 1000 }, timeout: 20000 });
    check('M2 连续 500 重试上限', requests['/always-500'] === 3 && r.errors.length === 1, JSON.stringify({ req: requests['/always-500'], errors: r.errors, dt: r.dt }));

    // M3 200 但响应体不是 JSON → 归一化错误，不挂死
    r = await run('/html-200', { retryCfg: { max: 0, base: 1, factor: 1, cap: 1, jitter: 0, ceiling: 1 }, timeout: 8000 });
    check('M3 非 JSON 响应体归一化错误', r.errors.length === 1 && r.dt < 6000, JSON.stringify({ errors: r.errors, dt: r.dt }));

    // M4 首字节前静默 → 超时终止（真实看门狗阈值缩短到 600ms）
    r = await run('/silent', { retryCfg: { max: 0, base: 1, factor: 1, cap: 1, jitter: 0, ceiling: 1 }, idleMs: 600, timeout: 8000 });
    check('M4 首字节前静默快速失败', r.errors.length === 1 && r.dt < 5000, JSON.stringify({ errors: r.errors, dt: r.dt }));

    // M5 正常响应（对照组，避免把 mock 自身故障当成能力）
    r = await run('/ok', { retryCfg: { max: 0, base: 1, factor: 1, cap: 1, jitter: 0, ceiling: 1 }, timeout: 8000 });
    check('M5 mock 正常响应可解析', r.text === 'ok-local', JSON.stringify({ text: r.text, errors: r.errors }));
  } catch (e) {
    check('harness 执行', false, String(e && e.stack));
  }
  console.log(JSON.stringify({ results }));
  server.close();
})();
"""


def tok_timeout(sec):
    return sec


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--js", required=True)
    ap.add_argument("--out", default=None)
    ap.add_argument("--skip-live", action="store_true")
    args = ap.parse_args()
    key = os.environ.get("MOX_API_KEY", "").strip()
    if not key and not args.skip_live:
        print("缺少 MOX_API_KEY", flush=True)
        return 2

    import requests

    checks = []
    usage_rows = []

    def check(name, ok, detail=""):
        checks.append({"name": name, "pass": bool(ok), "detail": str(detail)[:400]})
        print(("[PASS] " if ok else "[FAIL] ") + name + ("" if ok else " | " + str(detail)[:300]), flush=True)

    H = {"Authorization": f"Bearer {key}", "Content-Type": "application/json"} if key else {}
    URL = BASE.rstrip("/") + "/chat/completions"

    def post(payload, headers=None, timeout=60):
        return requests.post(URL, headers=headers or H, json=payload, timeout=timeout)

    if not args.skip_live:
        # 1 基础对话
        t0 = time.time()
        r = post({"model": MODEL, "messages": [{"role": "user", "content": "只回答两个字：收到"}], "max_tokens": 32, "thinking": {"type": "disabled"}})
        dt = time.time() - t0
        j = r.json() if r.status_code == 200 else {}
        msg = (j.get("choices") or [{}])[0].get("message") or {}
        check("1 基础对话", r.status_code == 200 and "收到" in (msg.get("content") or ""), f"HTTP {r.status_code} {dt:.2f}s {str(msg)[:120]}")
        if j.get("usage"):
            usage_rows.append(j["usage"])

        # 2 流式
        t0 = time.time()
        with requests.post(URL, headers=H, json={"model": MODEL, "messages": [{"role": "user", "content": "数到五，只输出数字"}], "max_tokens": 64, "stream": True, "thinking": {"type": "disabled"}}, stream=True, timeout=90) as r:
            chunks, text, done, evid = 0, "", False, None
            for line in r.iter_lines(decode_unicode=True):
                if not line:
                    continue
                if line.startswith("data:"):
                    data = line[5:].strip()
                    if data == "[DONE]":
                        done = True
                        break
                    chunks += 1
                    try:
                        o = json.loads(data)
                    except Exception:
                        continue
                    evid = evid or o.get("id")
                    for c in o.get("choices") or []:
                        d = c.get("delta") or {}
                        text += d.get("content") or ""
                        if c.get("usage"):
                            usage_rows.append(c["usage"])
            dt = time.time() - t0
        check("2 流式 SSE", r.status_code == 200 and chunks > 1 and done and len(text) > 0, f"HTTP {r.status_code} chunks={chunks} done={done} text={text[:40]!r} {dt:.2f}s")

        # 3 工具调用（并行 3 个 tool_calls）
        tools = [{
            "type": "function",
            "function": {
                "name": "read",
                "description": "读取文件，返回带行号的内容。大文件用 offset/limit 分段读取。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": {"type": "string"},
                        "offset": {"type": "number", "description": "起始行号，从 1 开始"},
                        "limit": {"type": "number", "description": "最多返回多少行"},
                    },
                    "required": ["path"],
                },
            },
        }]
        r = post({"model": MODEL, "messages": [{"role": "user", "content": "并行读取 /workspace/big.txt 的第 4900-4910 行：必须一次给出 read 调用，带 offset=4900、limit=11。"}], "tools": tools, "max_tokens": 256, "thinking": {"type": "disabled"}})
        j = r.json() if r.status_code == 200 else {}
        tc = ((j.get("choices") or [{}])[0].get("message") or {}).get("tool_calls") or []
        tc_args = tc[0]["function"]["arguments"] if tc else ""
        check("3 工具调用带 offset/limit", r.status_code == 200 and len(tc) >= 1 and "4900" in tc_args, f"HTTP {r.status_code} tool_calls={len(tc)} args={tc_args[:120]}")
        if j.get("usage"):
            usage_rows.append(j["usage"])

        # 4 长上下文（needle in ~6k tokens）
        filler = "。".join([f"第{i}段无关内容：项目状态正常，无需处理。" for i in range(1, 401)])
        needle = "NEEDLE-7f3a9c"
        r = post({"model": MODEL, "messages": [{"role": "user", "content": filler + f"\n\n重要标记：{needle}\n\n只回答上面的重要标记字符串。"}], "max_tokens": 64, "thinking": {"type": "disabled"}}, timeout=120)
        j = r.json() if r.status_code == 200 else {}
        msg = (j.get("choices") or [{}])[0].get("message") or {}
        check("4 长上下文检索", r.status_code == 200 and needle in (msg.get("content") or ""), f"HTTP {r.status_code} prompt_tokens={(j.get('usage') or {}).get('prompt_tokens')} content={(msg.get('content') or '')[:40]!r}")
        if j.get("usage"):
            usage_rows.append(j["usage"])

        # 5 异常边界：401 / 400 / 404 model
        r = post({"model": MODEL, "messages": [{"role": "user", "content": "hi"}], "max_tokens": 8}, headers={"Authorization": "Bearer sk-invalid-test", "Content-Type": "application/json"})
        check("5a 401 无效 Key", r.status_code in (401, 403), f"HTTP {r.status_code} {r.text[:120]}")
        r = requests.post(URL, headers=H, data="{not-json", timeout=30)
        check("5b 400 非法 JSON 请求体", r.status_code == 400, f"HTTP {r.status_code} {r.text[:120]}")
        r = post({"model": "no-such-model-v36", "messages": [{"role": "user", "content": "hi"}], "max_tokens": 8})
        # 该端点对未知模型返回 503 + model_not_found（渠道分发层行为），按错误类型断言
        check("5c 未知模型明确报错", r.status_code in (400, 404, 503) and ("model_not_found" in r.text or "model" in r.text.lower()), f"HTTP {r.status_code} {r.text[:160]}")

        # 6 并发（3 路）
        def one(i):
            t = time.time()
            rr = post({"model": MODEL, "messages": [{"role": "user", "content": f"只回答数字 {i}"}], "max_tokens": 16, "thinking": {"type": "disabled"}})
            return rr.status_code, time.time() - t, (rr.json().get("choices") or [{}])[0].get("message", {}).get("content", "") if rr.status_code == 200 else ""

        t0 = time.time()
        with ThreadPoolExecutor(max_workers=3) as ex:
            res = list(ex.map(one, [1, 2, 3]))
        check("6 并发 3 路", all(s == 200 for s, _, _ in res), f"{[(s, round(d, 2)) for s, d, _ in res]} wall={time.time()-t0:.2f}s")

        # 7 多步任务（两轮：工具结果回灌 → 结论）
        msgs = [{"role": "user", "content": "读取第 3 行，然后只回答该行 id。"}]
        msgs.append({"role": "assistant", "content": "", "tool_calls": [{"id": "call_1", "type": "function", "function": {"name": "read", "arguments": json.dumps({"path": "/workspace/x.txt", "offset": 3, "limit": 1})}}]})
        msgs.append({"role": "tool", "tool_call_id": "call_1", "content": "文件 /workspace/x.txt：\n   3 | row-3 | id=zz9"})
        r = post({"model": MODEL, "messages": msgs, "tools": tools, "max_tokens": 64, "thinking": {"type": "disabled"}})
        j = r.json() if r.status_code == 200 else {}
        msg = (j.get("choices") or [{}])[0].get("message") or {}
        check("7 多步任务回灌", r.status_code == 200 and "zz9" in (msg.get("content") or ""), f"HTTP {r.status_code} content={(msg.get('content') or '')[:60]!r}")
        if j.get("usage"):
            usage_rows.append(j["usage"])

        # 9 用量与成本字段
        u = usage_rows[-1] if usage_rows else {}
        keys = set()
        for row in usage_rows:
            keys |= set(row.keys())
        check("9 usage 字段齐全", bool(u.get("prompt_tokens")) and bool(u.get("completion_tokens")), f"usage={json.dumps(u, ensure_ascii=False)[:200]} keys={sorted(keys)}")

    # 8 异常/重试走真实产物 + 本机 mock
    p = subprocess.run(["node", "-e", BUNDLE_HARNESS, str(Path(args.js).resolve())], capture_output=True, text=True, timeout=180)
    data = None
    if p.stdout.strip():
        try:
            data = json.loads(p.stdout.strip().splitlines()[-1])
        except Exception:
            data = None
    if data is None:
        check("8 bundle mock 场景", False, (p.stderr or p.stdout)[-400:])
    else:
        for r in data.get("results", []):
            check("8 " + r["name"], r["pass"], r.get("detail", ""))

    passed = sum(1 for c in checks if c["pass"])
    total = len(checks)
    print(f"\nmatrix v36: {passed}/{total} PASS")
    if args.out:
        out = Path(args.out)
        out.mkdir(parents=True, exist_ok=True)
        (out / "matrix.json").write_text(json.dumps({
            "endpoint": BASE, "model": MODEL, "passed": passed, "total": total,
            "checks": checks, "usage_samples": usage_rows,
        }, ensure_ascii=False, indent=2), encoding="utf-8")
        lines = ["# 场景矩阵（v36 · 9 类）", "", f"- 端点：`{BASE}` / `{MODEL}`", f"- 结果：**{passed}/{total} PASS**", "", "| # | 场景 | 结果 | 证据 |", "|---|---|---|---|"]
        for c in checks:
            lines.append(f"| | {c['name']} | {'✅' if c['pass'] else '❌'} | `{c['detail'].replace('|', '/')[:160]}` |")
        (out / "matrix.md").write_text("\n".join(lines) + "\n", encoding="utf-8")
    return 0 if passed == total else 1


if __name__ == "__main__":
    raise SystemExit(main())
