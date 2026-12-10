#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v33 工具循环熔断（结果感知的重复调用保护）确定性补丁

问题（真实产物静态证据 + 可复现回测）：
  1) 主循环只有 80 轮总熔断（prepareRequest 里 `requestCount >= 80`），
     没有「连续重复同一工具、同一参数、同一结果」的早期保护。
  2) 模型一旦陷入 read/shell 重复调用，会连续跑满 80 轮才报错；每轮都
     真实请求上游、真实执行工具，烧 token 且让用户长时间等待。
  3) 只看参数不够：反复执行 `shell pytest` 时参数相同但结果会变化，
     属于正常迭代，不能误杀；必须把「结果摘要」纳入判定。

修复（只改 Yl() 与 Xl() 两个内核函数，不碰代理/流式/限流）：
  A. Yl() 执行前检查：同一「工具名 + 规范化参数」在上一次已连续 3 次
     得到相同结果时，第 4 次直接跳过并返回可读错误；第 5 次带
     terminate=true，强制结束本轮。
  B. Xl() 执行后记录「工具名 + 参数 + 结果摘要 + isError」；结果变化
     立即重置计数，因此正常的「改代码→重跑测试」不会被误判。
  C. 阈值可用 window.__piLoopGuardCfg = {maxSame, maxBlocks} 覆盖并夹取；
     window.__piLoopGuardStats 暴露最近一次状态，便于观测。
  D. 只做「连续相同」判定，不做跨调用的窗口统计，避免把交替 read(a)/
     read(b) 这类合法行为误判为循环。

用法：
  python3 scripts/patch_loop_guard_v33.py \
      --src public/assets/index-b6279fe4db.js \
      --out public/assets/ --html public/index.html
"""
import argparse
import hashlib
import sys
from pathlib import Path

MARK = "__piLoopGuardV33"

HELPERS = r'''
// ── v33: 工具循环熔断（结果感知） ──
// 判定键 = 工具名 + 规范化参数 + 结果摘要。只有三者连续相同才累计；
// 结果一变就重置，避免把「反复跑测试但输出在变」的正常迭代误杀。
const __piLoopGuardStates = typeof WeakMap === "function" ? new WeakMap() : null;
let __piLoopGuardFallback = null;

function __piLoopGuardCfg() {
  const d = { maxSame: 3, maxBlocks: 2 };
  try {
    const o = typeof window !== "undefined" ? window.__piLoopGuardCfg : null;
    if (!o || typeof o !== "object") return d;
    const n = Number(o.maxSame), b = Number(o.maxBlocks);
    if (Number.isFinite(n)) d.maxSame = Math.max(2, Math.min(10, Math.floor(n)));
    if (Number.isFinite(b)) d.maxBlocks = Math.max(1, Math.min(5, Math.floor(b)));
  } catch (e) {}
  return d;
}
function __piLoopGuardNew() {
  return { sig: "", digest: "", count: 0, blockedSig: "", blockCount: 0, blocks: 0, tool: "", at: 0 };
}
function __piLoopGuardState(ctx) {
  if (!ctx || typeof ctx !== "object")
    return __piLoopGuardFallback || (__piLoopGuardFallback = __piLoopGuardNew());
  if (__piLoopGuardStates) {
    let s = __piLoopGuardStates.get(ctx);
    if (!s) { s = __piLoopGuardNew(); __piLoopGuardStates.set(ctx, s); }
    return s;
  }
  return ctx.__piLoopGuard || (ctx.__piLoopGuard = __piLoopGuardNew());
}
function __piLoopGuardStable(v, depth) {
  if (v === null || typeof v !== "object") {
    if (typeof v === "string") return JSON.stringify(v);
    if (typeof v === "number" || typeof v === "boolean" || v === null) return String(v);
    if (typeof v === "undefined") return "undefined";
    try { return JSON.stringify(v) || String(v); } catch (e) { return String(v); }
  }
  if (depth > 8) return '"[depth]"';
  if (Array.isArray(v)) {
    let out = "[";
    for (let i = 0; i < v.length; i++) out += (i ? "," : "") + __piLoopGuardStable(v[i], depth + 1);
    return out + "]";
  }
  const keys = Object.keys(v).sort();
  let out = "{";
  for (let i = 0; i < keys.length; i++)
    out += (i ? "," : "") + JSON.stringify(keys[i]) + ":" + __piLoopGuardStable(v[keys[i]], depth + 1);
  return out + "}";
}
function __piLoopGuardHash(s) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h.toString(16) + ":" + s.length;
}
function __piLoopGuardDigest(result, isError) {
  let text = "";
  try {
    const c = result && result.content;
    if (Array.isArray(c)) {
      for (let i = 0; i < c.length; i++) {
        const b = c[i];
        if (!b) continue;
        if (b.type === "text") text += String(b.text || "");
        else if (b.type === "image") {
          const d = String(b.data || "");
          text += "image:" + String(b.mimeType || "") + ":" + d.length + ":" + d.slice(0, 48) + d.slice(-48);
        } else text += String(b.type || "") + ":" + String(b.text || b.data || "");
        text += "\u0001";
      }
    } else if (typeof result === "string") text = result;
    else if (result != null) text = JSON.stringify(result);
  } catch (e) { text = String(result); }
  return __piLoopGuardHash(text + "|" + (isError ? "1" : "0"));
}
function __piLoopGuardSig(call, args) {
  return String((call && call.name) || "") + "\u0000" + __piLoopGuardStable(args, 0);
}
function __piLoopGuardPublish(g, terminated) {
  try {
    if (typeof window !== "undefined")
      window.__piLoopGuardStats = {
        tool: g.tool, repeats: g.count, blocked: !!g.blockedSig,
        blocks: g.blocks, terminated: !!terminated, at: g.at,
      };
  } catch (e) {}
}
function __piLoopGuardCheck(ctx, call, args) {
  const g = __piLoopGuardState(ctx);
  const sig = __piLoopGuardSig(call, args);
  if (!g.blockedSig || g.blockedSig !== sig) return null;
  const cfg = __piLoopGuardCfg();
  g.blockCount += 1;
  g.blocks += 1;
  g.tool = String((call && call.name) || "tool");
  g.at = Date.now();
  const stop = g.blockCount >= cfg.maxBlocks;
  const res = Je(
    stop
      ? `检测到循环：${g.tool} 连续 ${cfg.maxSame} 次返回相同结果且参数未变，已阻止第 ${g.blocks} 次重复调用并结束本轮，避免继续消耗 token。请更换参数/工具，或直接基于已有结果回答。`
      : `检测到循环：${g.tool} 连续 ${cfg.maxSame} 次返回相同结果且参数未变，已跳过本次重复调用。请更换参数/工具，或直接基于已有结果回答。`,
  );
  if (stop) res.terminate = true;
  __piLoopGuardPublish(g, stop);
  return res;
}
function __piLoopGuardObserve(ctx, call, args, result, isError) {
  const g = __piLoopGuardState(ctx);
  const cfg = __piLoopGuardCfg();
  const sig = __piLoopGuardSig(call, args);
  const digest = __piLoopGuardDigest(result, isError);
  if (g.sig === sig && g.digest === digest) g.count += 1;
  else { g.sig = sig; g.digest = digest; g.count = 1; }
  if (g.count >= cfg.maxSame) { g.blockedSig = sig; g.blockCount = 0; }
  else { g.blockedSig = ""; g.blockCount = 0; }
  g.tool = String((call && call.name) || "tool");
  g.at = Date.now();
  __piLoopGuardPublish(g, false);
}
'''

OLD_A = """    const l = Mm(o, n),
      a = Am(o, l);
    if (s.beforeToolCall) {"""
NEW_A = """    const l = Mm(o, n),
      a = Am(o, l);
    const __lg = __piLoopGuardCheck(t, n, a);
    if (__lg) return { kind: "immediate", result: __lg, isError: !0 };
    if (s.beforeToolCall) {"""

OLD_B = """  return { toolCall: n.toolCall, result: o, isError: l, durationMs: s.durationMs };
}"""
NEW_B = """  __piLoopGuardObserve(t, n.toolCall, n.args, o, l);
  return { toolCall: n.toolCall, result: o, isError: l, durationMs: s.durationMs };
}"""

OLD_C = "async function Yl(t, e, n, s, i, r = t.tools ?? []) {"
NEW_C = HELPERS + "\nasync function Yl(t, e, n, s, i, r = t.tools ?? []) {"

ANCHORS = [("A", OLD_A, NEW_A), ("B", OLD_B, NEW_B), ("C", OLD_C, NEW_C)]


def sha10(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:10]


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--html", required=True)
    args = ap.parse_args()

    src = Path(args.src)
    out = Path(args.out)
    html_path = Path(args.html)
    text = src.read_text(encoding="utf-8")

    if MARK in text:
        print("已是 v33 产物，跳过：", src)
        return 0

    patched = text
    for key, old, new in ANCHORS:
        n = patched.count(old)
        if n != 1:
            raise SystemExit(f"锚点 {key} 命中 {n} 次（要求恰好 1 次），中止")
        patched = patched.replace(old, new, 1)

    marker = f"\n/* {MARK}: result-aware repeated tool-call circuit breaker (Yl/Xl) */\n"
    if marker not in patched:
        patched += marker

    new_name = f"index-{sha10(patched)}.js"
    (out / new_name).write_text(patched, encoding="utf-8")

    html = html_path.read_text(encoding="utf-8")
    if src.name not in html:
        if new_name in html:
            print("index.html 已指向新产物，跳过改写：", new_name)
            return 0
        raise SystemExit(f"index.html 未引用 {src.name}，中止")
    html_path.write_text(html.replace(src.name, new_name), encoding="utf-8")

    print("patched:", new_name)
    print("bytes  :", len(patched.encode("utf-8")))
    print("sha256 :", hashlib.sha256(patched.encode()).hexdigest())
    return 0


if __name__ == "__main__":
    sys.exit(main())
