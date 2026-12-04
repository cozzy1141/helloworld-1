#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v32 流式空闲看门狗（body idle timeout）确定性补丁

问题（真实 TCP 半开连接 + 产物静态证据）：
  1) Eg() 只给整轮流式请求挂了一个 45s 定时器，但 ha() 的进度回调在收到
     **第一个字节**时就 `clearTimeout(P)`，之后不再重新计时。也就是说它实际
     只是 TTFB 超时；一旦上游发过任意一个 chunk 后连接半开/静默停住，
     `reader.read()` 会永久 pending，页面一直转圈，用户只能手动停止。
  2) 定时器触发时 `_ = true`，但终态判断把「超时 + 已有内容」当成用户主动
     中止（`state=aborted && (!_ || content)` → `c()`），静默保留半截回答；
     把「超时 + 无内容」继续降级成非流式再请求一次，既没有超时提示，也可能
     再挂一次。v31 只修了 EOF/读流抛错，覆盖不到这条路径。

修复（只改 ha() 返回值 + Eg() 的定时器/终态，不动 kg/Ps）：
  A. ha() 额外返回 `emitError`，用 **同一个** ni() 状态发 error，保证超时时
     已经流出的文本/工具参数快照与 error 事件属于同一条 assistant 消息。
  B. Eg() 把一次性 clearTimeout 改成「每个 chunk 重新计时」的空闲看门狗；
     默认仍为 45s，可用 window.__piStreamIdleMs 覆盖（250ms..300s，便于回测）。
  C. 超时（无论是否已有内容）→ 显式 error 终态：提示「空闲超时/响应超时」，
     提交已收到的部分内容，不降级非流式、不重复请求、不 finalize 半截工具参数。
  D. 用户主动中止仍走原来的 aborted 语义，不误报超时。

用法：
  python3 scripts/patch_stream_idle_v32.py \
      --src tests/fixtures/legacy-index/index-104b65a7f1.js \
      --out public/assets/ --html public/index.html
"""
import argparse
import hashlib
import sys
from pathlib import Path

MARK = "__piStreamIdleV32"
IDLE_FN = "function __piStreamIdleMs()"

# ── 锚点 A：45s 常量后增加可覆盖的空闲阈值函数 ──
OLD_A = "const pa = new Map(),\n  vg = 45e3;"
NEW_A = (
    "const pa = new Map(),\n  vg = 45e3;\n"
    "// v32: 流式 body 空闲看门狗阈值。默认沿用原 45s TTFB 常量；\n"
    "// 回测可设 window.__piStreamIdleMs（250ms..300s）缩短等待。\n"
    "function __piStreamIdleMs() {\n"
    "  const v = typeof window !== \"undefined\" ? Number(window.__piStreamIdleMs) : NaN;\n"
    "  return Number.isFinite(v) && v > 0 ? Math.max(250, Math.min(v, 300000)) : vg;\n"
    "}"
)

# ── 锚点 B：ha() 暴露同一个 ni() 的 error emitter ──
OLD_B = "  return { result: await Ps(t, e, n, s, i, r, d, o), events: l };"
NEW_B = (
    "  return {\n"
    "    result: await Ps(t, e, n, s, i, r, d, o),\n"
    "    events: l,\n"
    "    // v32: 超时/看门狗必须用同一个 ni() 状态收尾，避免 error 事件与已流出\n"
    "    // 的 partial 分属两条消息；只增加返回值，不改变 ha() 既有调用语义。\n"
    "    emitError: (m, k) => d.error(m, k),\n"
    "  };"
)

# ── 锚点 C：一次性 TTFB 定时器 → 每个 chunk 重置的空闲看门狗 ──
OLD_C = '''            let _ = !1;
            const P = setTimeout(() => {
              (_ = !0), k.abort();
            }, vg);
            let R;
            try {
              R = await ha(r, d, u, h, !0, k.signal, () => clearTimeout(P));
            } finally {
              clearTimeout(P), o?.removeEventListener("abort", T);
            }'''
NEW_C = '''            let _ = !1, P = null;
            const __idle = __piStreamIdleMs();
            const __arm = () => {
              P && clearTimeout(P);
              P = setTimeout(() => {
                (_ = !0), k.abort();
              }, __idle);
            };
            __arm();
            let R;
            try {
              // v32: 每收到一个字节就重置空闲计时；首字节前仍保留原 TTFB 语义。
              R = await ha(r, d, u, h, !0, k.signal, __arm);
            } finally {
              P && clearTimeout(P), o?.removeEventListener("abort", T);
            }'''

# ── 锚点 D：超时终态（放在 ok 之后、aborted 之前） ──
OLD_D = '''            if (R.result.state === "aborted" && (!_ || R.result.content)) {
              c();
              return;
            }'''
NEW_D = '''            if (_ && !o?.aborted) {
              const __sec = Math.max(1, Math.round(__idle / 1000));
              const __msg = R.result.content
                ? `响应流空闲超时：${__sec} 秒未收到上游数据，内容可能不完整，请重试。`
                : `响应超时：${__sec} 秒内未收到上游数据，请重试。`;
              // v32: 用同一个临时的 ni() 状态发 error（不是另起一条消息），
              // 再提交全部事件；不进入下面的非流式降级，也不重复请求。
              R.emitError(__msg, "error");
              __piHookBus.fire("onProviderStreamEvent", {
                stream: !0,
                events: (R.events || []).length,
                idleTimeout: !0,
              });
              Wi(i, R.events);
              return;
            }
            if (R.result.state === "aborted" && (!_ || R.result.content)) {
              c();
              return;
            }'''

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
        print("已是 v32 产物，跳过：", src)
        return 0

    patched = text
    for key, old, new in ANCHORS:
        n = patched.count(old)
        if n != 1:
            raise SystemExit(f"锚点 {key} 命中 {n} 次（要求恰好 1 次），中止")
        patched = patched.replace(old, new, 1)

    marker = f"\n/* {MARK}: stream body idle watchdog (ha emitError + Eg re-arm) */\n"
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
