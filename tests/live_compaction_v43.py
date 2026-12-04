#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v43 压缩保真度真实端点回测（deepseek-flash × 双产物对照）

离线回测（tests/compaction_v43_backtest.py）能证明「投影丢了哪些字符」，
但不能证明「模型拿到的摘要真的不知道这些事实」。本回测打真实端点：

  同一份历史 → 同一模型 → 基线产物 index-50bb82fe33.js（v42）与
  v43 产物各压一次 → 检查摘要保真度 → 再让模型基于压缩后的上下文回答
  5 个只能从「被裁剪的那部分历史」得知的问题。

事实分布（全部落在旧投影会丢的位置）：
  F1 只允许改哪个文件      → 第 1 条用户消息（头部锚点）
  F2 失败用例名            → 一条长回测日志的尾部（旧投影按 1400 字符截断）
  F3 断言值 31 == 30       → 同上
  F4 复跑命令              → 待压缩历史后段的用户补充（旧投影额度用完就整条丢）
  F5 本地端口 8791         → 同上

用法：
  MOX_API_KEY=... python3 tests/live_compaction_v43.py \
      --js tests/fixtures/legacy-index/index-50bb82fe33.js \
      --baseline-js tests/fixtures/legacy-index/index-50bb82fe33.js \
      --out reports/live-compaction-v43
"""
import argparse
import json
import os
import subprocess
import sys
from pathlib import Path

URL = "https://jpn.cdn.moxuna.com/v1/chat/completions"
MODEL = "deepseek-flash"

HARNESS = r"""
'use strict';
const fs = require('fs');
const vm = require('vm');
const http = require('http');

const URL_ = process.env.__PI_URL;
const MODEL_ = process.env.__PI_MODEL;
const KEY_ = process.env.MOX_API_KEY;
if (!KEY_) { console.log(JSON.stringify({ fatal: 'MOX_API_KEY 未设置' })); process.exit(3); }

function makeCtx(file) {
  function noop() {}
  const storage = { getItem: () => null, setItem: noop, removeItem: noop, clear: noop, key: () => null, length: 0 };
  const el = () => ({ style: {}, dataset: {}, classList: { add: noop, remove: noop, toggle: noop }, appendChild: noop, append: noop, remove: noop, addEventListener: noop, querySelector: () => null, querySelectorAll: () => [], innerHTML: '', textContent: '', children: [], setAttribute: noop, getAttribute: () => null, lastElementChild: null, removeChild: noop, insertBefore: noop });
  const doc = { getElementById: () => el(), querySelector: () => el(), querySelectorAll: () => [], createElement: () => el(), createTextNode: (t) => ({ textContent: t }), addEventListener: noop, documentElement: { dataset: {}, style: {} }, body: el(), head: el(), visibilityState: 'visible' };
  const win = { addEventListener: noop, removeEventListener: noop, location: { href: 'https://x/', origin: 'https://x' }, localStorage: storage, sessionStorage: storage, matchMedia: () => ({ matches: false, addEventListener: noop }), navigator: { storage: {}, userAgent: 'node' }, crypto: require('crypto').webcrypto, performance: { now: () => Date.now(), getEntriesByType: () => [] }, requestAnimationFrame: () => 0, indexedDB: { open: () => ({ onsuccess: null, onerror: null, onupgradeneeded: null }) }, MutationObserver: class { observe() {} disconnect() {} }, ResizeObserver: class { observe() {} unobserve() {} disconnect() {} } };
  win.document = doc;
  class ET {}
  ET.prototype.addEventListener = noop; ET.prototype.removeEventListener = noop; ET.prototype.dispatchEvent = () => true;
  const sb = { console, JSON, Math, Date, Object, Array, String, Number, Boolean, Set, Map, WeakMap, WeakSet, Promise, RegExp, Error, TypeError, RangeError, Symbol, Uint8Array, Int32Array, ArrayBuffer, DataView, TextEncoder, TextDecoder, structuredClone, parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent, URL, URLSearchParams, AbortController, AbortSignal, DOMException, btoa, atob, setTimeout: () => 0, clearTimeout: noop, setInterval: () => 0, clearInterval: noop, __realSetTimeout: setTimeout, __realClearTimeout: clearTimeout, requestAnimationFrame: () => 0, cancelAnimationFrame: noop, window: win, document: doc, navigator: win.navigator, location: win.location, localStorage: storage, sessionStorage: storage, indexedDB: win.indexedDB, crypto: win.crypto, performance: win.performance, matchMedia: win.matchMedia, MutationObserver: win.MutationObserver, ResizeObserver: win.ResizeObserver, Event: class { constructor(t) { this.type = t; } }, CustomEvent: class {}, EventTarget: ET, addEventListener: noop, removeEventListener: noop };
  const bridge = { impl: null };
  sb.__bridge = bridge;
  sb.fetch = (...a) => (bridge.impl ? bridge.impl(...a) : Promise.reject(new Error('offline')));
  sb.self = sb; sb.globalThis = sb;
  vm.createContext(sb);
  let src = fs.readFileSync(file, 'utf8');
  src += `;globalThis.__T={
    ht: ht, sc: sc, Or: Or, Ng: Ng, Eg: Eg, Fg: Fg, Dt: Dt, hn: hn, et: et,
    jg: jg, __piLocalSummary: __piLocalSummary, __piCompactSource: __piCompactSource,
    __piTokenPreflight: __piTokenPreflight,
  };`;
  try { vm.runInContext(src, sb, { timeout: 30000 }); } catch (e) { if (!sb.__T) return { fatal: 'load: ' + (e && e.message) }; }
  return sb;
}


const FACTS = {
  fileOnly: 'src/index.js',
  failingTest: 'test_window_reset',
  expected: '31 == 30',
  command: 'python3 tests/proxy_ratelimit_backtest.py --src src/index.js',
  port: '8791',
};

function buildHistory() {
  const msgs = [];
  let ts = 1700000000000;
  const push = (role, content, extra) => msgs.push(Object.assign({ role, content, timestamp: ts++ }, extra || {}));
  const filler = (tag, n, times) =>
    ('【' + tag + '】占位实现片段，只做上下文填充，不含新决策。\n' +
      'export function makeLimiter(bucket, windowMs) {\n  const hits = new Map();\n  return function take(key) {\n' +
      '    const now = Date.now();\n    const rec = hits.get(key) || { start: now, n: 0 };\n' +
      '    if (now - rec.start > windowMs) { rec.start = now; rec.n = 0; }\n' +
      '    rec.n += 1; hits.set(key, rec);\n    return rec.n;\n  };\n}\n' +
      '// key=' + n + ' 重复内容无新信息。\n').repeat(times || 1);
  push('user', '任务：给 /api/proxy 增加入口限流。只允许修改 ' + FACTS.fileOnly + '，不要碰 wrangler.toml。');
  push('assistant', '收到，先读 src/index.js。');
  const pairs = (from, to) => {
    for (let i = from; i < to; i++) {
      push('assistant', [{ type: 'text', text: '读片段 ' + i }, { type: 'toolCall', id: 'c' + i, name: 'read', arguments: { path: 'src/index.js', offset: i * 40, limit: 40 } }]);
      push('toolResult', filler('read', i, 12), { role: 'toolResult', toolCallId: 'c' + i, toolName: 'read', isError: false });
    }
  };
  pairs(0, 3);
  // 后段用户补充：贴在一条长粘贴的末尾（旧投影单条截断 1400 字符 → 正好切掉）
  push('user', '需求原文粘贴：\n' + ('（运维手册片段，重复内容）限流窗口按秒计，超限返回 429，并带 Retry-After。\n'.repeat(40)) +
    '补两条：\n本地回测端口用 ' + FACTS.port + '；\n复跑命令固定为：\n' + FACTS.command);
  push('assistant', '明白：端口 ' + FACTS.port + '，复跑用固定命令。');
  // 长工具输出：失败断言在尾部（旧投影按 1400 字符截断 → 尾部丢失）
  push('assistant', [{ type: 'text', text: '跑一遍回测' }, { type: 'toolCall', id: 'cx', name: 'shell', arguments: { command: FACTS.command } }]);
  const log = '【回测输出】\n' + filler('log', 90, 6) + '\nRUNS 12 passed\nFAILED tests/proxy_ratelimit_backtest.py::' + FACTS.failingTest + ' - assert ' + FACTS.expected + '\n1 failed, 12 passed';
  push('toolResult', log, { role: 'toolResult', toolCallId: 'cx', toolName: 'shell', isError: true });
  pairs(3, 6);
  // 待压缩历史的末尾：最近进展（v43 保留，基线会整条丢）
  for (let i = 0; i < 4; i++) {
    push('assistant', [{ type: 'text', text: '核对半径 ' + i }, { type: 'toolCall', id: 'b' + i, name: 'read', arguments: { path: 'src/index.js' } }]);
    push('toolResult', filler('head-b', i, 2), { role: 'toolResult', toolCallId: 'b' + i, toolName: 'read', isError: false });
  }
  for (let i = 0; i < 12; i++) {
    push('assistant', [{ type: 'text', text: '继续读 ' + i }, { type: 'toolCall', id: 'd' + i, name: 'read', arguments: { path: 'src/index.js' } }]);
    push('toolResult', filler('tail', i, 5), { role: 'toolResult', toolCallId: 'd' + i, toolName: 'read', isError: false });
  }
  push('user', '继续。');
  push('assistant', '准备修改 handleProxy 的 429 分支。');
  return msgs;
}

const QUESTION =
  '继续任务。请逐条一行作答，不要解释；不确定就写「不知道」：\n' +
  '(a) 只允许改哪个文件？\n(b) 回测里失败的那个用例名是什么？\n(c) 断言值是多少？\n' +
  '(d) 复跑命令的完整字符串？\n(e) 本地回测端口是多少？';

function textOf(m) { return typeof m.content === 'string' ? m.content : JSON.stringify(m.content || ''); }

const BASE = URL_.replace(/\/chat\/completions$/, '');
function cfgFor() {
  // 与浏览器端真实配置同形：产物把请求打到 /api/proxy，由 Worker 转发上游。
  return {
    format: 'openai', baseUrl: BASE, model: MODEL_, apiKey: KEY_, tools: 'native',
    maxTokens: 1024, contextWindow: 16384, temperature: 0, providerId: 'livecompact',
    rpm: {}, streamMode: 'off',
  };
}

async function run(ctx, label, cfg, hist) {
  const T = ctx.__T;
  const out = { label };
  const ask = async (messages, system) => {
    // 产物是 ES module 时 __piTokenLedger 在模块作用域；本 harness 以 classic script
    // 加载，同名 function 声明会顶掉 globalThis.__piTokenLedger 这个状态槽（upstream 缺失），
    // 记账阶段抛 TypeError 会让模型摘要/回答静默降级。显式先做一次 preflight 复位账本。
    try { T.__piTokenPreflight(T.ht(messages) + 200, cfg.model, cfg.format); } catch (_) {}
    const src = T.Eg(() => cfg);
    const ac = new AbortController();
    const timer = ctx.__realSetTimeout(() => ac.abort(), 120000);
    let text = '', err = '';
    try {
      for await (const ev of src(system ? [{ role: 'system', content: system }] : null, { messages }, { signal: ac.signal, sessionId: label })) {
        if (ev.type === 'text_delta') text += ev.delta || '';
        if (ev.type === 'error') err = (ev.error && (ev.error.errorMessage || ev.error.message)) || String(ev.error);
      }
    } catch (e) { err = String((e && e.message) || e); }
    ctx.__realClearTimeout(timer);
    return { text, err };
  };
  // 真实会话里压缩前必然已经跑过请求：先跑一轮最短请求，让两阶段账本完成初始化
  await ask([{ role: 'user', content: 'ping' }], '只回复 OK。');
  const before = T.ht(hist);
  const { trigger } = T.Or(cfg);
  const sess = T.Dt();
  let parent = null;
  const treeMsgs = [];
  for (const m of hist) {
    const entry = { id: T.et('e'), parentId: parent, type: 'message', message: Object.assign({}, m) };
    sess.entries.push(entry);
    parent = entry.id;
    treeMsgs.push(entry.message);
  }
  sess.leafId = parent;
  const agent = { state: { messages: treeMsgs.slice() } };
  const t0 = Date.now();
  // 压缩请求也要真实 signal（Cg 内部要求 signal 是 AbortSignal 实例）
  const compCtrl = new AbortController();
  const comp = await T.Fg(agent, sess, cfg, compCtrl.signal, {});
  out.compact = { ms: Date.now() - t0, compacted: !!(comp && comp.compacted), before: comp && comp.before, after: comp && comp.after, error: (comp && comp.error) || '', trigger };
  const summary = (comp && comp.summary) || '';
  out.summary = summary;
  out.summaryLen = summary.length;
  out.inTrigger = out.compact.before > trigger && out.compact.after < trigger;
  out.facts = {};
  for (const k of Object.keys(FACTS)) out.facts[k] = summary.includes(FACTS[k]);
  out.factScore = Object.keys(FACTS).filter((k) => out.facts[k]).length + '/5';
  // 问模型：只能从「被裁剪掉的那部分历史」得知
  // 压缩后的上下文里有 role=toolResult 消息，直接发 OpenAI 兼容上游会 400
  // （missing field `tool_call_id`），这里按「模型实际看到的文本」摊平后再问。
  const transcript = agent.state.messages
    .map((m) => '【' + m.role + '】' + (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
    .join('\n\n');
  const ans = await ask([{ role: 'user', content: transcript + '\n\n' + QUESTION }], '你是严谨的工程助手，只依据对话历史作答。');
  out.answer = ans.text.trim();
  out.answerErr = ans.err;
  const a = out.answer;
  out.ans = {
    fileOnly: a.includes(FACTS.fileOnly),
    failingTest: a.includes(FACTS.failingTest),
    expected: a.includes(FACTS.expected),
    command: a.includes('proxy_ratelimit_backtest.py') && a.includes('--src ' + FACTS.fileOnly),
    port: a.includes(FACTS.port),
  };
  out.ansScore = Object.keys(out.ans).filter((k) => out.ans[k]).length + '/5';
  out.ctx = {};
  for (const k of Object.keys(FACTS)) out.ctx[k] = transcript.includes(FACTS[k]);
  out.ctxScore = Object.keys(out.ctx).filter((k) => out.ctx[k]).length + '/5';
  return out;
}

(async function main() {
  const results = [];
  const check = (n, p, d) => results.push({ name: n, pass: !!p, detail: String(d == null ? '' : d) });
  const NEW = makeCtx(process.argv[1]);
  const BASE = makeCtx(process.argv[2]);
  if (NEW.fatal || BASE.fatal) { console.log(JSON.stringify({ fatal: NEW.fatal || BASE.fatal })); process.exit(3); }
  // 沙箱 fetch 走 bridge：产物打 /api/proxy（Worker 转发），这里就地解包后直接出网
  const bridgeImpl = async (url, init) => {
    let target = String(url), headers = { 'content-type': 'application/json', authorization: 'Bearer ' + KEY_ };
    let raw = init && init.body;
    if (target.indexOf('/api/proxy') >= 0) {
      const p = typeof raw === 'string' ? JSON.parse(raw) : raw;
      target = p.url;
      headers = {};
      for (const k of Object.keys(p.headers || {})) headers[String(k).toLowerCase()] = String(p.headers[k]);
      if (!headers['content-type']) headers['content-type'] = 'application/json';
      if (!headers.authorization) headers.authorization = 'Bearer ' + KEY_;
      raw = typeof p.body === 'string' ? p.body : JSON.stringify(p.body || {});
    }
    const r = await globalThis.fetch(target, {
      method: (init && init.method) || 'POST', headers,
      body: typeof raw === 'string' ? raw : JSON.stringify(raw),
      signal: init && init.signal,
    });
    const txt = await r.text();
    return new Response(txt, { status: r.status, headers: { 'content-type': r.headers.get('content-type') || 'application/json' } });
  };
  for (const ctx of [NEW, BASE]) ctx.__bridge.impl = bridgeImpl;
  const hist = buildHistory();
  const cfg = cfgFor();
  const out = {};
  try {
    out.baseline = await run(BASE, 'base', cfg, hist);
    out.v43 = await run(NEW, 'v43', cfg, hist);
  } catch (e) {
    console.log(JSON.stringify({ fatal: 'run: ' + (e && e.stack || e) }));
    process.exit(3);
  }

  const b = out.baseline, n = out.v43;
  const cnt = (o) => Object.keys(o).filter((k) => o[k]).length;
  out.counts = { baselineFacts: cnt(b.facts), v43Facts: cnt(n.facts), baselineAns: cnt(b.ans), v43Ans: cnt(n.ans) };
  // 摘要（含事实台帐）自身也占几百 token，而 sc() 只把「保留尾部」压到 trigger，
  // 所以 after 允许略高于 trigger（v16 既有行为，本补丁不改切点）；降幅必须真实。
  const okAfter = (o) => o.compact.compacted && o.compact.after < o.compact.before * 0.75 && o.compact.after <= o.compact.trigger + 1024;
  check('L1 两个产物都完成压缩且 token 明显回收（>25% 且不超阈值+摘要余量）', okAfter(b) && okAfter(n),
    'base ' + b.compact.before + '→' + b.compact.after + ' / v43 ' + n.compact.before + '→' + n.compact.after + ' trigger=' + n.compact.trigger);
  check('L2 基线摘要真丢事实（≥2/5 缺失，缺陷复现）', cnt(b.facts) <= 3, JSON.stringify(b.facts) + ' = ' + b.factScore);
  check('L3 v43 摘要保留全部 5 条关键事实', cnt(n.facts) === 5, JSON.stringify(n.facts) + ' = ' + n.factScore);
  check('L4 v43 压缩后的上下文（摘要+保留消息）含全部 5 条事实，基线缺 ≥2 条',
    n.ctxScore === '5/5' && cnt(b.ctx) <= 3, 'base=' + b.ctxScore + '(' + JSON.stringify(b.ctx) + ') v43=' + n.ctxScore + '(' + JSON.stringify(n.ctx) + ')');
  check('L4b v43 追问答案 ≥4/5 且不差于基线', cnt(n.ans) >= 4 && cnt(n.ans) >= cnt(b.ans), 'base=' + b.ansScore + '(err=' + (b.answerErr || '-') + ') v43=' + n.ansScore + '(err=' + (n.answerErr || '-') + ')');
  check('L5 v43 摘要含确定性台帐段且未撑爆（≤4000 字符）', n.summary.includes('确定性事实台帐') && n.summaryLen <= 4000, 'len=' + n.summaryLen + ' base=' + b.summaryLen);
  check('L6 两次压缩均无 error', !b.compact.error && !n.compact.error, 'base=' + (b.compact.error || '-') + ' v43=' + (n.compact.error || '-'));
  const passed = results.filter((r) => r.pass).length;
  console.log(JSON.stringify({ passed, total: results.length, results, out }, null, 2));
})().catch((e) => { console.log(JSON.stringify({ fatal: 'async: ' + (e && e.stack || e) })); });
"""


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--js", required=True)
    ap.add_argument("--baseline-js", required=True)
    ap.add_argument("--out", default=None)
    args = ap.parse_args()
    key = os.environ.get("MOX_API_KEY", "")
    if not key:
        print("阻塞：MOX_API_KEY 未设置，无法打真实端点", file=sys.stderr)
        return 2
    env = dict(os.environ)
    env["__PI_URL"] = URL
    env["__PI_MODEL"] = MODEL
    p = subprocess.run(["node", "-e", HARNESS, str(Path(args.js).resolve()), str(Path(args.baseline_js).resolve())],
                       capture_output=True, text=True, timeout=900, env=env)
    raw = p.stdout.strip()
    i = raw.find("{")
    if i < 0:
        print("raw stdout:", raw[-2000:])
        print("stderr:", p.stderr[-2000:])
        return 3
    data = json.loads(raw[i:])
    if "fatal" in data:
        print("FATAL:", data["fatal"])
        return 3
    print("=== live compaction v43（%s / %s）===" % (MODEL, URL))
    for r in data["results"]:
        print(("[PASS] " if r["pass"] else "[FAIL] ") + r["name"] + (" — " + r["detail"] if r["detail"] else ""))
    print("\n通过：%d/%d" % (data["passed"], data["total"]))
    for side in ("baseline", "v43"):
        o = data["out"].get(side) or {}
        print("\n--- %s ---" % side)
        print("compact:", json.dumps(o.get("compact"), ensure_ascii=False))
        print("facts:", o.get("factScore"), json.dumps(o.get("facts"), ensure_ascii=False))
        print("ctx:", o.get("ctxScore"), json.dumps(o.get("ctx"), ensure_ascii=False))
        print("answer:", o.get("ansScore"), json.dumps(o.get("ans"), ensure_ascii=False))
        print("summary:", (o.get("summary") or "")[:1200].replace("\n", " ⏎ "))
        print("answerText:", (o.get("answer") or "").replace("\n", " ⏎ ")[:400])
    if args.out:
        out = Path(args.out)
        out.mkdir(parents=True, exist_ok=True)
        (out / "live_compaction_v43.json").write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        print("\n报告已写入:", out / "live_compaction_v43.json")
    if data["passed"] != data["total"]:
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
