#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v45 工具输出预算回测（真实产物 × 双产物对照：v44 基线 vs v45）

为什么测这个（真实端点证据见 tests/live_tool_budget_v45.py）：
  产物里 4 处工具结果投影全部是 head-only `slice(0, max)`：
      transformContext 的 context 扩展（默认开启，maxToolChars=5000）
      HookBus `truncate-context` / 内核 `__hbTruncate` / 子代理早期结果
  而工具大输出里「结论」几乎都在尾部（测试最后一行 FAILED、部署日志末尾的报错、
  traceback 的末行）。结果是模型拿到 5000 字成功的日志，看不到最后一行失败，
  只能回答「不知道」或凭开头臆测。

  上游 OpenHands `src/utils/automation-debug-prompt.ts` 正好相反：
    // A traceback's most useful part is the tail (the actual error),
    // so when the captured output is huge we keep the end.
    const MAX_ERROR_CHARS = 4000;
    function keepTail(text, max) { ... return `…(truncated)…\\n${text.slice(text.length - max)}`; }

本回测不 mock 业务函数：两套真实产物分别载入独立 Node vm，用**真实 `qg` + 真实
`transformContext`**（默认扩展 `Ha()`，maxToolChars=5000）投影真实 toolResult，
再从投影结果里做独立 oracle 复算：

  S1 新产物带 `__piToolBudgetV45` 且四处 head-only 调用点全部消失
  S2 基线（负对照）确实四处都是 head-only —— 证明缺陷真实存在
  B1 基线在「尾部才是结论」的输入上丢尾部（负对照，红→绿的前置条件）
  E1 新产物端到端：投影 ≤ 预算，且尾部 FAILED 断言逐字保留
  E2 零回归：未超预算的 toolResult 投影在双产物上逐字节一致
  E3 多 text 块各自投影：两块尾部都保留，总量 ≤ n×预算
  E4 空文本 / 无 toolResult / content 为字符串：双产物行为完全一致（不引入崩溃）
  H1 预算扫描 limit ∈ {200,500,1200,5000,60000}：输出长度恒 ≤ limit
  H2 保真不变量：out.slice(0,H) 与 out 末尾 T 字符都必须是原文逐字切片，
     且 H + 省略 + T == 原文长度（标记里的数字不许编）
  H3 未超限零改动：len ≤ limit 时逐字节相同（5000 / 1 / 0）
  H4 切点不劈代理对：emoji 边界输入不产生 lone surrogate（基线会）
  H5 切点对齐换行：头部止于完整行尾、尾部始于行首
  H6 极小预算（<400）退回纯头部且仍 ≤ limit、不抛异常
  H7 可观测：`__piToolBudgetV45Stat.calls/charsIn/charsKept/dropped` 累计正确
  H8 性能：1MB 输入投影 < 150ms（回归护栏，避免 O(n²)）

用法：
  python3 tests/tool_budget_backtest.py \
      --js tests/fixtures/legacy-index/index-<v45>.js \
      --baseline-js tests/fixtures/legacy-index/index-01cb5d1829.js \
      [--out reports/tool-budget-v45]
"""
import argparse
import json
import re
import subprocess
import sys
from pathlib import Path

HARNESS = r"""
'use strict';
const fs = require('fs');
const vm = require('vm');

function makeCtx(file) {
  const noop = () => {};
  const storage = { getItem: () => null, setItem: noop, removeItem: noop, clear: noop, key: () => null, length: 0 };
  const el = () => ({ style: {}, dataset: {}, classList: { add: noop, remove: noop, toggle: noop }, appendChild: noop, append: noop, remove: noop, addEventListener: noop, querySelector: () => null, querySelectorAll: () => [], innerHTML: '', textContent: '', children: [], setAttribute: noop, getAttribute: () => null, lastElementChild: null, removeChild: noop, insertBefore: noop });
  const doc = { getElementById: () => el(), querySelector: () => el(), querySelectorAll: () => [], createElement: () => el(), createTextNode: (t) => ({ textContent: t }), addEventListener: noop, documentElement: { dataset: {}, style: {} }, body: el(), head: el(), visibilityState: 'visible' };
  const win = { addEventListener: noop, removeEventListener: noop, location: { href: 'https://x/', origin: 'https://x' }, localStorage: storage, sessionStorage: storage, matchMedia: () => ({ matches: false, addEventListener: noop }), navigator: { storage: {}, userAgent: 'node' }, crypto: require('crypto').webcrypto, performance: { now: () => Date.now(), getEntriesByType: () => [] }, requestAnimationFrame: () => 0, indexedDB: { open: () => ({ onsuccess: null, onerror: null, onupgradeneeded: null }) }, MutationObserver: class { observe() {} disconnect() {} }, ResizeObserver: class { observe() {} unobserve() {} disconnect() {} } };
  win.document = doc;
  class ET {}
  ET.prototype.addEventListener = noop; ET.prototype.removeEventListener = noop; ET.prototype.dispatchEvent = () => true;
  const sb = { console, JSON, Math, Date, Object, Array, String, Number, Boolean, Set, Map, WeakMap, WeakSet, Promise, RegExp, Error, TypeError, RangeError, Symbol, Uint8Array, Int32Array, ArrayBuffer, DataView, TextEncoder, TextDecoder, structuredClone, parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent, URL, URLSearchParams, AbortController, AbortSignal, DOMException, btoa, atob, setTimeout: () => 0, clearTimeout: noop, setInterval: () => 0, clearInterval: noop, requestAnimationFrame: () => 0, cancelAnimationFrame: noop, window: win, document: doc, navigator: win.navigator, location: win.location, localStorage: storage, sessionStorage: storage, indexedDB: win.indexedDB, crypto: win.crypto, performance: win.performance, matchMedia: win.matchMedia, MutationObserver: win.MutationObserver, ResizeObserver: win.ResizeObserver, Event: class { constructor(t) { this.type = t; } }, CustomEvent: class {}, EventTarget: ET, addEventListener: noop, removeEventListener: noop, fetch: () => Promise.reject(new Error('offline-test')) };
  sb.self = sb; sb.globalThis = sb;
  vm.createContext(sb);
  let src = fs.readFileSync(file, 'utf8');
  src += `;globalThis.__T={
    qg: typeof qg !== 'undefined' ? qg : null,
    Dt: typeof Dt !== 'undefined' ? Dt : null,
    Ha: typeof Ha !== 'undefined' ? Ha : null,
    tb: typeof __piToolBudgetV45 === 'function' ? __piToolBudgetV45 : null,
    stat: () => { try { return globalThis.__piToolBudgetV45Stat || null; } catch (e) { return null; } },
  };`;
  try { vm.runInContext(src, sb, { timeout: 30000 }); } catch (e) { return { fatal: 'load: ' + (e && e.message) }; }
  return sb;
}

const file = process.argv[2];
const sb = makeCtx(file);
if (sb.fatal) { console.log(JSON.stringify({ fatal: sb.fatal })); process.exit(3); }
const T = sb.__T;
if (!T.qg || !T.Dt || !T.Ha) { console.log(JSON.stringify({ fatal: '产物缺少 qg/Dt/Ha' })); process.exit(3); }

const LIMIT = 5000; // 默认扩展 maxToolChars

// 真实调用链：new qg(fakeHost) → agent.transformContext(msgs, signal)
function makeProjector() {
  const sess = T.Dt();
  sess.id = 'probe'; sess.title = 'probe';
  const cfg = { format: 'openai', baseUrl: 'https://x/v1', model: 'deepseek-flash', apiKey: 'k', tools: 'native', maxTokens: 1024, contextWindow: 65536, temperature: 0, providerId: 'p', rpm: {}, streamMode: 'off' };
  const exts = T.Ha().map((x) => Object.assign({}, x));
  const host = {
    getSession: () => sess, getConfig: () => cfg, getSkills: () => [],
    getMode: () => ({ id: 'coder', name: 'coder', allowedTools: ['read', 'write', 'edit', 'list', 'shell', 'grep', 'find'] }),
    getAgentsMd: () => '', isAutoCompact: () => false,
    onCompact: () => {}, onCompactionState: () => {}, onQueuesChange: () => {},
    getExtensions: () => exts,
    onSave: async () => {}, onError: () => {}, onPreview: () => {}, onFileChange: () => {},
    onEvent: () => {}, onPiEvent: () => {},
  };
  const runner = new T.qg(host);
  const ctxExts = exts.filter((e) => e.enabled && e.trusted && e.kind === 'context')
    .map((e) => ({ id: e.id, max: e.config && e.config.maxToolChars }));
  return {
    ctxExts,
    async project(msgs) {
      const out = await runner.agent.transformContext(msgs, new AbortController().signal);
      const tr = out.filter((m) => m.role === 'toolResult');
      return tr.map((m) => (Array.isArray(m.content) ? m.content.map((c) => (c && c.type === 'text' ? c.text : '')) : [String(m.content)]));
    },
  };
}

const P = makeProjector();

function logs(n) { let s = ''; for (let i = 0; i < n; i++) s += '[log] step ' + i + ' ok: proxy 200 in 12ms\n'; return s; }
const TAIL = 'RUNS 218 passed\nFAILED tests/proxy_backtest.py::test_window_reset - assert 42 == 41\n1 failed\n';
const TAIL_KEY = 'test_window_reset';
const TAIL_ASSERT = 'assert 42 == 41';
const BIG = logs(220) + TAIL;
const SMALL = logs(60);

function msgsFor(blocks) {
  return [
    { role: 'user', content: '刚跑完回测', timestamp: 1 },
    { role: 'assistant', content: [{ type: 'text', text: '跑一下' }, { type: 'toolCall', id: 'c1', name: 'shell', arguments: { code: 'python3 -m pytest -q' } }], timestamp: 2 },
    { role: 'toolResult', toolCallId: 'c1', toolName: 'shell', isError: true, content: blocks.map((t) => ({ type: 'text', text: t })), timestamp: 3 },
    { role: 'user', content: '上次失败是什么？', timestamp: 4 },
  ];
}

(async function main() {
  const res = { file, ctxExts: P.ctxExts, limit: LIMIT, helper: !!T.tb, cases: {}, helperCases: {}, parity: {} };

  async function run(name, blocks) {
    try {
      const blocksOut = await P.project(msgsFor(blocks));
      // out：每个 text 块一条（多块时是二维），flat 便于单块用例断言
      res.cases[name] = { ok: true, orig: blocks.map((b) => b.length), blocks: blocksOut, out: blocksOut.length ? [].concat(...blocksOut) : [] };
    }
    catch (e) { res.cases[name] = { ok: false, err: String((e && e.message) || e) }; }
  }
  await run('big', [BIG]);
  await run('small', [SMALL]);
  await run('exact', ['x'.repeat(LIMIT)]);
  await run('under', ['y'.repeat(LIMIT - 1)]);
  await run('multi', [BIG, logs(210) + 'FAILED tests/second.py::test_other - assert 7 == 8\n']);
  // 基线切点 5000 正好落在 😀 的高位代理上（4999 个 a 之后），必然切出半个 emoji
  await run('emoji', ['a'.repeat(4999) + '\u{1F600}\u{1F600}\u{1F600}' + TAIL]);
  await run('crlf', [(logs(200) + TAIL).replace(/\n/g, '\r\n')]);
  await run('empty', ['']);
  try {
    const out = await P.project([{ role: 'user', content: 'hi', timestamp: 1 }]);
    res.parity.notool = { ok: true, count: out.length };
  } catch (e) { res.parity.notool = { ok: false, err: String((e && e.message) || e) }; }
  try {
    const out = await P.project([{ role: 'toolResult', toolCallId: 'c9', toolName: 'read', content: 'plain-string-content', timestamp: 2 }]);
    res.parity.strcontent = { ok: true, out };
  } catch (e) { res.parity.strcontent = { ok: false, err: String((e && e.message) || e) }; }

  // ── helper 级：预算扫描 / 极小预算 / 未超限零改动 / 性能 ──
  if (T.tb) {
    const tb = T.tb;
    for (const lim of [200, 500, 1200, 5000, 60000]) {
      const out = tb(BIG, lim, 'test-tag');
      res.helperCases['limit_' + lim] = { out, orig: BIG.length };
    }
    res.helperCases.tiny = { out: tb('b'.repeat(3000), 200, 'x'), orig: 3000 };
    res.helperCases.zero_exact = { same: tb('z'.repeat(5000), 5000, 't') === 'z'.repeat(5000) };
    res.helperCases.zero_under = { same: tb('w'.repeat(4999), 5000, 't') === 'w'.repeat(4999) };
    res.helperCases.zero_empty = { same: tb('', 5000, 't') === '' };
    res.helperCases.zero_null = { same: tb(null, 5000, 't') === '' };
    const huge = 'q'.repeat(1024 * 1024) + TAIL;
    const t0 = Date.now();
    const hout = tb(huge, 5000, 'perf');
    res.helperCases.perf = { ms: Date.now() - t0, len: hout.length, tail: hout.indexOf(TAIL_KEY) >= 0 };
    // 统计累计（前面的调用也计过数，这里只看单调增量）
    const before = Object.assign({}, T.stat());
    tb(BIG, 5000, 't'); tb(BIG, 5000, 't'); tb(BIG, 5000, 't');
    const after = Object.assign({}, T.stat());
    res.helperCases.stat = { before, after };
  }

  console.log(JSON.stringify(res));
})();
"""


def lone_surrogate(s: str) -> bool:
    for i, ch in enumerate(s):
        o = ord(ch)
        if 0xD800 <= o <= 0xDBFF:
            if i + 1 >= len(s) or not (0xDC00 <= ord(s[i + 1]) <= 0xDFFF):
                return True
        if 0xDC00 <= o <= 0xDFFF:
            if i == 0 or not (0xD800 <= ord(s[i - 1]) <= 0xDBFF):
                return True
    return False


MARK_RE = re.compile(
    r"…【工具输出预算 v45：原文 (\d+) 字符 / 约 (\d+) 行；保留开头 (\d+) \+ 结尾 (\d+) 字符，"
    r"中间省略 (\d+) 字符 / 约 (\d+) 行"
)


def parse_marker(out: str):
    m = MARK_RE.search(out)
    if not m:
        return None
    return dict(zip(
        ["orig", "origLines", "head", "tail", "omitted", "omitLines"],
        (int(x) for x in m.groups()),
    ))


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--js", required=True)
    ap.add_argument("--baseline-js", required=True)
    ap.add_argument("--out", default="")
    ap.add_argument("--limit", type=int, default=5000)
    args = ap.parse_args()

    new_src = Path(args.js).read_text(encoding="utf-8")
    base_src = Path(args.baseline_js).read_text(encoding="utf-8")

    results = []

    def check(name, ok, detail=""):
        results.append({"name": name, "pass": bool(ok), "detail": str(detail)})

    # ── 静态：调用点是否被统一 ──
    head_only = [
        "l.text.slice(0, r)",
        'String(c.text).slice(0, max)',
        "c.text.slice(0, cfg.toolResultChars)",
    ]
    new_left = [p for p in head_only if p in new_src]
    base_left = [p for p in head_only if p in base_src]
    check("S1 新产物带 __piToolBudgetV45 且四处 head-only 调用点清零",
          "function __piToolBudgetV45(" in new_src and not new_left and new_src.count("__piToolBudgetV45(") >= 5,
          f"marker={'function __piToolBudgetV45(' in new_src} leftovers={new_left} calls={new_src.count('__piToolBudgetV45(')}")
    check("S2 基线（负对照）仍是四处 head-only —— 缺陷真实存在",
          len(base_left) >= 2 and "__piToolBudgetV45" not in base_src,
          f"baseline_head_only={base_left}")

    # ── 跑 node 双产物 ──
    import tempfile
    tmpdir = Path(tempfile.mkdtemp(prefix="tbv45-"))
    harness = tmpdir / "harness.js"
    harness.write_text(HARNESS, encoding="utf-8")
    runs = {}
    for tag, js in (("new", args.js), ("base", args.baseline_js)):
        p = subprocess.run(["node", str(harness), js], capture_output=True, text=True)
        if p.returncode != 0:
            print(f"[fatal] node({tag}) rc={p.returncode}\n{p.stderr[:2000]}")
            return 3
        try:
            runs[tag] = json.loads(p.stdout.strip().splitlines()[-1])
        except Exception as e:  # noqa: BLE001
            print(f"[fatal] node({tag}) 输出无法解析: {e}\n{p.stdout[:800]}\n{p.stderr[:800]}")
            return 3
        if runs[tag].get("fatal"):
            print(f"[fatal] node({tag}): {runs[tag]['fatal']}")
            return 3

    N, B = runs["new"], runs["base"]
    limit = args.limit

    # ── 负对照：基线丢尾部 ──
    bc = B["cases"]["big"]
    b_text = bc["out"][0] if bc.get("ok") else ""
    check("B1 基线在「尾部才是结论」的输入上丢尾部（负对照）",
          bc.get("ok") and TAIL_KEY not in b_text and TAIL_ASSERT not in b_text,
          f"ok={bc.get('ok')} tail_kept={TAIL_KEY in b_text} proj_len={len(b_text)}")

    # ── 端到端：新产物投影 ──
    nc = N["cases"]["big"]
    n_text = nc["out"][0] if nc.get("ok") else ""
    mk = parse_marker(n_text)
    check("E1 端到端：投影 ≤ 预算 且 尾部 FAILED 断言逐字保留",
          nc.get("ok") and len(n_text) <= limit and TAIL_KEY in n_text and TAIL_ASSERT in n_text,
          f"ok={nc.get('ok')} proj_len={len(n_text)} tail={TAIL_KEY in n_text} assert={TAIL_ASSERT in n_text}")
    check("E1b 端到端：开头仍在（头尾同时保真）且标记可数",
          nc.get("ok") and n_text.startswith("[log] step 0 ") and mk is not None,
          f"head={n_text[:16]!r} marker={mk}")

    # 保真不变量：标记数字不许编 —— 用原文独立复算
    if mk is not None and nc.get("ok"):
        orig_len = nc["orig"][0]
        h, t, o = mk["head"], mk["tail"], mk["omitted"]
        check("H2 保真不变量：头部是原文前缀、尾部是原文后缀、H+省略+T==原文长度",
              n_text[:h] == BIG_FIXTURE[:h]
              and n_text[-t:] == BIG_FIXTURE[-t:]
              and h + o + t == orig_len
              and mk["orig"] == orig_len,
              f"H={h} T={t} O={o} sum={h + o + t} orig={orig_len} marker_orig={mk['orig']}")
    else:
        check("H2 保真不变量：头部是原文前缀、尾部是原文后缀、H+省略+T==原文长度", False, "no marker")

    # ── 零回归 ──
    for case in ("small", "exact", "under"):
        a = N["cases"][case]
        b = B["cases"][case]
        same = a.get("ok") and b.get("ok") and a["out"] == b["out"]
        check(f"E2 零回归（{case}）：未超预算时双产物投影逐字节一致",
              same,
              f"same={same} len_new={len(a['out'][0]) if a.get('ok') else '-'} len_base={len(b['out'][0]) if b.get('ok') else '-'}")

    # ── 多块 ──
    m = N["cases"]["multi"]
    check("E3 多 text 块各自投影：两块尾部都保留、总量 ≤ n×预算",
          m.get("ok") and len(m["blocks"]) == 1 and len(m["blocks"][0]) == 2
          and all(len(x) <= limit for x in m["blocks"][0])
          and TAIL_KEY in m["blocks"][0][0] and "test_other" in m["blocks"][0][1],
          f"lens={[len(x) for x in m['blocks'][0]] if m.get('ok') else m}")

    # ── 边界一致（不引入崩溃） ──
    for case in ("empty",):
        a, b = N["cases"][case], B["cases"][case]
        check(f"E4 边界一致（{case}）：双产物输出完全相同",
              a.get("ok") == b.get("ok") and (not a.get("ok") or a["out"] == b["out"]),
              f"new={a} base={b}"[:300])
    check("E4 边界一致（no-toolResult / content 为字符串）：双产物行为完全相同",
          json.dumps(N["parity"], sort_keys=True) == json.dumps(B["parity"], sort_keys=True),
          f"new={json.dumps(N['parity'], ensure_ascii=False)[:160]} base={json.dumps(B['parity'], ensure_ascii=False)[:160]}")

    # ── CRLF ──
    c = N["cases"]["crlf"]
    check("E5 CRLF 输入：尾部保留、长度 ≤ 预算、不抛异常",
          c.get("ok") and len(c["out"][0]) <= limit and TAIL_KEY in c["out"][0],
          f"ok={c.get('ok')} len={len(c['out'][0]) if c.get('ok') else c.get('err')}")

    # ── helper 级 ──
    hc = N.get("helperCases") or {}
    check("H1 预算扫描：limit ∈ {200,500,1200,5000,60000} 输出恒 ≤ limit",
          all(("limit_" + str(l)) in hc and len(hc["limit_" + str(l)]["out"]) <= l
              for l in (200, 500, 1200, 5000, 60000)),
          str({l: len(hc.get("limit_" + str(l), {}).get("out", "")) for l in (200, 500, 1200, 5000, 60000)}))
    check("H3 未超限零改动（5000 / 4999 / 空 / null）",
          hc.get("zero_exact", {}).get("same") and hc.get("zero_under", {}).get("same")
          and hc.get("zero_empty", {}).get("same") and hc.get("zero_null", {}).get("same"),
          str({k: hc.get(k, {}).get("same") for k in ("zero_exact", "zero_under", "zero_empty", "zero_null")}))
    em = N["cases"]["emoji"]
    em_out = em["out"][0] if em.get("ok") else ""
    em_base = B["cases"]["emoji"]
    em_base_out = em_base["out"][0] if em_base.get("ok") else ""
    check("H4 切点不劈代理对：基线切出半个 emoji，新产物无 lone surrogate 且保留尾部",
          em.get("ok") and em_base.get("ok")
          and lone_surrogate(em_base_out) and not lone_surrogate(em_out) and TAIL_KEY in em_out,
          f"new_lone={lone_surrogate(em_out)} base_lone={lone_surrogate(em_base_out)} new_len={len(em_out)} base_len={len(em_base_out)}")
    if mk is not None and nc.get("ok"):
        head_part = n_text[: mk["head"]]
        tail_part = n_text[-mk["tail"]:] if mk["tail"] else ""
        check("H5 切点对齐换行：头部止于整行、尾部始于整行",
              head_part.endswith("\n") and (not tail_part or tail_part.endswith("\n")),
              f"head_tail_repr={head_part[-20:]!r} tail_head_repr={tail_part[:20]!r}")
    tiny = hc.get("tiny", {})
    check("H6 极小预算（200 < 400）退回纯头部且 ≤ limit",
          bool(tiny.get("out")) and len(tiny["out"]) <= 200 and "x]" in tiny["out"],
          f"len={len(tiny.get('out', ''))} tail={tiny.get('out', '')[-24:]!r}")
    st = hc.get("stat", {})
    inc = (st.get("after") and st.get("before")
           and st["after"]["calls"] - st["before"]["calls"] == 3
           and st["after"]["dropped"] > st["before"]["dropped"])
    check("H7 可观测：__piToolBudgetV45Stat 累计 calls/charsIn/charsKept/dropped",
          bool(inc), f"before={st.get('before')} after={st.get('after')}")
    perf = hc.get("perf", {})
    check("H8 性能：1MB 输入投影 < 150ms 且尾部保留",
          perf.get("ms", 9999) < 150 and perf.get("tail") and perf.get("len", 0) <= limit,
          f"ms={perf.get('ms')} len={perf.get('len')} tail={perf.get('tail')}")

    # ── 汇报 ──
    passed = sum(1 for r in results if r["pass"])
    for r in results:
        print(("PASS " if r["pass"] else "FAIL ") + r["name"] + (" · " + r["detail"] if r["detail"] else ""))
    print(f"\n{passed}/{len(results)} 通过 · js={args.js} baseline={args.baseline_js}")

    if args.out:
        od = Path(args.out)
        od.mkdir(parents=True, exist_ok=True)
        (od / "summary.json").write_text(json.dumps(
            {"js": args.js, "baseline": args.baseline_js, "passed": passed, "total": len(results),
             "results": results, "ctxExts": N.get("ctxExts"), "limit": limit},
            ensure_ascii=False, indent=2), encoding="utf-8")
        print("report:", od / "summary.json")

    return 0 if passed == len(results) else 1


# 与 HARNESS 里 BIG 构造保持一致的 Python 侧副本（用于独立复算保真不变量）
def _logs(n: int) -> str:
    return "".join(f"[log] step {i} ok: proxy 200 in 12ms\n" for i in range(n))


TAIL_FIXTURE = "RUNS 218 passed\nFAILED tests/proxy_backtest.py::test_window_reset - assert 42 == 41\n1 failed\n"
BIG_FIXTURE = _logs(220) + TAIL_FIXTURE
TAIL_KEY = "test_window_reset"
TAIL_ASSERT = "assert 42 == 41"


if __name__ == "__main__":
    sys.exit(main())
