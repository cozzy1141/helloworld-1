#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v40 会话预算护栏（token / USD）

问题（真实产物静态证据）：
  1) v39 已经能从消息自身汇总 `__piUsageTotals()`，但只用于展示：
     `prefs` 默认只有 toolPreference/streamMode/temperature/rememberKey/avatar，
     设置页只有 TEMPERATURE 与全局 RPM，没有任何「花到多少就停」的预算。
  2) 请求路径唯一的硬上限是 `requestCount >= 80`（轮数），不限制单轮输入/输出，
     也不限制费用；长上下文 + 高 maxTokens 仍可在一次请求里烧掉大量 token。
  3) 上游成熟实现都把预算放在「发起下一次工作之前」：
     - Codex `rollout_budget.rs`：`stop_budget()` 后 `check_start()` 直接返回
       `CodexErr::SessionBudgetExceeded`；还有 threshold reminder。
     - OpenHands `agent_controller.py`：`max_budget_per_task`（USD），每次 step 前
       比较 `metrics.accumulated_cost`，超过就触发 traffic control。
     - Aider `--max-chat-history-tokens`：超过阈值先摘要，属于软预算。
     one-agent 只有「显示已用」，没有「阻止继续用」。

修复（只改请求入口 + 摘要入口 + 设置表单，默认 0=不限，不改变旧行为）：
  A. `__piBudgetV40Cfg()`：读取 `window.__piBudget` / `__piBudgetCfg` / 已保存 prefs，
     单位分别是计费 token 与 USD；0/空 = 关闭。
  B. `__piBudgetV40Guard()`：请求前用「消息历史已用 + 本次预扣输入」判断；token 预算
     不足直接拦截，不发网络请求；余额足够时把本次 `maxTokens` 压到剩余额度，防止单次
     输出把预算打穿。USD 预算在配置了 `window.__piPricing` 时同样预估输入费用并压缩输出；
     未配置单价时只用已定价的历史费用判断，不伪造价格。
  C. `Ps()` 在 `__piTokenPreflight()` 之后、`ss()/fn()` 之前调用 guard；拦截时通过同一个
     `ni()` 事件流发 error（terminal=true，禁止降级到非流式再打一次）。
  D. `Cg()` 摘要请求同样过 guard；`Fg()` 已有本地摘要兜底，所以预算不足时压缩会退化为
     本地摘要，不会额外烧 token。
  E. 设置页新增「会话 TOKEN 预算」「会话费用预算 USD」，沿用既有 500ms 自动保存；
     启动时把持久化 prefs 注入 `__piBudgetCfg`。
  F. context-label 在 v39 本轮/会话后追加预算进度；title 给出明细。
  G. 标记 `__piBudgetGuardV40`，补丁幂等。

用法：
  python3 scripts/patch_budget_guard_v40.py \
      --src tests/fixtures/legacy-index/index-481e4c4e49.js \
      --out public/assets/ --html public/index.html
"""
import argparse
import hashlib
import re
import sys
from pathlib import Path

MARK = "__piBudgetGuardV40"

HELPER = r'''// ── v40: 会话预算护栏（token / USD）· MARK __piBudgetGuardV40 ──
// 预算判断只看已持久化的消息 usage（v39 口径），所以刷新/切会话后仍然成立。
function __piBudgetV40Num(v) { return Number.isFinite(v) && v > 0 ? v : 0; }
function __piBudgetV40Cfg() {
  let raw = null;
  try { raw = globalThis.__piBudget; } catch (_) {}
  if (!raw) { try { raw = globalThis.__piBudgetCfg; } catch (_) {} }
  if (!raw) { try { raw = globalThis.__piPrefsRead ? globalThis.__piPrefsRead() : null; } catch (_) {} }
  if (!raw || typeof raw !== "object") return { tokens: 0, usd: 0 };
  return {
    tokens: __piBudgetV40Num(raw.tokens != null ? raw.tokens : raw.budgetTokens),
    usd: __piBudgetV40Num(raw.usd != null ? raw.usd : raw.budgetUsd),
  };
}
function __piBudgetV40Price(model) {
  let t = null;
  try { t = (typeof window !== "undefined" && window.__piPricing) || null; } catch (_) {}
  const p = t && typeof t === "object" ? t[String(model || globalThis.__piActiveModel || "")] : null;
  if (!p || typeof p !== "object") return null;
  const n = __piBudgetV40Num;
  const input = n(p.input), output = n(p.output);
  const cacheRead = Number.isFinite(p.cacheRead) ? n(p.cacheRead) : input;
  if (!(input + output + cacheRead > 0)) return null;
  return { input, output, cacheRead };
}
// 返回 ok=false 时调用方必须终止本次请求；ok=true 时 maxTokens 可能被压缩到剩余额度。
function __piBudgetV40Guard(cfg, messages, inputTokens, maxTokens) {
  const b = __piBudgetV40Cfg(), tot = __piUsageTotals(messages || []);
  const outMax = Math.max(1, Number(maxTokens) || 1);
  if (!b.tokens && !b.usd) return { ok: !0, maxTokens: outMax, used: tot.billed, usedCost: tot.cost, limit: 0, limitCost: 0 };
  // 预扣估算用「文本估算 + 模板/工具帧开销」，故意略保守：
  // 真实 prompt 往往比纯文本估算多 20~60 tok，低估会让单次输出把预算打穿。
  const est = Math.max(0, Math.ceil((Number(inputTokens) || 0) * 1.1) + 24);
  let cap = outMax, reasons = [], tokenOver = !1, costOver = !1;
  if (b.tokens) {
    const used = tot.billed, remaining = b.tokens - used;
    if (remaining <= est) {
      tokenOver = !0;
      reasons.push(`token 预算已用尽（已用 ${__piUsageFmt(used)} / 上限 ${__piUsageFmt(b.tokens)}，本次预计输入 ${__piUsageFmt(est)}）`);
    } else {
      cap = Math.min(cap, Math.max(1, Math.floor(remaining - est)));
    }
  }
  if (b.usd) {
    const usedCost = Math.max(0, Number(tot.cost) || 0), remainingCost = b.usd - usedCost;
    const price = __piBudgetV40Price(cfg && cfg.model);
    if (remainingCost <= 0) {
      costOver = !0;
      reasons.push(`费用预算已用尽（已用 $${usedCost.toFixed(4)} / 上限 $${b.usd.toFixed(4)}）`);
    } else if (price) {
      // 输入按非缓存价保守估算（缓存命中只会更便宜），避免低估后打穿预算。
      const inputCost = est * price.input / 1e6;
      if (remainingCost <= inputCost) {
        costOver = !0;
        reasons.push(`费用预算不足（已用 $${usedCost.toFixed(4)} / 上限 $${b.usd.toFixed(4)}，本次预计输入 $${inputCost.toFixed(4)}）`);
      } else if (price.output > 0) {
        cap = Math.min(cap, Math.max(1, Math.floor((remainingCost - inputCost) * 1e6 / price.output)));
      }
    }
  }
  if (reasons.length) {
    return {
      ok: !1, message: `预算护栏已拦截本次请求：${reasons.join("；")}。请在「设置 → 运行偏好」提高预算，或新建会话后重试；本次未向上游发送请求。`,
      used: tot.billed, usedCost: tot.cost, limit: b.tokens, limitCost: b.usd,
      maxTokens: cap, tokenOver, costOver,
    };
  }
  return { ok: !0, maxTokens: cap, capped: cap < outMax, used: tot.billed, usedCost: tot.cost, limit: b.tokens, limitCost: b.usd };
}
function __piBudgetV40Label(sess) {
  const b = __piBudgetV40Cfg();
  if (!b.tokens && !b.usd) return null;
  const s = sess || {}, used = Math.max(0, Number(s.billed) || 0), cost = Math.max(0, Number(s.cost) || 0);
  const parts = [];
  if (b.tokens) parts.push(`${__piUsageFmt(used)}/${__piUsageFmt(b.tokens)} tok`);
  if (b.usd) parts.push(`$${cost.toFixed(4)}/$${b.usd.toFixed(4)}`);
  const over = !!((b.tokens && used >= b.tokens) || (b.usd && cost >= b.usd));
  const lines = [];
  if (b.tokens) lines.push(`预算：token ${Math.round(used).toLocaleString()} / ${Math.round(b.tokens).toLocaleString()}（${Math.min(999, Math.round(used / b.tokens * 100))}%）`);
  if (b.usd) lines.push(`预算：费用 $${cost.toFixed(4)} / $${b.usd.toFixed(4)}${s.costKnown ? "" : "（部分请求未配置单价，仅统计已定价部分）"}`);
  return { text: ` · 预算 ${parts.join(" · ")}${over ? "（已用尽）" : ""}`, line: lines.join("\n"), over };
}
'''


def apply(src: str) -> str:
    # A. 默认 prefs 增加两个 0=关闭字段
    a = '    rememberKey: !0,\n    avatar: { letter: "P", bg: "#111111" },'
    if src.count(a) != 1:
        raise SystemExit("prefs 默认锚点不唯一，拒绝修改")
    src = src.replace(a, '    rememberKey: !0,\n    budgetTokens: 0,\n    budgetUsd: 0,\n    avatar: { letter: "P", bg: "#111111" },', 1)

    # B. helper 插在 __piUsageFmt 之后（此时 __piUsageTotals 已定义）
    a = '''function __piUsageFmt(v) {
  const n = __piUsageNum(v);
  if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1) + "k";
  return String(Math.round(n));
}
'''
    if src.count(a) != 1:
        raise SystemExit("usageFmt 锚点不唯一，拒绝修改")
    src = src.replace(a, a + HELPER, 1)

    # C. label 追加预算进度
    a = '  return { text, title: lines.join("\\n") };\n}\n\nfunction __piTextTokens'
    if src.count(a) != 1:
        raise SystemExit("usageLabel 锚点不唯一，拒绝修改")
    src = src.replace(
        a,
        '  const __b = __piBudgetV40Label(s);\n'
        '  if (__b) { text += __b.text; lines.push(__b.line); }\n'
        '  return { text, title: lines.join("\\n") };\n}\n\nfunction __piTextTokens',
        1,
    )

    # D. Ps 请求入口：预扣之后、构造/发送之前拦截；余额不足时压缩 maxTokens
    a = '    const d = ss(t, e, n, s, i),\n      u = await fn(d, t, i, r);'
    if src.count(a) != 1:
        raise SystemExit("Ps 请求锚点不唯一，拒绝修改")
    src = src.replace(
        a,
        '    const __bg = __piBudgetV40Guard(t, s, __piTokenLedger().preflight.input, t.maxTokens);\n'
        '    if (!__bg.ok) {\n'
        '      o.error(__bg.message);\n'
        '      return { state: "error", content: !1, terminal: !0, budgetExceeded: !0, budget: __bg };\n'
        '    }\n'
        '    __bg.maxTokens < t.maxTokens && (t = { ...t, maxTokens: __bg.maxTokens });\n' + a,
        1,
    )

    # E. Cg 摘要请求：同样在构造 payload 之前过 guard；Fg 会退化为本地摘要
    a = 'async function Cg(t, e, n, s) {\n  const i = { ...t, tools: "prompt" },\n    r = [];\n  let o;\n  try {'
    if src.count(a) != 1:
        raise SystemExit("Cg 锚点不唯一，拒绝修改")
    src = src.replace(
        a,
        'async function Cg(t, e, n, s) {\n  let i = { ...t, tools: "prompt" },\n    r = [];\n  let o;\n'
        '  const __bg = __piBudgetV40Guard(i, e, ht(e || []) + __piTextTokens(n), i.maxTokens);\n'
        '  if (!__bg.ok) throw new Error(__bg.message);\n'
        '  __bg.maxTokens < i.maxTokens && (i = { ...i, maxTokens: __bg.maxTokens });\n  try {',
        1,
    )

    # F. 设置页字段
    a = '    <div class="prefs-save-row"><button type="button" class="primary-button" data-action="save-prefs">立即保存</button>'
    if src.count(a) != 1:
        raise SystemExit("prefs 表单锚点不唯一，拒绝修改")
    src = src.replace(
        a,
        '    <div class="field-grid"><div><label class="field-label">会话 TOKEN 预算</label><input name="budgetTokens" type="number" min="0" step="1000" placeholder="0 / 不限" value="${w.prefs.budgetTokens || ""}" aria-label="会话 token 预算"><p class="field-help">按计费 token 累计；达到后下一次请求在本地拦截。</p></div><div><label class="field-label">会话费用预算 USD</label><input name="budgetUsd" type="number" min="0" step="0.01" placeholder="0 / 不限" value="${w.prefs.budgetUsd || ""}" aria-label="会话费用预算"><p class="field-help">需配置 window.__piPricing 单价；未定价时只统计已定价部分。</p></div></div>\n' + a,
        1,
    )

    # G. 收集表单时写入 prefs + 运行时覆盖
    a = '  const s = Number(e.get("globalRpm"));\n  w.prefs.globalRpm = Number.isFinite(s) && s >= 1 ? Math.floor(s) : void 0;\n  return !0;'
    if src.count(a) != 1:
        raise SystemExit("prefs collect 锚点不唯一，拒绝修改")
    src = src.replace(
        a,
        '  const s = Number(e.get("globalRpm"));\n'
        '  w.prefs.globalRpm = Number.isFinite(s) && s >= 1 ? Math.floor(s) : void 0;\n'
        '  const bt = Number(e.get("budgetTokens"));\n'
        '  w.prefs.budgetTokens = Number.isFinite(bt) && bt > 0 ? Math.floor(bt) : 0;\n'
        '  const bu = Number(e.get("budgetUsd"));\n'
        '  w.prefs.budgetUsd = Number.isFinite(bu) && bu > 0 ? Math.round(bu * 1e6) / 1e6 : 0;\n'
        '  try { globalThis.__piBudgetCfg = { tokens: w.prefs.budgetTokens, usd: w.prefs.budgetUsd }; } catch (_) {}\n'
        '  return !0;',
        1,
    )

    # H. 启动时把持久化 prefs 注入运行时（服务端/测试可用 window.__piBudget 覆盖）
    a = '    (w = await vp()),\n'
    if src.count(a) != 1:
        raise SystemExit("boot 锚点不唯一，拒绝修改")
    src = src.replace(
        a,
        '    (w = await vp()),\n'
        '    (globalThis.__piPrefsRead = () => w.prefs || null),\n'
        '    (globalThis.__piBudgetCfg = { tokens: (w.prefs && w.prefs.budgetTokens) || 0, usd: (w.prefs && w.prefs.budgetUsd) || 0 }),\n',
        1,
    )

    for needle in (
        "function __piBudgetV40Guard(",
        "function __piBudgetV40Label(",
        "__piBudgetV40Guard(t, s, __piTokenLedger().preflight.input, t.maxTokens)",
        "__piBudgetV40Guard(i, e, ht(e || []) + __piTextTokens(n), i.maxTokens)",
        "budgetTokens",
        "budgetUsd",
        "预算护栏已拦截本次请求",
    ):
        if needle not in src:
            raise SystemExit(f"插入失败：缺 {needle}")
    return src


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True)
    ap.add_argument("--out", default=None)
    ap.add_argument("--html", default="public/index.html")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    src_path = Path(args.src)
    src = src_path.read_text(encoding="utf-8")
    if MARK in src:
        print(f"已是 {MARK}，跳过（幂等）")
        return 0
    out_src = apply(src)
    h = hashlib.sha256(out_src.encode("utf-8")).hexdigest()
    name = f"index-{h[:10]}.js"
    print(f"新产物：public/assets/{name}  ({len(out_src)} bytes, sha256 {h[:16]}…)")
    if args.dry_run:
        return 0

    out_dir = Path(args.out) if args.out else src_path.parent
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / name).write_text(out_src, encoding="utf-8")

    html_path = Path(args.html)
    if html_path.exists():
        html = html_path.read_text(encoding="utf-8")
        if name in html:
            print("index.html 已引用新产物")
        elif src_path.name in html:
            html_path.write_text(html.replace(src_path.name, name), encoding="utf-8")
            print(f"index.html: {src_path.name} → {name}")
        else:
            new_html, k = re.subn(r"assets/index-[0-9a-f]{6,}\.js", f"assets/{name}", html)
            if k:
                html_path.write_text(new_html, encoding="utf-8")
                print(f"index.html: 旧 hash 引用 → {name}（{k} 处）")
            else:
                print("警告：index.html 未引用旧产物，未改动", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
