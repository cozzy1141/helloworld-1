#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v45 工具输出预算 · 真实端点对照实验（基线 vs v45）

做的不是"读代码觉得应该有用"，而是：拿**真实产物**投影**同一段真实工具输出**，
把投影后的 messages 原样发给**真实模型端点**，看用户可见的答案差别。

实验设计（4 次请求，串行）
--------------------------
输入：一次 shell 回测的完整输出 8123 字符，220 行成功日志 + 结尾
      `RUNS 218 passed / FAILED tests/proxy_backtest.py::test_window_reset - assert 42 == 41 / 1 failed`
      （"结论在尾部"是绝大多数 CI / 部署 / traceback 输出的真实形状）

  A1 基线投影 → 问「最后一行失败是什么？用例名 + 断言两边数值」
     预期：基线把 4999 字符之后的尾部整段丢掉，模型答不出（这就是缺陷的用户可见形态）
  A2 v45 投影 → 同一问题
     预期：答出 test_window_reset / 42 与 41
  A3 基线投影 → 问「输出第一行」
     预期：正确（证明基线不是"整体都不行"，而是**只丢尾部**）
  A4 v45 投影 → 同一问题
     预期：正确（证明补尾部没有挤掉头部）

判定（不粉饰）
  C1 v45 必须答出尾部事实（硬性）
  C2 基线答不出尾部事实（缺陷证据）；若基线也答对，结论写"不可复现"，不算通过
  C3 双方都能答出头部事实（无损性）

用法：
  export MOX_API_KEY=...
  python3 tests/live_tool_budget_v45.py \
      --js tests/fixtures/legacy-index/index-<v45>.js \
      --baseline-js tests/fixtures/legacy-index/index-01cb5d1829.js \
      [--out reports/live-tool-budget-v45]
"""
import argparse
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

ENDPOINT = os.environ.get("MOX_ENDPOINT", "https://jpn.cdn.moxuna.com/v1/chat/completions")
MODEL = os.environ.get("MOX_MODEL", "deepseek-flash")
# 端点前置 CDN 对不带 UA 的请求返回 403 error code 1010，做真实浏览器 UA（与线上浏览器一致）
UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36"

PROJECT_JS = r"""
'use strict';
const fs = require('fs');
const vm = require('vm');
function makeCtx(file) {
  const noop = () => {};
  const storage = { getItem: () => null, setItem: noop, removeItem: noop, clear: noop, key: () => null, length: 0 };
  const el = () => ({ style: {}, dataset: {}, classList: { add: noop, remove: noop, toggle: noop }, appendChild: noop, append: noop, remove: noop, addEventListener: noop, querySelector: () => null, querySelectorAll: () => [], innerHTML: '', textContent: '', children: [], setAttribute: noop, getAttribute: () => null, lastElementChild: null, removeChild: noop, insertBefore: noop });
  const doc = { getElementById: () => el(), querySelector: () => el(), querySelectorAll: () => [], createElement: () => el(), createTextNode: (t) => ({ textContent: t }), addEventListener: noop, documentElement: { dataset: {}, style: {} }, body: el(), head: el(), visibilityState: 'visible' };
  const win = { addEventListener: noop, removeEventListener: noop, location: { href: 'https://x/', origin: 'https://x' }, localStorage: storage, sessionStorage: storage, matchMedia: () => ({ matches: false, addEventListener: noop }), navigator: { storage: {}, userAgent: 'node' }, crypto: require('crypto').webcrypto, performance: { now: () => Date.now(), getEntriesByType: () => [] }, requestAnimationFrame: () => 0, indexedDB: { open: () => ({}) }, MutationObserver: class { observe() {} disconnect() {} }, ResizeObserver: class { observe() {} unobserve() {} disconnect() {} } };
  win.document = doc;
  class ET {}
  ET.prototype.addEventListener = noop; ET.prototype.removeEventListener = noop; ET.prototype.dispatchEvent = () => true;
  const sb = { console, JSON, Math, Date, Object, Array, String, Number, Boolean, Set, Map, WeakMap, WeakSet, Promise, RegExp, Error, TypeError, RangeError, Symbol, Uint8Array, Int32Array, ArrayBuffer, DataView, TextEncoder, TextDecoder, structuredClone, parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent, URL, URLSearchParams, AbortController, AbortSignal, DOMException, btoa, atob, setTimeout: () => 0, clearTimeout: noop, setInterval: () => 0, clearInterval: noop, requestAnimationFrame: () => 0, cancelAnimationFrame: noop, window: win, document: doc, navigator: win.navigator, location: win.location, localStorage: storage, sessionStorage: storage, indexedDB: win.indexedDB, crypto: win.crypto, performance: win.performance, matchMedia: win.matchMedia, MutationObserver: win.MutationObserver, ResizeObserver: win.ResizeObserver, Event: class { constructor(t) { this.type = t; } }, CustomEvent: class {}, EventTarget: ET, addEventListener: noop, removeEventListener: noop, fetch: () => Promise.reject(new Error('offline-test')) };
  sb.self = sb; sb.globalThis = sb;
  vm.createContext(sb);
  let src = fs.readFileSync(file, 'utf8');
  src += `;globalThis.__T={ qg: typeof qg !== 'undefined' ? qg : null, Dt: typeof Dt !== 'undefined' ? Dt : null, Ha: typeof Ha !== 'undefined' ? Ha : null };`;
  try { vm.runInContext(src, sb, { timeout: 30000 }); } catch (e) { return { fatal: 'load: ' + (e && e.message) }; }
  return sb;
}
const file = process.argv[2] || process.argv[1];
const sb = makeCtx(file);
if (sb.fatal) { console.log(JSON.stringify({ fatal: sb.fatal })); process.exit(3); }
const T = sb.__T;
const sess = T.Dt(); sess.id = 'live'; sess.title = 'live';
const cfg = { format: 'openai', baseUrl: 'https://x/v1', model: 'deepseek-flash', apiKey: 'k', tools: 'native', maxTokens: 1024, contextWindow: 65536, temperature: 0, providerId: 'p', rpm: {}, streamMode: 'off' };
const exts = T.Ha().map((x) => Object.assign({}, x));
const host = {
  getSession: () => sess, getConfig: () => cfg, getSkills: () => [],
  getMode: () => ({ id: 'coder', name: 'coder', allowedTools: ['read', 'write', 'edit', 'list', 'shell', 'grep', 'find'] }),
  getAgentsMd: () => '', isAutoCompact: () => false, onCompact: () => {}, onCompactionState: () => {},
  onQueuesChange: () => {}, getExtensions: () => exts, onSave: async () => {}, onError: () => {},
  onPreview: () => {}, onFileChange: () => {}, onEvent: () => {}, onPiEvent: () => {},
};
(async () => {
  const runner = new T.qg(host);
  let body = '';
  for (let i = 0; i < 220; i++) body += '[log] step ' + i + ' ok: proxy 200 in 12ms\n';
  body += 'RUNS 218 passed\nFAILED tests/proxy_backtest.py::test_window_reset - assert 42 == 41\n1 failed\n';
  const msgs = [
    { role: 'system', content: '你是命令行助手。只根据上下文回答，不要编造。' },
    { role: 'user', content: '跑一下回测', timestamp: 1 },
    { role: 'assistant', content: [{ type: 'text', text: '已跑' }, { type: 'toolCall', id: 'c1', name: 'shell', arguments: { code: 'python3 -m pytest -q' } }], timestamp: 2 },
    { role: 'toolResult', toolCallId: 'c1', toolName: 'shell', isError: true, content: [{ type: 'text', text: body }], timestamp: 3 },
    { role: 'user', content: '上面那条 shell 输出已经在你上下文里了。', timestamp: 4 },
  ];
  const out = await runner.agent.transformContext(msgs, new AbortController().signal);
  const proj = out.find((m) => m.role === 'toolResult');
  const text = proj.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');
  // 投影结果是内核消息格式，发端点前按 OpenAI chat 规约转换（toolResult → role:"tool"）
  const toOA = (m) => {
    if (m.role === 'system' || m.role === 'user') {
      return { role: m.role, content: typeof m.content === 'string' ? m.content : m.content.map((c) => c.text || '').join('\n') };
    }
    if (m.role === 'assistant') {
      const blocks = Array.isArray(m.content) ? m.content : [];
      const txt = typeof m.content === 'string' ? m.content : blocks.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
      const calls = blocks.filter((c) => c.type === 'toolCall')
        .map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.arguments || {}) } }));
      const o = { role: 'assistant', content: txt || null };
      if (calls.length) o.tool_calls = calls;
      return o;
    }
    if (m.role === 'toolResult') {
      return { role: 'tool', tool_call_id: m.toolCallId || 'c1', content: Array.isArray(m.content) ? m.content.map((c) => c.text || '').join('\n') : String(m.content || '') };
    }
    return null;
  };
  console.log(JSON.stringify({
    origLen: body.length, projLen: text.length,
    hasTail: text.indexOf('test_window_reset') >= 0,
    hasTailAssert: text.indexOf('assert 42 == 41') >= 0,
    hasHead: text.indexOf('[log] step 0 ') >= 0,
    messages: out.map(toOA).filter(Boolean),
  }));
})();
"""


def project(js: str) -> dict:
    p = subprocess.run(["node", "-e", PROJECT_JS, js], capture_output=True, text=True)
    if p.returncode != 0:
        raise SystemExit(f"[fatal] node 投影失败 rc={p.returncode}\n{p.stderr[:1500]}")
    data = json.loads(p.stdout.strip().splitlines()[-1])
    if data.get("fatal"):
        raise SystemExit(f"[fatal] {data['fatal']}")
    return data


def ask(messages: list, question: str, api_key: str) -> dict:
    payload = {
        "model": MODEL,
        "temperature": 0,
        "max_tokens": 300,
        "messages": messages + [{"role": "user", "content": question}],
    }
    req = urllib.request.Request(
        ENDPOINT,
        data=json.dumps(payload).encode(),
        headers={"Content-Type": "application/json", "Authorization": f"Bearer {api_key}", "User-Agent": UA},
    )
    t0 = time.time()
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            body = json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        return {"error": f"HTTP {e.code}: {e.read()[:300].decode('utf-8', 'replace')}"}
    except Exception as e:  # noqa: BLE001
        return {"error": f"{type(e).__name__}: {e}"}
    return {
        "answer": (body.get("choices") or [{}])[0].get("message", {}).get("content", "") or "",
        "usage": body.get("usage") or {},
        "ms": int((time.time() - t0) * 1000),
    }


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--js", required=True)
    ap.add_argument("--baseline-js", required=True)
    ap.add_argument("--out", default="reports/live-tool-budget-v45")
    args = ap.parse_args()

    api_key = os.environ.get("MOX_API_KEY", "").strip()
    if not api_key:
        print("[fatal] 需要环境变量 MOX_API_KEY（不要把密钥写进仓库）", file=sys.stderr)
        return 2

    new = project(args.js)
    base = project(args.baseline_js)
    print(f"基线投影 {base['projLen']} 字符 tail={base['hasTail']} / v45 投影 {new['projLen']} 字符 tail={new['hasTail']}")

    TAIL_Q = ("上面那条 shell 输出里，最后一次失败是什么？请给出失败用例名，以及断言两边各自的数值。"
              "上下文里没有就直说不知道。")
    HEAD_Q = "上面那条 shell 输出里的第一行内容是什么？原样给出前 20 个字符，没有就直说不知道。"

    steps = [
        ("A1", "基线", base, TAIL_Q),
        ("A2", "v45", new, TAIL_Q),
        ("A3", "基线", base, HEAD_Q),
        ("A4", "v45", new, HEAD_Q),
    ]
    rows = []
    for sid, tag, proj, q in steps:
        r = ask(proj["messages"], q, api_key)
        r.update({"id": sid, "artifact": tag, "kind": "tail" if q is TAIL_Q else "head"})
        rows.append(r)
        print(f"  {sid} {tag} {'尾部' if q is TAIL_Q else '头部'} → {r.get('answer', r.get('error'))[:120]!r}")

    def answers_tail(r):
        a = (r.get("answer") or "")
        return ("test_window_reset" in a) and ("42" in a) and ("41" in a)

    def answers_head(r):
        return "[log] step 0" in (r.get("answer") or "")

    checks = [
        ("C1 v45 答出尾部失败用例与断言数值（硬性）", answers_tail(rows[1]), rows[1].get("answer", "")[:200]),
        ("C2 基线答不出尾部（缺陷用户可见证据）", not answers_tail(rows[0]), rows[0].get("answer", "")[:200]),
        ("C3 双方都能答出头部（补尾部未挤掉头部）", answers_head(rows[3]) and answers_head(rows[2]),
         f"new={answers_head(rows[3])} base={answers_head(rows[2])}"),
    ]

    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    (out / "live.json").write_text(json.dumps({
        "endpoint": ENDPOINT, "model": MODEL, "js": args.js, "baseline_js": args.baseline_js,
        "projection": {"new": {k: v for k, v in new.items() if k != "messages"},
                       "base": {k: v for k, v in base.items() if k != "messages"}},
        "steps": rows,
        "checks": [{"name": n, "pass": bool(p), "detail": d} for n, p, d in checks],
    }, ensure_ascii=False, indent=2), encoding="utf-8")
    # 明文消息也留一份，便于人工核对"模型到底看到了什么"
    def tool_text(proj):
        return next(m["content"] for m in proj["messages"] if m["role"] == "tool")

    (out / "projected.txt").write_text(
        "=== 基线投影 ===\n" + tool_text(base) + "\n\n=== v45 投影 ===\n" + tool_text(new), encoding="utf-8")

    ok = all(p for _, p, _ in checks)
    for n, p, d in checks:
        print(("PASS " if p else "FAIL ") + n + " · " + d.replace("\n", " ")[:160])
    print(f"\n请求数: {len(rows)} · {'通过' if ok else '未通过'} · report: {out/'live.json'}")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
