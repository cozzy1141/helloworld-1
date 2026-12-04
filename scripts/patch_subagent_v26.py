#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v26 subagent 增强补丁（确定性 / 可回滚 / 幂等）

在既有 v6 只读子代理之上补齐：并行编排(runMany) + 可观测(status/get/cancel)
+ 深度竞态修复(令牌作用域)。全部以模块顶层追加 IIFE 实现，零侵入 v6/v23 内核。

设计详见 DESIGN_SUBAGENT.md。

用法：
  python3 scripts/patch_subagent_v26.py \
      --src tests/fixtures/legacy-index/index-33e10bcd40.js \
      --out public/assets/ --html public/index.html
"""
import argparse
import hashlib
import sys
from pathlib import Path

MARK = "__piSubTaskRegistry"

REGISTRY_IIFE = r'''
// ===== v26 subagent 任务注册表（pi-subagent · 顶层）=====
;(function () {
  "use strict";
  const MAX = 4;
  // __piSubTaskRegistry: id -> task entry
  const REG = new Map();
  const SCOPE = new Set(); // 深度令牌栈：仅子代理自身调用链内为非空
  let seq = 0;
  const W = (typeof window !== "undefined") ? window : {};
  const now = () => Date.now();

  // 可注入执行器：生产默认 v6 __piSubRun；回测可替换为轻量 fake 隔离测试编排逻辑。
  const defaultExecutor = (W.__piSubRuntime && W.__piSubRuntime.run) || null;
  let Executor = defaultExecutor;

  const nextId = () => "sub-" + (++seq);

  const activeCount = () => {
    let n = 0;
    REG.forEach((e) => { if (e.status === "running") n += 1; });
    return n;
  };

  function brief(e) {
    return {
      id: e.id,
      task: String(e.task || "").slice(0, 120),
      status: e.status,
      elapsedMs: e.endedAt ? e.endedAt - e.startedAt : now() - e.startedAt,
      aborted: !!(e.controller && e.controller.signal && e.controller.signal.aborted),
      updates: e.updates.length,
    };
  }

  // 深度令牌：进入子任务前把全局 depth 清零给执行器一个干净视图，
  // 避免 v6 的全局 __piSubDepth 在并行时被彼此误判为递归（P1 竞态修复）。
  function pushScope(token) {
    SCOPE.add(token);
    W.__piSubDepth = 0;
  }
  function popScope(token) {
    SCOPE.delete(token);
    W.__piSubDepth = SCOPE.size ? 1 : 0;
  }

  async function run(args, opts) {
    const o = opts || {};
    const task = String((args && (args.task != null ? args.task : args.text)) || "");
    if (!task.trim()) return { ok: false, reason: "empty_task", status: "rejected" };
    if (activeCount() >= MAX) return { ok: false, reason: "limit", status: "rejected", max: MAX };

    const id = o.id || nextId();
    const controller = (o.signal && o.signal.addEventListener)
      ? null
      : (typeof AbortController !== "undefined" ? new AbortController() : { signal: { aborted: false }, abort() {} });
    const signal = (o.signal && o.signal.addEventListener) ? o.signal : controller.signal;
    const ent = {
      id, task, status: "running", startedAt: now(), endedAt: 0,
      result: null, error: "", controller, signal, updates: [], token: id + ":" + seq,
    };
    REG.set(id, ent);

    const onUpdate = (u) => {
      if (ent.updates.length < 50) {
        try { ent.updates.push({ at: now() - ent.startedAt, text: String((u && u.content && u.content[0] && u.content[0].text) || (u && u.text) || "").slice(0, 200) }); }
        catch (e) {}
      }
      if (typeof o.onUpdate === "function") { try { o.onUpdate(u); } catch (e) {} }
    };

    pushScope(ent.token);
    try {
      if (!Executor) throw new Error("执行器不可用");
      const host = o.host || (W.__piSubHost && W.__piSubHost.host) || null;
      const toolCtx = o.toolCtx || (W.__piSubHost && W.__piSubHost.toolCtx) || null;
      const result = await Executor(Object.assign({}, args, { task }), host, toolCtx, signal, onUpdate);
      ent.result = result;
      ent.status = (signal && signal.aborted) ? "aborted" : "done";
      return { ok: true, id, status: ent.status, result, elapsedMs: now() - ent.startedAt };
    } catch (err) {
      ent.error = String((err && err.message) || err);
      ent.status = (signal && signal.aborted) ? "aborted" : "error";
      return {
        ok: false, id, status: ent.status, reason: ent.status, error: ent.error,
        result: (err && err.result) || null, elapsedMs: now() - ent.startedAt,
      };
    } finally {
      ent.endedAt = now();
      popScope(ent.token);
    }
  }

  async function runMany(tasks, opts) {
    const list = Array.isArray(tasks) ? tasks : [];
    return Promise.all(list.map((t) => run(t, opts)));
  }

  function status() {
    const arr = [];
    REG.forEach((e) => arr.push(brief(e)));
    return { max: MAX, activeCount: activeCount(), tasks: arr };
  }

  function get(id) {
    const e = REG.get(id);
    if (!e) return null;
    const b = brief(e);
    b.result = e.result;
    b.error = e.error;
    b.updates = e.updates.slice();
    return b;
  }

  function cancel(id) {
    const e = REG.get(id);
    if (!e || e.status !== "running") return false;
    if (e.controller && typeof e.controller.abort === "function") e.controller.abort();
    e.status = "aborted";
    e.endedAt = now();
    return true;
  }

  function clear() {
    REG.clear();
    SCOPE.clear();
    W.__piSubDepth = 0;
    seq = 0;
  }

  window.__piSub = {
    run: run,
    runMany: runMany,
    status: status,
    get: get,
    cancel: cancel,
    clear: clear,
    registry: REG,
    max: MAX,
    executor: () => Executor,
    defaultExecutor: defaultExecutor,
    _setExecutor: (fn) => { Executor = fn; },
  };
})();
'''


def sha10(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()[:10]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--html", required=True)
    ap.add_argument("--force", action="store_true")
    args = ap.parse_args()

    src = Path(args.src); out = Path(args.out); html_path = Path(args.html)
    text = src.read_text(encoding="utf-8")

    if MARK in text and not args.force:
        print("[SKIP] 已包含 v26 补丁标记，疑似已打补丁（用 --force 强制）")
        return 0

    # 前置校验：确认 v6 subagent 内核、v23 注册标记、核心结构都在
    for label, needle in [
        ("v6 __piSubBase", "const __piSubBase = {"),
        ("v6 __piSubRuntime", "window.__piSubRuntime = {"),
        ("v6 __piSubRun", "async function __piSubRun(args, host, toolCtx, signal, onUpdate)"),
        ("v6 深度全局位", "W.__piSubDepth = 1;"),
        ("v6 工具接入 Rs", "return __piSubAttach(__base, t, e);"),
        ("v23 多会话注册表", "window.__piMulti = {"),
        ("Um 内核", "class Um"),
        ("qg 内核", "class qg"),
    ]:
        if needle not in text:
            print(f"[FAIL] 缺少前置结构 {label}: {needle}", file=sys.stderr)
            return 2

    patched = text.rstrip() + "\n\n" + REGISTRY_IIFE.strip() + "\n"

    post = {
        "注册表标记": patched.count(MARK) >= 1,
        "window.__piSub": "window.__piSub = {" in patched,
        "runMany": "async function runMany(tasks, opts)" in patched,
        "cancel": "function cancel(id)" in patched,
        "令牌 pushScope": "function pushScope(token)" in patched,
        "深度竞态修复(清零)": "W.__piSubDepth = 0;" in patched,
        "可注入执行器": "_setExecutor: (fn) => { Executor = fn; }" in patched,
        "并发上限 MAX=4": "const MAX = 4;" in patched,
        "v6 内核仍在": "async function __piSubRun(args, host, toolCtx, signal, onUpdate)" in patched,
        "v23 注册表仍在": "window.__piMulti = {" in patched,
        "前台守卫仍在": "return U.isBusy || ve ?" in patched,
        "注册表在顶层(v23之后)": patched.rfind("window.__piSub = {") > patched.rfind("window.__piMulti = {"),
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

    print("[OK] v26 subagent 增强补丁完成")
    print(f"  基线: {src.name}")
    print(f"  产物: {new_name}")
    print(f"  sha256: {hashlib.sha256(patched.encode()).hexdigest()}")
    print(f"  改动点: 1 (顶层 subagent 任务注册表)")
    print(f"  index.html -> {new_name}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
