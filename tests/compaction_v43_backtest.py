#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v43 压缩保真度回测（真实产物 × 双产物对照：v42 基线 vs v43）

为什么测这个（真实端点证据见 tests/live_compaction_v43.py）：
  v16 的 `__piCompactSource()` 是「单向前缀投影」：
    1) 单条消息硬截断到 1400 字符 —— 长工具输出（回测日志 / 堆栈 / 文件内容）
       的尾部被砍掉，而 `FAILED …::test_x - assert 31 == 30` 恰好都在尾部；
    2) 总额度（32% 窗口）用完后 `break`，把后面的消息整条丢弃，只留一句
       「更早的 N 条消息因长度限制未纳入摘要」——被丢的正好是最近的约束补充。
  再叠加 `jg()` 只有一句「保留目标/决策/文件/未完成/下一步，不超过 500 字」，
  压缩后的摘要里既没有失败用例名、也没有断言值、也没有复跑命令与端口。

本回测不 mock 业务函数：两套真实产物分别加载进独立 Node vm，
导出 `__piCompactSource / jg / Fg / ht / sc / Or / __piLocalSummary` 等真实函数，
用同一份「关键事实藏在长工具输出尾部 + 后段用户补充」的历史做对照。

  S1 新产物带 v43 标记，基线产物没有（负基线）
  S2 jg() 提示词含 7 段结构 + 逐字保留清单（基线只有 500 字一句）
  P1 基线投影真丢事实：`FAILED …::test_window_reset - assert 31 == 30` 整行缺失
     （另注：命令/端口在别处也有副本，所以不随本条一起消失——这正是要逐条对照的原因）
  P2 v43 投影：台帐逐字含上述 4 条事实（不依赖模型是否听话）
  P3 v43 头部锚点：首条用户目标逐字保留（与基线一致）
  P4 v43 最近尾部：待压缩历史最后一条仍在投影里（基线会整条丢）
  P5 v43 显式省略标记：中间被省略时给出条数与字符数，不静默
  P6 v43 长工具输出保留尾部（失败断言原文可读）
  P7 无裁剪时零回归：同一小历史的投影输出与基线逐字相同
  P8 v43 台帐总长 ≤ 1900 字符且同一事实不重复
  P9 Fg 端到端（模型摘要失败 → 本地兜底）：摘要含失败用例名 + 端口 + 复跑命令
  P10 触发阈值 Or() 与切点 sc() 与基线完全一致（本补丁不动判定）
  P17 压缩后 token 明显下降（>25%）且不超过触发阈值 + 摘要自身占用的余量
  P11 __piCompactStats 累加（runs/clipped/digestRuns）

用法：
  python3 tests/compaction_v43_backtest.py \
      --js tests/fixtures/legacy-index/index-50bb82fe33.js \
      --baseline-js tests/fixtures/legacy-index/index-50bb82fe33.js [--out reports/compaction-v43]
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
    jg: typeof jg !== 'undefined' ? jg : null,
    Fg: typeof Fg !== 'undefined' ? Fg : null,
    Dt: typeof Dt !== 'undefined' ? Dt : null,
    hn: typeof hn !== 'undefined' ? hn : null,
    et: typeof et !== 'undefined' ? et : null,
    __piLocalSummary: typeof __piLocalSummary !== 'undefined' ? __piLocalSummary : null,
    __piCompactSource: typeof __piCompactSource !== 'undefined' ? __piCompactSource : null,
    __piCompactV43Digest: typeof __piCompactV43Digest !== 'undefined' ? __piCompactV43Digest : null,
    __piCompactV43Stats: typeof __piCompactV43Stats !== 'undefined' ? __piCompactV43Stats : null,
  };`;
  try { vm.runInContext(src, sb, { timeout: 30000 }); } catch (e) { if (!sb.__T) return { fatal: 'load: ' + (e && e.message) }; }
  return sb;
}

const NEW = makeCtx(process.argv[1]);
const BASE = makeCtx(process.argv[2]);
if (NEW.fatal || BASE.fatal) { console.log(JSON.stringify({ fatal: NEW.fatal || BASE.fatal })); process.exit(3); }

// 8k 窗口 + 23k token 历史 = 真实的「已经溢出、必须压缩」状态；
// 投影额度（32% 窗口）在长历史下才真正吃紧（这是 v16 丢事实的前提）。
const cfg = { contextWindow: 8192, maxTokens: 2048, model: 'test-model', format: 'openai-chat' };
const FACTS = {
  fileOnly: 'src/index.js',
  failingTest: 'test_window_reset',
  expected: '31 == 30',
  command: 'python3 tests/proxy_ratelimit_backtest.py --src src/index.js',
  port: '8791',
};

// —— 历史夹具：事实藏在「长工具输出尾部」+「后段用户补充」，且中间消息多到超出投影额度 ——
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

function textOf(m) { return typeof m.content === 'string' ? m.content : JSON.stringify(m.content || ''); }
function project(ctx, h) {
  const msgs = ctx.__T.__piCompactSource(h, cfg) || [];
  return { msgs, text: msgs.map(textOf).join('\n'), last: msgs.length ? textOf(msgs[msgs.length - 1]) : '', first: msgs.length ? textOf(msgs[0]) : '', report: ctx.__piCompactV43Last || null };
}

(async function main() {
  const results = [];
  const check = (name, pass, detail) => results.push({ name, pass: !!pass, detail: String(detail == null ? '' : detail) });
  const out = {};

  // ── 需要导出的函数齐备 ──
  const need = ['ht', 'sc', 'Or', 'Fg', 'Dt', 'hn', 'et', 'jg', '__piCompactSource', '__piLocalSummary'];
  const missing = need.filter((k) => !NEW.__T[k] || !BASE.__T[k]);
  if (missing.length) { console.log(JSON.stringify({ fatal: '产物缺少导出: ' + missing.join(',') })); process.exit(3); }

  // S1/S2 静态门禁
  const newSrc = fs.readFileSync(process.argv[1], 'utf8');
  const baseSrc = fs.readFileSync(process.argv[2], 'utf8');
  check('S1 新产物带 __piCompactionV43 标记、基线没有', newSrc.includes('__piCompactionV43') && !baseSrc.includes('__piCompactionV43'), 'marker');
  const jgNew = NEW.__T.jg(''), jgBase = BASE.__T.jg('');
  check('S2 jg() 提示词升级为 7 段 + 逐字保留清单', /## 目标/.test(jgNew) && /## 下一步/.test(jgNew) && /逐字保留/.test(jgNew) && !/不超过 500 字/.test(jgNew), 'len=' + jgNew.length + ' base=' + jgBase.length);

  // ── 构造历史并按真实判定切分 ──
  const hist = buildHistory();
  const { trigger } = NEW.__T.Or(cfg);
  const total = NEW.__T.ht(hist);
  const cut = NEW.__T.sc(hist, trigger);
  const h = hist.slice(0, cut), g = hist.slice(cut);
  out.fixture = { total, trigger, cut, msgs: hist.length, h: h.length, g: g.length, hChars: h.map(textOf).join('').length };
  check('F1 夹具规模足以触发压缩', total > trigger && cut > 0 && cut < hist.length, JSON.stringify(out.fixture));

  // ── 基线 vs v43 投影 ──
  const base = project(BASE, h);
  const neu = project(NEW, h);
  out.baseline = { srcMsgs: base.msgs.length, srcChars: base.text.length };
  out.v43 = { srcMsgs: neu.msgs.length, srcChars: neu.text.length, report: neu.report };

  const baseHas = { failingTest: base.text.includes(FACTS.failingTest), expected: base.text.includes(FACTS.expected), command: base.text.includes(FACTS.command), port: base.text.includes(FACTS.port), fileOnly: base.text.includes(FACTS.fileOnly) };
  const neuDigestHas = { failingTest: neu.text.includes(FACTS.failingTest), expected: neu.text.includes(FACTS.expected), command: neu.text.includes(FACTS.command), port: neu.text.includes(FACTS.port), fileOnly: neu.text.includes(FACTS.fileOnly) };
  out.facts = { baseline: baseHas, v43: neuDigestHas };

  check('P1 基线投影真丢事实（长工具输出尾部的失败用例名/断言值缺失）', !baseHas.failingTest && !baseHas.expected, JSON.stringify(baseHas));
  check('P2 v43 台帐逐字保留 4 条关键事实', neuDigestHas.failingTest && neuDigestHas.expected && neuDigestHas.command && neuDigestHas.port, JSON.stringify(neuDigestHas));
  check('P3 v43 头部锚点：首条用户目标逐字在投影里', neu.first.includes(FACTS.fileOnly) && neuDigestHas.fileOnly, String(neu.first).slice(0, 60));
  const tailMsg = textOf(h[h.length - 1]);
  check('P4 v43 最近尾部：待压缩历史最后一条仍在投影里', neu.text.includes(tailMsg.slice(0, 80)), 'tailLen=' + tailMsg.length);
  check('P5 v43 显式省略标记（条数+字符数，不静默）', /已省略中间 \d+ 条消息（约 \d+ 字符）/.test(neu.text), (neu.text.match(/已省略中间[^\n]*/) || [''])[0].slice(0, 80));
  check('P6 v43 长工具输出保留尾部（失败断言可读）', neu.text.includes('FAILED tests/proxy_ratelimit_backtest.py::' + FACTS.failingTest), 'tail-kept');
  check('P7 发生裁剪时 v43 报告 clipped=true 且记录丢弃量', neu.report && neu.report.clipped === true && neu.report.droppedMsgs > 0, JSON.stringify(neu.report && { clipped: neu.report.clipped, dropped: neu.report.droppedMsgs, chars: neu.report.droppedChars, cut: neu.report.cutChars }));

  // ── 无裁剪时零回归：小历史投影与基线逐字相同 ──
  const small = [
    { role: 'user', content: '请修复 ' + FACTS.fileOnly + ' 的登录 bug', timestamp: 1 },
    { role: 'assistant', content: '好的，先看文件', timestamp: 2 },
    { role: 'user', content: '命令：' + FACTS.command, timestamp: 3 },
    { role: 'toolResult', content: 'ok 12 passed', timestamp: 4, role_: 'toolResult' },
    { role: 'assistant', content: '改完了', timestamp: 5 },
  ];
  const smallBase = JSON.stringify(BASE.__T.__piCompactSource(small, cfg));
  const smallNew = JSON.stringify(NEW.__T.__piCompactSource(small, cfg));
  check('P8 无裁剪小历史投影与基线逐字一致（零回归）', smallBase === smallNew, 'base=' + smallBase.length + ' new=' + smallNew.length);

  // ── 台帐自身质量 ──
  const digest = NEW.__T.__piCompactV43Digest ? NEW.__T.__piCompactV43Digest(h) : '';
  const occurrences = (s, sub) => s.split(sub).length - 1;
  check('P9 台帐 ≤1900 字符且事实不重复', digest.length > 40 && digest.length <= 1900 && occurrences(digest, FACTS.command) <= 1 && occurrences(digest, FACTS.failingTest) <= 1, 'len=' + digest.length + ' cmd#' + occurrences(digest, FACTS.command));
  check('P10 台帐不含路径噪声（无 undefined/NaN/对象串）', !/undefined|NaN|\[object /.test(digest), digest.slice(0, 80));

  // ── 端到端 Fg：离线模型失败 → 本地兜底 + 台帐 ──
  let e2e = {};
  try {
    const sess = NEW.__T.Dt();
    let parent = null;
    const treeMsgs = [];
    for (let i = 0; i < hist.length; i++) {
      const m = Object.assign({}, hist[i]);
      const entry = { id: NEW.__T.et('e'), parentId: parent, type: 'message', message: m };
      sess.entries.push(entry);
      parent = entry.id;
      treeMsgs.push(m);
    }
    sess.leafId = parent;
    const agent = { state: { messages: treeMsgs.slice() } };
    const res = await NEW.__T.Fg(agent, sess, cfg, { aborted: false }, { force: true });
    const summary = (res && res.summary) || '';
    e2e = {
      compacted: !!(res && res.compacted),
      before: res && res.before, after: res && res.after,
      summaryLen: summary.length,
      hasFailing: summary.includes(FACTS.failingTest),
      hasExpected: summary.includes(FACTS.expected),
      hasCommand: summary.includes(FACTS.command),
      hasPort: summary.includes(FACTS.port),
      hasDigestHeader: summary.includes('确定性事实台帐'),
      stats: JSON.parse(JSON.stringify(NEW.__piCompactStats || {})),
    };
    out.e2e = e2e;
    check('P11 Fg 端到端仍压缩成功（模型失败走本地兜底）', e2e.compacted && e2e.after < e2e.before, 'before=' + e2e.before + ' after=' + e2e.after);
    check('P12 压缩后摘要保留失败用例名+断言值+复跑命令+端口', e2e.hasFailing && e2e.hasExpected && e2e.hasCommand && e2e.hasPort, JSON.stringify(e2e));
    check('P13 摘要含确定性台帐段（脚本逐字，模型漏写也丢不掉）', e2e.hasDigestHeader, 'len=' + e2e.summaryLen);
    check('P14 __piCompactStats 累加（runs/clipped/digestRuns）', e2e.stats.runs >= 1 && e2e.stats.clipped >= 1 && e2e.stats.digestRuns >= 1, JSON.stringify(e2e.stats));
  } catch (e) {
    check('P11 Fg 端到端执行', false, 'exception: ' + (e && e.message));
  }

  // ── 判定不动：Or/sc 与基线完全一致 ──
  const orNew = JSON.stringify(NEW.__T.Or(cfg)), orBase = JSON.stringify(BASE.__T.Or(cfg));
  const scNew = NEW.__T.sc(hist, trigger), scBase = BASE.__T.sc(hist, trigger);
  check('P15 触发阈值 Or() 与基线一致（本补丁不动判定）', orNew === orBase, orNew);
  // P17：压缩目标与切点未改（v16 行为），摘要自身仍占额度，所以允许 after 略高于
  // trigger；但降幅必须真实（>25%），否则压缩等于白跑。
  check('P17 压缩后 token 明显下降且不超阈值+摘要余量', !!e2e.compacted && e2e.after < e2e.before * 0.75 && e2e.after <= trigger + 1024, 'after=' + e2e.after + ' before=' + e2e.before + ' trigger=' + trigger);
  check('P16 切点 sc() 与基线一致（本补丁不动切点）', scNew === scBase, 'new=' + scNew + ' base=' + scBase);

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
    new_js = str(Path(args.js).resolve())
    base_js = str(Path(args.baseline_js).resolve())
    p = subprocess.run(["node", "-e", HARNESS, new_js, base_js],
                       capture_output=True, text=True, timeout=180)
    if p.returncode not in (0, 3):
        print("harness stderr:", p.stderr[-3000:])
        raise SystemExit(p.returncode)
    try:
        raw = p.stdout.strip()
        i = raw.find("{")
        data = json.loads(raw[i:]) if i >= 0 else {}
        if not data:
            raise ValueError("empty")
    except Exception:
        print("raw stdout:", p.stdout[-3000:])
        print("stderr:", p.stderr[-2000:])
        raise SystemExit(3)
    if "fatal" in data:
        print("FATAL:", data["fatal"])
        raise SystemExit(2)
    print("=== compaction v43 回测 ===")
    for r in data["results"]:
        print(("[PASS] " if r["pass"] else "[FAIL] ") + r["name"] + (" — " + r["detail"] if r["detail"] else ""))
    print("\n通过：%d/%d" % (data["passed"], data["total"]))
    print("\n量测：\n" + json.dumps(data.get("out", {}), ensure_ascii=False, indent=2)[:4000])
    if args.out:
        out = Path(args.out)
        out.mkdir(parents=True, exist_ok=True)
        (out / "compaction_v43.json").write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        print("\n报告已写入:", out / "compaction_v43.json")
    if data["passed"] != data["total"]:
        raise SystemExit(1)


if __name__ == "__main__":
    sys.exit(main())
