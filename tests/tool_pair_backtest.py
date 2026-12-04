#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v46 出站工具消息配对修复回测（真实产物 × 双产物对照）

缺陷（真实端点已复现，见 tests/live_tool_pair_v46.py）：
  `ss()` 是唯一的线上 payload 构造点（主对话 / 压缩摘要 / 连通性探针 / 工具支持探针 /
  标题生成全部经过它），它把内核消息直接摊平，不做 tool_call ↔ tool_result 配对校验。
  内核真实存在三形态的「不配对历史」，同一上游端点分别 400（永久性，用户每次提问都失败）：

    ① assistant(tool_calls c1,c2,c3) 只有 c1 结果 —— 停止/中止在批次中间
       （`Om()`/`Lm()` 里 `if (i?.aborted) break;`；子代理/长程任务固定 sequential）
    ② assistant(tool_calls) 后直接 user（零结果）—— 流式在 toolCall 之后 error/aborted
    ③ 孤立 / 重复的 toolResult —— 压缩切头、会话导入、分支切换

  端点实测（deepseek-flash，2026-11-19）：
    缺结果 → 400 "An assistant message with 'tool_calls' must be followed by tool messages …"
    零结果 → 400 同上；孤立 → 400 "Messages with role 'tool' must be a response to a preceding …"
    重复   → 400 同上（同 id 第二条被当成无父响应）

本回测不 mock 业务函数：两套真实产物分别载入独立 Node vm，用**真实 `ss()`** 构造
线上 payload、**真实 `$m()/Om()/Lm()`** 跑工具批次，独立 oracle 逐条复算配对约束。

  S1 新产物带 `__piToolPairV46`，且 `ss()` 入口只调用一次（幂等锚点）
  S2 基线（负对照）无该 helper —— 证明缺陷真实存在
  B1-B4 基线在四类不配对历史上产出非法 payload（负对照，红→绿的前置条件）
  E1 零结果 → 每个 toolCall 恰好 1 条 tool 响应，内容如实说明「未执行/被中止」
  E2 部分结果（3 调用 1 结果）→ 补齐 2 条，顺序紧跟 assistant
  E3 孤立 toolResult（无父）→ 降级为 user 文本，原内容逐字保留，wire 里无孤儿 tool
  E4 重复 toolResult（同 id 两条）→ wire 里恰好 1 条，第二条内容保留为 user 文本
  E5 合法多轮（2 调用 2 结果 + 前后 user）→ 与基线 payload **逐字节一致**（零回归）
  E6 幂等：对同一历史连续构造两次，payload 与统计一致（第二次不再补）
  E7 不污染输入：出站修复不改 `agent.state.messages`（JSON 快照前后一致）
  E8 真实 `$m()` + sequential + 中止 → 批次只回 1 条结果的缺陷状态，出站自动补齐
  E9 真实 `$m()` + parallel + 第 2 次 start 即中止 → 同上补齐
  E10 交错多块：assistant(c1) → c1 → assistant(c2,c3) → c2 → user → c3 补在 user 之前
  E11 缺 `toolCallId` 的 toolResult → 降级为 user，wire 不出现 `undefined` 字段
  E12 prompt 协议模式（tools:"prompt"）同样受保护（内核消息层修复，格式无关）
  E13 anthropic 格式：tool_use 与 tool_result 数量/ id 一致（跨 provider 同样修）
  E14 空 / 非数组 / 未知 role：不抛异常，未知 role 原样保留
  E15 2000 条消息 < 150ms（回归护栏，避免 O(n²)）

用法：
  python3 tests/tool_pair_backtest.py \
      --js tests/fixtures/legacy-index/index-<v46>.js \
      --baseline-js tests/fixtures/legacy-index/index-10b4d2a6ac.js \
      [--out reports/tool-pair-v46]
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

function makeCtx(file) {
  const noop = () => {};
  const storage = { getItem: () => null, setItem: noop, removeItem: noop, clear: noop, key: () => null, length: 0 };
  const el = () => ({ style: {}, dataset: {}, classList: { add: noop, remove: noop, toggle: noop }, appendChild: noop, append: noop, remove: noop, addEventListener: noop, querySelector: () => null, querySelectorAll: () => [], innerHTML: '', textContent: '', children: [], setAttribute: noop, getAttribute: () => null, lastElementChild: null, removeChild: noop, insertBefore: noop });
  const doc = { getElementById: () => el(), querySelector: () => el(), querySelectorAll: () => [], createElement: () => el(), createTextNode: (t) => ({ textContent: t }), addEventListener: noop, documentElement: { dataset: {}, style: {} }, body: el(), head: el(), visibilityState: 'visible' };
  const win = { addEventListener: noop, removeEventListener: noop, location: { href: 'https://x/', origin: 'https://x' }, localStorage: storage, sessionStorage: storage, matchMedia: () => ({ matches: false, addEventListener: noop }), navigator: { storage: {}, userAgent: 'node' }, crypto: require('crypto').webcrypto, performance: { now: () => Date.now(), getEntriesByType: () => [] }, requestAnimationFrame: () => 0, indexedDB: { open: () => ({ onsuccess: null, onerror: null, onupgradeneeded: null }) }, MutationObserver: class { observe() {} disconnect() {} }, ResizeObserver: class { observe() {} unobserve() {} disconnect() {} } };
  win.document = doc;
  class ET {}
  ET.prototype.addEventListener = noop; ET.prototype.removeEventListener = noop; ET.prototype.dispatchEvent = () => true;
  const sb = { console, JSON, Math, Date, Object, Array, String, Number, Boolean, Set, Map, WeakMap, WeakSet, Promise, RegExp, Error, TypeError, RangeError, Symbol, Uint8Array, Int32Array, ArrayBuffer, DataView, TextEncoder, TextDecoder, structuredClone, parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent, URL, URLSearchParams, AbortController, AbortSignal, DOMException, btoa, atob, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: noop, requestAnimationFrame: () => 0, cancelAnimationFrame: noop, window: win, document: doc, navigator: win.navigator, location: win.location, localStorage: storage, sessionStorage: storage, indexedDB: win.indexedDB, crypto: win.crypto, performance: win.performance, matchMedia: win.matchMedia, MutationObserver: win.MutationObserver, ResizeObserver: win.ResizeObserver, Event: class { constructor(t) { this.type = t; } }, CustomEvent: class {}, EventTarget: ET, addEventListener: noop, removeEventListener: noop, fetch: () => Promise.reject(new Error('offline-test')) };
  sb.self = sb; sb.globalThis = sb;
  vm.createContext(sb);
  let src = fs.readFileSync(file, 'utf8');
  src += `;globalThis.__T={
    ss: typeof ss !== 'undefined' ? ss : null,
    batch: typeof $m !== 'undefined' ? $m : null,
    pair: typeof __piToolPairV46 === 'function' ? __piToolPairV46 : null,
    stat: () => { try { return globalThis.__piToolPairV46Stat || null; } catch (e) { return null; } },
  };`;
  try { vm.runInContext(src, sb, { timeout: 30000 }); } catch (e) { return { fatal: 'load: ' + (e && e.message) }; }
  return sb;
}

const file = process.argv[1];
const sb = makeCtx(file);
if (sb.fatal) { console.log(JSON.stringify({ fatal: sb.fatal })); process.exit(3); }
const T = sb.__T;
if (!T.ss) { console.log(JSON.stringify({ fatal: '产物缺少 ss()' })); process.exit(3); }

const CFG_OA = { format: 'openai', baseUrl: 'https://x/v1', model: 'deepseek-flash', apiKey: 'k', tools: 'native', maxTokens: 1024, temperature: 0 };
const CFG_PROMPT = { ...CFG_OA, tools: 'prompt' };
const CFG_ANTH = { format: 'anthropic', baseUrl: 'https://x/v1', model: 'claude', apiKey: 'k', tools: 'native', maxTokens: 1024, temperature: 0 };
const TOOLS = [{ name: 'read', description: 'read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }];

function tc(id, name, args) { return { type: 'toolCall', id, name, arguments: args || {} }; }
function asst(blocks) { return { role: 'assistant', content: blocks, timestamp: 10 }; }
function tr(id, name, text, extra) { return Object.assign({ role: 'toolResult', toolCallId: id, toolName: name, content: [{ type: 'text', text }], timestamp: 20 }, extra || {}); }
const SYS = { role: 'system', content: 'you are an agent' };
const U = (s) => ({ role: 'user', content: s, timestamp: 1 });

const CASES = {
  zero: [SYS, U('读三个文件'), asst([tc('c1', 'read', { path: 'a' }), tc('c2', 'read', { path: 'b' })]), U('继续')],
  partial: [SYS, U('读三个文件'), asst([tc('c1', 'read', { path: 'a' }), tc('c2', 'read', { path: 'b' }), tc('c3', 'read', { path: 'c' })]), tr('c1', 'read', 'A-CONTENT'), U('继续')],
  orphan: [SYS, U('hi'), asst([{ type: 'text', text: '好的' }]), tr('zz', 'read', 'ORPHAN-CONTENT'), U('继续')],
  dup: [SYS, U('hi'), asst([tc('c1', 'read', { path: 'a' })]), tr('c1', 'read', 'FIRST'), tr('c1', 'read', 'SECOND'), U('继续')],
  valid: [SYS, U('读两个文件'), asst([{ type: 'text', text: '读取中' }, tc('c1', 'read', { path: 'a' }), tc('c2', 'read', { path: 'b' })]), tr('c1', 'read', 'A'), tr('c2', 'read', 'B'), U('总结'), asst([{ type: 'text', text: '总结如下' }]), U('继续')],
  interleaved: [SYS, U('开始'), asst([tc('c1', 'read', { path: 'a' })]), tr('c1', 'read', 'A'), asst([tc('c2', 'read', { path: 'b' }), tc('c3', 'read', { path: 'c' })]), tr('c2', 'read', 'B'), U('继续')],
  noid: [SYS, U('hi'), asst([{ type: 'text', text: 'ok' }]), { role: 'toolResult', toolName: 'read', content: [{ type: 'text', text: 'NO-ID' }], timestamp: 20 }, U('继续')],
  weird: [SYS, U('hi'), { role: 'custom', content: 'x', timestamp: 2 }, U('继续')],
};

const res = { file, helper: !!T.pair, cases: {}, wire: {}, stats: {} };

function build(msgs, cfg) {
  const out = T.ss(cfg || CFG_OA, 'you are an agent', TOOLS, msgs, false);
  return out && out.body ? out.body : { error: 'no body' };
}
function oaWire(msgs) { return build(msgs).messages || []; }
function oaSummary(msgs) {
  const w = oaWire(msgs);
  return w.map((m) => ({ role: m.role, id: m.tool_call_id || null, calls: (m.tool_calls || []).map((c) => c.id), text: typeof m.content === 'string' ? m.content : null }));
}

for (const k of Object.keys(CASES)) {
  try {
    const before = JSON.stringify(CASES[k]);
    const wire = oaSummary(CASES[k]);
    const after = JSON.stringify(CASES[k]);
    res.cases[k] = { ok: true, wire, inputUnchanged: before === after, raw: build(CASES[k]).messages };
  } catch (e) { res.cases[k] = { ok: false, err: String((e && e.message) || e) }; }
}

// 零回归：合法历史 payload 原样（与基线逐字节对比由 python 侧做）
try { res.wire.validFull = JSON.stringify(build(CASES.valid)); } catch (e) { res.wire.validFull = 'ERR ' + e.message; }
try { res.wire.validPrompt = JSON.stringify(build(CASES.valid, CFG_PROMPT)); } catch (e) { res.wire.validPrompt = 'ERR ' + e.message; }
try { res.wire.validAnthropic = JSON.stringify(build(CASES.valid, CFG_ANTH)); } catch (e) { res.wire.validAnthropic = 'ERR ' + e.message; }

// 非 openai 格式 / prompt 协议
try {
  const p = build(CASES.zero, CFG_PROMPT);
  res.cases.zeroPrompt = { ok: true, wire: (p.messages || []).map((m) => ({ role: m.role, id: m.tool_call_id || null, text: typeof m.content === 'string' ? m.content.slice(0, 40) : null })) };
} catch (e) { res.cases.zeroPrompt = { ok: false, err: String(e.message) }; }
try {
  const a = build(CASES.zero, CFG_ANTH);
  const blocks = (a.messages || []).reduce((acc, m) => acc.concat(Array.isArray(m.content) ? m.content : []), []);
  res.cases.zeroAnthropic = { ok: true, uses: blocks.filter((b) => b.type === 'tool_use').map((b) => b.id), results: blocks.filter((b) => b.type === 'tool_result').map((b) => b.tool_use_id) };
} catch (e) { res.cases.zeroAnthropic = { ok: false, err: String(e.message) }; }

// 幂等
try {
  const a = JSON.stringify(build(CASES.partial));
  const b = JSON.stringify(build(CASES.partial));
  res.wire.idempotent = a === b;
} catch (e) { res.wire.idempotent = false; }

// 空 / 非法
try { res.cases.empty = { ok: true, same: T.ss(CFG_OA, 's', [], [], false).body.messages.length === 1 }; } catch (e) { res.cases.empty = { ok: false, err: String(e.message) }; }

// ── 真实工具批次：中止发生在批次中间（内核真实缺陷路径）──
const toolSlow = { name: 'read', description: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } } }, execute: async (id, args) => { await new Promise((r) => setTimeout(r, 120)); return { content: [{ type: 'text', text: 'CONTENT-' + args.path }] }; } };
const toolFast = { name: 'grep', description: 'grep', parameters: { type: 'object', properties: { q: { type: 'string' } } }, execute: async () => ({ content: [{ type: 'text', text: 'HIT' }] }) };
const ctx = { tools: [toolSlow, toolFast], messages: [] };
function batchAssistant() { return { role: 'assistant', content: [{ type: 'text', text: '读取三个文件' }, tc('c1', 'read', { path: 'a' }), tc('c2', 'grep', { q: 'x' }), tc('c3', 'read', { path: 'c' })] }; }

async function runBatch(mode) {
  const ac = new AbortController();
  const assistant = batchAssistant();
  let starts = 0;
  const emit = async (ev) => {
    if (ev.type === 'tool_execution_start') {
      starts++;
      if (mode === 'seq' && starts === 1) setTimeout(() => ac.abort(), 20);
      if (mode === 'par' && starts === 2) ac.abort();
    }
  };
  const r = await T.batch(ctx, assistant, { toolExecution: mode === 'seq' ? 'sequential' : 'parallel' }, ac.signal, emit);
  const got = r.messages.map((m) => m.toolCallId);
  const msgs = [SYS, U('读取三个文件'), assistant, ...r.messages, U('继续')];
  return { got, wire: oaSummary(msgs), inputHasToolCalls: assistant.content.filter((c) => c.type === 'toolCall').length };
}

(async () => {
  for (const mode of ['seq', 'par']) {
    try { res['batch_' + mode] = await runBatch(mode); }
    catch (e) { res['batch_' + mode] = { err: String((e && e.message) || e) }; }
  }

  // 性能：2000 条合法历史
  try {
    const many = [SYS];
    for (let i = 0; i < 500; i++) {
      many.push(U('q' + i));
      many.push({ role: 'assistant', content: [{ type: 'text', text: 'a' + i }, tc('k' + i, 'read', { path: 'f' + i })] });
      many.push(tr('k' + i, 'read', 'R' + i));
    }
    const t0 = Date.now();
    const body = build(many);
    res.perf = { ms: Date.now() - t0, count: body.messages.length };
  } catch (e) { res.perf = { err: String(e.message) }; }

  res.stats.final = T.stat();
  console.log(JSON.stringify(res));
})();
"""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--js", required=True)
    ap.add_argument("--baseline-js")
    ap.add_argument("--out")
    args = ap.parse_args()

    def run(js: str) -> dict:
        p = subprocess.run([os.environ.get("NODE", "node"), "-e", HARNESS, js],
                           capture_output=True, text=True, timeout=300)
        out = (p.stdout or "").strip().splitlines()
        if not out:
            print(p.stderr[-3000:], file=sys.stderr)
            raise SystemExit(f"harness 无输出（exit={p.returncode}）")
        return json.loads(out[-1])

    new = run(args.js)
    if new.get("fatal"):
        print("FATAL:", new["fatal"], file=sys.stderr)
        return 3
    base = run(args.baseline_js) if args.baseline_js else None

    checks = []

    def check(name: str, ok: bool, detail: str = ""):
        checks.append({"name": name, "ok": bool(ok), "detail": detail})

    def pairing_ok(entries) -> bool:
        """独立 oracle：按线上顺序复算配对约束（OpenAI 语义）。"""
        open_ids, answered = [], set()
        for e in entries:
            if e["role"] == "assistant":
                if set(open_ids) - answered:
                    return False
                open_ids, answered = list(e["calls"]), set()
            elif e["role"] == "tool":
                if not e["id"] or e["id"] not in open_ids or e["id"] in answered:
                    return False
                answered.add(e["id"])
            elif e["role"] in ("user", "system"):
                if set(open_ids) - answered:
                    return False
                open_ids, answered = [], set()
        return not (set(open_ids) - answered)

    def dangling_ids(entries):
        open_ids, answered = [], set()
        miss = []
        for e in entries:
            if e["role"] == "assistant":
                miss += [i for i in open_ids if i not in answered]
                open_ids, answered = list(e["calls"]), set()
            elif e["role"] == "tool" and e["id"] in open_ids:
                answered.add(e["id"])
            elif e["role"] in ("user", "system"):
                miss += [i for i in open_ids if i not in answered]
                open_ids, answered = [], set()
        return miss + [i for i in open_ids if i not in answered]

    # ── 静态门禁 ──
    src = Path(args.js).read_text(encoding="utf-8")
    check("S1 新产物含 __piToolPairV46", "function __piToolPairV46(" in src)
    check("S1b ss() 入口调用一次", src.count("s = __piToolPairV46(s);") == 1,
          f"count={src.count('s = __piToolPairV46(s);')}")
    check("S1c helper 在顶层（文件末尾）", src.rstrip().endswith("}") and src.rfind("function __piToolPairV46(") > src.rfind("function ss("))
    check("S1d 运行时导出 helper", new.get("helper") is True)
    if base:
        bsrc = Path(args.baseline_js).read_text(encoding="utf-8")
        check("S2 基线无配对修复（负对照）", "__piToolPairV46" not in bsrc and "s = __piToolPairV46" not in bsrc)

    # ── 缺陷形态：新产物必须配对合法 ──
    for case, want_tools in (("zero", 2), ("partial", 3), ("orphan", 0), ("dup", 1), ("interleaved", 3), ("noid", 0), ("valid", 2)):
        r = new["cases"].get(case, {})
        check(f"E1[{case}] 构造成功", r.get("ok") is True, str(r.get("err", ""))[:160])
        if not r.get("ok"):
            continue
        w = r["wire"]
        tools = [e for e in w if e["role"] == "tool"]
        check(f"E1[{case}] 配对约束成立", pairing_ok(w), json.dumps(w, ensure_ascii=False)[:300])
        check(f"E1[{case}] tool 响应数 = {want_tools}", len(tools) == want_tools, f"实际 {len(tools)}")
        check(f"E1[{case}] 输入未被改写", r["inputUnchanged"] is True)

    # 合成结果的措辞要如实（不是伪造输出）
    zero = new["cases"]["zero"]["raw"]
    synth = [m for m in zero if m.get("role") == "tool"]
    check("E1b 合成结果 isError 语义/文案如实",
          len(synth) == 2 and all("中止" in (m.get("content") or "") for m in synth)
          and "CONTENT" not in (synth[0].get("content") or ""), str(synth)[:200])
    # 合成的 tool 消息必须紧跟 assistant（位置）
    roles = [m.get("role") for m in zero]
    ai = roles.index("assistant")
    check("E1c 合成结果紧跟 assistant", roles[ai + 1:ai + 3] == ["tool", "tool"], str(roles))

    # 孤立/重复：内容不丢
    orphan_raw = new["cases"]["orphan"]["raw"]
    joined = json.dumps(orphan_raw, ensure_ascii=False)
    check("E3 孤立结果内容逐字保留（降级为 user）", "ORPHAN-CONTENT" in joined and '"tool"' not in joined)
    dup_raw = new["cases"]["dup"]["raw"]
    dup_joined = json.dumps(dup_raw, ensure_ascii=False)
    check("E4 重复结果只留一条 tool，第二条内容保留", "FIRST" in dup_joined and "SECOND" in dup_joined
          and len([m for m in dup_raw if m.get("role") == "tool"]) == 1, dup_joined[:300])
    noid = json.dumps(new["cases"]["noid"]["raw"], ensure_ascii=False)
    check("E11 缺 toolCallId 时不产出 undefined 字段", "NO-ID" in noid and "undefined" not in noid)

    # 交错顺序：c3 的合成结果必须出现在第二条 user 之前
    inter = new["cases"]["interleaved"]["raw"]
    seq = [(m.get("role"), m.get("tool_call_id")) for m in inter]
    tail = seq[-4:]
    check("E10 交错块：c3 合成结果插在 user 之前（序列 assistant,tool(c2),tool(c3),user）",
          len(tail) == 4 and tail[0][0] == "assistant" and tail[1] == ("tool", "c2")
          and tail[2][0] == "tool" and tail[2][1] not in (None, "c2") and tail[3][0] == "user", str(seq))

    # ── 零回归：合法历史 payload 逐字节一致 ──
    if base:
        for key in ("validFull", "validPrompt", "validAnthropic"):
            check(f"E5 零回归[{key}] 与基线逐字节一致",
                  new["wire"].get(key) == base["wire"].get(key),
                  "新/旧 payload 不同")
        for case in ("valid",):
            check(f"E5b 零回归[{case}] wire 摘要一致",
                  new["cases"][case]["wire"] == base["cases"][case]["wire"])
        # 负对照：基线在缺陷形态上必然非法
        check("B1 基线[zero] 缺结果", dangling_ids(base["cases"]["zero"]["wire"]) != [])
        check("B2 基线[partial] 缺 2 条", sorted(dangling_ids(base["cases"]["partial"]["wire"])) == ["c2", "c3"])
        check("B3 基线[orphan] 孤儿 tool 未被降级", any(e["role"] == "tool" for e in base["cases"]["orphan"]["wire"]))
        check("B4 基线[dup] 重复 tool 未被去重", len([e for e in base["cases"]["dup"]["wire"] if e["role"] == "tool"]) == 2)
        check("B5 基线[interleaved] 缺 c3", dangling_ids(base["cases"]["interleaved"]["wire"]) == ["c3"])

    # ── 幂等 / 输入不变 ──
    check("E6 幂等：两次构造 payload 相同", new["wire"].get("idempotent") is True)

    # ── 真实工具批次（内核真实中止路径）──
    for mode in ("seq", "par"):
        b = new.get("batch_" + mode, {})
        check(f"E8[{mode}] 批次返回结果数 < 3（缺陷真实存在）", isinstance(b.get("got"), list) and len(b["got"]) < 3, str(b.get("got")))
        if b.get("wire"):
            check(f"E8[{mode}] 出站补齐后配对合法", pairing_ok(b["wire"]), json.dumps(b["wire"], ensure_ascii=False)[:300])
            check(f"E8[{mode}] 出站 tool 响应数 = 3",
                  len([e for e in b["wire"] if e["role"] == "tool"]) == 3)

    # ── 其它格式 ──
    zp = new["cases"].get("zeroPrompt", {})
    check("E12 prompt 协议模式：补齐 2 条 tool 响应",
          zp.get("ok") and len([e for e in zp.get("wire", []) if e["role"] == "tool"]) == 2, str(zp)[:200])
    za = new["cases"].get("zeroAnthropic", {})
    check("E13 anthropic：tool_use 与 tool_result 一一对应",
          za.get("ok") and sorted(za.get("uses", [])) == sorted(za.get("results", [])) and len(za.get("uses", [])) == 2, str(za)[:200])

    # ── 边界 ──
    check("E14 空消息不抛异常", new["cases"].get("empty", {}).get("ok") is True)
    check("E14b 未知 role 不引入伪造工具消息（与基线同形）",
          not [e for e in new["cases"]["weird"]["wire"] if e["role"] == "tool"]
          and new["cases"]["weird"]["wire"] == (base["cases"]["weird"]["wire"] if base else new["cases"]["weird"]["wire"]),
          str(new["cases"]["weird"]["wire"]))
    perf = new.get("perf", {})
    check("E15 2000 条历史构造 < 150ms", isinstance(perf.get("ms"), int) and perf["ms"] < 150, str(perf))

    st = new.get("stats", {}).get("final") or {}
    check("E16 统计可观测（synthesized > 0）", isinstance(st, dict) and st.get("synthesized", 0) > 0, str(st))

    ok = sum(1 for c in checks if c["ok"])
    total = len(checks)
    if args.out:
        out = Path(args.out)
        out.mkdir(parents=True, exist_ok=True)
        (out / "result.json").write_text(json.dumps({"checks": checks, "new": new, "baseline": base},
                                                    ensure_ascii=False, indent=1), encoding="utf-8")
        md = [f"# v46 工具消息配对回测\n", f"- 新产物：`{args.js}`", f"- 基线：`{args.baseline_js}`",
              f"- 结果：**{ok}/{total} PASS**\n", "| # | 检查 | 结果 | 说明 |", "|---|---|---|---|"]
        for i, c in enumerate(checks, 1):
            md.append(f"| {i} | {c['name']} | {'PASS' if c['ok'] else 'FAIL'} | {c['detail'][:120]} |".rstrip())
        (out / "report.md").write_text("\n".join(md) + "\n", encoding="utf-8")
    for c in checks:
        if not c["ok"]:
            print(f"FAIL {c['name']} {c['detail']}", file=sys.stderr)
    print(f"{ok}/{total} PASS")
    return 0 if ok == total else 1


if __name__ == "__main__":
    sys.exit(main())
