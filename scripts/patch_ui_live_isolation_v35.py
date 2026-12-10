#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v35 流式实时渲染回调隔离（UI callback isolation）确定性补丁

问题（真实产物静态证据 + 本机 SSE 复现）：
  ha() 的 push 回调内联执行 `i && window.__piLive && window.__piLive(h)`。
  __piLive 是页面实时渲染通道（__ensureStream/__pcText/__pcToolAppend/...），
  其中 __ensureStream 用 `E("#conversation")`（即 document.querySelector）
  取容器后**不做空值检查**就 `.querySelector(".message-list")`。视图切换、
  会话切走、页面卸载、移动端布局变化时容器可能不在文档里 → TypeError。
  该异常沿 push 冒泡进 kg()，被 Ps() 的 catch 收下后：
    - 第一次抛错：state=error（非 terminal）→ Eg() 降级成非流式再请求一次
      → 同一轮 2 次上游请求、已流出的文本被丢弃、token 双倍消耗；
    - 若在 error 事件上再次抛错（push 在 Ps 的 catch 里再次执行）：异常直接
      冲出 Ps/ha，Eg() 的 async IIFE 变成 unhandledRejection，返回给调用方的
      事件队列再也收不到 done → 界面永久「正在生成」。

上游对照（均已取源码取证）：
  - vercel/ai `packages/ai/src/util/notify.ts`：回调统一 try/catch，
    注释原文 "Errors in callbacks do not break the generation flow."
  - OpenHands `src/contexts/conversation-websocket-context.tsx`：WS 消息
    parse + 分发整体 try/catch 只 warn；`src/stores/use-event-store.ts` 把
    流式 uiEvents 与持久 events 分成两条通道，渲染失败不影响事件落库。

修复（只改 ha() 的 push 通道，不动 kg/Ps/Eg 的既有语义）：
  A. 新增 __piLiveGuard 统计 + __piLiveMaxErrors 阈值（window.__piLiveGuardCfg
     .maxErrors，夹取 1..100，默认 3）。
  B. 新增 __piLiveSink(enabled)：hook 非函数直接 no-op；每次 ha() 一轮独立
     计数；异常 try/catch 吞掉并计数，连续失败达到阈值即本轮暂停渲染（熔断），
     不影响会话与网络。
  C. push 里先调隔离后的 sink，再**无条件**执行 l.push(__piSnapEvent(h))，
     保证事件/文本/工具参数不因渲染失败而丢失。

用法：
  python3 scripts/patch_ui_live_isolation_v35.py \
      --src public/assets/index-8dc28d19dc.js \
      --out public/assets/ --html public/index.html
"""
import argparse
import hashlib
import sys
from pathlib import Path

MARK = "__piLiveIsolationV35"

OLD_A = """async function ha(t, e, n, s, i, r, o) {
  const l = [],
    c = ni(t, {
      push: (h) => {
        i && window.__piLive && window.__piLive(h);
        l.push(__piSnapEvent(h));
      },
    }),
    d = si(c.emit);"""

NEW_A = """// v35: 流式实时渲染通道的隔离层与可观测计数。
// 渲染是「尽力而为的副作用」，它的异常绝不能反向影响网络流、事件快照与会话状态。
const __piLiveGuard = { rounds: 0, calls: 0, dropped: 0, trips: 0, lastError: "" };
if (typeof window !== "undefined") window.__piLiveGuard = __piLiveGuard;
function __piLiveMaxErrors() {
  const v =
    typeof window !== "undefined" && window.__piLiveGuardCfg
      ? Number(window.__piLiveGuardCfg.maxErrors)
      : NaN;
  return Number.isFinite(v) ? Math.max(1, Math.min(v, 100)) : 3;
}
function __piLiveSink(enabled) {
  if (!enabled || typeof window === "undefined") return function () {};
  const hook = window.__piLive;
  if (typeof hook !== "function") return function () {};
  const limit = __piLiveMaxErrors();
  let fails = 0;
  __piLiveGuard.rounds++;
  return function (ev) {
    if (fails >= limit) return;
    __piLiveGuard.calls++;
    try {
      hook(ev);
    } catch (err) {
      fails++;
      __piLiveGuard.dropped++;
      __piLiveGuard.lastError = String((err && err.message) || err);
      if (fails >= limit) {
        __piLiveGuard.trips++;
        try {
          console.warn(
            "[pi-live] 实时渲染回调连续失败 " + fails + " 次，本轮暂停实时渲染；" +
              "会话内容与网络请求不受影响：" + __piLiveGuard.lastError,
          );
        } catch {}
      }
    }
  };
}
async function ha(t, e, n, s, i, r, o) {
  const l = [],
    __live = __piLiveSink(i),
    c = ni(t, {
      push: (h) => {
        // v35: 先走隔离后的渲染通道（不会抛），再无条件快照事件。
        __live(h);
        l.push(__piSnapEvent(h));
      },
    }),
    d = si(c.emit);"""

ANCHORS = [("A", OLD_A, NEW_A)]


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
        print("已是 v35 产物，跳过：", src)
        return 0

    patched = text
    for key, old, new in ANCHORS:
        n = patched.count(old)
        if n != 1:
            raise SystemExit(f"锚点 {key} 命中 {n} 次（要求恰好 1 次），中止")
        patched = patched.replace(old, new, 1)

    marker = f"\n/* {MARK}: isolate window.__piLive render callback from the stream pipeline */\n"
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
