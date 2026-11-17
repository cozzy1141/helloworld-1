#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v31 流式截断 / 中断回测（测真实产物，不重写副本 + 真实上游夹具）

夹具来自真实 moxuna `deepseek-flash` 的 SSE 原始字节（见 tests/fixtures/v31/*.sse，
仅省略 reasoning_content 分片，保留 role / content / tool_calls / finish_reason /
usage / [DONE]），由 Node 把字节喂给产物里的真实 `ha()` → `Ps()` → `kg()`，
断言终态判定与恢复策略：

  1. 完整流（[DONE]）              → ok，不误报截断
  2. 有 finish_reason 无 [DONE]     → ok（兼容不发送结束标记但给出 finish 的上游）
  3. 内容后直接 EOF（无结束标记）    → error + truncated + terminal，只请求 1 次
  4. 工具参数中途 EOF               → error，且不产生 toolcall_end（禁止带残缺参数执行）
  5. 读流抛错（已收到内容）          → error + terminal，不退化非流式重复请求
  6. 首字节前网络失败               → 仍按原策略退避重试（__piRetryCfg.max=1 → 2 次）
  7. 空流                           → empty（既有语义不变）
  8. 静态检查：旧的无条件 finish 已移除、Ps 先判 truncated 再判 ok

用法：
  python3 tests/stream_truncation_backtest.py --js public/assets/index-<hash>.js
"""
import argparse
import json
import subprocess
from pathlib import Path

HARNESS = r"""
'use strict';
const fs = require('fs');
const vm = require('vm');

const JS_PATH = process.argv[1];
const FIX = process.argv[2];
let src = fs.readFileSync(JS_PATH, 'utf8');
const textSse = fs.readFileSync(FIX + '/text-complete.sse', 'utf8');
const toolSse = fs.readFileSync(FIX + '/tool-complete.sse', 'utf8');

function noop() {}
const storageMock = {
  getItem: () => null, setItem: noop, removeItem: noop, clear: noop, key: () => null, length: 0,
};
const documentMock = {
  getElementById: () => null, querySelector: () => null, querySelectorAll: () => [],
  createElement: () => ({ style: {}, append(){}, addEventListener: noop, remove(){} }),
  addEventListener: noop, documentElement: { dataset: {}, style: {} }, body: { append(){} },
  visibilityState: 'visible',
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
  fetch: () => Promise.reject(new Error('offline-test')),
  indexedDB: { open: () => ({ onsuccess: null, onerror: null, onupgradeneeded: null }) },
  __piTiktoken: null,
  MutationObserver: class { observe(){} disconnect(){} takeRecords(){ return []; } },
  ResizeObserver: class { observe(){} unobserve(){} disconnect(){} },
};
class EventTargetMock {}
EventTargetMock.prototype.addEventListener = function(){};
EventTargetMock.prototype.removeEventListener = function(){};
EventTargetMock.prototype.dispatchEvent = function(){ return true; };
windowMock.document = documentMock;

const sandbox = {
  console, JSON, Math, Date, Object, Array, String, Number, Boolean, Set, Map,
  WeakMap, WeakSet, Promise, RegExp, Error, TypeError, RangeError, Symbol,
  Uint8Array, Uint16Array, Int32Array, ArrayBuffer, DataView, TextEncoder, TextDecoder,
  parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent,
  URL, URLSearchParams, AbortController, AbortSignal, btoa, atob,
  setTimeout: () => 0, clearTimeout: noop, setInterval: () => 0, clearInterval: noop,
  __realSetTimeout: setTimeout, __realClearTimeout: clearTimeout,
  requestAnimationFrame: () => 0, cancelAnimationFrame: noop,
  fetch: windowMock.fetch,
  window: windowMock, document: documentMock, navigator: windowMock.navigator,
  location: windowMock.location, localStorage: storageMock, sessionStorage: storageMock,
  indexedDB: windowMock.indexedDB, crypto: windowMock.crypto, performance: windowMock.performance,
  matchMedia: windowMock.matchMedia, MutationObserver: windowMock.MutationObserver,
  ResizeObserver: windowMock.ResizeObserver, Event: class { constructor(t){ this.type=t; } },
  CustomEvent: class extends Event {}, EventTarget: EventTargetMock,
  Node: class {}, Element: class {}, HTMLElement: class {}, HTMLButtonElement: class {},
  addEventListener: noop, removeEventListener: noop,
  Headers: class { constructor(h){ this._h = h || {}; } get(k){ return this._h[k] || null; } },
};
// fetch 桥：vm 上下文里的全局绑定在 createContext 后不随 sandbox 属性赋值刷新，
// 统一走可变 bridge，回测可在每次用例前替换实现。
const fetchBridge = { impl: function () { return Promise.reject(new Error('offline-test')); } };
sandbox.__fetchBridge = fetchBridge;
sandbox.fetch = function () { return fetchBridge.impl.apply(null, arguments); };
windowMock.fetch = sandbox.fetch;
sandbox.self = sandbox;
vm.createContext(sandbox);

src += `
;globalThis.__T = {
  ha: typeof ha !== 'undefined' ? ha : null,
  ni: typeof ni !== 'undefined' ? ni : null,
  si: typeof si !== 'undefined' ? si : null,
  kg: typeof kg !== 'undefined' ? kg : null,
  Ps: typeof Ps !== 'undefined' ? Ps : null,
  Qe: typeof Qe !== 'undefined' ? Qe : null,
  Kn: typeof Kn !== 'undefined' ? Kn : null,
};
`;
try {
  vm.runInContext(src, sandbox, { timeout: 20000 });
} catch (e) {
  if (!sandbox.__T) { console.log(JSON.stringify({ fatal: 'vm load failed: ' + (e && e.message) })); process.exit(3); }
}

const T = sandbox.__T;
// 测试无真实 DOM：关闭流式实时渲染钩子（真实浏览器里由 index.html 提供 DOM）
windowMock.__piLive = null;
windowMock.__piConsoleEnabled = false;
const enc = new TextEncoder();

// 把字符串按行切成 chunk，模拟网络分片（真实分片边界不可复现，但 SSE 解析与边界无关）
function makeResponse(chunks, opts) {
  opts = opts || {};
  let i = 0;
  return {
    ok: true,
    status: 200,
    headers: { get: () => 'text/event-stream' },
    body: {
      getReader() {
        return {
          async read() {
            if (opts.errorAt != null && i === opts.errorAt) throw new TypeError('network read failed');
            if (i >= chunks.length) return { done: true, value: undefined };
            return { done: false, value: enc.encode(chunks[i++]) };
          },
          async cancel() {},
          releaseLock() {},
        };
      },
    },
    async text() { return ''; },
  };
}

const results = [];
function check(name, pass, detail) {
  results.push({ name, pass: !!pass, detail: detail === undefined || detail === null ? '' : String(detail) });
}

const cfg = () => ({
  format: 'openai', baseUrl: 'https://jpn.cdn.moxuna.com/v1', model: 'deepseek-flash',
  apiKey: 'test-only', tools: 'native', maxTokens: 8192, contextWindow: 65536,
  temperature: 0, providerId: 'v31-test', rpm: {},
  streamMode: 'native',
});
const msgs = () => [{ role: 'user', content: 'hi', timestamp: 1 }];

async function run(chunks, opts) {
  const calls = { n: 0 };
  let resp = makeResponse(chunks, opts);
  fetchBridge.impl = async function () {
    calls.n++;
    if (opts && opts.rejectAll) throw new TypeError('connect failed');
    return resp;
  };
  // __piTokenFinalize 需要 preflight 初始化的 ledger（真实链路里由 Eg 在请求前调用）
  vm.runInContext('__piTokenPreflight(1, "deepseek-flash", "openai")', sandbox);
  const out = await T.ha(cfg(), 'You are a test.', [], msgs(), true, undefined, () => {});
  return { result: out.result, events: out.events, calls: calls.n };
}

(async () => {
  try {
    // 加载期的 app bootstrap 定时器已被 no-op 掉；回测需要真实定时器做退避重试
    sandbox.setTimeout = sandbox.__realSetTimeout;
    sandbox.clearTimeout = sandbox.__realClearTimeout;
    const textLines = textSse.split('\n').filter(l => l.startsWith('data:'));
    const toolLines = toolSse.split('\n').filter(l => l.startsWith('data:'));

    // 1. 完整文本流
    let r = await run(textSse.split('\n').filter(Boolean).map(l => l + '\n'));
    const types = r.events.map(e => e.type);
    check('T1 完整流 state=ok', r.result.state === 'ok', JSON.stringify(r.result));
    check('T1 完整流无截断标记', !r.result.truncated, 'truncated=' + r.result.truncated);
    check('T1 完整流产出 done 事件', types.includes('done'), types.join(','));
    check('T1 完整流只请求 1 次', r.calls === 1, 'calls=' + r.calls);

    // 2. 有 finish_reason、无 [DONE]（兼容）
    r = await run(textLines.filter(l => !l.includes('[DONE]')).map(l => l + '\n'));
    check('T2 无 [DONE] 但有 finish_reason → ok', r.result.state === 'ok', JSON.stringify(r.result));
    check('T2 不误报截断', !r.result.truncated, 'truncated=' + r.result.truncated);

    // 2b. finish_reason=length（命中 max_tokens）也是上游明确的结束，不是截断
    r = await run(textSse.replace('"finish_reason":"stop"', '"finish_reason":"length"').split('\n').filter(Boolean).map(l => l + '\n'));
    check('T2b finish_reason=length → ok', r.result.state === 'ok', JSON.stringify(r.result));
    check('T2b length 不误报截断', !r.result.truncated, 'truncated=' + r.result.truncated);

    // 3. 内容后直接 EOF（去掉 finish_reason 行与 [DONE]）
    const cutText = textLines.filter(l => !l.includes('[DONE]') && !l.includes('"finish_reason":"stop"'));
    r = await run(cutText.map(l => l + '\n'));
    check('T3 截断 state=error', r.result.state === 'error', JSON.stringify(r.result));
    check('T3 截断标记 truncated', r.result.truncated === true, 'truncated=' + r.result.truncated);
    check('T3 terminal=true（不退化非流式）', r.result.terminal === true, 'terminal=' + r.result.terminal);
    check('T3 只请求 1 次（不重复计费）', r.calls === 1, 'calls=' + r.calls);
    const errEv = r.events.filter(e => e.type === 'error');
    check('T3 有 error 事件', errEv.length === 1, 'errors=' + errEv.length);
    const errPartial = errEv[0] && errEv[0].error;
    const errMsg = (errPartial && errPartial.errorMessage) || String((errEv[0] && errEv[0].reason) || '');
    check('T3 error 文案说明中断', /中断/.test(errMsg), errMsg);
    check('T3 部分消息 stopReason=error', !!(errPartial && errPartial.stopReason === 'error'), errPartial && errPartial.stopReason);
    check('T3 不产出 done 事件', !r.events.some(e => e.type === 'done'), 'has done');
    const partials = r.events.map(e => e.partial).filter(Boolean);
    check('T3 已流出的内容保留', partials.some(p => Array.isArray(p.content) && p.content.some(c => c.type === 'text' && c.text)), 'content');

    // 4. 工具参数中途 EOF（在 closing `"}` 之前截断）
    let cut = toolLines.findIndex(l => l.includes('"arguments":"}"'));
    if (cut < 0) cut = toolLines.findIndex(l => l.includes('"arguments":"}"'));
    check('T4 夹具含工具参数结束分片', cut > 0, 'cut=' + cut);
    r = await run(toolLines.slice(0, cut).map(l => l + '\n'));
    check('T4 工具截断 state=error', r.result.state === 'error', JSON.stringify(r.result));
    check('T4 不产生 toolcall_end（禁止执行残缺参数）', !r.events.some(e => e.type === 'toolcall_end'), 'toolcall_end');
    check('T4 只请求 1 次', r.calls === 1, 'calls=' + r.calls);

    // 5. 读到一半抛错（已收到内容）
    const half = textSse.split('\n').filter(l => l.startsWith('data:')).slice(0, 3).map(l => l + '\n');
    r = await run(half, { errorAt: 3 });
    check('T5 读流抛错 state=error', r.result.state === 'error', JSON.stringify(r.result));
    check('T5 已收到内容 → terminal', r.result.terminal === true, 'terminal=' + r.result.terminal);
    check('T5 不退化非流式（1 次请求）', r.calls === 1, 'calls=' + r.calls);

    // 6. 首字节前网络失败：保留既有退避重试
    vm.runInContext('window.__piRetryCfg = { max: 1, base: 1, factor: 1, cap: 1, jitter: 0, ceiling: 1 };', sandbox);
    r = await run([], { rejectAll: true });
    check('T6 首字节前失败仍重试（max=1 → 2 次）', r.calls === 2, 'calls=' + r.calls);
    check('T6 重试耗尽后 state=error', r.result.state === 'error', JSON.stringify(r.result));
    vm.runInContext('window.__piRetryCfg = undefined;', sandbox);

    // 7. 空流
    r = await run([]);
    check('T7 空流仍为 empty', r.result.state === 'empty', JSON.stringify(r.result));

  } catch (e) {
    check('harness 执行', false, 'exception: ' + (e && e.stack || e));
  }
  console.log(JSON.stringify({ results }, null, 1));
})();
"""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--js", required=True)
    ap.add_argument("--fixtures", default=str(Path(__file__).resolve().parent / "fixtures" / "v31"))
    ap.add_argument("--out", default=None, help="报告输出目录（CI 用）")
    args = ap.parse_args()

    js_path = str(Path(args.js).resolve())
    fix = str(Path(args.fixtures).resolve())
    text = Path(js_path).read_text(encoding="utf-8")

    static = []
    static.append(("S1 旧的无条件 finish 已移除", 'Kn(n) && !Qe(n) && n.finish(u.finish || "stop")' not in text))
    static.append(("S2 k g 返回 truncated 标记", "truncated: !!u.truncated" in text))
    static.append(("S3 Ps 先判 truncated", text.find("h.truncated") >= 0 and text.find("h.truncated") < text.find('{ state: "ok", content: h.content, usedMaxTokens: t.maxTokens }')))
    static.append(("S4 截断走 terminal error", 'state: "error", content: h.content, truncated: !0, terminal: !0' in text))
    static.append(("S5 中断 catch 标记 terminal", 'interrupted: Kn(o),' in text))
    static.append(("S6 v31 版本标记", "__piStreamTruncV31" in text))

    p = subprocess.run(["node", "-e", HARNESS, str(js_path), fix], capture_output=True, text=True, timeout=120)
    if p.returncode not in (0, 2):
        print("harness stderr:", p.stderr[:4000])
    data = None
    if p.stdout.strip():
        try:
            data = json.loads(p.stdout)
        except Exception:
            pass
    if not data:
        print("raw stdout:", p.stdout[:2000])
        print("stderr:", p.stderr[:4000])
        print("FATAL: harness 未产出结果")
        return 3
    if "fatal" in data:
        print("FATAL:", data["fatal"])
        return 2

    rows = data["results"]
    for name, ok in static:
        rows.append({"name": name, "pass": ok, "detail": "static"})
    passed = sum(1 for r in rows if r["pass"])
    print("=== v31 流式截断回测 ===")
    for r in rows:
        print(("[PASS]" if r["pass"] else "[FAIL]"), r["name"], "-", r.get("detail", ""))
    print("\n结果: %d/%d PASS" % (passed, len(rows)))

    if args.out:
        out = Path(args.out)
        out.mkdir(parents=True, exist_ok=True)
        js_name = Path(js_path).name
        md = [
            "# one-agent v31 · 流式截断/中断终态回测报告",
            "",
            "- 产物: `%s`" % js_name,
            "- 上游: `deepseek-flash` @ `jpn.cdn.moxuna.com`（真实 SSE 字节夹具，见 `tests/fixtures/v31/`）",
            "- 结果: **%d/%d PASS**" % (passed, len(rows)),
            "",
            "| 用例 | 结果 | 明细 |",
            "| --- | --- | --- |",
        ]
        for r in rows:
            md.append("| %s | %s | %s |" % (r["name"], "PASS" if r["pass"] else "FAIL", str(r.get("detail", "")).replace("|", "\\|")))
        md += [
            "",
            "## 覆盖点",
            "",
            "1. 完整流（含 `[DONE]`）不误报；有 `finish_reason` 无 `[DONE]`、`finish_reason=length` 均按正常完成。",
            "2. 内容后 EOF（无结束标记）→ `error` + `truncated` + `terminal`，只请求 1 次，保留已流出内容。",
            "3. 工具参数中途 EOF → `error`，**不产生 `toolcall_end`**，禁止带残缺参数执行工具。",
            "4. 读流抛错且已有内容 → `terminal`，不退化非流式重复请求（避免重复计费）。",
            "5. 首字节前失败仍走既有退避重试；空流仍为 `empty`（语义不变）。",
            "",
        ]
        (out / "report.md").write_text("\n".join(md), encoding="utf-8")
        print("report:", out / "report.md")
    return 0 if passed == len(rows) else 1


if __name__ == "__main__":
    raise SystemExit(main())
