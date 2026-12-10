#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v34 工具执行超时与取消传播（确定性补丁）

问题（真实产物静态证据 + 可复现回测，见 tests/tool_timeout_backtest.py）：
  1) 工具内核 Ql() 直接 `await tool.execute(...)`，没有任何超时：工具永不
     resolve（网络挂起、沙箱 Worker 不回收、扩展工具写错 Promise）时，
     整轮 run 永久挂住，UI 一直转圈，只能刷新页面。
  2) 用户点「停止」只 abort 了 run 的 signal；Ql() 不参与竞争，必须等工具
     自己返回，abort 才算数——中止对正在执行的工具无效。
  3) 放弃等待后的迟到 reject 没有被吞掉，存在 unhandledRejection 风险。

上游对标（源码级，2026-11）：
  - Vercel AI SDK：`timeout: { toolMs, tools: { <name>Ms } }`，并把
    `mergeAbortSignals(abortSignal, toolMs)`（AbortSignal.timeout + AbortSignal.any）
    作为 abortSignal 传进每个工具的 execute。
  - OpenAI Agents SDK：FunctionTool 逐工具 timeout，asyncio.wait_for 竞争，
    默认把 "Tool 'x' timed out after N seconds." 作为工具结果回填给模型
    （timeout_behavior=error_as_result / raise_exception 可选）。
  - MCP TypeScript SDK：DEFAULT_REQUEST_TIMEOUT_MSEC = 60_000，支持 signal 取消。
  - SWE-agent：每条 bash 命令显式 timeout（默认 25s）。

修复（只改 Ql() + 新增 4 个 helper + 3 个工具的 timeoutMs 声明）：
  A. 真实执行与「超时 / 用户中止」竞争：任一先到即释放等待，不再挂死。
  B. 传给工具的 signal 由「用户中止 + 超时」合并（AbortController 转发），
     协作式工具能收到取消；未配置超时时保持原样、零额外对象。
  C. 超时结果作为可读错误回填给模型（isError=true，不设 terminate），
     模型可自我纠正；连续相同超时仍由 v33 循环熔断兜底。
  D. 逐工具覆盖 tool.timeoutMs；`0` 表示显式关闭（deploy 这类交互式长任务）。
  E. 默认 300s，可用 window.__piToolTimeoutMs 覆盖并夹取 [100ms, 1h]；
     window.__piToolTimeoutStats 暴露 count/aborted/lastTool/lastMs。
  F. 放弃等待时把已产生的进度回填 promise 一并收口（.catch 兜住订阅者抛错），
     迟到失败不留 unhandledRejection。

用法：
  python3 scripts/patch_tool_timeout_v34.py \
      --src public/assets/index-a00c660365.js \
      --out public/assets/ --html public/index.html
"""
import argparse
import hashlib
import sys
from pathlib import Path

MARK = "__piToolTimeoutV34"

QL_OLD = '''async function Ql(t, e, n) {
  const s = [];
  let i = !0;
  const r = performance.now(),
    o = () => Math.round(performance.now() - r);
  try {
    const l = await t.tool.execute(t.toolCall.id, t.args, e, (c) => {
        i && s.push(Promise.resolve(n(c)));
      }),
      a = o();
    return (i = !1), await Promise.all(s), { result: l, isError: l.isError === !0, durationMs: a };
  } catch (l) {
    const a = o();
    return (
      (i = !1),
      await Promise.all(s),
      { result: Je(l instanceof Error ? l.message : String(l)), isError: !0, durationMs: a }
    );
  } finally {
    i = !1;
  }
}
'''

HELPERS = r'''
// ── v34: 工具执行超时与取消传播 ──
// 上游对标：Vercel AI SDK 的 timeout.toolMs/tools.<name>Ms + mergeAbortSignals、
// OpenAI Agents SDK 的 FunctionTool.timeout（error_as_result）、
// MCP TS SDK 的 DEFAULT_REQUEST_TIMEOUT_MSEC、SWE-agent 的逐命令 timeout。
const __piToolTimeoutV34 = { defaultMs: 300000, minMs: 100, maxMs: 3600000 };

function __piToolTimeoutStats() {
  if (typeof window === "undefined") return null;
  let s = window.__piToolTimeoutStats;
  if (!s || typeof s !== "object") {
    s = { count: 0, aborted: 0, lastTool: "", lastMs: 0 };
    window.__piToolTimeoutStats = s;
  }
  return s;
}
function __piToolTimeoutClamp(v) {
  return Math.max(__piToolTimeoutV34.minMs, Math.min(__piToolTimeoutV34.maxMs, Math.floor(v)));
}
// 默认阈值：window.__piToolTimeoutMs 可覆盖，夹取 [100ms, 1h]。
function __piToolTimeoutMs() {
  let ms = __piToolTimeoutV34.defaultMs;
  try {
    const v = Number(typeof window !== "undefined" ? window.__piToolTimeoutMs : NaN);
    if (Number.isFinite(v) && v > 0) ms = __piToolTimeoutClamp(v);
  } catch (e) {}
  return ms;
}
// 逐工具阈值：tool.timeoutMs；0 或负数 = 显式关闭（返回 0）。
function __piToolTimeoutFor(tool) {
  try {
    const raw = tool && tool.timeoutMs;
    if (raw !== void 0 && raw !== null) {
      const v = Number(raw);
      if (Number.isFinite(v)) {
        if (v <= 0) return 0;
        return __piToolTimeoutClamp(v);
      }
    }
  } catch (e) {}
  return __piToolTimeoutMs();
}
// 合并「用户中止 + 超时」两条信号：协作式工具能在超时时收到 abort。
function __piToolSignal(userSignal, ms) {
  const st = { armed: !1, cause: "", signal: userSignal, timer: null, listeners: [], cbs: [] };
  // 未武装（未配置超时 / 环境无 AbortController）时必须保持零开销直通：
  // 仍然提供 no-op 的 dispose/onCause，避免调用方多态崩溃。
  st.dispose = () => {};
  st.onCause = () => {};
  if (!(ms > 0) || typeof AbortController !== "function") return st;
  const ctl = new AbortController();
  st.armed = !0;
  st.signal = ctl.signal;
  st.fire = (why, reason) => {
    if (st.cause) return;
    st.cause = why;
    try { ctl.abort(reason); } catch (e) { try { ctl.abort(); } catch (e2) {} }
    const cbs = st.cbs;
    st.cbs = [];
    for (let k = 0; k < cbs.length; k++) { try { cbs[k](why); } catch (e) {} }
  };
  st.onCause = (cb) => { if (st.cause) cb(st.cause); else st.cbs.push(cb); };
  st.dispose = () => {
    if (st.timer) { clearTimeout(st.timer); st.timer = null; }
    for (let k = 0; k < st.listeners.length; k++) {
      try { st.listeners[k][0].removeEventListener("abort", st.listeners[k][1]); } catch (e) {}
    }
    st.listeners = [];
    st.cbs = [];
  };
  if (userSignal && typeof userSignal.addEventListener === "function") {
    const cb = () => st.fire("aborted");
    if (userSignal.aborted) st.fire("aborted");
    else { userSignal.addEventListener("abort", cb); st.listeners.push([userSignal, cb]); }
  }
  if (!st.cause) st.timer = setTimeout(() => st.fire("timeout", new Error("__piToolTimeout")), ms);
  return st;
}
// 真实执行与「超时 / 中止」竞争；未配置超时且无信号时退化为直通（零开销）。
function __piToolRace(p, st) {
  if (!st.armed) return p.then((v) => ({ kind: "ok", value: v }), (error) => ({ kind: "error", error }));
  return new Promise((resolve) => {
    let done = !1;
    const fin = (x) => { if (!done) { done = !0; resolve(x); } };
    p.then((v) => fin({ kind: "ok", value: v }), (error) => fin({ kind: "error", error }));
    st.onCause((why) => fin({ kind: why }));
  });
}
function __piToolTimeoutResult(name, ms, durationMs) {
  const sec = Math.max(1, Math.round(ms / 1000));
  const res = Je(
    '工具 "' + name + '" 执行超时（' + sec +
      "s），已放弃等待。请缩小单次任务规模后重试；长任务工具可声明自己的 timeoutMs。",
  );
  res.details = { __piToolTimeout: !0, tool: name, timeoutMs: ms, durationMs };
  return res;
}
'''

QL_NEW = '''async function Ql(t, e, n) {
  const s = [];
  let i = !0;
  const r = performance.now(),
    o = () => Math.round(performance.now() - r);
  const __ms = __piToolTimeoutFor(t.tool),
    __sig = __piToolSignal(e, __ms);
  try {
    const __exec = Promise.resolve().then(() =>
      t.tool.execute(t.toolCall.id, t.args, __sig.signal, (c) => {
        if (i) {
          const __u = Promise.resolve(n(c));
          // 订阅者抛错时，拒绝必须在 promise 创建当下就有 handler；
          // 否则 race 结束前 Node 已上报 unhandledRejection（T11）。
          // 原 promise 仍入 s，Promise.all(s) 的既有语义不变。
          __u.catch(() => {});
          s.push(__u);
        }
      }),
    );
    const __r = await __piToolRace(__exec, __sig);
    if (__r.kind === "ok" || __r.kind === "error") {
      const a = o();
      i = !1;
      __sig.dispose();
      if (__r.kind === "error") throw __r.error;
      const l = __r.value;
      return await Promise.all(s), { result: l, isError: l.isError === !0, durationMs: a };
    }
    // v34: 超时 / 用户中止先到 → 立刻收尾，不再等工具自己返回。
    const a = o();
    i = !1;
    __sig.dispose();
    // 已放弃的工具可能迟到 reject，必须吞掉，避免 unhandledRejection。
    __exec.catch(() => {});
    // 已经推给订阅者的进度回填同样可能迟到 reject（订阅者抛错），一并收口。
    await Promise.all(s).catch(() => {});
    const __st = __piToolTimeoutStats();
    if (__st) {
      __st.lastTool = t.toolCall.name;
      if (__r.kind === "timeout") { __st.count++; __st.lastMs = __ms; }
      else __st.aborted++;
    }
    return {
      result: __r.kind === "timeout" ? __piToolTimeoutResult(t.toolCall.name, __ms, a) : Je("Operation aborted"),
      isError: !0,
      durationMs: a,
    };
  } catch (l) {
    const a = o();
    return (
      (i = !1),
      __sig.dispose(),
      await Promise.all(s),
      { result: Je(l instanceof Error ? l.message : String(l)), isError: !0, durationMs: a }
    );
  } finally {
    i = !1;
    __sig.dispose();
  }
}
'''

# 长任务/交互式工具的显式声明：避免默认 300s 误杀，也避免真正的挂死无人兜底。
TOOL_PATCHES = [
    (
        'name: "crawl",\n      label: "运行爬虫",',
        'name: "crawl",\n      timeoutMs: 900000,\n      label: "运行爬虫",',
    ),
    (
        'name: "deploy",\n      label: "部署预览",',
        'name: "deploy",\n      timeoutMs: 0,\n      label: "部署预览",',
    ),
    (
        'name: "subagent",\n    label: "委派子代理",',
        'name: "subagent",\n    timeoutMs: 1800000,\n    label: "委派子代理",',
    ),
]


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--html", default="public/index.html")
    args = ap.parse_args()

    src = Path(args.src)
    text = src.read_text(encoding="utf-8")
    if MARK in text:
        print(f"已打过 v34 补丁（{MARK}），跳过")
        return 0

    if text.count(QL_OLD) != 1:
        print(f"锚点未命中或重复: Ql() 出现 {text.count(QL_OLD)} 次")
        return 2
    text = text.replace(QL_OLD, HELPERS + "\n" + QL_NEW, 1)

    for old, new in TOOL_PATCHES:
        if text.count(old) != 1:
            print(f"工具锚点未命中或重复: {old[:40]!r} -> {text.count(old)} 次")
            return 2
        text = text.replace(old, new, 1)

    # 版本标记：放在 helper 头部，便于静态检查与线上核对。
    text = text.replace(
        "// ── v34: 工具执行超时与取消传播 ──",
        f"// ── v34: 工具执行超时与取消传播（{MARK}） ──",
        1,
    )

    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha256(text.encode("utf-8")).hexdigest()[:10]
    out_js = out_dir / f"index-{digest}.js"
    out_js.write_text(text, encoding="utf-8")
    full = hashlib.sha256(text.encode("utf-8")).hexdigest()

    html = Path(args.html)
    if html.exists():
        h = html.read_text(encoding="utf-8")
        import re

        h2, n = re.subn(r"index-[a-f0-9]{10}\.js", out_js.name, h, count=1)
        if n != 1:
            print("index.html 里找不到主 JS 引用")
            return 2
        html.write_text(h2, encoding="utf-8")
        print(f"index.html -> {out_js.name}")

    print(f"产物: {out_js} ({len(text)} bytes)")
    print(f"sha256: {full}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
