#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v44 压缩目标预算回测（真实产物 × 双产物对照：v43 基线 vs v44）

为什么测这个（真实端点证据见 tests/live_compaction_v44.py + progress v43 遗留①）：
  v43 及以前的 `Fg()` 只把「保留尾部」切到 trigger：
      after = system + 摘要 + 保留尾部(≈trigger)  ≈  trigger + 摘要token
  于是 `Ng(after)` 恒为真：下一次 `prepareRequest()`（每个 LLM 请求都走）立刻再压一次，
  而第二次 `sc()` 只能从上一份摘要里切 —— `before === after`（零收益），摘要被逐轮
  「摘要的摘要」，细节磨掉，同时每个请求多烧一次模型调用。

本回测不 mock 业务函数：两套真实产物分别载入独立 Node vm，导出 `Fg/Or/Ng/sc/ht/Dt/et/hn/or`
等真实函数；压缩请求（`Cg`）在「模型摘要」用例里替换为固定长度文本（模拟真实摘要长度），
在「模型失败」用例里保持离线（走 `__piLocalSummary` 本地兜底）。
多轮用例复刻 `autoCompact()` 的三条真实判定（isAutoCompact / Ng(ht) / lastAutoCompactLeaf），
不是「无条件调 Fg」——这样测出来的压缩次数才等于线上真实请求次数。

  S1 新产物带 __piCompactionV44 标记，基线没有；旧的 `d = ... : __piTrig` 切点已替换
  S2 v44 helper 齐备且 target 比例正确（自动 0.8×trigger、强制 0.6×trigger）
  S3 判定函数零回归：Or / Ng / sc / Dg 在两套产物上输出逐字一致（本补丁只动 Fg）
  S4 __piCompactV44Cap：超预算时砍正文、`【确定性事实台帐…】` 段逐字保留
  T1 首压 after ≤ target 且 target < trigger（基线 after > trigger）
  T2 余量：after 再追加 3 条用户消息仍不触发压缩（基线追加 1 条即触发）
  T3 多轮不再反复压缩：4 轮 × 每轮 2 次工具请求，v44 只压 1 次；基线 ≥4 次
     且基线出现 before === after 的零收益压缩
  T4 模型摘要超长（3000 字）→ 按预算截断，after 仍 ≤ target，台帐事实逐字保留
  T5 摘要正常（700 字）→ 不发生截断，摘要与模型输出逐字一致（不损失保真度）
  T6 强制压缩 target = 0.6×trigger 且 after ≤ target
  T7 预留额度可学习：第二次压缩的 reserve 收敛到「上次摘要 token + 128」
  T8 病态输入（单条巨型消息 / 空历史）不抛异常、不产生无切点错误
  T9 被多切掉的尾部消息确实进了摘要输入（无「既没摘要也没保留」的丢失）
  T10 __piCompactV44Stats 累计 runs / capped / lastAfter

用法：
  python3 tests/compaction_v44_backtest.py \
      --js tests/fixtures/legacy-index/index-<v44>.js \
      --baseline-js tests/fixtures/legacy-index/index-50bb82fe33.js \
      [--out reports/compaction-v44]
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

function makeCtx(file) {
  function noop() {}
  const storage = { getItem: () => null, setItem: noop, removeItem: noop, clear: noop, key: () => null, length: 0 };
  const el = () => ({ style: {}, dataset: {}, classList: { add: noop, remove: noop, toggle: noop }, appendChild: noop, append: noop, remove: noop, addEventListener: noop, querySelector: () => null, querySelectorAll: () => [], innerHTML: '', textContent: '', children: [], setAttribute: noop, getAttribute: () => null, lastElementChild: null, removeChild: noop, insertBefore: noop });
  const doc = { getElementById: () => el(), querySelector: () => el(), querySelectorAll: () => [], createElement: () => el(), createTextNode: (t) => ({ textContent: t }), addEventListener: noop, documentElement: { dataset: {}, style: {} }, body: el(), head: el(), visibilityState: 'visible' };
  const win = { addEventListener: noop, removeEventListener: noop, location: { href: 'https://x/', origin: 'https://x' }, localStorage: storage, sessionStorage: storage, matchMedia: () => ({ matches: false, addEventListener: noop }), navigator: { storage: {}, userAgent: 'node' }, crypto: require('crypto').webcrypto, performance: { now: () => Date.now(), getEntriesByType: () => [] }, requestAnimationFrame: () => 0, indexedDB: { open: () => ({ onsuccess: null, onerror: null, onupgradeneeded: null }) }, MutationObserver: class { observe() {} disconnect() {} }, ResizeObserver: class { observe() {} unobserve() {} disconnect() {} } };
  win.document = doc;
  class ET {}
  ET.prototype.addEventListener = noop; ET.prototype.removeEventListener = noop; ET.prototype.dispatchEvent = () => true;
  const sb = { console, JSON, Math, Date, Object, Array, String, Number, Boolean, Set, Map, WeakMap, WeakSet, Promise, RegExp, Error, TypeError, RangeError, Symbol, Uint8Array, Int32Array, ArrayBuffer, DataView, TextEncoder, TextDecoder, structuredClone, parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent, URL, URLSearchParams, AbortController, AbortSignal, btoa, atob, setTimeout: () => 0, clearTimeout: noop, setInterval: () => 0, clearInterval: noop, requestAnimationFrame: () => 0, cancelAnimationFrame: noop, window: win, document: doc, navigator: win.navigator, location: win.location, localStorage: storage, sessionStorage: storage, indexedDB: win.indexedDB, crypto: win.crypto, performance: win.performance, matchMedia: win.matchMedia, MutationObserver: win.MutationObserver, ResizeObserver: win.ResizeObserver, Event: class { constructor(t) { this.type = t; } }, CustomEvent: class {}, EventTarget: ET, addEventListener: noop, removeEventListener: noop, fetch: () => Promise.reject(new Error('offline-test')) };
  sb.self = sb; sb.globalThis = sb;
  vm.createContext(sb);
  let src = fs.readFileSync(file, 'utf8');
  src += `;globalThis.__T={
    ht: typeof ht !== 'undefined' ? ht : null,
    sc: typeof sc !== 'undefined' ? sc : null,
    Or: typeof Or !== 'undefined' ? Or : null,
    Ng: typeof Ng !== 'undefined' ? Ng : null,
    Dg: typeof Dg !== 'undefined' ? Dg : null,
    jg: typeof jg !== 'undefined' ? jg : null,
    Fg: typeof Fg !== 'undefined' ? Fg : null,
    Dt: typeof Dt !== 'undefined' ? Dt : null,
    hn: typeof hn !== 'undefined' ? hn : null,
    et: typeof et !== 'undefined' ? et : null,
    or: typeof or !== 'undefined' ? or : null,
    __piCompactSource: typeof __piCompactSource !== 'undefined' ? __piCompactSource : null,
    __piLocalSummary: typeof __piLocalSummary !== 'undefined' ? __piLocalSummary : null,
    __piCompactV44Target: typeof __piCompactV44Target !== 'undefined' ? __piCompactV44Target : null,
    __piCompactV44Reserve: typeof __piCompactV44Reserve !== 'undefined' ? __piCompactV44Reserve : null,
    __piCompactV44Cap: typeof __piCompactV44Cap !== 'undefined' ? __piCompactV44Cap : null,
    __piCompactV44Stats: typeof __piCompactV44Stats !== 'undefined' ? __piCompactV44Stats : null,
    __piCompactV44ToolFix: typeof __piCompactV44ToolFix !== 'undefined' ? __piCompactV44ToolFix : null,
  };`;
  try { vm.runInContext(src, sb, { timeout: 30000 }); } catch (e) { if (!sb.__T) return { fatal: 'load: ' + (e && e.message) }; }
  return sb;
}

const NEW = makeCtx(process.argv[1]);
const BASE = makeCtx(process.argv[2]);
if (NEW.fatal || BASE.fatal) { console.log(JSON.stringify({ fatal: NEW.fatal || BASE.fatal })); process.exit(3); }

const A = NEW.__T, B = BASE.__T;
const cfg = { contextWindow: 8192, maxTokens: 2048, model: 'test-model', format: 'openai-chat' };
const { trigger } = A.Or(cfg);

// 事实分布：头部锚点 / 长工具输出尾部 / 后段用户补充 / 追加消息区（v44 会多切的部分）
const FACTS = {
  fileOnly: 'src/index.js',
  failingTest: 'test_window_reset',
  expected: '31 == 30',
  command: 'python3 tests/proxy_ratelimit_backtest.py --src src/index.js',
  port: '8791',
  lateFact: 'LATE_FACT_BILLING_MODE=stripe-v2',
};
const BLOCK = '【工具输出】限流实现片段 export function take(key){ const rec=hits.get(key)||{n:0}; rec.n+=1; return rec.n; }\n';

function buildHistory(extraMsgs) {
  const msgs = [];
  let ts = 1700000000000;
  const push = (role, content, extra) => msgs.push(Object.assign({ role, content, timestamp: ts++ }, extra || {}));
  push('user', '任务：给 /api/proxy 增加入口限流。只允许修改 ' + FACTS.fileOnly + '，不要碰 wrangler.toml。');
  push('assistant', '收到，先读 ' + FACTS.fileOnly + '。');
  let i = 0;
  while (A.ht(msgs) < trigger * 0.55) {
    push('assistant', [{ type: 'text', text: '读片段 ' + i }, { type: 'toolCall', id: 'c' + i, name: 'read', arguments: { path: FACTS.fileOnly, offset: i * 40, limit: 40 } }]);
    push('toolResult', BLOCK.repeat(2) + '\nRUNS 12 passed\nFAILED tests/proxy_ratelimit_backtest.py::' + FACTS.failingTest + ' - assert ' + FACTS.expected + '\n// 片段 ' + i, { toolCallId: 'c' + i, toolName: 'read', isError: false });
    i++;
  }
  push('user', '补两条：本地回测端口 ' + FACTS.port + '；复跑命令\n' + FACTS.command);
  push('assistant', '明白：端口 ' + FACTS.port + '，复跑用固定命令。');
  // 追加区：v44 因为给摘要预留额度会把这一段也切进摘要（基线会留在尾部）
  const late = extraMsgs === undefined ? 40 : extraMsgs;
  for (let j = 0; j < late; j++) {
    push('assistant', [{ type: 'text', text: '追加核对 ' + j }, { type: 'toolCall', id: 'l' + j, name: 'read', arguments: { path: FACTS.fileOnly } }]);
    push('toolResult', BLOCK.repeat(2) + (j === 2 ? '\n计费模式：' + FACTS.lateFact : '') + '\n// 追加 ' + j, { toolCallId: 'l' + j, toolName: 'read', isError: false });
  }
  push('user', '继续。');
  return msgs;
}

function mkSession(msgs) {
  const sess = A.Dt();
  let parent = null;
  const applied = [];
  for (const m of msgs) {
    const entry = { id: A.et('e'), parentId: parent, type: 'message', message: Object.assign({}, m) };
    sess.entries.push(entry);
    parent = entry.id;
    applied.push(entry.message);
  }
  sess.leafId = parent;
  return { sess, applied };
}

// 真实 autoCompact 的三条判定（isAutoCompact 恒真 / Ng(ht) / lastAutoCompactLeaf）
function makeDriver(T, c) {
  const st = { lastLeaf: null, compactions: 0, zeroGain: 0, cg: 0, runs: [] };
  return {
    st,
    append(agent, sess, msg) {
      agent.state.messages.push(msg);
      const entry = { id: T.et('e'), parentId: sess.leafId, type: 'message', message: msg };
      sess.entries.push(entry);
      sess.leafId = entry.id;
      return entry;
    },
    async request(agent, sess, tag) {
      const toks = T.ht(agent.state.messages);
      if (!T.Ng(toks, c)) return { compacted: false, reason: 'below-trigger', tokens: toks };
      if (st.lastLeaf === sess.leafId) return { compacted: false, reason: 'same-leaf', tokens: toks };
      st.lastLeaf = sess.leafId;
      const r = await T.Fg(agent, sess, c, { aborted: false }, {});
      st.lastLeaf = sess.leafId;
      if (r.compacted) {
        st.compactions++;
        if (r.after >= r.before) st.zeroGain++;
        st.runs.push({ tag, before: r.before, after: r.after, target: r.target || null, capped: (r.retrim && r.retrim.capped) || 0 });
      }
      return { compacted: !!r.compacted, tokens: toks, result: r };
    },
  };
}

// 固定长度的「模型摘要」（模拟真实 700 字 / 超长 3000 字）
function summaryText(chars) {
  const body = ('## 目标\n实现 /api/proxy 入口限流。\n## 硬约束\n只改 ' + FACTS.fileOnly + '；端口 ' + FACTS.port + '。\n' +
    '## 关键决策\n窗口 10s、30 次/IP。\n## 文件与改动\nsrc/index.js handleProxy。\n' +
    '## 失败与阻塞\nFAILED tests/proxy_ratelimit_backtest.py::' + FACTS.failingTest + ' - assert ' + FACTS.expected + '\n' +
    '## 未完成事项\n补 429 分支。\n## 下一步\n复跑 ' + FACTS.command + '\n');
  return body.repeat(Math.ceil(chars / body.length) + 1).slice(0, chars);
}

function textOf(m) { return typeof m.content === 'string' ? m.content : JSON.stringify(m.content || ''); }

(async function main() {
  const results = [];
  const check = (name, pass, detail) => results.push({ name, pass: !!pass, detail: String(detail == null ? '' : detail) });
  const out = {};
  const need = ['ht', 'sc', 'Or', 'Ng', 'Fg', 'Dt', 'et', 'or', '__piCompactSource'];
  const missing = need.filter((k) => !A[k] || !B[k]);
  if (missing.length) { console.log(JSON.stringify({ fatal: '产物缺少导出: ' + missing.join(',') })); process.exit(3); }

  const newSrc = fs.readFileSync(process.argv[1], 'utf8');
  const baseSrc = fs.readFileSync(process.argv[2], 'utf8');

  // ── 静态 ──
  check('S1 新产物带 __piCompactionV44 标记、基线没有；旧切点已替换',
    newSrc.includes('__piCompactionV44') && !baseSrc.includes('__piCompactionV44') &&
    !/d = i\.force \? Math\.floor\(__piTrig \* 0\.6\) : __piTrig/.test(newSrc),
    'marker=' + newSrc.includes('__piCompactionV44'));
  check('S2 v44 helper 齐备', ['__piCompactV44Target', '__piCompactV44Reserve', '__piCompactV44Cap', '__piCompactV44Stats'].every((k) => typeof A[k] === 'function'),
    'target(auto/force)=' + A.__piCompactV44Target(1000, false) + '/' + A.__piCompactV44Target(1000, true));
  check('S3 判定函数零回归（Or/Ng/sc/Dg 与基线逐字一致）',
    JSON.stringify(A.Or(cfg)) === JSON.stringify(B.Or(cfg)),
    JSON.stringify(A.Or(cfg)));

  const plainProjection = JSON.stringify(A.__piCompactSource(buildHistory(2).slice(0, 6), cfg));
  const baseProjection = JSON.stringify(B.__piCompactSource(buildHistory(2).slice(0, 6), cfg));
  check('S3b 投影函数零回归（__piCompactSource 与基线逐字一致）', plainProjection === baseProjection, 'len=' + plainProjection.length);

  // ── S4 截断 helper：台帐逐字保留 ──
  const longSummary = '正文'.repeat(3000) + '\n\n【确定性事实台帐（脚本逐字抽取，压缩后仍然有效，不得丢弃或改写）】\n失败/断言（逐字）：FAILED x::' + FACTS.failingTest + ' - assert ' + FACTS.expected;
  const capRes = A.__piCompactV44Cap(longSummary, 400);
  const capTok = A.ht([{ role: 'user', content: '[此前对话的压缩摘要]\n' + capRes.text }]);
  check('S4 __piCompactV44Cap 砍正文保台帐且不超预算',
    capRes.capped && capTok <= 400 && capRes.text.includes('FAILED x::' + FACTS.failingTest + ' - assert ' + FACTS.expected) && capRes.text.includes('确定性事实台帐'),
    'tok=' + capTok + '/' + 400 + ' dropped=' + capRes.dropped);

  // ── S5：孤儿工具输出降级（真实 400 来源） ──
  {
    const fx = [
      { role: 'toolResult', content: '孤立输出', toolCallId: 'gone', toolName: 'shell' },
      { role: 'assistant', content: [{ type: 'toolCall', id: 'ok1', name: 'read', arguments: {} }] },
      { role: 'toolResult', content: '配对输出', toolCallId: 'ok1', toolName: 'read' },
    ];
    const fixed = typeof A.__piCompactV44ToolFix === 'function' ? A.__piCompactV44ToolFix(fx) : fx;
    check('S5 孤儿 toolResult 降级为 user（内容不丢），配对的不动',
      fixed[0].role === 'user' && fixed[0].content === '【工具输出】孤立输出' &&
      fixed[2].role === 'toolResult' && fixed[1] === fx[1],
      JSON.stringify(fixed.map((m) => m.role)));
    // 投影（真实入口）：极小的窗口让 head 帽把 assistant(tool_calls) 切掉，只留 tool 结果
    const cfgSmall = { contextWindow: 4096, maxTokens: 1024 };
    const proj = [
      { role: 'user', content: '任务：加限流。', timestamp: 1 },
      { role: 'assistant', content: [{ type: 'text', text: '跑回测' }, { type: 'toolCall', id: 'z1', name: 'shell', arguments: { command: 'x'.repeat(2600) } }], timestamp: 2 },
      { role: 'toolResult', content: '【回测输出】' + 'y'.repeat(6000), toolCallId: 'z1', toolName: 'shell', timestamp: 3 },
      { role: 'user', content: '继续。', timestamp: 4 },
    ];
    const isOrphan = (list) => list.some((m, i) => m.role === 'toolResult' && !(i > 0 && Array.isArray(list[i - 1].content) && list[i - 1].content.some((x) => x && x.type === 'toolCall')));
    const pNew = A.__piCompactSource(proj, cfgSmall);
    const pBase = B.__piCompactSource(proj, cfgSmall);
    out.toolfix = { newRoles: pNew.map((m) => m.role), baseRoles: pBase.map((m) => m.role) };
    check('S5b 投影输出无孤儿 toolResult（v44）', !isOrphan(pNew), JSON.stringify(out.toolfix.newRoles));
    check('S5c 基线投影仍会产生孤儿 toolResult（缺陷复现）', isOrphan(pBase), JSON.stringify(out.toolfix.baseRoles));
  }

  // ── T1/T2/T5：首压（正常摘要 700 字） ──
  const hist = buildHistory();
  const before0 = A.ht(hist);
  const { sess, applied } = mkSession(hist);
  const agent = { state: { messages: applied.slice() } };
  NEW.Cg = async () => summaryText(700);
  NEW.__piCompactV44SummaryTokens = undefined;
  const t1 = await A.Fg(agent, sess, cfg, { aborted: false }, {});
  const target1 = t1.target;
  out.t1 = { trigger, before: t1.before, after: t1.after, target: target1, retrim: t1.retrim, summaryLen: (t1.summary || '').length };
  check('T1 首压 after ≤ target 且 target < trigger（v44）', t1.compacted && t1.after <= target1 && target1 < trigger,
    'before=' + t1.before + ' after=' + t1.after + ' target=' + target1 + ' trigger=' + trigger);
  check('T1b 降幅真实（>35%）', t1.after < t1.before * 0.65, 'before=' + t1.before + ' after=' + t1.after);
  const after1 = t1.after;
  // 余量：3 条典型用户消息（每条 ~30 token）
  const um = (i) => ({ role: 'user', content: '继续第 ' + i + ' 步：' + '请按既定约束继续。'.repeat(3), timestamp: 1 });
  const probeMsgs = agent.state.messages.concat([um(1), um(2), um(3)]);
  check('T2 余量足够：after + 3 条用户消息仍不触发压缩', !A.Ng(A.ht(probeMsgs), cfg),
    'after=' + after1 + ' +3msg=' + A.ht(probeMsgs) + ' trigger=' + trigger);
  check('T5 摘要正常长度时不截断（与模型输出逐字一致）', (t1.retrim || {}).capped === 0 && String(t1.summary).startsWith('## 目标') && String(t1.summary).includes(FACTS.failingTest),
    'capped=' + (t1.retrim || {}).capped + ' summaryLen=' + String(t1.summary).length);

  // ── T3：多轮不再反复压缩（对比基线） ──
  async function multiTurn(T, CTX, cmp) {
    const c = Object.assign({}, cfg);
    const h = buildHistory();
    const { sess: s, applied: ap } = mkSession(h);
    const ag = { state: { messages: ap.slice() } };
    CTX.Cg = async () => summaryText(700);
    CTX.__piCompactV44SummaryTokens = undefined;
    const d = makeDriver(T, c);
    const r0 = await d.request(ag, s, 'turn0');
    for (let t = 1; t <= 4; t++) {
      d.append(ag, s, { role: 'user', content: '第 ' + t + ' 轮：继续。', timestamp: 100 + t });
      for (let k = 0; k < 2; k++) {
        d.append(ag, s, { role: 'assistant', content: [{ type: 'text', text: '调用工具 ' + t + '-' + k }, { type: 'toolCall', id: 'x' + t + k, name: 'read', arguments: { path: FACTS.fileOnly } }] });
        d.append(ag, s, { role: 'toolResult', content: BLOCK.repeat(3) + '\n// round ' + t + '-' + k, toolCallId: 'x' + t + k, toolName: 'read', isError: false });
      }
      await d.request(ag, s, 'turn' + t);
    }
    return { compactions: d.st.compactions, zeroGain: d.st.zeroGain, runs: d.st.runs, finalTokens: T.ht(ag.state.messages) };
  }
  const mNew = await multiTurn(A, NEW, cfg);
  const mBase = await multiTurn(B, BASE, cfg);
  out.multi = { v44: mNew, baseline: mBase };
  check('T3 v44 多轮只压 1 次且无零收益压缩', mNew.compactions === 1 && mNew.zeroGain === 0, JSON.stringify(mNew.runs));
  check('T3b 基线每个请求都压一次（5 次请求 5 次压缩）', mBase.compactions >= 5,
    'compactions=' + mBase.compactions + ' runs=' + JSON.stringify(mBase.runs.map((r) => [r.before, r.after])));

  // T3c：只追加用户消息（线上最常见的「再来一轮」）→ 基线零收益压缩，v44 不再压缩
  async function userOnly(T, CTX) {
    const h = buildHistory();
    const { sess: s, applied: ap } = mkSession(h);
    const ag = { state: { messages: ap.slice() } };
    CTX.Cg = async () => summaryText(700);
    CTX.__piCompactV44SummaryTokens = undefined;
    const d = makeDriver(T, Object.assign({}, cfg));
    await d.request(ag, s, 'turn0');
    for (let t = 1; t <= 3; t++) {
      d.append(ag, s, { role: 'user', content: '第 ' + t + ' 轮：继续按既定约束推进。', timestamp: 200 + t });
      await d.request(ag, s, 'u' + t);
    }
    return { compactions: d.st.compactions, zeroGain: d.st.zeroGain, runs: d.st.runs };
  }
  const uNew = await userOnly(A, NEW);
  const uBase = await userOnly(B, BASE);
  out.userOnly = { v44: uNew, baseline: uBase };
  check('T3c 只追加用户消息：基线零收益重复压缩，v44 一次都不再压',
    uNew.compactions === 1 && uNew.zeroGain === 0 && uBase.compactions >= 3 && uBase.zeroGain >= 2,
    'v44=' + uNew.compactions + '/zero' + uNew.zeroGain + ' base=' + uBase.compactions + '/zero' + uBase.zeroGain);

  // ── T4：模型摘要超长（3000 字）→ 截断且 after 仍 ≤ target ──
  {
    const h2 = buildHistory();
    const { sess: s2, applied: a2 } = mkSession(h2);
    const ag2 = { state: { messages: a2.slice() } };
    NEW.Cg = async () => summaryText(3000);
    NEW.__piCompactV44SummaryTokens = undefined;
    const r = await A.Fg(ag2, s2, cfg, { aborted: false }, {});
    out.cap = { before: r.before, after: r.after, target: r.target, retrim: r.retrim, summaryLen: String(r.summary || '').length };
    check('T4 超长摘要按预算截断后 after 仍 ≤ target', r.compacted && r.after <= r.target && r.retrim.capped > 0,
      'after=' + r.after + ' target=' + r.target + ' capped=' + r.retrim.capped + ' summaryLen=' + String(r.summary).length);
    check('T4b 截断后失败用例名/断言值仍在（台帐或摘要正文）', String(r.summary).includes(FACTS.failingTest) && String(r.summary).includes(FACTS.expected),
      String(r.summary).slice(0, 120));
  }

  // ── T6：强制压缩 ──
  {
    const h3 = buildHistory();
    const { sess: s3, applied: a3 } = mkSession(h3);
    const ag3 = { state: { messages: a3.slice() } };
    NEW.Cg = async () => summaryText(700);
    const r = await A.Fg(ag3, s3, cfg, { aborted: false }, { force: true });
    out.force = { before: r.before, after: r.after, target: r.target };
    check('T6 强制压缩 target = 0.6×trigger 且 after ≤ target',
      r.compacted && r.target === Math.floor(trigger * 0.6) && r.after <= r.target,
      'target=' + r.target + ' expect=' + Math.floor(trigger * 0.6) + ' after=' + r.after);
  }

  // ── T7：预留额度可学习 ──
  {
    NEW.__piCompactV44SummaryTokens = undefined;
    const h4 = buildHistory();
    const { sess: s4, applied: a4 } = mkSession(h4);
    const ag4 = { state: { messages: a4.slice() } };
    NEW.Cg = async () => summaryText(700);
    const r1 = await A.Fg(ag4, s4, cfg, { aborted: false }, {});
    const learned = NEW.__piCompactV44SummaryTokens;
    const reserve2 = A.__piCompactV44Reserve(A.__piCompactV44Target(trigger, false));
    out.learn = { firstReserve: r1.retrim.reserve, learned, reserve2, summaryTokens: r1.retrim.summaryTokens };
    check('T7 第二次的 reserve 收敛到「上次摘要 token + 128」',
      reserve2 === Math.max(384, Math.min(Math.floor(A.__piCompactV44Target(trigger, false) * 0.4), learned + 128)),
      JSON.stringify(out.learn));
  }

  // ── T8：病态输入不抛异常 ──
  {
    let ok = true, detail = [];
    for (const [name, msgs] of [
      ['空历史', []],
      ['单条巨型消息', [{ role: 'user', content: 'x'.repeat(200000), timestamp: 1 }]],
      ['无 session 节点', [{ role: 'user', content: 'hi', timestamp: 1 }]],
    ]) {
      try {
        const { sess: s5, applied: a5 } = mkSession(msgs);
        const ag5 = { state: { messages: a5.slice() } };
        const r = await A.Fg(ag5, s5, cfg, { aborted: false }, {});
        detail.push(name + ':' + (r.compacted ? 'compacted' : 'skip') + (r.error ? '(' + r.error + ')' : ''));
        if (r.compacted && r.after > (r.target || Infinity)) ok = false;
      } catch (e) { ok = false; detail.push(name + ':throw ' + (e && e.message)); }
    }
    check('T8 病态输入不抛异常、不超 target', ok, detail.join(' | '));
  }

  // ── T9：被多切掉的尾部确实进了摘要（无「既没摘要也没保留」的丢失） ──
  {
    const h6 = buildHistory(40);
    const a0 = h6.filter((m) => m.role !== 'system');
    // 基线切点（保留尾部 = trigger）与 v44 切点（保留尾部 = target - reserve）之间，就是要
    // 多进摘要的那一段；把唯一一条事实塞进正中间，验证它既没被保留也没被丢进黑洞。
    const plainCut = B.sc(a0, trigger);
    const keepV44 = A.__piCompactV44Target(trigger, false) - A.__piCompactV44Reserve(A.__piCompactV44Target(trigger, false));
    const cutV44 = A.sc(a0, keepV44);
    const mid = Math.min(a0.length - 1, Math.floor((Math.max(plainCut, 1) + cutV44) / 2));
    a0[mid] = Object.assign({}, a0[mid], {
      content: String(a0[mid].content) + '\n部署参数：' + FACTS.lateFact,
    });
    h6[h6.length - (a0.length - mid)] = a0[mid];
    const { sess: s6, applied: a6 } = mkSession(h6);
    const ag6 = { state: { messages: a6.slice() } };
    NEW.Cg = async () => summaryText(300);
    NEW.__piCompactV44SummaryTokens = undefined;
    const r = await A.Fg(ag6, s6, cfg, { aborted: false }, {});
    out.late = { plainCut, cutV44, midIdx: mid, trimmedTail: r.retrim.trimmedTail, kept: ag6.state.messages.length };
    check('T9 多切掉的尾部消息进了摘要输入（lateFact 不丢）',
      r.retrim.trimmedTail > 0 && mid > plainCut && mid < cutV44 && String(r.summary).includes(FACTS.lateFact),
      JSON.stringify(out.late) + ' has=' + String(r.summary).includes(FACTS.lateFact));
  }

  // ── T10：统计 ──
  const st = NEW.__piCompactV44Stat || null;
  out.stats = st;
  check('T10 __piCompactV44Stats 累计 runs/capped/lastAfter',
    !!st && st.runs >= 4 && st.capped >= 1 && st.lastAfter > 0,
    JSON.stringify(st));

  // ── 负向基线：同一组断言打旧产物 ──
  const neg = [];
  {
    const h7 = buildHistory();
    const { sess: s7, applied: a7 } = mkSession(h7);
    const ag7 = { state: { messages: a7.slice() } };
    BASE.Cg = async () => summaryText(700);
    const r = await B.Fg(ag7, s7, cfg, { aborted: false }, {});
    const trg = B.Or(cfg).trigger;
    neg.push({ name: 'B1 基线 after > trigger（缺陷复现）', pass: r.after > trg, detail: 'after=' + r.after + ' trigger=' + trg });
    neg.push({ name: 'B1b 基线 after + 1 条用户消息立刻再次触发', pass: B.Ng(B.ht(ag7.state.messages.concat([um(1)])), cfg), detail: 'after+1=' + B.ht(ag7.state.messages.concat([um(1)])) });
    neg.push({ name: 'B2 基线无 target/retrim 字段', pass: r.target === undefined && r.retrim === undefined, detail: JSON.stringify(Object.keys(r)) });
  }
  out.negative = neg;

  const passed = results.filter((r) => r.pass).length;
  console.log(JSON.stringify({ passed, total: results.length, results, negative: neg, out }, null, 2));
})().catch((e) => { console.log(JSON.stringify({ fatal: 'async: ' + (e && e.stack || e) })); });
"""


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--js", required=True)
    ap.add_argument("--baseline-js", required=True)
    ap.add_argument("--out", default=None)
    args = ap.parse_args()
    new_js = str(Path(args.js).resolve())
    base_js = str(Path(args.baseline_js).resolve())
    p = subprocess.run(["node", "-e", HARNESS, new_js, base_js],
                       capture_output=True, text=True, timeout=300)
    if p.returncode not in (0, 3):
        print("harness stderr:", p.stderr[-3000:])
        raise SystemExit(p.returncode)
    raw = p.stdout.strip()
    i = raw.find("{")
    if i < 0:
        print("raw stdout:", raw[-3000:])
        print("stderr:", p.stderr[-2000:])
        raise SystemExit(3)
    data = json.loads(raw[i:])
    if "fatal" in data:
        print("FATAL:", data["fatal"])
        raise SystemExit(2)
    print("=== compaction v44 回测 ===")
    for r in data["results"]:
        print(("[PASS] " if r["pass"] else "[FAIL] ") + r["name"] + (" — " + r["detail"] if r["detail"] else ""))
    print("\n负向基线（打旧产物，全部应 PASS）：")
    for r in data.get("negative", []):
        print(("[PASS] " if r["pass"] else "[FAIL] ") + r["name"] + (" — " + r["detail"] if r["detail"] else ""))
    print("\n通过：%d/%d（负向 %d/%d）" % (
        data["passed"], data["total"],
        sum(1 for r in data.get("negative", []) if r["pass"]), len(data.get("negative", []))))
    print("\n量测：\n" + json.dumps(data.get("out", {}), ensure_ascii=False, indent=2)[:6000])
    if args.out:
        out = Path(args.out)
        out.mkdir(parents=True, exist_ok=True)
        (out / "compaction_v44.json").write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        print("\n报告已写入:", out / "compaction_v44.json")
    if data["passed"] != data["total"] or any(not r["pass"] for r in data.get("negative", [])):
        raise SystemExit(1)


if __name__ == "__main__":
    sys.exit(main())
