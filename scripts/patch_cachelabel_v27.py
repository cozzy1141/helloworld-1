#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v27 缓存字段位置 + 命中率计算修正补丁（确定性 / 幂等 / 可回滚）

两处改动：
  A) 把 `#context-label`（"4k / 31k · 缓存 xx%"）从按钮行 `.composer-send` 移到
     底部 "Enter 发送" 所在的 `.composer-caption` 行（作为中间一项，space-between 布局）。
  B) 修正缓存命中率：
     - 旧式 `cacheRead / input` 无格式感知、无夹取：Anthropic 的 input_tokens 不含缓存
       → 可算出 3775%；某些网关把 input 报成等于缓存 → 恒为假的 100%。
     - 新helper `__piCacheRate(m)` 按消息 api 格式选正确分母，夹取到 [0,100]，
       并在 input 与缓存重复上报（cr>=total）时退回"增量+缓存"口径，杜绝假 100%；
       同时给 #context-label 加 title，展示缓存读取/输入合计原始值，便于核对。

用法：
  python3 scripts/patch_cachelabel_v27.py \
      --src tests/fixtures/legacy-index/index-a6e0eb2d4b.js \
      --out public/assets/ --html public/index.html
"""
import argparse
import hashlib
import sys
from pathlib import Path

MARK = "__piCacheRate"


def sha10(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()[:10]


HELPER = r'''
// ===== v27 缓存命中率（格式感知 + 夹取 + 原始值透出）=====
// 旧式 cacheRead/input 的两个问题：Anthropic 的 input_tokens 不含缓存（会 >100%），
// 某些 OpenAI 兼容网关把 prompt_tokens 报成等于 cached_tokens（恒为假的 100%）。
// 这里按消息 api 格式选分母：Anthropic 用 增量+缓存读+缓存写；其余用 input（已含缓存）。
// 若 cr>=total（input 与缓存重复上报）再退回"增量+缓存"口径，确保比率有意义且 <=100%。
function __piCacheRate(m) {
  const u = m && m.usage;
  if (!u) return null;
  const num = (x) => (Number.isFinite(x) && x > 0 ? x : 0);
  const cr = num(u.cacheRead), cw = num(u.cacheWrite), inp = num(u.input);
  if (cr <= 0) return null; // 没有缓存读取就不显示该字段
  const fmt = String((m && m.api) || "").toLowerCase();
  let total = (fmt === "anthropic" || fmt === "claude") ? inp + cr + cw : inp;
  if (cr >= total) total = inp + cr + cw; // 网关重复上报兜底
  if (!(total > 0)) return null;
  const pct = Math.max(0, Math.min(100, Math.round((cr / total) * 100)));
  return { pct, cr, total, fmt };
}
'''


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--html", required=True)
    ap.add_argument("--force", action="store_true")
    args = ap.parse_args()

    src = Path(args.src)
    out = Path(args.out)
    html_path = Path(args.html)
    text = src.read_text(encoding="utf-8")

    if MARK in text and not args.force:
        print("[SKIP] 已包含 v27 补丁标记（用 --force 强制）")
        return 0

    # ---- 前置锚点校验：全部唯一 ----
    A_send = '<div class="composer-send"><span id="context-label" class="context-label"></span><button id="stop"'
    A_send_new = '<div class="composer-send"><button id="stop"'
    A_cap = ('<div class="composer-caption"><span id="runtime-state">Agent Core 1.5.2 · '
             '在你的浏览器执行</span><span>Enter 发送 <span class="caption-desktop">'
             '· Shift + Enter 换行</span></span></div>')
    A_cap_new = ('<div class="composer-caption"><span id="runtime-state">Agent Core 1.5.2 · '
                 '在你的浏览器执行</span><span id="context-label" class="context-label"></span>'
                 '<span>Enter 发送 <span class="caption-desktop">· Shift + Enter 换行</span></span></div>')
    OLD_CALC = '''  const n = [...(U?.agent?.state.messages || [])]
    .reverse()
    .find((s) => s.role === "assistant")?.usage;
  n?.cacheRead > 0 && n.input > 0 && (e += ` · 缓存 ${Math.round((n.cacheRead / n.input) * 100)}%`),'''
    NEW_CALC = '''  const __lastAsst = [...(U?.agent?.state.messages || [])]
    .reverse()
    .find((s) => s.role === "assistant");
  const __cache = __lastAsst ? __piCacheRate(__lastAsst) : null;
  __cache && (e += ` · 缓存 ${__cache.pct}%`),'''
    A_after_label = '(E("#context-label").textContent = e),'
    NEW_after_label = ('(E("#context-label").textContent = e),\n'
                       '    __cache ? E("#context-label").setAttribute("title", '
                       '`缓存读取 ${__cache.cr.toLocaleString()} / 输入合计 ${__cache.total.toLocaleString()}'
                       '（格式 ${__cache.fmt || "未知"}）`) : E("#context-label").removeAttribute("title"),')
    A_ledger = 'function __piTokenLedger() {'

    anchors = {
        "A_send": A_send, "A_cap": A_cap, "OLD_CALC": OLD_CALC,
        "A_after_label": A_after_label, "A_ledger": A_ledger,
    }
    for label, needle in anchors.items():
        c = text.count(needle)
        if c != 1:
            print(f"[FAIL] 锚点 {label} 出现 {c} 次（应为 1）", file=sys.stderr)
            return 2

    patched = text
    patched = patched.replace(A_send, A_send_new, 1)
    patched = patched.replace(A_cap, A_cap_new, 1)
    patched = patched.replace(OLD_CALC, NEW_CALC, 1)
    patched = patched.replace(A_after_label, NEW_after_label, 1)
    patched = patched.replace(A_ledger, HELPER.strip() + "\n" + A_ledger, 1)

    # ---- 后置校验 ----
    post = {
        "helper 存在": patched.count("function __piCacheRate(") == 1,
        "已夹取": "Math.max(0, Math.min(100" in patched,
        "格式感知": 'fmt === "anthropic"' in patched,
        "重复上报兜底": "cr >= total" in patched,
        "title 透出原始值": 'setAttribute("title"' in patched,
        "label 已移出按钮行": A_send not in patched,
        "label 已进入 caption": '<span id="context-label" class="context-label"></span><span>Enter 发送' in patched,
        "旧式算法已移除": "(n.cacheRead / n.input)" not in patched,
    }
    for k, v in post.items():
        print(f"[{'POST-OK' if v else 'POST-FAIL'}] {k}")
    if not all(post.values()):
        print("后置校验失败", file=sys.stderr)
        return 2

    new_name = f"index-{sha10(patched.encode('utf-8'))}.js"
    (out / new_name).write_text(patched, encoding="utf-8")

    html = html_path.read_text(encoding="utf-8")
    if src.name not in html:
        print(f"[FAIL] index.html 未找到 {src.name}", file=sys.stderr)
        return 2
    html_path.write_text(html.replace(src.name, new_name), encoding="utf-8")

    print("[OK] v27 缓存字段位置 + 命中率修正补丁完成")
    print(f"  基线: {src.name}")
    print(f"  产物: {new_name}")
    print(f"  sha256: {hashlib.sha256(patched.encode()).hexdigest()}")
    print(f"  index.html -> {new_name}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
