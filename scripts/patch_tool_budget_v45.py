#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v45 工具输出预算（头尾保真投影 + 可数省略标记）

问题（真实端点复现，见 tests/live_tool_budget_v45.py）
--------------------------------------------------------
产物里 4 处「工具结果投影」全部是 head-only：

    1) transformContext 里的 context 扩展（concise，默认开启，maxToolChars=5000）
       text: l.text.slice(0, r) + "[扩展截断，仅影响此次请求]"
    2) HookBus 内置 action `truncate-context`（maxChars 默认 5000）
       Object.assign({}, c, { text: String(c.text).slice(0, max) + "[HookBus 工具输出压缩]" })
    3) HookBus 内核 __hbTruncate()（长程任务 summarize 走这里）
       Object.assign({}, c, { text: String(c.text).slice(0, max) + "[HookBus 投影截断]" })
    4) 子代理早期结果投影（cfg.toolResultChars）
       { ...c, text: c.text.slice(0, cfg.toolResultChars) + "[子代理早期结果已压缩]" }

但工具大输出里**真正的结论几乎都在尾部**：测试日志最后一行才是 FAILED/断言值，
部署日志最后几行才是报错，crawl/curl 的失败码在末尾，traceback 在末尾。
结果：模型看到 5000 字「历次成功」的日志，看不到最后一行失败，只能回答「不知道」
或凭开头臆测。

实测（index-01cb5d1829.js，真实端点 deepseek-flash，真 qg + 真 transformContext）：
    toolResult 原始 9,845 字符（末尾 FAILED tests/proxy_backtest.py::test_window_reset
    - assert 42 == 41）→ 投影后 5,015 字符，tail 丢失
    → 出站请求里不含 test_window_reset / 42 == 41
    → 模型回答「(a) 不知道 / (b) 不知道」

上游做法
--------
OpenHands `src/utils/automation-debug-prompt.ts`：

    // A traceback's most useful part is the tail (the actual error),
    // so when the captured output is huge we keep the end.
    const MAX_ERROR_CHARS = 4000;
    function keepTail(text, max) {
      if (text.length <= max) return text;
      return `…(truncated)…\\n${text.slice(text.length - max)}`;
    }

其 `__tests__/.../automation-debug-prompt.test.ts` 用 HEAD_MARKER/TAIL_MARKER 断言
「只保留尾部」。one-agent 恰好相反：只保留头部、丢掉尾部。

本补丁（只碰 4 处投影 + 1 个 helper，不动工具执行/压缩判定/网络层）
------------------------------------------------------------------
`__piToolBudgetV45(text, limit, tag)`：
  - 未超预算 → 原样返回（逐字节零回归，不新增任何字符）；
  - 超预算 → 开头 60% + 结尾 40%，总长仍 ≤ limit（不增加 token 成本）；
  - 中间插入**可数**省略标记：原文 N 字符 / 约 M 行、保留 h + t、省略 o 字符 / 约 m 行，
    并给出恢复建议（错误在结尾；中段用 grep/read 定位或缩小输出后重跑）；
  - 切点优先对齐换行（±200 字符内），不把一行代码/一行日志劈成两半；
  - 切点避开 UTF-16 代理对：不会切出半个 emoji（旧实现会产出 lone surrogate，
    JSON 里变成 \\ud83d，模型侧看到替换字符）；
  - 极小预算（<400）退回纯头部，保证标记本身放得下；
  - 可观测：`globalThis.__piToolBudgetV45Stat = {calls, charsIn, charsKept, dropped,
    lastLimit, lastIn, lastOmitted}`。

幂等：产物里出现 `__piToolBudgetV45 =` 定义就直接跳过。

用法：
  python3 scripts/patch_tool_budget_v45.py \
      --src tests/fixtures/legacy-index/index-01cb5d1829.js \
      --out tests/fixtures/legacy-index/index-<hash>.js
"""
import argparse
import hashlib
import sys
from pathlib import Path

MARK = "__piToolBudgetV45"

HELPERS = r'''
// ===== v45 · 工具输出预算（头尾保真投影） =====
// 四处工具结果投影原本都是 head-only（slice(0, max)），而失败/报错几乎都在尾部。
// 统一成「开头 60% + 可数省略标记 + 结尾 40%」，总长仍 ≤ 预算，未超限时逐字节不变。
function __piToolBudgetV45HeadBoundary(s, i) {
  if (i <= 0) return 0;
  if (i >= s.length) return s.length;
  const c = s.charCodeAt(i - 1);
  return c >= 0xd800 && c <= 0xdbff ? i - 1 : i; // 不把代理对劈成两半
}
function __piToolBudgetV45TailBoundary(s, i) {
  if (i <= 0) return 0;
  if (i >= s.length) return s.length;
  const c = s.charCodeAt(i);
  return c >= 0xdc00 && c <= 0xdfff ? i + 1 : i;
}
// 头部切点：优先落在换行之后（±200 字符内），避免把一行日志/一行代码劈成两半。
function __piToolBudgetV45HeadCut(s, n) {
  const at = __piToolBudgetV45HeadBoundary(s, n);
  const nl = s.lastIndexOf("\n", Math.max(0, at - 1));
  return nl >= 0 && at - nl <= 200 ? nl + 1 : at;
}
// 尾部切点：优先从整行开始（其后 200 字符内找换行）。
function __piToolBudgetV45TailCut(s, n) {
  const at = __piToolBudgetV45TailBoundary(s, Math.max(0, s.length - n));
  const nl = s.indexOf("\n", at);
  return nl >= 0 && nl - at <= 200 ? nl + 1 : at;
}
function __piToolBudgetV45Lines(s) {
  let n = 1;
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 10) n++;
  return n;
}
function __piToolBudgetV45(text, limit, tag) {
  const s = String(text == null ? "" : text);
  const max = Math.floor(Number(limit) || 0);
  if (!(max > 0) || s.length <= max) return s;
  const stat = (globalThis.__piToolBudgetV45Stat = globalThis.__piToolBudgetV45Stat || {
    calls: 0, charsIn: 0, charsKept: 0, dropped: 0, lastLimit: 0, lastIn: 0, lastOmitted: 0,
  });
  stat.calls += 1;
  stat.charsIn += s.length;
  stat.lastLimit = max;
  stat.lastIn = s.length;
  const finish = (out, omitted) => {
    stat.charsKept += out.length;
    stat.dropped += Math.max(0, s.length - out.length);
    stat.lastOmitted = Math.max(0, Math.floor(omitted));
    return out;
  };
  if (max < 400) {
    // 预算放不下省略标记：退回纯头部，但仍保证不劈代理对。
    const h0 = __piToolBudgetV45HeadBoundary(s, max - 40);
    return finish(s.slice(0, h0) + "\n[" + (tag || "工具输出已截断") + "]", s.length - h0);
  }
  const reserve = Math.min(260, Math.max(120, Math.floor(max * 0.12)));
  const body = Math.max(0, max - reserve);
  let head = Math.floor(body * 0.6);
  let tail = body - head;
  let out = "", omitted = 0;
  for (let k = 0; k < 4; k++) {
    const h = __piToolBudgetV45HeadCut(s, head);
    const t = __piToolBudgetV45TailCut(s, tail);
    if (t <= h) break;
    omitted = t - h;
    const marker =
      "\n…【工具输出预算 v45：原文 " + s.length + " 字符 / 约 " + __piToolBudgetV45Lines(s) +
      " 行；保留开头 " + h + " + 结尾 " + (s.length - t) + " 字符，中间省略 " + omitted +
      " 字符 / 约 " + __piToolBudgetV45Lines(s.slice(h, t)) +
      " 行。错误与失败通常在结尾；中段请用 grep/read 定位或缩小输出后重跑】\n" +
      (tag ? "[" + tag + "]" : "");
    out = s.slice(0, h) + marker + s.slice(t);
    if (out.length <= max) break;
    // 标记比预留长：先收尾部再收头部，保证总长回到预算内。
    const over = out.length - max;
    if (tail > over + 80) tail -= over + 40;
    else if (head > over + 80) head -= over + 40;
    else break;
  }
  if (!out) {
    const h0 = __piToolBudgetV45HeadBoundary(s, max - 40);
    out = s.slice(0, h0) + "\n[" + (tag || "工具输出已截断") + "]";
    omitted = s.length - h0;
  }
  return finish(out, omitted);
}
// v45 标记
const __piToolBudgetV45Mark = true;
'''

OLD_EXT = """                  content: o.content.map((l) =>
                    l.type === "text" && l.text.length > r
                      ? {
                          ...l,
                          text:
                            l.text.slice(0, r) +
                            `
[扩展截断，仅影响此次请求]`,
                        }
                      : l,
                  ),"""
NEW_EXT = """                  content: o.content.map((l) =>
                    l.type === "text" && l.text.length > r
                      ? {
                          ...l,
                          // v45：头尾保真（旧实现只留开头，失败/报错在尾部被丢）
                          text: __piToolBudgetV45(l.text, r, "扩展截断，仅影响此次请求"),
                        }
                      : l,
                  ),"""

OLD_BUS_INLINE = """          ? Object.assign({}, c, { text: String(c.text).slice(0, max) + "\\n[HookBus 工具输出压缩]" })"""
NEW_BUS_INLINE = """          ? Object.assign({}, c, { text: __piToolBudgetV45(String(c.text == null ? "" : c.text), max, "HookBus 工具输出压缩") })"""

OLD_HB = """            ? Object.assign({}, c, { text: String(c.text).slice(0, max) + "\\n[HookBus 投影截断]" })"""
NEW_HB = """            ? Object.assign({}, c, { text: __piToolBudgetV45(String(c.text || ""), max, "HookBus 投影截断") })"""

OLD_SUB = """                  ? { ...c, text: c.text.slice(0, cfg.toolResultChars) + "\\n[子代理早期结果已压缩]" }"""
NEW_SUB = """                  ? { ...c, text: __piToolBudgetV45(c.text, cfg.toolResultChars, "子代理早期结果已压缩") }"""

ANCHOR_FN = "function __hbTruncate(msgs, max) {"


def sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True)
    ap.add_argument("--out", required=True)
    args = ap.parse_args()
    src, out = Path(args.src), Path(args.out)
    text = src.read_text(encoding="utf-8")
    if "function __piToolBudgetV45(" in text:
        print(f"[skip] 已是 v45 产物（{MARK}）")
        out.write_text(text, encoding="utf-8")
        print("sha256:", sha(out), out.stat().st_size, "bytes")
        return 0
    anchors = (
        ("ext", OLD_EXT),
        ("bus-inline", OLD_BUS_INLINE),
        ("hookbus", OLD_HB),
        ("subagent", OLD_SUB),
        ("__hbTruncate", ANCHOR_FN),
    )
    for name, anchor in anchors:
        n = text.count(anchor)
        if n != 1:
            print(f"[fail] 锚点 {name} 命中 {n} 次（期望 1），产物版本不匹配？", file=sys.stderr)
            return 2
    text = text.replace(OLD_EXT, NEW_EXT, 1)
    text = text.replace(OLD_BUS_INLINE, NEW_BUS_INLINE, 1)
    text = text.replace(OLD_HB, NEW_HB, 1)
    text = text.replace(OLD_SUB, NEW_SUB, 1)
    # helper 必须落在**与调用点同一作用域**（产物顶层）。`__hbTruncate` 在
    # `__piHookBus` 的 IIFE 里，写在那里会变成 IIFE 私有；顶层函数声明会提升，
    # 因此统一追加到文件末尾（与 tests 里 `globalThis.__T=` 的注入位置一致）。
    text = text + "\n" + HELPERS
    # 自检：四处 head-only 调用点必须全部消失
    leftovers = [
        "l.text.slice(0, r)",
        "String(c.text).slice(0, max)",
        'c.text.slice(0, cfg.toolResultChars)',
    ]
    for bad in leftovers:
        if bad in text:
            print(f"[fail] 残留 head-only 调用：{bad}", file=sys.stderr)
            return 2
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(text, encoding="utf-8")
    print("[ok] patched:", out)
    print("sha256:", sha(out), out.stat().st_size, "bytes")
    if "function __piToolBudgetV45(text, limit, tag)" not in out.read_text(encoding="utf-8"):
        print("[fail] 标记未写入", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
