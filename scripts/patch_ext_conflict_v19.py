#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v19 长程任务扩展 + 扩展冲突消解补丁（确定性 / 可回滚 / 幂等）

目标：
  1) 在「扩展与模板」面板新增内置「长程任务」扩展（默认关闭，需显式信任），
     启用时联动 HookBus 注册 long-task manifest 并自动挂载 todo 工具。
  2) 解决多个扩展同时启用的冲突：引入统一 resolver（优先级 + group 互斥 +
     prompt 语义去重），让 Gi()/Rs()/$p() 三条生效路径共用，透明可解释。

设计原则（对齐内核文档 v10 约束）：
  - 不动内核循环 Gl()/Pm()，不动 17 个 HookPoint，不动现有 22/23 个 handler。
  - 只在扩展"生效层"加一个纯函数 resolver + 一个内置 manifest + 面板联动。
  - 零扩展 / 单扩展时 resolver 结果与原逻辑逐字节等价：
      * 无冲突组重叠、无重复 prompt 时，active === 原 enabled&&trusted 列表且顺序不变；
      * Rs() 的 denyTools 汇总、Gi() 的 sections 键名、$p() 的去重段全部保持原样。
  - 所有改动点锚点唯一校验，任一不满足即拒绝打补丁。

用法：
  python3 scripts/patch_ext_conflict_v19.py \
      --src tests/fixtures/legacy-index/index-0e458e004c.js \
      --out public/assets/ --html public/index.html
"""
import argparse
import hashlib
import re
import sys
from pathlib import Path

# ── 改动 1：Ha() 内置扩展列表新增 long-task（放在 compact 之后、]; 之前）──────
HA_LONG_TASK = '''    {
      id: "long-task",
      name: "长程任务",
      kind: "context",
      group: "context-budget",
      priority: 90,
      trustLabel: "需显式信任",
      prompt: "长程任务模式：用 todo 工具维护分步清单并按进度推进；上下文接近上限时优先压缩为结构化摘要（目标/决策/路径/未完成项）；给出终答前核对清单与产物证据。",
      config: {},
    },
'''
HA_ANCHOR = '''      origin: "builtin",
      prompt:
        "上下文压缩（compact）默认开启，参考 Claude Code 的 auto-compact：对话接近上下文上限时，把较早的轮次压缩成结构化摘要，保留用户目标、关键决策、文件路径、未完成任务与工具结果要点；压缩后从摘要继续，不重复已完成的工作，也不丢失正在进行的任务细节。用户手动触发压缩时同样按此结构输出摘要。",
    },
  ];
}'''

# ── 改动 2：新增 resolver + manifest + 联动函数（插在 Ha() 之后）──────────────
RESOLVER_BLOCK = r'''
// ── v19: 扩展冲突消解（统一生效层，纯函数） ───────────────────────────────
// 规则（透明可解释、零扩展/单扩展逐字节等价）：
//   1) group 互斥：同一 group 内只保留 priority 最高的扩展，其余标记 suppressed；
//   2) prompt 语义去重：归一化后相同 prompt 只保留优先级最高（或最先）的一个；
//   3) 返回 active 顺序与输入一致（不重排），保证 sections/denyTools 输出稳定。
const __piLongTaskManifest = {
  id: "long-task", apiVersion: 1, enabled: true, trusted: true,
  state: { scope: "global", persist: false },
  hooks: [
    { point: "getSteeringMessages", use: "counter", priority: 1,
      when: { field: "state.round", op: "!=", value: 1 } },
    { point: "getSteeringMessages", use: "checklist-init", priority: 2,
      when: { field: "state.round", op: "!=", value: 1 },
      opts: { items: [{ role: "user",
        content: "<long_task_hint>长程任务已启用：先用 todo 工具列出分步清单，逐步推进；给出终答前核对清单与产物证据。</long_task_hint>",
        timestamp: 0 }] } },
    { point: "transformContext", use: "summarize", priority: 10,
      opts: { maxChars: 2000, injectTodo: true } },
    { point: "beforeToolCall", use: "step-gate", priority: 10,
      opts: { block: false } },
    { point: "finishTurn", use: "evidence-check", priority: 12,
      opts: { verify: true, maxRetries: 2, expectAny: ["/workspace/", "已写入"] } },
  ],
};
function __piResolveExts(list) {
  const arr = Array.isArray(list) ? list : [];
  const enabled = arr.filter((x) => x && x.enabled && x.trusted);
  if (enabled.length < 2) return { active: enabled, suppressed: [] };
  const prio = (x) => Number(x && x.priority) || 10;
  const activeSet = new Set(enabled);
  const suppressed = [];
  // 1) group 互斥
  const groups = new Map();
  for (const x of enabled) {
    const g = x.group;
    if (!g) continue;
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(x);
  }
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    const order = members.slice().sort((a, b) => prio(b) - prio(a));
    const winner = order[0];
    for (const x of order.slice(1)) {
      if (activeSet.has(x)) { activeSet.delete(x); suppressed.push({ id: x.id, name: x.name, reason: "同组互斥 → " + winner.name }); }
    }
  }
  // 2) prompt 语义去重（归一化：去空白/标点，小写）
  const norm = (s) => String(s || "").replace(/\s+/g, "").replace(/[，。、；：""''（）()《》<>\[\]【】,.!?;:'"()]/g, "").toLowerCase().slice(0, 160);
  const seen = new Map();
  for (const x of enabled) {
    if (!activeSet.has(x)) continue;
    const key = norm(x.prompt);
    if (!key) continue;
    if (seen.has(key)) {
      activeSet.delete(x);
      suppressed.push({ id: x.id, name: x.name, reason: "prompt 重复 → " + seen.get(key) });
    } else seen.set(key, x.name);
  }
  const active = enabled.filter((x) => activeSet.has(x));
  return { active: active, suppressed: suppressed };
}
// 供面板渲染读取「被抑制」清单（不落盘，仅当前会话内存）
function __piSuppressedExts() {
  try { return (__piResolveExts(w && Array.isArray(w.extensions) ? w.extensions : []).suppressed) || []; }
  catch (e) { return []; }
}
// UI 开关联动 HookBus 注册/启停 + todo 工具挂载
function __piSyncLongTask(ext) {
  try {
    if (!ext || ext.id !== "long-task" || typeof window === "undefined") return;
    const bus = window.__piHookBus;
    if (!bus) return;
    const listed = (typeof bus.list === "function" ? bus.list() : []);
    const exists = listed.some((x) => x && x.id === "long-task");
    if (ext.enabled && ext.trusted) {
      if (!exists) {
        const m = JSON.parse(JSON.stringify(__piLongTaskManifest));
        m.enabled = true; m.trusted = true;
        bus.register(m);
      } else {
        if (typeof bus.trust === "function") bus.trust("long-task");
        if (typeof bus.enable === "function") bus.enable("long-task", true);
      }
      if (typeof window.__piLongTaskAttach === "function") window.__piLongTaskAttach();
    } else if (exists && typeof bus.enable === "function") {
      bus.enable("long-task", false);
    }
  } catch (err) {}
}
'''

# ── 改动 3：Gi() sections 注入改用 resolver ────────────────────────────────
GI_OLD = '  for (const r of t.getExtensions()) r.enabled && r.trusted && (s[`ext_${r.id}`] = r.prompt);'
GI_NEW = '  for (const r of __piResolveExts(t.getExtensions()).active) (s[`ext_${r.id}`] = r.prompt);'

# ── 改动 4：Rs() denyTools 汇总改用 resolver ───────────────────────────────
RS_OLD = '''  const s = t
    .getExtensions()
    .filter((i) => i.enabled && i.trusted)
    .flatMap((i) =>'''
RS_NEW = '''  const s = __piResolveExts(t.getExtensions()).active
    .flatMap((i) =>'''

# ── 改动 5：$p() origin:agent prompt 注入改用 resolver ──────────────────────
P_OLD = '''    if (typeof w !== "undefined" && w && Array.isArray(w.extensions)) {
      for (const x of w.extensions) {
        if (x && x.enabled && x.trusted && x.origin === "agent" &&
            (x.kind === "prompt" || !x.kind) && typeof x.prompt === "string") {'''
P_NEW = '''    if (typeof w !== "undefined" && w && Array.isArray(w.extensions)) {
      for (const x of __piResolveExts(w.extensions).active) {
        if (x.origin === "agent" &&
            (x.kind === "prompt" || !x.kind) && typeof x.prompt === "string") {'''

# ── 改动 6：toggle-extension 处理联动 long-task ────────────────────────────
TOGGLE_OLD = '''      (n.trusted = !0), (n.enabled = !n.enabled), U.refresh(), await pe(), Ms();'''
TOGGLE_NEW = '''      (n.trusted = !0), (n.enabled = !n.enabled), __piSyncLongTask(n), U.refresh(), await pe(), Ms();'''

# ── 改动 7：Ms() 面板展示冲突提示 + 长程任务文案 ────────────────────────────
MS_OLD = '''<p class="field-help">删除保护从工具声明中移除 delete；精简上下文只变换请求投影，不改原始会话；上下文压缩（compact）默认开启，负责自动压缩长对话，关闭后仍可手动压缩。</p>'''
MS_NEW = '''<p class="field-help">删除保护从工具声明中移除 delete；精简上下文只变换请求投影，不改原始会话；上下文压缩（compact）默认开启，负责自动压缩长对话，关闭后仍可手动压缩；长程任务启用清单 + 步骤闸门 + 证据化自检（与精简上下文同属上下文预算组，互斥，优先级高者优先）。</p>${(() => { const sup = __piSuppressedExts(); return sup.length ? `<p class="field-help" style="color:#e08b5a">冲突已消解（同时启用时仅高优先级生效）：${sup.map((x) => I(x.name) + " → " + I(x.reason)).join("；")}</p>` : ""; })()}'''


def sha10(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()[:10]


def apply_once(text: str, old: str, new: str, label: str, expect: int = 1) -> str:
    cnt = text.count(old)
    if cnt != expect:
        print(f"[FAIL] {label} 锚点数量={cnt}，期望={expect}，拒绝打补丁", file=sys.stderr)
        sys.exit(2)
    return text.replace(old, new, expect)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--html", required=True)
    ap.add_argument("--force", action="store_true")
    args = ap.parse_args()

    src = Path(args.src); out = Path(args.out); html_path = Path(args.html)
    text = src.read_text(encoding="utf-8")

    if "__piResolveExts" in text and not args.force:
        print("[SKIP] 已包含 v19 resolver，疑似已打补丁（用 --force 强制）")
        return 0

    # 逐点校验（先全部校验再改，避免半途失败）
    checks = [
        ("Ha compact 锚点", HA_ANCHOR), ("Gi sections", GI_OLD), ("Rs denyTools", RS_OLD),
        ("$p prompt", P_OLD), ("toggle 联动", TOGGLE_OLD), ("Ms 面板文案", MS_OLD),
    ]
    for label, anchor in checks:
        c = text.count(anchor)
        if c != 1:
            print(f"[FAIL] 前置校验 {label}: count={c}，拒绝打补丁", file=sys.stderr)
            return 2

    patched = text
    patched = apply_once(patched, HA_ANCHOR,
                         HA_ANCHOR.replace('  ];\n}', HA_LONG_TASK + '  ];\n}'), "改动1 Ha 新增 long-task")
    # resolver 插在 Ha() 结束之后（紧跟 __piCompactExtEnabled 之前）
    compact_marker = '// v15: compact 内置扩展默认开启，并接管「自动压缩上下文」开关。'
    patched = apply_once(patched, compact_marker, RESOLVER_BLOCK + '\n' + compact_marker, "改动2 resolver 注入")
    patched = apply_once(patched, GI_OLD, GI_NEW, "改动3 Gi resolver")
    patched = apply_once(patched, RS_OLD, RS_NEW, "改动4 Rs resolver")
    patched = apply_once(patched, P_OLD, P_NEW, "改动5 $p resolver")
    patched = apply_once(patched, TOGGLE_OLD, TOGGLE_NEW, "改动6 toggle 联动")
    patched = apply_once(patched, MS_OLD, MS_NEW, "改动7 Ms 面板")

    # 后置校验
    post = {
        "__piResolveExts 定义": patched.count("function __piResolveExts("),
        "long-task manifest": patched.count('const __piLongTaskManifest'),
        "Ha long-task id": patched.count('id: "long-task"'),
        "Gi 调用": patched.count(GI_NEW),
        "evidence-check 仍在": patched.count('"evidence-check"'),
    }
    for k, v in post.items():
        if v < 1:
            print(f"[FAIL] 后置校验 {k}={v}", file=sys.stderr)
            return 2
    print("[POST]", post)

    new_hash = sha10(patched.encode("utf-8"))
    m = re.search(r'index-([a-f0-9]{10})\.js', src.name)
    if not m:
        print("[FAIL] 源文件名不符合 index-<hash>.js 约定", file=sys.stderr); return 2
    new_name = f"index-{new_hash}.js"
    (out / new_name).write_text(patched, encoding="utf-8")

    html = html_path.read_text(encoding="utf-8")
    if src.name not in html:
        print(f"[FAIL] index.html 未找到 {src.name}", file=sys.stderr); return 2
    html_path.write_text(html.replace(src.name, new_name), encoding="utf-8")

    print("[OK] v19 补丁完成")
    print(f"  基线: {src.name}")
    print(f"  产物: {new_name}")
    print(f"  sha256: {hashlib.sha256(patched.encode()).hexdigest()}")
    print(f"  改动点: 7 (Ha/resolver/Gi/Rs/$p/toggle/Ms)")
    print(f"  index.html -> {new_name}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
