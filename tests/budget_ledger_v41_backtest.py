#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v41 会话预算账本回测（真实产物 + 真实 settle/Fg/guard/label）

为什么测这个：
  v40 的预算「已用」只看 `__piUsageTotals(messages)`。真实 `Fg()` 压缩会把
  `agent.state.messages` 换成「摘要 + 保留尾部」，带 usage 的 assistant 消息被丢掉，
  已用额度随之归零 —— 花得越多越容易触发压缩，压缩后又能继续花。
  本回测用真实产物的 `__piUsageSettle()`（每个请求结束都会走）记账，再用真实
  `Fg()` 压一次，验证压缩后预算仍然成立，且不重复计数、不串会话、可持久化。

覆盖：
  T1 静态门禁：账本 helper / settle 记账 / guard+label 读取点 / 会话 id 注入 / 启动恢复
  T2 真实 settle 20 次 → 账本 1400（requests=20）
  T3 真实 Fg 压缩：消息求和下降（前置事实），账本保持全量
  T4 压缩后 guard 仍拦截，used = max(消息, 账本) 不双倍
  T5 账本按会话分桶：切到新会话不受旧会话已用影响
  T6 同一消息重复 settle 只记一次（WeakSet 去重）
  T7 账本落 localStorage 并能恢复，Reset 可清空
  T8 压缩后 label 显示真实已用 + 已用尽标记
  T9 失败请求（billed=0）不记账
  T10 未配置预算：guard 放行且不改 maxTokens（v40 零回归）
  T11 会话桶上限 50，按最近使用裁剪
  T12 消息求和与账本一致时取 max，不出现双倍

用法：
  python3 tests/budget_ledger_v41_backtest.py --js tests/fixtures/legacy-index/index-<hash>.js \
      [--baseline-js tests/fixtures/legacy-index/index-8bb9e939e2.js] [--out reports/budget-ledger-v41]
  传 --baseline-js 时会在旧产物上跑同一套断言，作为「压缩后预算归零」的负向基线记录。
"""
import argparse
import json
import subprocess
import sys
from pathlib import Path

HARNESS = r"""
'use strict';
const fs = require('fs');
const vm = require('vm');
const JS = process.argv[1];
let src = fs.readFileSync(JS, 'utf8');
function noop() {}
const lsStore = new Map();
const storage = {
  getItem: (k) => (lsStore.has(String(k)) ? lsStore.get(String(k)) : null),
  setItem: (k, v) => { lsStore.set(String(k), String(v)); },
  removeItem: (k) => { lsStore.delete(String(k)); },
  clear: () => lsStore.clear(),
  key: (i) => Array.from(lsStore.keys())[i] || null,
  get length() { return lsStore.size; },
};
const el = () => ({ style: {}, dataset: {}, classList: { add: noop, remove: noop, toggle: noop }, appendChild: noop, append: noop, remove: noop, addEventListener: noop, querySelector: () => null, querySelectorAll: () => [], innerHTML: '', textContent: '', children: [], setAttribute: noop, getAttribute: () => null, lastElementChild: null, removeChild: noop, insertBefore: noop });
const doc = { getElementById: () => el(), querySelector: () => el(), querySelectorAll: () => [], createElement: () => el(), createTextNode: (t) => ({ textContent: t }), addEventListener: noop, documentElement: { dataset: {}, style: {} }, body: el(), head: el(), visibilityState: 'visible' };
const win = { addEventListener: noop, removeEventListener: noop, location: { href: 'https://x/', origin: 'https://x' }, localStorage: storage, sessionStorage: storage, matchMedia: () => ({ matches: false, addEventListener: noop }), navigator: { storage: {}, userAgent: 'node' }, crypto: require('crypto').webcrypto, performance: { now: () => Date.now(), getEntriesByType: () => [] }, requestAnimationFrame: () => 0, indexedDB: { open: () => ({ onsuccess: null, onerror: null, onupgradeneeded: null }) }, MutationObserver: class { observe() {} disconnect() {} }, ResizeObserver: class { observe() {} unobserve() {} disconnect() {} } };
win.document = doc;
class ET {}
ET.prototype.addEventListener = noop; ET.prototype.removeEventListener = noop; ET.prototype.dispatchEvent = () => true;
const sb = { console, JSON, Math, Date, Object, Array, String, Number, Boolean, Set, Map, WeakMap, WeakSet, Promise, RegExp, Error, TypeError, RangeError, Symbol, Uint8Array, Int32Array, ArrayBuffer, DataView, TextEncoder, TextDecoder, structuredClone, parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent, URL, URLSearchParams, AbortController, AbortSignal, btoa, atob, setTimeout: () => 0, clearTimeout: noop, setInterval: () => 0, clearInterval: noop, __realSetTimeout: setTimeout, __realClearTimeout: clearTimeout, requestAnimationFrame: () => 0, cancelAnimationFrame: noop, DOMException, window: win, document: doc, navigator: win.navigator, location: win.location, localStorage: storage, sessionStorage: storage, indexedDB: win.indexedDB, crypto: win.crypto, performance: win.performance, matchMedia: win.matchMedia, MutationObserver: win.MutationObserver, ResizeObserver: win.ResizeObserver, Event: class { constructor(t) { this.type = t; } }, CustomEvent: class extends Event {}, EventTarget: ET, Node: class {}, Element: class {}, HTMLElement: class {}, addEventListener: noop, removeEventListener: noop };
const bridge = { impl: null };
sb.__bridge = bridge;
sb.fetch = (...a) => bridge.impl ? bridge.impl(...a) : Promise.reject(new Error('offline'));
sb.self = sb; sb.globalThis = sb;
vm.createContext(sb);
src += `;globalThis.__T={
  Fg: typeof Fg !== 'undefined' ? Fg : null,
  Dt: typeof Dt !== 'undefined' ? Dt : null,
  hn: typeof hn !== 'undefined' ? hn : null,
  et: typeof et !== 'undefined' ? et : null,
  __piUsageTotals: typeof __piUsageTotals !== 'undefined' ? __piUsageTotals : null,
  __piUsageSettle: typeof __piUsageSettle !== 'undefined' ? __piUsageSettle : null,
  __piTokenPreflight: typeof __piTokenPreflight !== 'undefined' ? __piTokenPreflight : null,
  __piTokenAccepted: typeof __piTokenAccepted !== 'undefined' ? __piTokenAccepted : null,
  __piBudgetV40Guard: typeof __piBudgetV40Guard !== 'undefined' ? __piBudgetV40Guard : null,
  __piBudgetV40Label: typeof __piBudgetV40Label !== 'undefined' ? __piBudgetV40Label : null,
  __piBudgetV41Book: typeof __piBudgetV41Book !== 'undefined' ? __piBudgetV41Book : null,
  __piBudgetV41Merge: typeof __piBudgetV41Merge !== 'undefined' ? __piBudgetV41Merge : null,
  __piBudgetV41Accrue: typeof __piBudgetV41Accrue !== 'undefined' ? __piBudgetV41Accrue : null,
  __piBudgetV41Load: typeof __piBudgetV41Load !== 'undefined' ? __piBudgetV41Load : null,
  __piBudgetV41Reset: typeof __piBudgetV41Reset !== 'undefined' ? __piBudgetV41Reset : null,
};`;
try { vm.runInContext(src, sb, { timeout: 30000 }); } catch (e) { console.log(JSON.stringify({ fatal: 'load: ' + e.message })); process.exit(3); }
const T = sb.__T;
sb.setTimeout = sb.__realSetTimeout;
sb.clearTimeout = sb.__realClearTimeout;
const results = [];
function check(name, pass, detail) { results.push({ name, pass: !!pass, detail: String(detail === undefined ? '' : detail).slice(0, 700) }); }
function num(x) { return typeof x === 'number' && isFinite(x) && x > 0 ? x : 0; }
const cfg = () => ({ format: 'openai', baseUrl: 'http://127.0.0.1:1/v1', model: 'deepseek-flash', apiKey: 'test-key', tools: 'native', maxTokens: 1024, contextWindow: 4096, temperature: 0, providerId: 'v41', rpm: {}, streamMode: 'off' });

(async () => {
  try {
    // T1 静态门禁
    const text = src;
    check('T1a 账本 helper 存在', /function __piBudgetV41Merge\(/.test(text) && /function __piBudgetV41Accrue\(/.test(text));
    check('T1b 终态结算后记账', /__piBudgetV41Accrue\(msg, u[^;]*\);/.test(text));
    check('T1c guard 读取 max(消息, 账本)', /__piBudgetV41Merge\(__piUsageTotals\(messages \|\| \[\]\).*?\)/.test(text));
    check('T1d label 读取 max(消息, 账本)', /const __m = __piBudgetV41Merge\(sess.*?\), s = sess \|\| \{\}, used = __m\.billed, cost = __m\.cost;/.test(text));
    check('T1e Eg 注入会话 id', /globalThis\.__piActiveSessionId = \(s && s\.sessionId\) \|\| ""/.test(text));
    check('T1f 启动恢复账本', /globalThis\.__piBudgetV41Load\(\)/.test(text));

    // T2 真实 settle 20 次（每次 billed=70）→ 账本 1400
    sb.__piActiveSessionId = 's1';
    const settled = [];
    for (let i = 0; i < 20; i++) {
      const msg = { role: 'assistant', model: 'deepseek-flash', api: 'openai', content: '回答 ' + i + '：' + '历史内容。'.repeat(20), timestamp: i,
        usage: { input: 30, output: 40, cacheRead: 0, cacheWrite: 0, reasoning: 0 } };
      // 生产路径：请求前 preflight → 终态 settle（这里同样两步走，不绕过真实函数）
      T.__piTokenPreflight(30, 'deepseek-flash', 'openai');
      T.__piTokenAccepted();
      T.__piUsageSettle(msg, cfg());
      settled.push(msg);
    }
    const beforeBilled = T.__piUsageTotals(settled).billed;
    const bookBefore = T.__piBudgetV41Book();
    check('T2 真实 settle ×20 全部入账', beforeBilled === 1400 && bookBefore.billed === 1400 && bookBefore.requests === 20,
      JSON.stringify({ beforeBilled, bookBefore }));

    // T3 真实 Fg 压缩：把同一批消息串成会话树后压缩
    const messages = [];
    for (const m of settled) messages.push({ role: 'user', content: '问题：' + '请继续。'.repeat(10), timestamp: m.timestamp * 2 }, m);
    const sess = T.Dt();
    let parent = null;
    for (const msg of messages) {
      const entry = { id: T.et('e'), parentId: parent, type: 'message', message: msg };
      sess.entries.push(entry); parent = entry.id;
    }
    sess.leafId = parent;
    const agent = { state: { messages: messages.slice() } };
    const ac = { aborted: false, addEventListener() {}, removeEventListener() {} };
    const res = await T.Fg(agent, sess, Object.assign(cfg(), { contextWindow: 4096 }), ac, { force: true });
    const afterTotals = T.__piUsageTotals(agent.state.messages);
    const bookAfter = T.__piBudgetV41Book();
    check('T3a 真实压缩生效且消息求和下降', res.compacted === true && afterTotals.billed < beforeBilled,
      JSON.stringify({ compacted: res.compacted, error: res.error || '', beforeBilled, afterBilled: afterTotals.billed, msgs: agent.state.messages.length }));
    check('T3b 压缩后账本保持全量', bookAfter.billed === beforeBilled && bookAfter.requests === 20,
      JSON.stringify({ bookAfter }));

    // T4 压缩后 guard 仍拦截
    sb.__piBudget = { tokens: beforeBilled };
    const g = T.__piBudgetV40Guard(cfg(), agent.state.messages, 3000, 1024);
    check('T4a 压缩后预算仍拦截', g.ok === false && /预算/.test(String(g.message)),
      JSON.stringify({ ok: g.ok, used: g.used, message: String(g.message).slice(0, 180) }));
    check('T4b used 取 max 不双倍', g.used === beforeBilled, JSON.stringify({ used: g.used, beforeBilled, afterBilled: afterTotals.billed }));

    // T5 会话隔离
    sb.__piActiveSessionId = 's2';
    const g2 = T.__piBudgetV40Guard(cfg(), agent.state.messages, 3000, 1024);
    check('T5 账本按会话分桶（新会话只算自己的消息）', T.__piBudgetV41Book().billed === 0 && g2.used === afterTotals.billed,
      JSON.stringify({ book: T.__piBudgetV41Book(), used: g2.used, afterBilled: afterTotals.billed }));
    sb.__piActiveSessionId = 's1';

    // T6 去重
    const once = { role: 'assistant', content: 'x', usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, billedTokens: 150, promptTokens: 100, costKnown: false, cost: 0 } };
    const b0 = T.__piBudgetV41Book().billed;
    T.__piBudgetV41Accrue(once);
    const b1 = T.__piBudgetV41Book().billed;
    T.__piBudgetV41Accrue(once);
    const b2 = T.__piBudgetV41Book().billed;
    check('T6 同一消息只记一次', b1 === b0 + 150 && b2 === b1, JSON.stringify({ b0, b1, b2 }));

    // T7 持久化 + 恢复 + 清空
    const raw = storage.getItem('pi-budget-spend-v41');
    let keys = 0;
    try { keys = Object.keys(JSON.parse(raw || '{}')).length; } catch (e) {}
    sb.__piBudgetV41Data = Object.create(null);
    const loaded = T.__piBudgetV41Load();
    const afterLoad = T.__piBudgetV41Book().billed;
    check('T7a 账本落 localStorage 且可恢复', !!raw && keys >= 1 && loaded === true && afterLoad === b2,
      JSON.stringify({ keys, loaded, afterLoad, b2 }));
    T.__piBudgetV41Reset('s1');
    check('T7b Reset 清空当前桶并写回', T.__piBudgetV41Book().billed === 0 && !/"s1"/.test(storage.getItem('pi-budget-spend-v41') || ''),
      JSON.stringify({ raw: (storage.getItem('pi-budget-spend-v41') || '').slice(0, 200) }));

    // T8 label 用账本
    // v44 注：这里原来把预算写死 700，因为 v43 的切点让「保留尾部」正好吃掉整个 target
    // （摘要自身的 token 没算进去），压缩后尾部恰好 10 条 × 70 = 700。v44 修正该缺陷后
    // 尾部按「target − 摘要」计算，条数不再是 10。断言改为锚定真实求和（更严格，不是放宽）。
    T.__piBudgetV41Accrue({ role: 'assistant', content: 'y', usage: { input: 30, output: 40, cacheRead: 0, cacheWrite: 0 } });
    const t8used = T.__piUsageTotals(agent.state.messages).billed;
    sb.__piBudget = { tokens: t8used };
    const lab = T.__piBudgetV40Label(T.__piUsageTotals(agent.state.messages));
    check('T8 压缩后 label 显示真实已用并用尽',
      !!lab && t8used > 0 && new RegExp(t8used + '/' + t8used + ' tok').test(lab.text) && /已用尽/.test(lab.text),
      JSON.stringify({ t8used, lab }));

    // T9 无用量不记账
    const beforeNone = T.__piBudgetV41Book().billed;
    const none = T.__piBudgetV41Accrue({ role: 'assistant', content: '', usage: { input: 0, output: 0, billedTokens: 0, source: 'none', costKnown: false, cost: 0 } });
    check('T9 无用量请求不记账', none === null && T.__piBudgetV41Book().billed === beforeNone, JSON.stringify({ beforeNone, after: T.__piBudgetV41Book().billed }));

    // T10 未配置预算零回归
    sb.__piBudget = null;
    const g10 = T.__piBudgetV40Guard(cfg(), agent.state.messages, 3000, 1024);
    check('T10 未配置预算零回归', g10.ok === true && g10.maxTokens === 1024 && g10.limit === 0,
      JSON.stringify({ ok: g10.ok, maxTokens: g10.maxTokens, limit: g10.limit }));

    // T11 桶上限 50
    for (let i = 0; i < 60; i++) {
      sb.__piActiveSessionId = 'bulk-' + i;
      T.__piBudgetV41Accrue({ role: 'assistant', content: 'z', usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 } });
    }
    const stored = JSON.parse(storage.getItem('pi-budget-spend-v41') || '{}');
    check('T11 会话桶裁剪到 50', Object.keys(stored).length <= 50, JSON.stringify({ keys: Object.keys(stored).length }));

    // T12 消息求和 == 账本时不双倍
    sb.__piActiveSessionId = 's3';
    T.__piBudgetV41Accrue({ role: 'assistant', content: 'm', usage: { input: 60, output: 40, cacheRead: 0, cacheWrite: 0 } });
    const same = [{ role: 'user', content: 'q' }, { role: 'assistant', content: 'm', model: 'deepseek-flash', api: 'openai',
      usage: { input: 60, output: 40, cacheRead: 0, cacheWrite: 0, billedTokens: 100, promptTokens: 60, source: 'upstream' } }];
    const merged = T.__piBudgetV41Merge(T.__piUsageTotals(same));
    check('T12 消息与账本一致时取 max', merged.billed === 100, JSON.stringify({ billed: merged.billed, book: merged.ledger }));
  } catch (e) {
    check('harness 执行', false, String(e && e.stack));
  }
  console.log(JSON.stringify({ results }));
  process.exit(0);
})();
"""


def run(js: Path) -> dict:
    proc = subprocess.run(["node", "-e", HARNESS, str(js)], capture_output=True, text=True, timeout=180)
    lines = [l for l in proc.stdout.strip().splitlines() if l.startswith("{")]
    if not lines:
        print(proc.stdout[-3000:])
        print(proc.stderr[-3000:], file=sys.stderr)
        return {"fatal": f"no output (rc={proc.returncode})"}
    return json.loads(lines[-1])


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--js", required=True)
    ap.add_argument("--baseline-js", default="")
    ap.add_argument("--out", default="")
    args = ap.parse_args()

    js = Path(args.js)
    payload = run(js)
    if payload.get("fatal"):
        print("产物加载失败：" + payload["fatal"], file=sys.stderr)
        return 3
    results = payload["results"]
    passed = sum(1 for r in results if r["pass"])

    text = f"# v41 会话预算账本回测 · {js.name}\n\n- 通过：{passed}/{len(results)}\n\n"
    text += "\n".join(
        f"- {'✅' if r['pass'] else '❌'} {r['name']}" + ("" if r["pass"] else f" — `{r['detail'][:500]}`")
        for r in results
    )

    baseline = None
    if args.baseline_js:
        base = Path(args.baseline_js)
        bp = run(base)
        if not bp.get("fatal"):
            bres = bp["results"]
            # 旧产物没有 v41 helper：只关心「压缩后仍放行」这一条负向事实
            base_g = [r for r in bres if r["name"].startswith("T4a") or r["name"].startswith("T3a")]
            baseline = {
                "js": base.name,
                "pass": sum(1 for r in bres if r["pass"]),
                "total": len(bres),
                "results": bres,
                "note": "旧产物无 v41 helper：T1b–T1f/T3b/T4b 必然失败；关键是 T3a（压缩生效）成立而 T4a（压缩后仍拦截）不成立",
            }
            text += f"\n\n## 负向基线 · {base.name}\n\n- 通过：{baseline['pass']}/{baseline['total']}（v41 helper 全部缺失）\n"
            text += "\n".join(
                f"- {'✅' if r['pass'] else '❌'} {r['name']}" for r in bres if r["name"].startswith(("T3a", "T4a"))
            )
            text += f"\n- {baseline['note']}\n"

    print(text)
    if args.out:
        out = Path(args.out)
        out.mkdir(parents=True, exist_ok=True)
        (out / "budget-ledger-v41.md").write_text(text + "\n", encoding="utf-8")
        (out / "budget-ledger-v41.json").write_text(
            json.dumps({"new": results, "baseline": baseline}, ensure_ascii=False, indent=2), encoding="utf-8"
        )
    return 0 if passed == len(results) else 1


if __name__ == "__main__":
    sys.exit(main())
