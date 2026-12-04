#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v44 压缩目标预算（给摘要预留额度 + 目标降到 0.8×trigger + 超长摘要截断）

问题（v43 遗留①，实测复现）
------------------------------
`Fg()` 只把「保留尾部」切到 `trigger` 就停手：

    after = system + 摘要 + 保留尾部(≈trigger)  ≈  trigger + 摘要token

于是 `Ng(after)` 恒为真，下一次 `prepareRequest()`（每个 LLM 请求都会走）立刻
再压一次；而第二次 `sc()` 只能从「上一份摘要」里再切，`before === after`
（零收益），摘要被逐轮「摘要的摘要」，细节磨掉，同时每次请求多烧一次模型调用。

实测（index-50bb82fe33.js，cv 8192 / maxTokens 2048 → trigger 6144，模型摘要 700 字）：
    turn1 7185 → 6437（over trigger +293）  Ng(after)=true
    turn2 6447 → 6447（**零收益**）          Ng(after)=true
    turn3 6459 → 6459（**零收益**）          Ng(after)=true
    3 轮 3 次压缩请求，compaction 节点 3 个
真实端点（v43 报告）：20236 → 12494，trigger 12288，over +206。

上游做法
--------
Cline `sdk/.../context/compaction-shared.ts`：`COMPACTION_TRIGGER_RATIO = 0.9`、
`DEFAULT_TARGET_RATIO = 0.7`（保留尾部 ≤ 0.7×trigger，给摘要与前向增长留 30% 余量），
`agentic-compaction.ts` 里 `preserveRecentTokens = min(config, budget.messages.targetTokens)`；
注释明确写「a pathologically small estimate ... compacting every turn」。
one-agent 的 target 等于 trigger（100%），等于没有余量。

本补丁（只碰 `Fg()` + 4 个 helper，不动 `Or()` / `Ng()` / `sc()` / `Dg()` 判定）
----------------------------------------------------------------------------
1. 压缩目标 `target`：手动/溢出强制 = 0.6×trigger（v16 原值不变），自动 = 0.8×trigger；
2. 摘要预留：`reserve = clamp(上次摘要实际 token + 128, 384, 0.4×target)`，
   首压用 `0.14×target` 兜底估算；保留尾部切到 `max(1, target - reserve)`；
3. 复核：摘要拿到后按「system + 摘要 + 尾部」实测 token，若仍超 target 就按预算
   截断摘要正文（`【确定性事实台帐…】` 段优先逐字保留），保证 after ≤ target < trigger；
4. 可观测：返回 `target` / `retrim`，全局 `__piCompactV44Stats` 累计
   runs / capped / overTarget / lastSummaryTokens / lastAfter。

幂等：产物里出现 `__piCompactionV44` 就直接跳过。

用法：
  python3 scripts/patch_compaction_v44.py \
      --src tests/fixtures/legacy-index/index-50bb82fe33.js \
      --out tests/fixtures/legacy-index/index-<hash>.js
"""
import argparse
import hashlib
import re
import sys
from pathlib import Path

MARK = "__piCompactionV44"

HELPERS = r'''
// ===== v44 · 压缩目标预算 =====
// 自动压缩只保留 0.8×trigger 的尾部（强制压缩沿用 v16 的 0.6），并给摘要自身预留额度。
// 否则 after ≈ trigger + 摘要token → Ng(after) 恒真 → 下一次请求立刻再压一次（第二次起零收益）。
function __piCompactV44Target(trigger, force) {
  return Math.floor(Math.max(0, Number(trigger) || 0) * (force ? 0.6 : 0.8));
}
function __piCompactV44Reserve(target) {
  const d = Math.max(0, Number(target) || 0),
    learned = Number(globalThis.__piCompactV44SummaryTokens),
    guess =
      Number.isFinite(learned) && learned > 0 ? learned + 128 : Math.max(512, Math.floor(d * 0.28));
  return Math.max(384, Math.min(Math.max(384, Math.floor(d * 0.4)), Math.round(guess)));
}
// 摘要超预算时按 token 截断：正文可砍，【确定性事实台帐…】段优先逐字保留。
function __piCompactV44Cap(text, budget) {
  const s = String(text || ""),
    lim = Math.max(64, Number(budget) || 0),
    mk = (x) => [{ role: "user", content: "[此前对话的压缩摘要]\\n" + x }],
    mark = "\\n…（摘要超长，已按 token 预算截断；确定性事实台帐优先保留）";
  let cut = s.indexOf("【确定性事实台帐"),
    tail = cut > 0 ? s.slice(cut) : "",
    at = cut > 0 ? cut : s.length,
    build = (n) => s.slice(0, n) + mark + (tail ? "\\n" + tail : "");
  if (ht(mk(s)) <= lim) return { text: s, capped: !1, dropped: 0 };
  let lo = 0,
    hi = at;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    ht(mk(build(mid))) <= lim ? (lo = mid) : (hi = mid - 1);
  }
  let out = build(lo);
  if (ht(mk(out)) > lim) {
    // 台帐自己也超预算（罕见）：退化为纯前缀截断，宁短勿爆。
    (tail = ""), (lo = 0), (hi = s.length);
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      ht(mk(build(mid))) <= lim ? (lo = mid) : (hi = mid - 1);
    }
    out = build(lo);
  }
  return { text: out, capped: !0, dropped: Math.max(0, s.length - out.length) };
}
// 投影 head/tail 边界可能只留下 tool 结果、丢掉它的 assistant(tool_calls) 父消息，
// OpenAI 兼容上游会直接 400（tool 消息必须紧跟 tool_calls）。降级成 user 文本，内容不丢。
function __piCompactV44ToolFix(list) {
  const ids = new Set();
  for (const m of list || []) {
    const c = m && m.content;
    if (!Array.isArray(c)) continue;
    for (const x of c) x && x.type === "toolCall" && x.id && ids.add(x.id);
  }
  return (list || []).map((m) => {
    // 只处理「有 id 但父调用不在投影里」这一真实 400 情形；无 id 的合成消息保持原样
    // （会话树里的工具结果一定带 toolCallId，无 id 只可能来自手工构造）。
    if (!m || m.role !== "toolResult" || !m.toolCallId || ids.has(m.toolCallId)) return m;
    const t = typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "");
    return { role: "user", content: "【工具输出】" + t, timestamp: m.timestamp };
  });
}
// 只累加不参与判定；存 __piCompactV44Stat（无 s），避免与函数名同名互相覆盖。
function __piCompactV44Stats(r) {
  const s = (globalThis.__piCompactV44Stat = globalThis.__piCompactV44Stat || {
    runs: 0, capped: 0, overTarget: 0, trimmedTail: 0,
    lastTarget: 0, lastAfter: 0, lastSummaryTokens: 0, lastAt: 0,
  });
  if (!r) return s;
  (s.runs++,
    r.capped > 0 && s.capped++,
    r.overTarget && s.overTarget++,
    (s.trimmedTail += r.trimmedTail || 0),
    (s.lastTarget = r.target || 0),
    (s.lastAfter = r.afterPredicted || 0),
    (s.lastSummaryTokens = r.summaryTokens || 0),
    (s.lastAt = Date.now()));
  return s;
}
'''

OLD_CUT = """    const { trigger: __piTrig } = Or(n),
      // v16：手动/溢出强制压缩时目标更小，确保上下文确实降得下来。
      d = i.force ? Math.floor(__piTrig * 0.6) : __piTrig,
      u = sc(a, d);"""

NEW_CUT = """    const { trigger: __piTrig } = Or(n),
      // v44：自动压缩目标降到 0.8×trigger（v16 的强制压缩仍 0.6），并给摘要自身预留额度。
      // 否则 after ≈ trigger + 摘要token，下一次请求会立刻再压一次（第二次起零收益）。
      d = __piCompactV44Target(__piTrig, i.force),
      __v44r = __piCompactV44Reserve(d),
      __v44keep = Math.max(1, d - __v44r),
      __v44uPlain = sc(a, d),
      u = Math.min(sc(a, __v44keep), Math.max(0, a.length - 1));"""

OLD_TAIL = """    if (s?.aborted) return { compacted: !1, before: r, after: r, summary: "", aborted: !0 };
    Bm(e, k, y), (t.state.messages = Qt(e));
    const T = ht(t.state.messages);
    return { compacted: !0, before: r, after: T, summary: k, firstKeptId: y };"""

NEW_TAIL = """    // v44：摘要自身也占窗口——先按实测摘要 token 把尾部弹性放回（reserve 只是上界），
    // 仍超 target 才截断摘要正文（台帐段逐字保留）。保证 after ≤ target < trigger。
    let __v44g = g,
      __v44u = u,
      __v44 = {
        target: d,
        reserve: __v44r,
        keep: __v44keep,
        trimmedTail: Math.max(0, u - __v44uPlain),
        summaryTokens: 0,
        capped: 0,
        rebased: 0,
        afterPredicted: 0,
        overTarget: !1,
      };
    if (!s?.aborted)
      try {
        const __mkSum = (x) => ({ role: "user", content: "[此前对话的压缩摘要]\\n" + x }),
          __sysTok = l ? ht([l]) : 0;
        __v44.summaryTokens = ht([__mkSum(k)]);
        const __cand = Math.min(
          sc(a, Math.max(256, d - __sysTok - __v44.summaryTokens)),
          Math.max(0, a.length - 1),
        );
        if (__cand > 0 && __cand < u) {
          const __g2 = a.slice(__cand),
            __y2 =
              (b.length === o.length && b[b.length - __g2.length]?.entryId) ||
              b
                .slice()
                .reverse()
                .find((P) => JSON.stringify(P.message) === JSON.stringify(__g2[0]))?.entryId;
          __y2 && ((y = __y2), (__v44u = __cand), (__v44g = __g2), (__v44.rebased = u - __cand));
        }
        if (__sysTok + __v44.summaryTokens + ht(__v44g) > d) {
          const __c2 = __piCompactV44Cap(k, Math.max(64, d - __sysTok - ht(__v44g) - 64));
          (k = __c2.text),
            (__v44.capped = __c2.capped ? Math.max(1, __c2.dropped) : 0),
            (__v44.summaryTokens = ht([__mkSum(k)]));
        }
        (__v44.trimmedTail = Math.max(0, __v44u - __v44uPlain)),
          (__v44.afterPredicted = __sysTok + __v44.summaryTokens + ht(__v44g)),
          (__v44.overTarget = __v44.afterPredicted > d);
        globalThis.__piCompactV44SummaryTokens = Math.max(
          64,
          Math.min(Math.floor(d * 0.4), __v44.summaryTokens),
        );
        __piCompactV44Stats(__v44);
      } catch (_) {}
    if (s?.aborted) return { compacted: !1, before: r, after: r, summary: "", aborted: !0 };
    Bm(e, k, y), (t.state.messages = Qt(e));
    const T = ht(t.state.messages);
    return { compacted: !0, before: r, after: T, summary: k, firstKeptId: y, target: d, retrim: __v44 };
"""

OLD_PROJ = """  const out = [];
  for (const i of head) out.push({ ...items[i].msg, content: items[i].content });"""
NEW_PROJ = """  let out = [];
  for (const i of head) out.push({ ...items[i].msg, content: items[i].content });"""

OLD_PROJ2 = """  globalThis.__piCompactV43Last = {
    clipped,"""
NEW_PROJ2 = """  // v44：投影边界丢父调用时把孤儿工具输出降级为 user（否则压缩请求 400 → 静默降级本地摘要）
  out = __piCompactV44ToolFix(out);
  globalThis.__piCompactV43Last = {
    clipped,"""


def sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True)
    ap.add_argument("--out", required=True)
    args = ap.parse_args()
    src = Path(args.src)
    out = Path(args.out)
    text = src.read_text(encoding="utf-8")
    if MARK in text:
        print(f"[skip] 已是 v44 产物（{MARK}）")
        out.write_text(text, encoding="utf-8")
        print("sha256:", sha(out), out.stat().st_size, "bytes")
        return 0
    for anchor, name in ((OLD_CUT, "cut"), (OLD_TAIL, "tail"), (OLD_PROJ, "proj"), (OLD_PROJ2, "proj2")):
        n = text.count(anchor)
        if n != 1:
            print(f"[fail] 锚点 {name} 命中 {n} 次（期望 1），产物版本不匹配？", file=sys.stderr)
            return 2
    text = text.replace(OLD_CUT, NEW_CUT, 1)
    text = text.replace(OLD_TAIL, NEW_TAIL, 1)
    text = text.replace(OLD_PROJ, NEW_PROJ, 1)
    text = text.replace(OLD_PROJ2, NEW_PROJ2, 1)
    anchor_fn = "async function Fg(t, e, n, s, i = {}) {"
    if text.count(anchor_fn) != 1:
        print("[fail] Fg 锚点不唯一", file=sys.stderr)
        return 2
    text = text.replace(anchor_fn, HELPERS + "\n// v44 标记\nconst " + MARK + " = true;\n" + anchor_fn, 1)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(text, encoding="utf-8")
    print("[ok] patched:", out)
    print("sha256:", sha(out), out.stat().st_size, "bytes")
    if MARK not in out.read_text(encoding="utf-8"):
        print("[fail] 标记未写入", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
