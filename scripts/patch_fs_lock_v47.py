#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v47 同路径写工具串行化（并行批次的丢失更新）

问题（真实产物离线复现，见 tests/fs_lock_backtest.py / tests/live_fs_lock_v47.py）
------------------------------------------------------------------------------
主对话默认 `toolExecution:"parallel"`（`Lm()` 用 `Promise.all` 同时启动同一批
assistant 消息里的所有 toolCall）。而 `edit` 工具的执行体是典型的
**读-改-写**：`const T = await s(k)`（IndexedDB 读）→ 计算 → `await ne(...)`
（IndexedDB 写）。两个针对**同一路径**的 edit 在同批次里并发时：

    两个调用都读到「改之前」的原文 → 各自替换 → 后写的覆盖先写的

结果：两次调用**都返回成功**（「已编辑 /workspace/a.js」），文件里只剩第二处
修改，第一处静默丢失。用户看到的是「我已修改两处」，实际只有一处生效——属于
数据损坏级缺陷，而且不可恢复（原文被覆盖，`read` 再读也是错的内容）。

`write` 与 `edit` 混合同批次、`write` + `write` 同批次同样会乱序覆盖。

改法（只包工具工厂出口，不动工具实现/不动调度器）
----------------------------------------------
`ig(t)` 是**唯一**的工具工厂（主对话、子代理都从它取工具）。给它的返回值加一层
包装：写类工具（默认 `edit` / `write`，可用 `__piFsLockV47.names` 覆盖）按
「会话 id + 归一化路径」做**进程内 FIFO 互斥**，同一路径的调用严格串行，
不同路径 / 只读工具完全不受影响（仍然并行）。

  · 路径归一化复用产物自带的 `Bo(workspace, p)`，与工具内部的路径语义一致；
  · 队列 tail 永不带 reject，单个调用失败不会卡死后续调用；
  · `waitMs`（默认 30s）超时 fail-open 并计数，避免一个挂死工具把同文件锁死；
  · 统计落 `globalThis.__piFsLockV47Stat = { wraps, locked, waited, maxQueue, timeouts }`。

不改变任何工具的返回值、消息形状与 payload，只是让同路径的写操作排队。

用法：
  python3 scripts/patch_fs_lock_v47.py \
      --src tests/fixtures/legacy-index/index-<prev>.js \
      --out tests/fixtures/legacy-index/index-<new>.js
"""
import argparse
import hashlib
import sys
from pathlib import Path

MARK = "__piFsLockV47"

ANCHOR_IG = "function ig(t) {\n  const e = (y) => Bo(t().workspace, y),"
NEW_IG = (
    "function igBase(t) {\n  const e = (y) => Bo(t().workspace, y),"
)

WRAPPER = r"""
// ── v47 · 工具工厂出口：写类工具按路径串行化 ────────────────────────────────
// `igBase(t)` 是原工厂；`ig(t)` 保持原签名，只是给返回的工具表加上同路径互斥。
// 必须是顶层函数声明（提升），才会被 `ig` 的调用点看见（v45 踩过作用域坑）。
function ig(t) {
  return __piFsLockV47WrapTools(igBase(t), t);
}
"""

HELPERS = r"""
// ── v47 · 同路径写工具串行化 ─────────────────────────────────────────────────
// 主对话默认并行执行同一批 toolCall（`Lm()` = Promise.all）；`edit` 是读-改-写，
// 两个同路径 edit 并发会互相覆盖，且双方都报成功（静默丢改动）。这里按
// 「会话 id + 归一化路径」加进程内 FIFO 锁：同路径串行，其余保持并行。
// 只包工具工厂出口，不改工具实现、不改调度器、不改消息形状。
function __piFsLockV47WrapTools(list, t) {
  if (!Array.isArray(list)) return list;
  var self = __piFsLockV47;
  var names = self.names;
  try {
    if (typeof globalThis !== "undefined" && globalThis.__piFsLockV47Names) names = globalThis.__piFsLockV47Names;
  } catch (e) {}
  for (var i = 0; i < list.length; i++) {
    var tool = list[i];
    if (!tool || typeof tool.execute !== "function" || typeof tool.name !== "string") continue;
    if (names.indexOf(tool.name) < 0) continue;
    if (tool.__piFsLockV47 === true) continue;
    tool.__piFsLockV47 = true;
    tool.execute = __piFsLockV47Bind(tool.execute, t);
    self.stat.wraps++;
  }
  return list;
}
function __piFsLockV47Bind(orig, t) {
  return function (id, args, signal, onUpdate) {
    var p = args && typeof args === "object" ? (args.path != null ? args.path : args.file_path) : null;
    if (p == null) return orig(id, args, signal, onUpdate);
    var key = __piFsLockV47Key(p, t);
    if (!key) return orig(id, args, signal, onUpdate);
    return __piFsLockV47Run(key, function () { return orig(id, args, signal, onUpdate); });
  };
}
function __piFsLockV47Key(p, t) {
  var ctx = null;
  try { ctx = typeof t === "function" ? t() : t; } catch (e) { ctx = null; }
  var ws = (ctx && ctx.workspace) || "/workspace";
  var sid = (ctx && ctx.sessionId) || "";
  var raw = String(p == null ? "" : p);
  if (!raw) return "";
  var abs;
  try {
    abs = typeof Bo === "function" ? Bo(ws, raw) : (raw.charAt(0) === "/" ? raw : ws.replace(/\/$/, "") + "/" + raw);
  } catch (e) {
    abs = raw.charAt(0) === "/" ? raw : ws.replace(/\/$/, "") + "/" + raw;
  }
  return sid + "\u0000" + abs;
}
function __piFsLockV47Run(key, fn) {
  var self = __piFsLockV47, st = self.stat, chains = self.chains;
  var prev = chains[key] || null;
  var settled = false, timer = null, queued = false;
  var p = new Promise(function (resolve, reject) {
    var go = function () {
      if (settled) return;
      settled = true;
      if (queued) { queued = false; st.queue -= 1; }
      if (timer) { try { clearTimeout(timer); } catch (e) {} timer = null; }
      try { resolve(fn()); } catch (e) { reject(e); }
    };
    if (prev) {
      st.waited++;
      st.queue += 1;
      queued = true;
      if (st.queue > st.maxQueue) st.maxQueue = st.queue;
      Promise.resolve(prev).then(go, go);
      if (self.waitMs > 0 && typeof setTimeout === "function")
        timer = setTimeout(function () { if (settled) return; st.timeouts++; go(); }, self.waitMs);
    } else {
      go();
    }
  });
  // tail 永不 reject：一个调用失败不能把同路径后续调用连锁挂死
  var tail = p.then(function (v) { return v; }, function () { return null; });
  chains[key] = tail;
  tail.then(function () { if (chains[key] === tail) delete chains[key]; });
  st.locked++;
  if (st.locked > st.maxLocked) st.maxLocked = st.locked;
  p.then(function () { st.locked--; }, function () { st.locked--; });
  return p;
}
function __piFsLockV47() {}
__piFsLockV47.names = ["edit", "write"];
__piFsLockV47.wrap = __piFsLockV47WrapTools;
__piFsLockV47.waitMs = 30000;
__piFsLockV47.chains = Object.create(null);
__piFsLockV47.stat = { wraps: 0, locked: 0, maxLocked: 0, waited: 0, queue: 0, maxQueue: 0, timeouts: 0 };
try {
  if (typeof globalThis !== "undefined" && !globalThis.__piFsLockV47) globalThis.__piFsLockV47 = __piFsLockV47;
  if (typeof globalThis !== "undefined" && !globalThis.__piFsLockV47Stat) globalThis.__piFsLockV47Stat = __piFsLockV47.stat;
} catch (e) {}
"""


def sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True)
    ap.add_argument("--out", required=True)
    args = ap.parse_args()
    src, out = Path(args.src), Path(args.out)
    text = src.read_text(encoding="utf-8")
    if "function __piFsLockV47WrapTools(" in text:
        print(f"[skip] 已是 v47 产物（{MARK}）")
        out.write_text(text, encoding="utf-8")
        print("sha256:", sha(out), out.stat().st_size, "bytes")
        return 0
    n = text.count(ANCHOR_IG)
    if n != 1:
        print(f"[fail] ig() 锚点命中 {n} 次（期望 1），产物版本不匹配？", file=sys.stderr)
        return 2
    if "function igBase(" in text:
        print("[fail] 已存在 igBase，产物可能被改过", file=sys.stderr)
        return 2
    text = text.replace(ANCHOR_IG, NEW_IG, 1)
    # 新 ig(t) 包在原工厂外面；helper 追加到顶层（函数声明提升）
    text = text + "\n" + WRAPPER + "\n" + HELPERS
    for must in (
        "function __piFsLockV47WrapTools(",
        "function ig(t) {\n  return __piFsLockV47WrapTools(igBase(t), t);",
        "function igBase(t) {",
        "__piFsLockV47.names = [\"edit\", \"write\"];",
    ):
        if must not in text:
            print(f"[fail] 标记缺失：{must!r}", file=sys.stderr)
            return 2
    if text.count("function ig(t) {") != 1 or text.count("function igBase(t) {") != 1:
        print("[fail] ig/igBase 定义不是各 1 处", file=sys.stderr)
        return 2
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(text, encoding="utf-8")
    print("[ok] patched:", out)
    print("sha256:", sha(out), out.stat().st_size, "bytes")
    return 0


if __name__ == "__main__":
    sys.exit(main())
