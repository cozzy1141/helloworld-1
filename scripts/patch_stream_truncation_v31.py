#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v31 流式截断 / 中断的终态判定补丁（确定性 / 可回滚 / 幂等）

问题（真实 API + 真实产物证据）：
  1) kg() 在 SSE/NDJSON 读到 EOF 时，只要收到过内容就无条件 `n.finish(...)`，
     把「上游没有发结束标记就断开」当成正常完成。调用方看到 stopReason=stop，
     用户看到半截回答，既没有错误提示，也不会自动/手动重试。
  2) 若截断发生在工具参数流中，finalize() 会把半截 JSON 解析成 `{_raw: "..."}`
     并标记 toolUse，主代理会拿着不完整参数去执行工具（可能产生副作用）。
  3) Ps() 的 catch 分支在「已收到部分内容后连接中断」时返回 state=error 但没有
     terminal 标记，Eg() 会退化成非流式再请求一次：重复计费、重复输出。

修复（只改 2 个函数、3 个锚点）：
  A. kg() EOF：有 finish_reason（u.finish）→ 正常收尾；没有 → 标记 truncated 并
     通过 emitter.error 置 stopReason=error，**不再** finalize 半截工具调用。
  B. kg() 返回值增加 truncated 标记。
  C. Ps()：truncated 明确为 terminal error（不退化非流式）；catch 分支若已收到
     内容也标记 terminal（同理不重复请求）；未收到内容的重试逻辑保持原样。

用法：
  python3 scripts/patch_stream_truncation_v31.py \
      --src public/assets/index-104b65a7f1.js \
      --out public/assets/ --html public/index.html
"""
import argparse
import hashlib
import sys
from pathlib import Path

MARK = "__piStreamTruncV31"
TRUNC_MSG = "响应流在完成前中断：上游未发送结束标记，内容可能不完整，请重试。"

# ── 锚点 A：kg() 读到 EOF 时冒充完成 ──
OLD_A = '      Kn(n) && !Qe(n) && n.finish(u.finish || "stop");'
NEW_A = (
    '      // v31: EOF 不等于完成。只有上游明确给出 finish_reason 才算正常收尾；\n'
    '      // 否则标记截断并以 error 收尾（不 finalize 半截工具参数，避免带残缺参数执行工具）。\n'
    '      Kn(n) && !Qe(n) && (u.finish\n'
    '        ? n.finish(u.finish)\n'
    '        : ((u.truncated = !0), n.error("' + TRUNC_MSG + '", "error")));'
)

# ── 锚点 B：kg() 返回值 ──
OLD_B = "  return { content: Kn(n), finished: Qe(n), aborted: a };"
NEW_B = "  return { content: Kn(n), finished: Qe(n), aborted: a, truncated: !!u.truncated };"

# ── 锚点 C：Ps() 终态判定 ──
OLD_C = '''    return h.aborted || r?.aborted
      ? { state: "aborted", content: h.content }
      : !h.content && !h.finished
        ? { state: "empty", content: !1 }
        : { state: "ok", content: h.content, usedMaxTokens: t.maxTokens };'''
NEW_C = '''    return h.aborted || r?.aborted
      ? { state: "aborted", content: h.content }
      : h.truncated
        ? { state: "error", content: h.content, truncated: !0, terminal: !0 }
        : !h.content && !h.finished
          ? { state: "empty", content: !1 }
          : { state: "ok", content: h.content, usedMaxTokens: t.maxTokens };'''

# ── 锚点 D：Ps() catch —— 已收到内容后中断，禁止退化非流式重请求 ──
OLD_D = "    return (o.error(d?.message || String(d)), { state: \"error\", content: Kn(o) });"
NEW_D = (
    "    // v31: 已经流给用户的内容不能靠非流式再请求一次来「补齐」——会重复输出/计费。\n"
    "    return (o.error(d?.message || String(d)), {\n"
    "      state: \"error\",\n"
    "      content: Kn(o),\n"
    "      interrupted: Kn(o),\n"
    "      terminal: Kn(o),\n"
    "    });"
)

ANCHORS = [("A", OLD_A, NEW_A), ("B", OLD_B, NEW_B), ("C", OLD_C, NEW_C), ("D", OLD_D, NEW_D)]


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
        print("已是 v31 产物，跳过：", src)
        return 0

    patched = text
    for key, old, new in ANCHORS:
        n = patched.count(old)
        if n != 1:
            raise SystemExit(f"锚点 {key} 命中 {n} 次（要求恰好 1 次），中止")
        patched = patched.replace(old, new, 1)

    # 幂等标记（注释落进产物，便于后续工具识别版本）
    marker = f"\n/* {MARK}: stream truncation detection (kg EOF + Ps terminal) */\n"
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
    print("bytes  :", len(patched))
    print("sha256 :", hashlib.sha256(patched.encode()).hexdigest())
    return 0


if __name__ == "__main__":
    sys.exit(main())
