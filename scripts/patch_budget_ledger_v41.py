#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v41 会话预算账本（压缩/裁剪后不归零）

问题（真实证据，见 reports/budget-ledger-v41/）：
  v40 的护栏用 `__piUsageTotals(messages)` 判断「已花多少」，而上下文压缩 `Fg()`
  会把 `agent.state.messages` 换成「摘要 + 保留尾部」（真实产物 40 条 → 5 条，
  带 usage 的 assistant 消息 20 → 2 条），于是：
    - 压缩前累计 10,000 计费 token；
    - 压缩后同一会话只剩 1,000；
    - 预算设成 10,000（已花光）时 `__piBudgetV40Guard` 仍返回 ok=true，下一次请求照发。
  这是 v40 选点（会话预算）自身的正确性缺口：花得越多越容易压缩，压缩后额度越大。
  上游做法都是「账本跟会话/线程走，不跟可见上下文走」：
    - Codex `rollout_budget.rs`：预算记账在 rollout/session 状态，`stop_budget()` 与消息裁剪无关；
    - OpenHands `max_budget_per_task`：比较 `metrics.accumulated_cost`（任务级累计）；
    - Aider `--max-chat-history-tokens` 只是软预算（摘要后继续），所以它不需要账本。

修复（只加账本 + 两处读取点，不动预算语义、不动请求路径）：
  A. `__piUsageSettle()` 终态结算后，把「计费 token / 费用」累加到按 sessionId 分桶的
     账本（`__piActiveSessionId` 由 `Eg()` 设置；无 sessionId 归到 default 桶）。
     WeakSet 去重，同一条消息只记一次（finish 与 error 都走 settle 的兜底）。
  B. `__piBudgetV40Guard()` 的「已用」改为 `max(消息求和, 账本)`：
     消息里有的不重复加，压缩掉的仍保留，正常会话零行为变化。
  C. `__piBudgetV40Label()` 同样用 max，压缩后 UI 不再显示「已用 1k」的错觉。
  D. 账本按会话分桶并落 localStorage（best-effort，失败静默），刷新后仍成立；
     最多保留 50 个会话桶。`__piBudgetV41Reset()` 供高级用户在控制台清空。
  E. 标记 `__piBudgetLedgerV41`，补丁幂等。

用法：
  python3 scripts/patch_budget_ledger_v41.py \
      --src tests/fixtures/legacy-index/index-8bb9e939e2.js \
      --out public/assets/ --html public/index.html
"""
import argparse
import hashlib
import re
import sys
from pathlib import Path

MARK = "__piBudgetLedgerV41"

HELPER = r'''// ── v41: 会话预算账本（压缩/裁剪后不归零）· MARK __piBudgetLedgerV41 ──
// 注意：账本数据挂在 globalThis.__piBudgetV41Data，访问函数叫 __piBudgetV41Book，
// 两者不能同名（同名会被 store 初始化覆盖，调用点直接 TypeError）。
// 与 v39/v40 的口径关系：消息求和仍是主口径（刷新、切会话天然成立）；
// 账本只补「已经不在 messages 里」的部分，两者取 max，绝不重复相加。
function __piBudgetV41Key() {
  try { const k = globalThis.__piActiveSessionId; if (k) return String(k); } catch (_) {}
  return "default";
}
function __piBudgetV41Store() {
  const g = globalThis;
  if (!g.__piBudgetV41Data || typeof g.__piBudgetV41Data !== "object") g.__piBudgetV41Data = Object.create(null);
  return g.__piBudgetV41Data;
}
function __piBudgetV41Save() {
  const S = __piBudgetV41Store(), keys = Object.keys(S);
  if (keys.length > 50) {
    keys.sort((a, b) => (S[a].at || 0) - (S[b].at || 0));
    for (const k of keys.slice(0, keys.length - 50)) delete S[k];
  }
  try {
    const ls = typeof localStorage !== "undefined" ? localStorage : null;
    ls && ls.setItem("pi-budget-spend-v41", JSON.stringify(S));
  } catch (_) {}
}
function __piBudgetV41Load() {
  try {
    const ls = typeof localStorage !== "undefined" ? localStorage : null;
    const raw = ls && ls.getItem("pi-budget-spend-v41");
    if (!raw) return !1;
    const j = JSON.parse(raw), S = __piBudgetV41Store();
    for (const k of Object.keys(j || {})) {
      const r = j[k];
      if (!S[k] && r && typeof r === "object" && Number.isFinite(r.billed) && r.billed > 0) S[k] = r;
    }
    return !0;
  } catch (_) { return !1; }
}
// 终态结算后调用；同一消息对象只记一次（WeakSet 不参与序列化/持久化）。
function __piBudgetV41Accrue(msg, usage) {
  const u = usage || (msg && msg.usage);
  if (!u) return null;
  const n = __piUsageNum, billed = n(u.billedTokens);
  if (!(billed > 0)) return null;
  const g = globalThis;
  const seen = g.__piBudgetV41Seen || (g.__piBudgetV41Seen = new WeakSet());
  if (msg && typeof msg === "object") {
    if (seen.has(msg)) return null;
    seen.add(msg);
  }
  const S = __piBudgetV41Store(), k = __piBudgetV41Key();
  const row = S[k] || (S[k] = { billed: 0, cost: 0, costKnown: !0, requests: 0, at: 0 });
  row.billed += billed;
  row.requests += 1;
  row.at = Date.now();
  if (u.costKnown && Number.isFinite(u.cost)) row.cost += n(u.cost);
  else row.costKnown = !1;
  __piBudgetV41Save();
  return row;
}
function __piBudgetV41Book() {
  const row = __piBudgetV41Store()[__piBudgetV41Key()];
  return row ? { billed: __piUsageNum(row.billed), cost: Math.max(0, Number(row.cost) || 0), costKnown: !!row.costKnown, requests: Number(row.requests) || 0 } : { billed: 0, cost: 0, costKnown: !0, requests: 0 };
}
// 消息求和 ⊕ 账本：取 max，避免同一笔用量被算两次。
function __piBudgetV41Merge(tot) {
  const t = tot || {}, b = __piBudgetV41Book();
  return {
    ...t,
    billed: Math.max(__piUsageNum(t.billed), b.billed),
    cost: Math.max(Math.max(0, Number(t.cost) || 0), b.cost),
    costKnown: !!(t.costKnown && b.costKnown),
    ledger: b,
  };
}
function __piBudgetV41Reset(key) {
  const S = __piBudgetV41Store(), k = key == null ? __piBudgetV41Key() : String(key);
  delete S[k];
  __piBudgetV41Save();
  return !0;
}
'''


def apply(src: str) -> str:
    # A. helper 接在 v40 label 之后（此时 __piUsageNum/__piUsageTotals 都已定义）
    a = '''  return { text: ` · 预算 ${parts.join(" · ")}${over ? "（已用尽）" : ""}`, line: lines.join("\\n"), over };
}
'''
    if src.count(a) != 1:
        raise SystemExit("v40 label 锚点不唯一，拒绝修改")
    src = src.replace(a, a + HELPER, 1)

    # B. 终态结算后记账（此时 billedTokens/cost 已定稿）
    a = '  B.model = B.last.model; B.format = B.last.format;\n  return u;\n}'
    if src.count(a) != 1:
        raise SystemExit("__piUsageSettle 锚点不唯一，拒绝修改")
    src = src.replace(a, '  B.model = B.last.model; B.format = B.last.format;\n  __piBudgetV41Accrue(msg, u);\n  return u;\n}', 1)

    # C. guard 读取点：消息求和 ⊕ 账本
    a = 'const b = __piBudgetV40Cfg(), tot = __piUsageTotals(messages || []);'
    if src.count(a) != 1:
        raise SystemExit("guard 锚点不唯一，拒绝修改")
    src = src.replace(a, 'const b = __piBudgetV40Cfg(), tot = __piBudgetV41Merge(__piUsageTotals(messages || []));', 1)

    # D. label 读取点：压缩后仍显示真实已用
    a = '  const s = sess || {}, used = Math.max(0, Number(s.billed) || 0), cost = Math.max(0, Number(s.cost) || 0);'
    if src.count(a) != 1:
        raise SystemExit("label 锚点不唯一，拒绝修改")
    src = src.replace(
        a,
        '  const __m = __piBudgetV41Merge(sess), s = sess || {}, used = __m.billed, cost = __m.cost;',
        1,
    )

    # E. Eg() 记录当前会话（账本分桶依据）；无 sessionId 时不继承上一条，避免串账。
    a = 'globalThis.__piActiveModel = r.model;'
    if src.count(a) != 1:
        raise SystemExit("Eg 锚点不唯一，拒绝修改")
    src = src.replace(
        a,
        'globalThis.__piActiveModel = r.model;\n        globalThis.__piActiveSessionId = (s && s.sessionId) || "";',
        1,
    )

    # F. 启动时恢复账本（localStorage 不可用时静默跳过）
    a = '(globalThis.__piBudgetCfg = { tokens: (w.prefs && w.prefs.budgetTokens) || 0, usd: (w.prefs && w.prefs.budgetUsd) || 0 }),'
    if src.count(a) != 1:
        raise SystemExit("boot 锚点不唯一，拒绝修改")
    src = src.replace(a, a + '\n    globalThis.__piBudgetV41Load(),', 1)

    for needle in (
        "function __piBudgetV41Merge(",
        "__piBudgetV41Accrue(msg, u);",
        "__piBudgetV41Merge(__piUsageTotals(messages || []))",
        "const __m = __piBudgetV41Merge(sess)",
        "globalThis.__piActiveSessionId = (s && s.sessionId)",
        "globalThis.__piBudgetV41Load()",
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
    print(f"新产物：public/assets/{name}  ({len(out_src)} chars, sha256 {h[:16]}…)")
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
