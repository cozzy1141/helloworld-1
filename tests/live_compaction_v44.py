#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v44 压缩目标预算真实端点回测（deepseek-flash × 双产物对照）

离线回测（tests/compaction_v44_backtest.py）用固定长度摘要模拟模型输出，
本回测打真实端点，验证真实摘要体积下 v44 的预算是否真的守得住：

  同一份历史 → 同一模型 → v43 基线(index-50bb82fe33.js) 与 v44 各压一次
  → 量 after / target / trigger / Ng(after)
  → 再模拟下一次请求：v44 应该「不再压缩」，基线会「再压一次且几乎零收益」
     （第二次压缩也走真实端点，用请求计数证明它真的多花了一次模型调用）
  → 最后把压缩后的上下文摊平，问模型 5 个只能从旧历史得知的问题。

请求规模：2 个产物 × (ping + 压缩 + 回答) + 基线再压 1 次 ≈ 7 次，串行。

用法：
  MOX_API_KEY=... python3 tests/live_compaction_v44.py \
      --js tests/fixtures/legacy-index/index-50671b93e0.js \
      --baseline-js tests/fixtures/legacy-index/index-50bb82fe33.js \
      --out reports/live-compaction-v44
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

const URL_ = process.env.__PI_URL;
const MODEL_ = process.env.__PI_MODEL;
const KEY_ = process.env.MOX_API_KEY;
if (!KEY_) { console.log(JSON.stringify({ fatal: 'MOX_API_KEY 未设置' })); process.exit(3); }

const NET = { total: 0, compact: 0, chat: 0, status: [], ms: [] };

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
    t44: typeof __piCompactV44Target !== 'undefined' ? __piCompactV44Target : null,
    r44: typeof __piCompactV44Reserve !== 'undefined' ? __piCompactV44Reserve : null,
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
  push('user', '需求原文粘贴：\n' + ('（运维手册片段，重复内容）限流窗口按秒计，超限返回 429，并带 Retry-After。\n'.repeat(40)) +
    '补两条：\n本地回测端口用 ' + FACTS.port + '；\n复跑命令固定为：\n' + FACTS.command);
  push('assistant', '明白：端口 ' + FACTS.port + '，复跑用固定命令。');
  push('assistant', [{ type: 'text', text: '跑一遍回测' }, { type: 'toolCall', id: 'cx', name: 'shell', arguments: { command: FACTS.command } }]);
  const log = '【回测输出】\n' + filler('log', 90, 6) + '\nRUNS 12 passed\nFAILED tests/proxy_ratelimit_backtest.py::' + FACTS.failingTest + ' - assert ' + FACTS.expected + '\n1 failed, 12 passed';
  push('toolResult', log, { role: 'toolResult', toolCallId: 'cx', toolName: 'shell', isError: true });
  pairs(3, 6);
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

const BASE = URL_.replace(/\/chat\/completions$/, '');
function cfgFor() {
  return {
    format: 'openai', baseUrl: BASE, model: MODEL_, apiKey: KEY_, tools: 'native',
    maxTokens: 1024, contextWindow: 16384, temperature: 0, providerId: 'livecompact44',
    rpm: {}, streamMode: 'off',
  };
}

async function ask(ctx, cfg, messages, system, label) {
  const T = ctx.__T;
  try { T.__piTokenPreflight(T.ht(messages) + 400, cfg.model, cfg.format); } catch (_) {}
  const src = T.Eg(() => cfg);
  const ac = new AbortController();
  const timer = ctx.__realSetTimeout(() => ac.abort(), 150000);
  let text = '', err = '';
  try {
    for await (const ev of src(system ? [{ role: 'system', content: system }] : null, { messages }, { signal: ac.signal, sessionId: label })) {
      if (ev.type === 'text_delta') text += ev.delta || '';
      if (ev.type === 'error') err = (ev.error && (ev.error.errorMessage || ev.error.message)) || String(ev.error);
    }
  } catch (e) { err = String((e && e.message) || e); }
  ctx.__realClearTimeout(timer);
  return { text, err };
}

async function run(ctx, label, cfg, hist) {
  const T = ctx.__T;
  const out = { label, has44: typeof T.t44 === 'function' };
  await ask(ctx, cfg, [{ role: 'user', content: 'ping' }], '只回复 OK。', label + '-ping');
  const before = T.ht(hist);
  const { trigger } = T.Or(cfg);
  const target = out.has44 ? T.t44(trigger, false) : null;
  const reserve = out.has44 ? T.r44(target) : null;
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

  const c0 = NET.compact;
  const t0 = Date.now();
  const comp = await T.Fg(agent, sess, cfg, new AbortController().signal, {});
  const ms1 = Date.now() - t0;
  const summary = (comp && comp.summary) || '';
  out.compact = {
    ms: ms1, compacted: !!(comp && comp.compacted), before: comp && comp.before, after: comp && comp.after,
    error: (comp && comp.error) || '', trigger, target, reserve,
    requests: NET.compact - c0, retrim: (comp && comp.retrim) || null,
  };
  out.after = comp && comp.after;
  out.summaryLen = summary.length;
  out.ngAfter = T.Ng(out.after, cfg);
  out.facts = {};
  for (const k of Object.keys(FACTS)) out.facts[k] = summary.includes(FACTS[k]);
  out.factScore = Object.keys(FACTS).filter((k) => out.facts[k]).length + '/5';

  // 模拟下一次请求：线上每个请求都会走 prepareRequest → autoCompact（Ng + leaf 去重）
  const c1 = NET.compact;
  let second = null;
  if (T.Ng(T.ht(agent.state.messages), cfg)) {
    const t1 = Date.now();
    const comp2 = await T.Fg(agent, sess, cfg, new AbortController().signal, {});
    second = {
      ms: Date.now() - t1, before: comp2.before, after: comp2.after,
      gain: comp2.before - comp2.after, requests: NET.compact - c1,
      error: (comp2 && comp2.error) || '',
    };
  }
  out.second = second || { skipped: true, reason: 'Ng(after)=false', requests: NET.compact - c1 };

  // 追问：压缩后的上下文摊平成文本（toolResult 直接发上游会 400）
  const transcript = agent.state.messages
    .map((m) => '【' + m.role + '】' + (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
    .join('\n\n');
  const ans = await ask(ctx, cfg, [{ role: 'user', content: transcript + '\n\n' + QUESTION }], '你是严谨的工程助手，只依据对话历史作答。', label + '-ans');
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
  out.tokens = T.ht(agent.state.messages);
  return out;
}

(async function main() {
  const results = [];
  const check = (n, p, d) => results.push({ name: n, pass: !!p, detail: String(d == null ? '' : d) });
  const NEW = makeCtx(process.argv[1]);
  const BASECTX = makeCtx(process.argv[2]);
  if (NEW.fatal || BASECTX.fatal) { console.log(JSON.stringify({ fatal: NEW.fatal || BASECTX.fatal })); process.exit(3); }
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
    const bodyStr = typeof raw === 'string' ? raw : JSON.stringify(raw);
    NET.total += 1;
    if (bodyStr.indexOf('会话压缩器') >= 0) NET.compact += 1; else NET.chat += 1;
    const t0 = Date.now();
    const r = await globalThis.fetch(target, {
      method: (init && init.method) || 'POST', headers, body: bodyStr, signal: init && init.signal,
    });
    const txt = await r.text();
    NET.ms.push(Date.now() - t0);
    NET.status.push(r.status);
    return new Response(txt, { status: r.status, headers: { 'content-type': r.headers.get('content-type') || 'application/json' } });
  };
  for (const ctx of [NEW, BASECTX]) ctx.__bridge.impl = bridgeImpl;
  const hist = buildHistory();
  const cfg = cfgFor();
  const out = {};
  try {
    out.baseline = await run(BASECTX, 'base', cfg, hist);
    out.v44 = await run(NEW, 'v44', cfg, hist);
  } catch (e) {
    console.log(JSON.stringify({ fatal: 'run: ' + (e && e.stack || e) })); process.exit(3);
  }
  const b = out.baseline, n = out.v44;
  const cnt = (o) => Object.keys(o).filter((k) => o[k]).length;
  out.counts = { baselineFacts: cnt(b.facts), v44Facts: cnt(n.facts), baselineAns: cnt(b.ans), v44Ans: cnt(n.ans) };
  out.net = { total: NET.total, compact: NET.compact, chat: NET.chat, statuses: NET.status, maxMs: Math.max.apply(null, NET.ms.concat([0])), avgMs: Math.round(NET.ms.reduce((a, x) => a + x, 0) / Math.max(1, NET.ms.length)) };

  check('L1 v44 压缩后 after ≤ target < trigger（预算守住）；基线 after > trigger',
    n.compact.compacted && n.after <= n.compact.target && n.compact.target < n.compact.trigger &&
    b.compact.compacted && b.after > b.compact.trigger,
    'v44 ' + n.compact.before + '→' + n.after + ' target=' + n.compact.target + ' trigger=' + n.compact.trigger +
    ' | base ' + b.compact.before + '→' + b.after + ' trigger=' + b.compact.trigger);
  check('L2 v44 Ng(after)=false，基线 Ng(after)=true', n.ngAfter === false && b.ngAfter === true,
    'v44=' + n.ngAfter + ' base=' + b.ngAfter);
  check('L3 v44 下一次请求不再压缩（0 次摘要请求）；基线再压一次且几乎零收益',
    n.second.skipped === true && n.second.requests === 0 &&
    b.second && !b.second.skipped && b.second.requests >= 1 && Math.abs(b.second.gain) < (b.compact.trigger * 0.1),
    'v44=' + JSON.stringify(n.second) + ' base=' + JSON.stringify(b.second));
  check('L4 真实摘要 5/5 事实（v44 未因预算收紧而丢事实）', cnt(n.facts) === 5, JSON.stringify(n.facts) + ' = ' + n.factScore);
  check('L5 压缩后追问答案 ≥4/5 且不差于基线', cnt(n.ans) >= 4 && cnt(n.ans) >= cnt(b.ans),
    'v44=' + n.ansScore + '(err=' + (n.answerErr || '-') + ') base=' + b.ansScore + '(err=' + (b.answerErr || '-') + ')');
  check('L6 压缩后上下文（摘要+保留消息）含全部 5 条事实', n.ctxScore === '5/5', n.ctxScore + ' ' + JSON.stringify(n.ctx));
  check('L7 无压缩错误、无 http 非 200', !b.compact.error && !n.compact.error && NET.status.every((s) => s === 200),
    'base=' + (b.compact.error || '-') + ' v44=' + (n.compact.error || '-') + ' status=' + JSON.stringify(NET.status));
  check('L8 请求预算内（≤ 10 次真实请求，串行）', NET.total <= 10, 'total=' + NET.total + ' compact=' + NET.compact + ' chat=' + NET.chat);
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
    print("=== live compaction v44（%s）===" % MODEL)
    for r in data["results"]:
        print(("[PASS] " if r["pass"] else "[FAIL] ") + r["name"] + (" — " + r["detail"] if r["detail"] else ""))
    print("\n通过：%d/%d" % (data["passed"], data["total"]))
    net = data["out"].get("net", {})
    print("网络：total=%s compact=%s chat=%s avgMs=%sms maxMs=%sms" % (
        net.get("total"), net.get("compact"), net.get("chat"), net.get("avgMs"), net.get("maxMs")))
    b, n = data["out"]["baseline"], data["out"]["v44"]
    print("\n基线：%d→%d（target=%s trigger=%s）Ng=%s 事实=%s 答案=%s 第二次=%s" % (
        b["compact"]["before"], b["after"], b["compact"]["target"], b["compact"]["trigger"], b["ngAfter"],
        b["factScore"], b["ansScore"], json.dumps(b["second"], ensure_ascii=False)))
    print("v44 ：%d→%d（target=%s trigger=%s reserve=%s rebased=%s capped=%s）Ng=%s 事实=%s 答案=%s 第二次=%s" % (
        n["compact"]["before"], n["after"], n["compact"]["target"], n["compact"]["trigger"],
        n["compact"]["reserve"], (n["compact"]["retrim"] or {}).get("rebased"), (n["compact"]["retrim"] or {}).get("capped"),
        n["ngAfter"], n["factScore"], n["ansScore"], json.dumps(n["second"], ensure_ascii=False)))
    if args.out:
        out = Path(args.out)
        out.mkdir(parents=True, exist_ok=True)
        (out / "live_compaction_v44.json").write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        print("\n报告已写入:", out / "live_compaction_v44.json")
    return 0 if data["passed"] == data["total"] else 1


if __name__ == "__main__":
    sys.exit(main())
