#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · compact 扩展回测器（测真实产物，不重写副本）

两件事：
  1) compact 是否默认开启：默认扩展列表 Ha() / 默认 state.autoCompact /
     __piCompactExtEnabled() / isAutoCompact 组合逻辑。
  2) 是否生效能压缩文本：从实际产物 JS 中导出真实的 Fg / sc / ht /
     __piLocalSummary / __piCompactSource / Or 函数，在 Node vm 里构造
     超长消息列表，验证 Fg 能把 before token 压到 after、compacted=true，
     且摘要保留用户目标/文件路径等关键信息；并验证模型摘要失败时
     __piLocalSummary 兜底仍保证压缩成功。

方法：把整个主 JS 作为纯脚本加载进 Node vm，末尾追加导出钩子把模块作用域
内的函数挂到 globalThis.__T，从而在测试里调用到产物中的真实函数。

用法：
  python3 tests/compact_backtest.py --js tests/fixtures/legacy-index/index-999dec157f.js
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

// —— 最小浏览器全局 mock：只要让模块顶层不抛错即可，函数逻辑用真实产物 ——
function noop() {}
const listeners = {};
class MutationObserverMock {
  observe() {} disconnect() {} takeRecords() { return []; }
}
class ResizeObserverMock { observe() {} unobserve() {} disconnect() {} }
class CustomEventMock extends globalThis.Event {}
function EventTargetMock() {}
EventTargetMock.prototype.addEventListener = function(){};
EventTargetMock.prototype.removeEventListener = function(){};
EventTargetMock.prototype.dispatchEvent = function(){ return true; };
const documentMock = {
  getElementById: () => null,
  querySelector: () => null,
  querySelectorAll: () => [],
  createElement: () => ({ style: {}, append(){}, addEventListener: noop, remove(){} }),
  addEventListener: noop,
  documentElement: { dataset: {}, style: {} },
  body: { append(){} },
  visibilityState: 'visible',
};
const storageMock = {
  getItem: () => null, setItem: noop, removeItem: noop, clear: noop,
  key: () => null, length: 0,
};
const windowMock = {
  addEventListener: noop, removeEventListener: noop,
  location: { href: 'https://agent.stickland.top/', origin: 'https://agent.stickland.top', reload: noop },
  localStorage: storageMock, sessionStorage: storageMock,
  matchMedia: () => ({ matches: false, addEventListener: noop }),
  navigator: { storage: {}, sendBeacon: () => true, userAgent: 'node' },
  crypto: require('crypto').webcrypto,
  performance: { getEntriesByType: () => [], now: () => Date.now() },
  setTimeout: (fn) => 0, clearTimeout: noop,
  setInterval: () => 0, clearInterval: noop,
  requestAnimationFrame: () => 0,
  fetch: () => Promise.reject(new Error('offline-test')),
  indexedDB: { open: () => ({ onsuccess: null, onerror: null, onupgradeneeded: null }) },
  __piTiktoken: null,
  MutationObserver: MutationObserverMock, ResizeObserver: ResizeObserverMock,
};
windowMock.document = documentMock;
const sandbox = {
  console, JSON, Math, Date, Object, Array, String, Number, Boolean, Set, Map,
  MutationObserver: MutationObserverMock, ResizeObserver: ResizeObserverMock,
  Event: class { constructor(t){ this.type=t; } }, CustomEvent: CustomEventMock,
  EventTarget: EventTargetMock,
  Node: class {}, Element: class {}, HTMLElement: class {}, HTMLButtonElement: class {},
  WeakMap, WeakSet, Promise, RegExp, Error, TypeError, RangeError,
  Uint8Array, Uint16Array, ArrayBuffer, TextEncoder, TextDecoder,
  parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent,
  setTimeout: windowMock.setTimeout, clearTimeout: noop,
  setInterval: windowMock.setInterval, clearInterval: noop,
  requestAnimationFrame: noop, cancelAnimationFrame: noop,
  fetch: windowMock.fetch,
  window: windowMock,
  document: documentMock,
  navigator: windowMock.navigator,
  location: windowMock.location,
  localStorage: storageMock,
  sessionStorage: storageMock,
  indexedDB: windowMock.indexedDB,
  crypto: windowMock.crypto,
  performance: windowMock.performance,
  matchMedia: windowMock.matchMedia,
  self: windowMock,
  globalThis: null, // 稍后设为 sandbox 自身
  addEventListener: noop, removeEventListener: noop,
};
sandbox.globalThis = sandbox;
sandbox.self = sandbox;
vm.createContext(sandbox);

// 末尾追加导出钩子：把模块作用域内的真实函数挂到 sandbox.__T
src += `
;globalThis.__T = {
  Ha: typeof Ha !== 'undefined' ? Ha : null,
  __piCompactExtEnabled: typeof __piCompactExtEnabled !== 'undefined' ? __piCompactExtEnabled : null,
  __piLocalSummary: typeof __piLocalSummary !== 'undefined' ? __piLocalSummary : null,
  __piCompactSource: typeof __piCompactSource !== 'undefined' ? __piCompactSource : null,
  sc: typeof sc !== 'undefined' ? sc : null,
  ht: typeof ht !== 'undefined' ? ht : null,
  Or: typeof Or !== 'undefined' ? Or : null,
  Ng: typeof Ng !== 'undefined' ? Ng : null,
  Fg: typeof Fg !== 'undefined' ? Fg : null,
  Dt: typeof Dt !== 'undefined' ? Dt : null,
  hn: typeof hn !== 'undefined' ? hn : null,
  et: typeof et !== 'undefined' ? et : null,
  defaultState: (function(){
    try {
      if (typeof ji !== 'undefined') {
        var s = ji();
        return { autoCompact: s.autoCompact, extCount: (s.extensions||[]).length,
                 compactInState: (s.extensions||[]).some(function(x){ return x && x.id === 'compact' && x.enabled && x.trusted; }) };
      }
    } catch(e) { return { error: String(e && e.message) }; }
    return null;
  })(),
};
`;

try {
  vm.runInContext(src, sandbox, { timeout: 15000 });
} catch (e) {
  // 顶层若有 DOM 相关副作用抛错，只要导出钩子已执行即可继续
  if (!sandbox.__T) {
    console.log(JSON.stringify({ fatal: 'vm load failed: ' + (e && e.message) }));
    process.exit(2);
  }
}

(async function main() {
const T = sandbox.__T || {};
const results = [];
function check(name, cond, detail) {
  results.push({ name, pass: !!cond, detail: detail || '' });
}

// ===== A. 默认开启 =====
const exts = (T.Ha && T.Ha()) || [];
const compact = exts.find((x) => x && x.id === 'compact');
check('A1 compact 扩展存在于默认列表', !!compact, compact ? compact.name : 'missing');
check('A2 compact 默认 enabled', !!(compact && compact.enabled === true), 'enabled=' + (compact && compact.enabled));
check('A3 compact 默认 trusted', !!(compact && compact.trusted === true), 'trusted=' + (compact && compact.trusted));
check('A4 compact 为 builtin', !!(compact && compact.origin === 'builtin'), 'origin=' + (compact && compact.origin));
check('A5 compact kind=prompt', !!(compact && compact.kind === 'prompt'), 'kind=' + (compact && compact.kind));
const ds = T.defaultState || {};
check('A6 默认 state.autoCompact=true', ds.autoCompact === true, 'autoCompact=' + ds.autoCompact + (ds.error ? ' err=' + ds.error : ''));
check('A6b 默认 state 含 compact 开启', ds.compactInState === true, 'compactInState=' + ds.compactInState);
// __piCompactExtEnabled：无 w 时应回退 true；这里 sandbox 内 w 可能被定义，兼容两种情况
let extEnabled = true;
if (T.__piCompactExtEnabled) {
  try { extEnabled = T.__piCompactExtEnabled(); } catch (e) { extEnabled = 'error:' + e.message; }
}
check('A7 __piCompactExtEnabled() 开启', extEnabled === true, 'value=' + extEnabled);
// isAutoCompact 组合 = autoCompact && extEnabled
const isAuto = (ds.autoCompact === true) && (extEnabled === true);
check('A8 isAutoCompact 组合为开', isAuto, 'autoCompact(' + ds.autoCompact + ') && extEnabled(' + extEnabled + ')');

// ===== B. 本地摘要纯函数 =====
const sampleMsgs = [
  { role: 'user', content: '请修复 src/index.js 里的登录 bug，并更新 README.md 文档', timestamp: 1 },
  { role: 'assistant', content: '好的，我先查看相关文件', timestamp: 2 },
  { role: 'user', content: '记得把修改写入 /workspace/one-agent/public/app.tsx', timestamp: 3 },
  { role: 'assistant', content: '已完成第一处修改', timestamp: 4 },
  { role: 'user', content: '还有 config.json 需要调整', timestamp: 5 },
];
const summary = T.__piLocalSummary ? T.__piLocalSummary(sampleMsgs) : '';
check('B1 本地摘要非空', !!summary && summary.length > 20, 'len=' + summary.length);
check('B2 摘要含用户目标', /用户目标|目标/.test(summary), summary.slice(0, 60));
check('B3 摘要保留文件路径', /index\.js|app\.tsx|README\.md|config\.json/.test(summary), 'paths found');
check('B4 摘要标注降级来源', /本地摘要|降级/.test(summary), 'fallback marker');

// ===== C. 真实压缩 Fg（模型摘要失败 → 本地兜底）=====
// 构造一个合法会话树节点数组。Fg 依赖 ht/sc（纯），or/Bm/mt/hn（会话树）。
// 由于真正跑 or/Bm 需要完整会话树 helper，这里用一个轻量但结构兼容的会话对象，
// 并让 Cg 走离线失败路径（window.fetch reject）触发本地摘要兜底。
// —— 先验证纯逻辑层：sc 能算出要压缩的消息数，ht 能估 token ——
const cfg = { contextWindow: 4096, maxTokens: 1024, model: 'test-model', format: 'openai-chat' };
const thr = T.Or ? T.Or(cfg) : null;
check('C1 Or 触发阈值合理', thr && thr.trigger > 0 && thr.reserve > 0, JSON.stringify(thr));
// 造 40 条较长消息，使 token 超过阈值
const longMsgs = [];
for (let i = 0; i < 40; i++) {
  longMsgs.push({ role: i % 2 === 0 ? 'user' : 'assistant',
    content: ('消息 ' + i + '：' + '这是一段用于测试上下文压缩的较长文本，包含关键决策与文件路径 /workspace/one-agent/src/index.js。').repeat(12),
    timestamp: i });
}
const beforeTokens = T.ht ? T.ht(longMsgs) : 0;
const cut = T.sc ? T.sc(longMsgs, thr ? thr.trigger : 4096) : 0;
check('C2 长消息 token 超过阈值', T.Ng ? T.Ng(beforeTokens, cfg) : beforeTokens > (thr ? thr.trigger : 4096),
  'before=' + beforeTokens + ' trigger=' + (thr && thr.trigger));
check('C3 sc 算出待压缩条数>0', cut > 0 && cut < longMsgs.length, 'cut=' + cut + '/' + longMsgs.length);
// __piCompactSource 裁剪后仍保留内容且限量
const srcMsgs = T.__piCompactSource ? T.__piCompactSource(longMsgs.slice(0, cut), cfg) : [];
check('C4 压缩输入裁剪生效', srcMsgs.length > 0 && srcMsgs.length <= cut, 'srcMsgs=' + srcMsgs.length);

// ===== D. 端到端：真实调用产物 Fg() 完成一次压缩 =====
let e2e = { ok: false };
try {
  if (T.Fg && T.Dt && T.hn && T.et) {
    // 构造线性会话树（入口：Dt()），逐条把消息作为子节点串成链
    const sess = T.Dt();
    let parent = null;
    const msgs = [];
    for (let i = 0; i < 40; i++) {
      const entry = {
        id: T.et('e'), parentId: parent, type: 'message',
        message: {
          role: i % 2 === 0 ? 'user' : 'assistant',
          content: ('端到端压缩测试消息 ' + i + '：关键决策见 /workspace/one-agent/src/index.js，' +
                    '需要保留用户目标与文件路径。').repeat(10),
          timestamp: i,
        },
      };
      sess.entries.push(entry);
      parent = entry.id;
      msgs.push(entry.message);
    }
    sess.leafId = parent;
    // Fg 第一个参数是 agent-like：state.messages；第二个参数是 session
    const agent = { state: { messages: msgs.slice() } };
    const before = T.ht(msgs);
    const ac = { aborted: false };
    const res = await T.Fg(agent, sess, cfg, ac, { force: true });
    const after = res && typeof res.after === 'number' ? res.after : T.ht(agent.state.messages);
    e2e = {
      ok: !!(res && res.compacted === true),
      compacted: res && res.compacted,
      before: res && res.before,
      after: res && res.after,
      summaryLen: res && res.summary ? res.summary.length : 0,
      error: res && res.error ? res.error : '',
      entriesAfter: sess.entries.length,
      hasCompactionNode: sess.entries.some((x) => x.type === 'compaction'),
    };
    check('D1 Fg 返回 compacted=true', e2e.ok, 'compacted=' + e2e.compacted + ' err=' + e2e.error);
    check('D2 压缩后 token 下降', !!(res && res.after < res.before), 'before=' + (res&&res.before) + ' after=' + (res&&res.after));
    check('D3 会话新增 compaction 节点', e2e.hasCompactionNode, 'entries=' + e2e.entriesAfter);
    check('D4 摘要保留关键信息', !!(res && /摘要|目标|index\.js/.test(res.summary || '')), 'summaryLen=' + e2e.summaryLen);
  } else {
    check('D1 Fg 可用', false, 'Fg/Dt/hn/et 未导出');
  }
} catch (e) {
  check('D1 Fg 端到端执行', false, 'exception: ' + (e && e.message));
  e2e.error = String(e && e.message);
}

console.log(JSON.stringify({
  e2e,
  env: { compactCount: exts.length, trigger: thr },
  results,
  summaryPreview: summary.slice(0, 200),
}, null, 2));
})().catch(function(e){ console.log(JSON.stringify({ fatal: 'async error: ' + (e && e.message) })); });
"""

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--js", required=True)
    args = ap.parse_args()
    js_path = str(Path(args.js).resolve()).replace("\\", "\\\\").replace("'", "\\'")
    harness = HARNESS.replace("process.argv[2]", "'" + js_path + "'")
    p = subprocess.run(["node", "-e", harness],
                       capture_output=True, text=True, timeout=60)
    if p.returncode not in (0, 2):
        print("harness stderr:", p.stderr)
        raise SystemExit(p.returncode)
    try:
        data = json.loads(p.stdout)
    except Exception:
        print("raw stdout:", p.stdout)
        print("stderr:", p.stderr)
        raise SystemExit(3)
    if "fatal" in data:
        print("FATAL:", data["fatal"])
        raise SystemExit(2)
    results = data["results"]
    passed = sum(1 for r in results if r["pass"])
    print("=== compact 回测结果 ===")
    for r in results:
        print(("[PASS]" if r["pass"] else "[FAIL]"), r["name"], "-", r["detail"])
    print("\n摘要预览:\n" + data.get("summaryPreview", ""))
    print("\n结果: %d/%d PASS" % (passed, len(results)))
    if passed != len(results):
        raise SystemExit(1)

if __name__ == "__main__":
    main()
