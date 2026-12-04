#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v23 多会话并发运行器补丁（确定性 / 可回滚 / 幂等）

目标：突破"全局单例运行器 U + 单一 activeSessionId + busy 全局锁"的串行限制，
     让多个会话可以同时运行 Agent 任务。

设计（详见 DESIGN_MULTISESSION.md，零回归原则）：
  1) 模块顶层追加会话运行器注册表 __piRunnerRegistry：sessionId -> {runner, host, busy}，
     每个后台会话一个独立 qg + Um 内核，互不阻塞。放顶层（而非启动回调）以便可加载/可回测。
  2) 后台宿主代理 getSession() 恒返回自身会话 → qg 的 assertCurrentSession 天然通过；
     onSave 只写自己的会话对象；UI 回调降级为按 sessionId 更新角标，不抢占前台单槽。
  3) 复用全局限流对象（Ne），注册表不内建独立限流，避免打爆上游。
  4) UI：会话列表项增加并发状态角标；Dy 新增 run-bg/stop-bg action；
     前台发送/切换的 j() 守卫保持不变（逐字节等价）。
  5) 暴露 window.__piMulti（run/stop/status/which/orchestrate）供回测与宿主集成。

用法：
  python3 scripts/patch_multisession_v23.py \
      --src tests/fixtures/legacy-index/index-ca374d806f.js \
      --out public/assets/ --html public/index.html
"""
import argparse
import hashlib
import sys
from pathlib import Path

MARK = "__piRunnerRegistry"

# ── 改动 1：模块顶层追加注册表（在启动回调外，确保加载即可用 / 可回测） ──
# 注册表函数体内访问的 w/qg/pt/C/le/E/Ne/ac/tn/__piCompactExtEnabled 均为模块作用域符号，
# 定义时不求值、调用时才读取，故顶层安装安全。
REGISTRY_IIFE = r'''
// ===== v23 多会话并发运行器注册表（pi-multisession · 顶层）=====
;(function () {
  "use strict";
  const MAX = 8;
  // __piRunnerRegistry: sessionId -> { runner, host, busy }
  const REG = new Map();
  const sessionById = (id) => w.sessions.find((s) => s.id === id);
  // 可注入的 runner 构造器：生产默认为 qg；回测可替换为轻量 fake 以隔离测试编排逻辑。
  let RunnerCtor = (typeof qg !== "undefined") ? qg : null;

  function makeBgHost(session) {
    return {
      getConfig: () => w.config,
      getSession: () => session,
      getMode: ac,
      getSkills: () => w.skills,
      getExtensions: () => w.extensions,
      getAgentsMd: () => tn,
      isAutoCompact: () => w.autoCompact && __piCompactExtEnabled(),
      onSave: () => pt(session),
      onError: (m) => C("[后台 " + (session.title || session.id) + "] " + m),
      onPreview: () => {},
      onFileChange: () => {},
      onCompact: () => {},
      onQueuesChange: () => {},
      onCompactionState: () => {},
      onEvent: (e) => {
        const sid = session.id;
        const badge = E('.session-run-badge[data-id="' + sid + '"]');
        const setBadge = (txt, cls) => {
          if (badge) { badge.textContent = txt; badge.dataset.state = cls || ""; }
        };
        if (e.type === "message_update") setBadge("●", "running");
        if (e.type === "tool_execution_start") setBadge("◐", "running");
        if (e.type === "agent_end" || e.type === "message_end") {
          const last = session.entries[session.entries.length - 1];
          setBadge(last && last.message && last.message.errorMessage ? "!" : "✓", "done");
          if (sid === w.activeSessionId && typeof le === "function") le();
        }
      },
    };
  }

  function getRunner(session) {
    let ent = REG.get(session.id);
    if (!ent) {
      const host = makeBgHost(session);
      const Ctor = RunnerCtor;
      if (!Ctor) throw new Error("runner 构造器不可用");
      const runner = new Ctor(host);
      ent = { runner, host, busy: false };
      REG.set(session.id, ent);
    }
    return ent;
  }

  async function run(sessionId, text, images) {
    const session = sessionById(sessionId);
    if (!session) return { ok: false, reason: "no-session", sessionId };
    if (!REG.has(sessionId) && REG.size >= MAX) return { ok: false, reason: "limit", sessionId };
    let ent;
    try { ent = getRunner(session); }
    catch (err) { return { ok: false, reason: "init-error", sessionId, error: String(err && err.message || err) }; }
    if (ent.busy || ent.runner.isBusy) return { ok: false, reason: "busy", sessionId };
    ent.busy = true;
    const badge = E('.session-run-badge[data-id="' + sessionId + '"]');
    if (badge) { badge.textContent = "◐"; badge.dataset.state = "running"; }
    try {
      await ent.runner.send(String(text == null ? "" : text), images);
      return { ok: true, sessionId };
    } catch (err) {
      return { ok: false, reason: String(err && err.name === "AbortError" ? "aborted" : "error"),
               sessionId, error: String(err && err.message || err) };
    } finally {
      ent.busy = false;
      if (badge && badge.dataset.state === "running") { badge.textContent = "✓"; badge.dataset.state = "done"; }
    }
  }

  function stop(sessionId) {
    const ent = REG.get(sessionId);
    if (!ent) return false;
    ent.runner.abort();
    ent.busy = false;
    return true;
  }

  function status() {
    return { max: MAX, active: Array.from(REG.entries()).map(function (kv) {
      const e = kv[1];
      return { sessionId: kv[0], busy: !!(e.busy || e.runner.isBusy) };
    }) };
  }

  async function orchestrate(steps) {
    const list = Array.isArray(steps) ? steps : [];
    return Promise.all(list.map(function (s) { return run(s.sessionId, s.text, s.images); }));
  }

  const sharedLimiter = typeof Ne !== "undefined" ? Ne : null;

  window.__piMulti = {
    run: run,
    stop: stop,
    status: status,
    which: (id) => REG.has(id),
    orchestrate: orchestrate,
    registry: REG,
    max: MAX,
    sharedLimiter: sharedLimiter,
    _makeBgHost: makeBgHost,
    _getRunner: getRunner,
    _setRunnerCtor: (c) => { RunnerCtor = c; },
  };
})();
'''

# ── 改动 2：会话列表项增加并发状态角标 ──
ANCHOR_BADGE_OLD = '''          `<button class="session-item ${t.id === w.activeSessionId ? "active" : ""}" data-action="session" data-id="${I(t.id)}">${S("file-text")}<span>${I(t.title)}</span></button>`,'''
ANCHOR_BADGE_NEW = '''          `<button class="session-item ${t.id === w.activeSessionId ? "active" : ""}" data-action="session" data-id="${I(t.id)}">${S("file-text")}<span>${I(t.title)}</span><span class="session-run-badge" data-id="${I(t.id)}" title="后台并发运行">${(() => { const r = window.__piMulti && window.__piMulti.registry.get(t.id); return r && (r.busy || r.runner.isBusy) ? "●" : ""; })()}</span></button>`,'''

# ── 改动 3：Dy 分发新增 run-bg / stop-bg action ──
ANCHOR_ACTION_OLD = '''    if (t === "session") return await Jn(e.dataset.id);'''
ANCHOR_ACTION_NEW = '''    if (t === "session") return await Jn(e.dataset.id);
    if (t === "run-bg") {
      if (!window.__piMulti) return C("并发运行器未就绪");
      const sid = e.dataset.id || w.activeSessionId;
      const res = await window.__piMulti.run(sid, E("#prompt") ? E("#prompt").value : "");
      if (res.ok) { if (E("#prompt")) E("#prompt").value = ""; C("已在后台启动会话任务"); }
      else C("后台启动失败：" + res.reason + (res.error ? " · " + res.error : ""));
      return res;
    }
    if (t === "stop-bg") {
      const sid = e.dataset.id || w.activeSessionId;
      return C(window.__piMulti && window.__piMulti.stop(sid) ? "已请求停止后台任务" : "该会话无后台任务");
    }'''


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
        print("[SKIP] 已包含 v23 补丁标记，疑似已打补丁（用 --force 强制）")
        return 0

    for label, anchor in [("BADGE 会话项", ANCHOR_BADGE_OLD), ("ACTION 分发", ANCHOR_ACTION_OLD)]:
        c = text.count(anchor)
        if c != 1:
            print(f"[FAIL] 前置校验 {label}: count={c}", file=sys.stderr)
            return 2
    for core in ["class qg", "class Um", "function mn()", "async function Dy(",
                 "function Eg(", "async function pt(", "new fg(",
                 "return U.isBusy || ve ?"]:
        if core not in text:
            print(f"[FAIL] 缺少内核结构 {core}", file=sys.stderr)
            return 2

    patched = text
    # 改动1：模块顶层追加注册表
    patched = patched.rstrip() + "\n\n" + REGISTRY_IIFE.strip() + "\n"
    # 改动2/3：UI 锚点替换
    patched = apply_once(patched, ANCHOR_BADGE_OLD, ANCHOR_BADGE_NEW, "改动2 会话角标")
    patched = apply_once(patched, ANCHOR_ACTION_OLD, ANCHOR_ACTION_NEW, "改动3 action 分发")

    post = {
        "注册表标记": patched.count(MARK) >= 1,
        "window.__piMulti": "window.__piMulti = {" in patched,
        "run 函数": "async function run(sessionId, text, images)" in patched,
        "orchestrate": "async function orchestrate(steps)" in patched,
        "后台宿主 onSave 绑定自身": "onSave: () => pt(session)" in patched,
        "run-bg action": 't === "run-bg"' in patched,
        "角标 class": "session-run-badge" in patched,
        "并发上限 MAX=8": "const MAX = 8;" in patched,
        "前台 j() 守卫仍在": "return U.isBusy || ve ?" in patched,
        "内核 qg 仍在": "class qg" in patched,
        "注册表在顶层(非回调)": patched.rfind("window.__piMulti = {") > patched.rfind("globalThis.__piOnContextOverflow"),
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

    print("[OK] v23 多会话并发补丁完成")
    print(f"  基线: {src.name}")
    print(f"  产物: {new_name}")
    print(f"  sha256: {hashlib.sha256(patched.encode()).hexdigest()}")
    print(f"  改动点: 3 (顶层注册表/角标/action)")
    print(f"  index.html -> {new_name}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
