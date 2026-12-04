#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v27 前台多会话 UI 补丁（确定性 / 可回滚 / 幂等）

目标：让前台发送接入 v23 注册表，实现"会话后台运行时可切换并发新会话"，
      活动会话写单槽流式、后台会话只更新角标。详见 DESIGN_MULTISESSION_C_PLAN.md。

改动（5 处唯一锚点）：
  A. __piMulti 增加 sendFg()：前台发送入口（调 run(activeId,…)）
  B. dc()/hy() 的 await U.send(...) 改走 sendFg，保留 U.send fallback（零回归兜底）
  C. Jn() 切会话守卫：仅当"存在后台运行任务"时绕过 j()，其余保持原样
  D. makeBgHost.onEvent：活动会话事件同步写前台单槽（Me/__patchStream/le/cr）
  E. stop action：活动会话有后台 runner 时用 __piMulti.stop，否则原 U.abort

用法：
  python3 scripts/patch_multisession_ui_v27.py \
      --src tests/fixtures/legacy-index/index-a6e0eb2d4b.js \
      --out public/assets/ --html public/index.html
"""
import argparse
import hashlib
import sys
from pathlib import Path

MARK = "__piMultiUIV27"

# ── 改动 A：sendFg 注入到 __piMulti 对象字面量 ──
ANCHOR_A_OLD = """    _setRunnerCtor: (c) => { RunnerCtor = c; },
  };
})();"""
ANCHOR_A_NEW = """    _setRunnerCtor: (c) => { RunnerCtor = c; },
    // v27: 前台发送入口——按当前活动会话分派到注册表 runner
    sendFg: async function (text, images) {
      const sid = w.activeSessionId;
      return await run(sid, text, images);
    },
    __v27: !0,
  };
})();"""

# ── 改动 F1：dc() 的 steer/followUp 分支改为按"活动会话 runner"路由 ──
ANCHOR_F1_OLD = """  if (ve) {
    E("#queue-kind").value === "follow" ? U.followUp(e) : U.steer(e), (t.value = "");
    return;
  }"""
ANCHOR_F1_NEW = """  if (ve) {
    // v27: 多会话下 ve 表示"活动会话在发送"；把 steer/followUp 发给该会话的 runner 而非单例 U
    const __v27Act = window.__piMultiUIV27 && window.__piMulti &&
      window.__piMulti.registry.get(w.activeSessionId);
    if (__v27Act && __v27Act.runner) {
      const __v27Mode = E("#queue-kind").value === "follow" ? "followUp" : "steer";
      __v27Act.runner[__v27Mode](e), (t.value = "");
    } else {
      E("#queue-kind").value === "follow" ? U.followUp(e) : U.steer(e), (t.value = "");
    }
    return;
  }"""

# ── 改动 B1：dc() 发送 ──
ANCHOR_B1_OLD = "    await U.send(e, i);"
ANCHOR_B1_NEW = """    await (window.__piMultiUIV27 && window.__piMulti && window.__piMulti.sendFg
      ? window.__piMulti.sendFg(e, i)
      : U.send(e, i));"""

# ── 改动 B2：hy() 重试发送 ──
ANCHOR_B2_OLD = "    await U.send(o, l);"
ANCHOR_B2_NEW = """    await (window.__piMultiUIV27 && window.__piMulti && window.__piMulti.sendFg
      ? window.__piMulti.sendFg(o, l)
      : U.send(o, l));"""

# ── 改动 C：Jn() 守卫放宽（仅在有后台任务运行时绕过 j()）──
ANCHOR_C_OLD = """async function Jn(t) {
  j() &&
    ((w.activeSessionId = t),"""
ANCHOR_C_NEW = """async function Jn(t) {
  // v27: 若存在后台运行任务，允许切会话（注册表 runner 的 getSession 恒自身，不受切换影响）
  const __v27BgBusy = !!(window.__piMultiUIV27 && window.__piMulti &&
    window.__piMulti.status().active.some((x) => x.busy));
  (__v27BgBusy || j()) &&
    ((w.activeSessionId = t),
    // v27: 切会话后把 ve 同步为"新活动会话是否有 busy runner"，避免陈旧 ve 卡住新会话
    (ve = window.__piMultiUIV27 && window.__piMulti
      ? window.__piMulti.status().active.some((x) => x.busy && x.sessionId === t)
      : ve),"""

# ── 改动 D：后台宿主 onEvent 增加活动会话单槽路由 ──
ANCHOR_D_OLD = """        if (e.type === "message_update") setBadge("●", "running");
        if (e.type === "tool_execution_start") setBadge("◐", "running");
        if (e.type === "agent_end" || e.type === "message_end") {
          const last = session.entries[session.entries.length - 1];
          setBadge(last && last.message && last.message.errorMessage ? "!" : "✓", "done");
          if (sid === w.activeSessionId && typeof le === "function") le();
        }"""
ANCHOR_D_NEW = """        if (e.type === "message_update") setBadge("●", "running");
        if (e.type === "tool_execution_start") setBadge("◐", "running");
        if (e.type === "agent_end" || e.type === "message_end") {
          const last = session.entries[session.entries.length - 1];
          setBadge(last && last.message && last.message.errorMessage ? "!" : "✓", "done");
          if (sid === w.activeSessionId && typeof le === "function") le();
        }
        // v27: 活动会话的流式事件同步写入前台单槽（与前台宿主 onEvent 同款）
        if (sid === w.activeSessionId) {
          try {
            if (e.type === "message_update") { Me = e.message; __patchStream(); }
            else if (e.type === "message_end" || e.type === "agent_end") {
              __tyFlush(); window.__streamLive = !1; Me = null;
              if (typeof le === "function") le();
            } else if (e.type === "tool_execution_start" || e.type === "tool_execution_end") {
              if (typeof cr === "function") cr();
            }
          } catch (__v27e) { try { console.warn && console.warn("[v27 渲染路由]", __v27e); } catch (_) {} }
        }"""

# ── 改动 E：stop 统一 ──
ANCHOR_E_OLD = """if (t === "stop") {
      const n = U.abort(),
        s = [...n.steering, ...n.followUp];"""
ANCHOR_E_NEW = """if (t === "stop") {
      const __v27ActiveBg = window.__piMultiUIV27 && window.__piMulti &&
        window.__piMulti.status().active.find((x) => x.busy && x.sessionId === w.activeSessionId);
      const n = __v27ActiveBg
        ? (window.__piMulti.stop(w.activeSessionId), { steering: [], followUp: [] })
        : U.abort(),
        s = [...n.steering, ...n.followUp];"""

# 顶层幂等标记（在注册表 IIFE 之前安装，供各处 window.__piMultiUIV27 读取）
MARKER_IIFE = """// ===== v27 前台多会话 UI 标记（pi-multisession-ui）=====
;(function(){ try { window.__piMultiUIV27 = !0; } catch(e){} })();

"""


def sha10(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()[:10]


def apply_once(text, old, new, label):
    cnt = text.count(old)
    if cnt != 1:
        print(f"[FAIL] {label} 锚点数量={cnt}，期望=1，拒绝打补丁", file=sys.stderr)
        sys.exit(2)
    return text.replace(old, new, 1)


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
        print("[SKIP] 已包含 v27 补丁标记（用 --force 强制）")
        return 0

    # 前置校验：核心结构 + 各锚点唯一
    for core in ["class qg", "class Um", "function dc(", "function Jn(", "function j(",
                 "function le(", "return U.isBusy || ve ?", "window.__piMulti = {",
                 "__piMulti = {", "async send(e, n)"]:
        if core not in text:
            print(f"[FAIL] 缺少核心结构 {core}", file=sys.stderr); return 2
    anchors = [("A __piMulti 尾", ANCHOR_A_OLD), ("F1 dc steer", ANCHOR_F1_OLD),
               ("B1 dc 发送", ANCHOR_B1_OLD), ("B2 hy 发送", ANCHOR_B2_OLD),
               ("C Jn 守卫", ANCHOR_C_OLD), ("D 宿主 onEvent", ANCHOR_D_OLD),
               ("E stop", ANCHOR_E_OLD)]
    for label, a in anchors:
        c = text.count(a)
        if c != 1:
            print(f"[FAIL] 前置锚点 {label}: count={c}", file=sys.stderr); return 2

    patched = text
    patched = apply_once(patched, ANCHOR_A_OLD, ANCHOR_A_NEW, "改动 A sendFg")
    patched = apply_once(patched, ANCHOR_F1_OLD, ANCHOR_F1_NEW, "改动 F1 dc steer")
    patched = apply_once(patched, ANCHOR_B1_OLD, ANCHOR_B1_NEW, "改动 B1 dc")
    patched = apply_once(patched, ANCHOR_B2_OLD, ANCHOR_B2_NEW, "改动 B2 hy")
    patched = apply_once(patched, ANCHOR_C_OLD, ANCHOR_C_NEW, "改动 C Jn")
    patched = apply_once(patched, ANCHOR_D_OLD, ANCHOR_D_NEW, "改动 D onEvent")
    patched = apply_once(patched, ANCHOR_E_OLD, ANCHOR_E_NEW, "改动 E stop")

    # 顶层标记：插到 v23 注册表 IIFE 之前（第一个 // ===== v23 注释处）
    marker_anchor = "// ===== v23 多会话并发运行器注册表"
    if patched.count(marker_anchor) != 1:
        print(f"[FAIL] 标记插入锚点数量={patched.count(marker_anchor)}", file=sys.stderr); return 2
    patched = patched.replace(marker_anchor, MARKER_IIFE + marker_anchor, 1)

    # 后置校验
    post = {
        "v27 幂等标记": MARK in patched,
        "window.__piMultiUIV27 安装": "window.__piMultiUIV27 = !0" in patched,
        "sendFg 定义": "sendFg: async function (text, images)" in patched,
        "dc 调 sendFg": patched.count("window.__piMulti.sendFg(e, i)") == 1,
        "hy 调 sendFg": patched.count("window.__piMulti.sendFg(o, l)") == 1,
        "U.send fallback 保留(dc)": "await U.send(e, i)" in patched or "U.send(e, i));" in patched,
        "Jn 后台绕过": "__v27BgBusy || j()" in patched,
        "F1 steer 按 runner 路由": "__v27Act.runner[__v27Mode](e)" in patched,
        "F2 Jn 切会话同步 ve": "x.busy && x.sessionId === t" in patched,
        "宿主 onEvent 单槽路由": "Me = e.message; __patchStream();" in patched,
        "stop 统一": "window.__piMulti.stop(w.activeSessionId)" in patched,
        "ve 计数受控(15~20)": 15 <= len(__import__('re').findall(r'\bve\b', patched)) <= 20,
        "前台 j() 守卫仍在": "return U.isBusy || ve ?" in patched,
        "内核 qg/Um 完整": "class qg" in patched and "class Um" in patched,
    }
    for k, v in post.items():
        print(f"[{'POST-OK' if v else 'POST-FAIL'}] {k}")
    if not all(post.values()):
        print("后置校验失败", file=sys.stderr); return 2

    new_name = f"index-{sha10(patched.encode('utf-8'))}.js"
    (out / new_name).write_text(patched, encoding="utf-8")

    html = html_path.read_text(encoding="utf-8")
    if src.name not in html:
        print(f"[FAIL] index.html 未找到 {src.name}", file=sys.stderr); return 2
    html_path.write_text(html.replace(src.name, new_name), encoding="utf-8")

    print("[OK] v27 前台多会话 UI 补丁完成")
    print(f"  基线: {src.name}")
    print(f"  产物: {new_name}")
    print(f"  sha256: {hashlib.sha256(patched.encode()).hexdigest()}")
    print("  改动点: 6 (标记/sendFg/dc/hy/Jn/onEvent/stop)")
    print(f"  index.html -> {new_name}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
