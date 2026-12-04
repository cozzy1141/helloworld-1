#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v39 用量会计（终态回填 + 回合/会话汇总 + 可选费用）

问题（真实产物静态证据 + 真实端点回测基线）：
  1) v17 建了两阶段账本 `__piTokenLedger`（preflight 预扣 + upstream 回报），但结果只写进
     `globalThis.__piTokenLedger`：**不累计、不回填消息、不展示**。`__piTokenFinalize()`
     只在流式正常收尾时被调用 1 次，返回值没有人读。
  2) 上游没回报 usage 时（中止 / 网关裁剪 / 错误终态），assistant 消息 `usage` 保持
     `lg()` 的全 0；子代理 `errMsg()` 更是硬编码 `usage: {input:0,...}`。用户看到
     「0 token」，日志也无法区分「真的 0」与「未知」——Codex 在 `thread_usage.rs` 明确
     用 `Option` 表达「None means unknown, not zero」，one-agent 无条件写 0 属于错误口径。
  3) 没有回合/会话口径。UI 只有 `ht()` 估算的上下文占用 + 最后一次缓存命中率；
     多轮工具调用的累计消耗、中止那一轮的真实输入、会话总计全部不可见。
     Aider `calculate_and_show_tokens_and_cost()` 同时给 message/session 双口径，
     并把 cache read/write 与 `token_count()` 估算回退分开报告。
  4) `usage.cost` 恒为 0：model.cost 四项全 0、`lg()` 直接写 `cost: 0`，UI 无价格入口。
     本轮不伪造单价，只提供 `window.__piPricing`（USD/百万 token）可选覆盖；未配置时
     明确显示「未配置单价」，不显示 $0。
  5) 上下文占用口径：OpenAI 兼容网关 `prompt_tokens` 已含缓存读，Anthropic 的
     `input_tokens` 不含缓存读写。会话汇总若一律 `input+output`，缓存命中越多越失真。

修复（只改请求收尾/用量 helper + context-label 一行；默认参数下工具与网络行为不变）：
  A. `Ps()` 请求入口统一做 `__piTokenPreflight`（原先只在 `Eg()` 主路径做，子代理裸
     `ha()` 会沿用上一次的估算），并在 2xx 后打 `accepted` 标记。
  B. 新增 `__piUsageSettle()`：流式 finish / error（含中止、HTTP 错误、空闲超时）都把
     `ledger` 结算写回消息：上游有 usage 用上游（source=upstream），2xx 但没有 usage 用
     请求前估算（source=estimate），请求未成功则 source=none 且保持 0。
  C. 新增 format 感知的 prompt/billed 口径（Anthropic 加回缓存读写），避免双重计数。
  D. 新增 `__piUsageTotals()` / `__piUsageTurnSlice()` / `__piUsageLabel()`：从消息自身
     求和（消息已持久化，刷新/切会话后仍成立），context-label 增加「本轮 / 会话」，
     title 展开明细与「估算/未知」来源。
  E. 新增 `globalThis.__piUsageBook` 请求级累计（requests/estimate/upstream/unknown），
     便于日志与回测取证；不替代消息级求和，避免重复计数。
  F. 标记 `__piUsageLedgerV39`，补丁幂等。

用法：
  python3 scripts/patch_usage_ledger_v39.py \
      --src tests/fixtures/legacy-index/index-12fa006187.js \
      --out public/assets/ --html public/index.html
"""
import argparse
import hashlib
import sys
from pathlib import Path

MARK = "__piUsageLedgerV39"

HELPER = r'''// ── v39: 用量会计（终态回填 + 回合/会话汇总 + 可选费用）· MARK __piUsageLedgerV39 ──
// v17 的两阶段账本只写 globalThis.__piTokenLedger，不累计也不回填消息：上游省略 usage
// （中止/网关裁剪/错误）时消息 usage 恒为 0，成本恒为 0。这里补上「终态结算 + 汇总」。
function __piUsageNum(x) { return Number.isFinite(x) && x > 0 ? x : 0; }
function __piUsageIsAnthropic(m) {
  const f = String((m && m.api) || "").toLowerCase();
  return f === "anthropic" || f === "claude";
}
// Anthropic 的 input 不含缓存读写；OpenAI 兼容网关的 prompt_tokens 已含缓存读。
function __piUsagePrompt(m, u) {
  const inp = __piUsageNum(u && u.input), cr = __piUsageNum(u && u.cacheRead), cw = __piUsageNum(u && u.cacheWrite);
  return __piUsageIsAnthropic(m) ? inp + cr + cw : inp + cw;
}
// 可选费用：window.__piPricing[model] = { input, output, cacheRead?, cacheWrite? }，USD/百万 token。
// 未配置返回 { known:false }，调用方必须显示「未配置」而不是 $0（Codex: None != zero）。
function __piUsageCost(msg, u) {
  let T = null;
  try { T = (typeof window !== "undefined" && window.__piPricing) || null; } catch (_) { T = null; }
  const p = T && typeof T === "object" ? T[String((msg && msg.model) || "")] : null;
  if (!p || typeof p !== "object") return { total: 0, known: !1 };
  const nx = (x) => (Number.isFinite(x) && x >= 0 ? x : 0);
  const pin = nx(p.input), pout = nx(p.output);
  const pcr = Number.isFinite(p.cacheRead) ? nx(p.cacheRead) : pin;
  const pcw = Number.isFinite(p.cacheWrite) ? nx(p.cacheWrite) : pin;
  if (!(pin + pout + pcr + pcw > 0)) return { total: 0, known: !1 };
  const cr = __piUsageNum(u.cacheRead), cw = __piUsageNum(u.cacheWrite);
  const effIn = __piUsageIsAnthropic(msg) ? __piUsageNum(u.input) : Math.max(0, __piUsageNum(u.input) - cr);
  const total = (effIn * pin + cr * pcr + cw * pcw + __piUsageNum(u.output) * pout) / 1e6;
  return { total, known: Number.isFinite(total) };
}
function __piTokenAccepted() { const L = __piTokenLedger(); L.accepted = !0; return L; }
// 终态结算：上游有 usage 用上游；2xx 但无 usage 用请求前估算；请求未成功 → none（保持 0）。
function __piUsageSettle(msg, cfg) {
  const u = msg && msg.usage;
  if (!u) return u;
  const n = __piUsageNum, L = __piTokenLedger(), F = __piTokenFinalize();
  const has = n(u.input) + n(u.output) + n(u.cacheRead) + n(u.cacheWrite);
  let source = F.source === "upstream" ? "upstream" : has > 0 ? "estimate" : "none";
  const outEst = Math.max(n(F.output), __piTextTokens(typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content || "")));
  if (has === 0 && L.accepted && (n(F.input) || outEst)) {
    u.input = n(F.input); u.output = outEst;
    u.cacheRead = n(F.cacheRead); u.cacheWrite = n(F.cacheWrite); u.reasoning = n(F.reasoning);
    source = "estimate";
  } else if (has > 0) {
    // 部分字段（如 Anthropic message_start 只给 input）用账本补齐缺失项，不覆盖已有值。
    if (!n(u.cacheRead) && n(F.cacheRead)) u.cacheRead = n(F.cacheRead);
    if (!n(u.cacheWrite) && n(F.cacheWrite)) u.cacheWrite = n(F.cacheWrite);
  }
  u.source = source;
  u.totalTokens = n(u.input) + n(u.output);
  u.promptTokens = __piUsagePrompt(msg, u);
  u.billedTokens = u.promptTokens + n(u.output);
  const c = __piUsageCost(msg, u);
  u.costKnown = c.known;
  u.cost = c.known ? c.total : 0;
  const B = (globalThis.__piUsageBook = globalThis.__piUsageBook || {
    requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0,
    prompt: 0, billed: 0, cost: 0, estimate: 0, upstream: 0, unknown: 0, last: null,
  });
  B.requests += 1;
  B.input += n(u.input); B.output += n(u.output);
  B.cacheRead += n(u.cacheRead); B.cacheWrite += n(u.cacheWrite); B.reasoning += n(u.reasoning);
  B.prompt += u.promptTokens; B.billed += u.billedTokens;
  if (u.costKnown) B.cost += u.cost;
  if (source === "estimate") B.estimate += 1;
  else if (source === "upstream") B.upstream += 1;
  else B.unknown += 1;
  B.last = {
    model: (msg && msg.model) || (cfg && cfg.model) || "",
    format: (msg && msg.api) || (cfg && cfg.format) || "",
    source, input: n(u.input), output: n(u.output), prompt: u.promptTokens,
    billed: u.billedTokens, cost: u.cost, costKnown: !!u.costKnown, at: Date.now(),
  };
  B.model = B.last.model; B.format = B.last.format;
  return u;
}
// 从消息自身求和：消息已写进会话存储，刷新/切会话后依然成立（不依赖内存账本）。
function __piUsageTotals(list) {
  const out = {
    requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0,
    prompt: 0, billed: 0, cost: 0, costKnown: !0, estimate: 0, upstream: 0, unknown: 0,
  };
  const n = __piUsageNum;
  for (const m of list || []) {
    if (!m || m.role !== "assistant" || !m.usage) continue;
    const u = m.usage;
    const has = n(u.input) + n(u.output) + n(u.cacheRead) + n(u.cacheWrite);
    if (!has) continue;
    out.requests += 1;
    out.input += n(u.input); out.output += n(u.output);
    out.cacheRead += n(u.cacheRead); out.cacheWrite += n(u.cacheWrite); out.reasoning += n(u.reasoning);
    const pt = Number.isFinite(u.promptTokens) && u.promptTokens >= 0 ? u.promptTokens : __piUsagePrompt(m, u);
    out.prompt += pt;
    out.billed += Number.isFinite(u.billedTokens) && u.billedTokens >= 0 ? u.billedTokens : pt + n(u.output);
    if (u.costKnown && Number.isFinite(u.cost)) out.cost += u.cost;
    else out.costKnown = !1;
    if (u.source === "estimate") out.estimate += 1;
    else if (u.source === "upstream") out.upstream += 1;
    else out.unknown += 1;
  }
  return out;
}
// 「本轮」= 最后一条 user 消息之后的所有 assistant 消息（多轮工具调用合并统计）。
function __piUsageTurnSlice(list) {
  const arr = list || [];
  for (let k = arr.length - 1; k >= 0; k--) {
    if (arr[k] && arr[k].role === "user") return arr.slice(k);
  }
  return arr.slice();
}
function __piUsageFmt(v) {
  const n = __piUsageNum(v);
  if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1) + "k";
  return String(Math.round(n));
}
function __piUsageLabel(turn, sess) {
  const t = turn || {}, s = sess || {};
  let text = "";
  if (t.requests) text += ` · 本轮 ${__piUsageFmt(t.prompt)}↑/${__piUsageFmt(t.output)}↓`;
  if (s.requests) text += ` · 会话 ${__piUsageFmt(s.billed)} tok`;
  if (t.requests && t.estimate) text += "（估算）";
  const lines = [];
  if (t.requests) {
    lines.push(`本轮：请求 ${t.requests} 次 / 输入 ${__piUsageFmt(t.prompt)} / 输出 ${__piUsageFmt(t.output)} / 缓存读 ${__piUsageFmt(t.cacheRead)}${t.estimate ? ` / 估算 ${t.estimate} 次` : ""}`);
  }
  if (s.requests) {
    lines.push(`会话：请求 ${s.requests} 次 / 输入 ${__piUsageFmt(s.prompt)} / 输出 ${__piUsageFmt(s.output)} / 缓存读 ${__piUsageFmt(s.cacheRead)} / 计费 token ${__piUsageFmt(s.billed)}`);
    if (s.estimate) lines.push(`其中 ${s.estimate} 次上游未回报 usage，按请求前估算结算`);
    if (s.unknown) lines.push(`其中 ${s.unknown} 次请求未成功，无用量可结算`);
    lines.push(s.costKnown && s.cost > 0
      ? `费用：$${s.cost.toFixed(4)}（单价来自 window.__piPricing，USD/百万 token）`
      : "费用：未配置单价（window.__piPricing），不显示金额");
  }
  return { text, title: lines.join("\n") };
}

'''


def apply(src: str) -> str:
    # A. helper 插入点：__piTokenFinalize 结尾 + __piTextTokens 之前（唯一）
    helper_anchor = "  return L.final;\n}\n\nfunction __piTextTokens(v, model) {"
    if src.count(helper_anchor) != 1:
        raise SystemExit("helper 插入锚点不唯一，拒绝修改")
    out = src.replace(
        helper_anchor,
        "  return L.final;\n}\n" + HELPER + "function __piTextTokens(v, model) {",
        1,
    )

    # B. preflight 重置 accepted 标记
    a = "  L.preflight = { input: num(inputTokens), output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };"
    if out.count(a) != 1:
        raise SystemExit("preflight 锚点不唯一，拒绝修改")
    out = out.replace(a, a + "\n  L.accepted = !1;", 1)

    # C. Ps 请求入口统一预扣（原先只在 Eg 主路径做，子代理裸 ha() 会沿用上一次估算）
    a = "    const d = ss(t, e, n, s, i),\n      u = await fn(d, t, i, r);"
    if out.count(a) != 1:
        raise SystemExit("Ps 请求构造锚点不唯一，拒绝修改")
    out = out.replace(
        a,
        "    __piTokenPreflight(\n"
        "      ht(s || []) + __piTextTokens(typeof e === \"string\" ? e : e ? JSON.stringify(e) : \"\") +\n"
        "        __piTextTokens(n && n.length ? JSON.stringify(n) : \"\"),\n"
        "      t.model, t.format\n"
        "    );\n" + a,
        1,
    )

    # D. Eg 里的旧预扣改为空（统一由 Ps 负责，避免同一请求算两遍）
    a = (
        "        __piTokenPreflight(\n"
        "          ht(h) + __piTextTokens(typeof d == \"string\" ? d : d ? JSON.stringify(d) : \"\") + __piTextTokens(u && u.length ? JSON.stringify(u) : \"\"),\n"
        "          r.model, r.format\n"
        "        );\n"
    )
    if out.count(a) != 1:
        raise SystemExit("Eg preflight 锚点不唯一，拒绝修改")
    out = out.replace(a, "        // v39：预扣统一在 Ps() 请求入口做（覆盖主路径与子代理裸 ha()）。\n", 1)

    # E. 2xx 后标记 accepted
    a = "    __piRequestPhase = !1;\n    const h = await kg(u, t, o, r, l);"
    if out.count(a) != 1:
        raise SystemExit("Ps 2xx 锚点不唯一，拒绝修改")
    out = out.replace(a, "    __piRequestPhase = !1, __piTokenAccepted();\n    const h = await kg(u, t, o, r, l);", 1)

    # F0. DeepSeek/部分兼容网关把缓存命中放在顶层 prompt_cache_hit_tokens；
    #     v17 只读 prompt_tokens_details.cached_tokens → 真实端点缓存率恒 0、费用按全价计。
    a = "    o.cacheRead = num(raw.prompt_tokens_details && raw.prompt_tokens_details.cached_tokens);"
    if out.count(a) != 1:
        raise SystemExit("normalize cacheRead 锚点不唯一，拒绝修改")
    out = out.replace(a, "    o.cacheRead = num(raw.prompt_tokens_details && raw.prompt_tokens_details.cached_tokens) || num(raw.prompt_cache_hit_tokens);", 1)

    # F0b. OpenAI 流式 SSE 分支绕过 __piNormalizeUsage，直接读 prompt_tokens_details.cached_tokens；
    #      DeepSeek 真实端点把命中放在顶层 prompt_cache_hit_tokens（自检响应可见），
    #      结果真实链路缓存命中恒 0、reasoning 也丢。这里补齐并透出 reasoning。
    a = (
        "  i.usage &&\n"
        "    s.usage(\n"
        "      i.usage.prompt_tokens || 0,\n"
        "      i.usage.completion_tokens || 0,\n"
        "      i.usage.prompt_tokens_details?.cached_tokens || 0,\n"
        "    );"
    )
    if out.count(a) != 1:
        raise SystemExit("OpenAI 流式 usage 锚点不唯一，拒绝修改")
    out = out.replace(
        a,
        "  i.usage &&\n"
        "    s.usage(\n"
        "      i.usage.prompt_tokens || 0,\n"
        "      i.usage.completion_tokens || 0,\n"
        "      i.usage.prompt_tokens_details?.cached_tokens || i.usage.prompt_cache_hit_tokens || 0,\n"
        "      0,\n"
        "      i.usage.completion_tokens_details?.reasoning_tokens || 0,\n"
        "    );",
        1,
    )

    # F. 正常终态结算
    a = "    __piTokenFinalize(), e.push({ type: \"done\", reason: y, message: n });"
    if out.count(a) != 1:
        raise SystemExit("ni finish 锚点不唯一，拒绝修改")
    out = out.replace(a, "    __piUsageSettle(n, t), e.push({ type: \"done\", reason: y, message: n });", 1)

    # G. 错误/中止终态结算（HTTP 错误、空闲超时、用户中止都走这里）
    a = "          (n.errorMessage = u),\n          (l = !0),\n          e.push({ type: \"error\", reason: h, error: n }));"
    if out.count(a) != 1:
        raise SystemExit("ni error 锚点不唯一，拒绝修改")
    out = out.replace(
        a,
        "          (n.errorMessage = u),\n          __piUsageSettle(n, t),\n          (l = !0),\n          e.push({ type: \"error\", reason: h, error: n }));",
        1,
    )

    # H. UI：context-label 增加本轮/会话口径（保持原有逗号表达式链）
    a = (
        "  __cache && (e += ` · 缓存 ${__cache.pct}%`),\n"
        "    (E(\"#context-label\").textContent = e),\n"
        "    __cache ? E(\"#context-label\").setAttribute(\"title\", `缓存读取 ${__cache.cr.toLocaleString()} / 输入合计 ${__cache.total.toLocaleString()}（格式 ${__cache.fmt || \"未知\"}）`) : E(\"#context-label\").removeAttribute(\"title\"),\n"
    )
    if out.count(a) != 1:
        raise SystemExit("context-label 锚点不唯一，拒绝修改")
    new_ui = (
        "  __cache && (e += ` · 缓存 ${__cache.pct}%`),\n"
        "    (() => {\n"
        "      const __msgs = (U?.agent ? U.agent.state.messages : []) || [];\n"
        "      const __sess = __piUsageTotals(__msgs);\n"
        "      const __turn = __piUsageTotals(__piUsageTurnSlice(__msgs));\n"
        "      const __ul = __piUsageLabel(__turn, __sess);\n"
        "      __ul.text && (e += __ul.text);\n"
        "      E(\"#context-label\").textContent = e;\n"
        "      const __ti = [\n"
        "        __cache ? `缓存读取 ${__cache.cr.toLocaleString()} / 输入合计 ${__cache.total.toLocaleString()}（格式 ${__cache.fmt || \"未知\"}）` : \"\",\n"
        "        __ul.title,\n"
        "      ].filter(Boolean).join(\"\\n\");\n"
        "      __ti ? E(\"#context-label\").setAttribute(\"title\", __ti) : E(\"#context-label\").removeAttribute(\"title\");\n"
        "    })(),\n"
    )
    out = out.replace(a, new_ui, 1)

    # 自检：所有插入点都在
    for needle in (
        "function __piUsageSettle(",
        "function __piUsageTotals(",
        "function __piUsageLabel(",
        "__piTokenAccepted();",
        "__piUsageSettle(n, t), e.push",
        "L.accepted = !1;",
        "__piUsageTurnSlice(__msgs)",
    ):
        if needle not in out:
            raise SystemExit(f"插入失败：缺 {needle}")
    return out


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True)
    ap.add_argument("--out", default=None, help="输出目录（默认与 src 同目录）")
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
        import re as _re
        if name in html:
            print("index.html 已引用新产物")
        elif src_path.name in html:
            html_path.write_text(html.replace(src_path.name, name), encoding="utf-8")
            print(f"index.html: {src_path.name} → {name}")
        else:
            new_html, k = _re.subn(r"assets/index-[0-9a-f]{6,}\.js", f"assets/{name}", html)
            if k:
                html_path.write_text(new_html, encoding="utf-8")
                print(f"index.html: 旧 hash 引用 → {name}（{k} 处）")
            else:
                print("警告：index.html 未引用旧产物，未改动", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
