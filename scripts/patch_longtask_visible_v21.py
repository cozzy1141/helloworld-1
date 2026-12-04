#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v21 长程任务扩展「面板可见」修复补丁（确定性 / 可回滚 / 幂等）

背景（截图实测）：
  用户的老会话 IndexedDB 快照在加载时走 v15 的扩展合并逻辑，该逻辑
  **只补 compact 一个内置 id**。v19 新增的 long-task 没进补缺列表，
  导致 `w.extensions` 里没有 long-task，面板 `w.extensions.map(...)` 不渲染它。

修复（3 处最小改动，不动内核/回测链路）：
  1) 合并逻辑：把「只补 compact」改为「补齐 ALL_BUILTIN 列表里所有缺失 id」，
     只补缺失、不覆盖用户已改的 enabled/trusted、不动自定义扩展。
  2) long-task 定义补 enabled:!1, trusted:!1（显式默认关闭，需显式信任），
     使面板 toggle 与 __piResolveExts 行为一致、字段完整。
  3) concise 定义补 group:"context-budget"，让 README 声称的
     「长程任务与精简上下文同组互斥」真正生效（priority 90 > 默认 10）。

用法：
  python3 scripts/patch_longtask_visible_v21.py \
      --src tests/fixtures/legacy-index/index-ba300ec461.js \
      --out public/assets/ --html public/index.html
"""
import argparse
import hashlib
import re
import sys
from pathlib import Path

# ── 改动 1：合并逻辑只补 compact -> 补齐所有新增内置 id ──────────────────────
MERGE_OLD = '''      (n.extensions = t.extensions?.length
        ? (t.extensions.some((x) => x && x.id === "compact")
            ? t.extensions
            : t.extensions.concat(Ha().filter((x) => x.id === "compact")))
        : Ha()),'''
MERGE_NEW = '''      // v21: 补齐所有随版本演进新增的内置 id（compact + long-task），
      // 只补缺失项，不覆盖用户改过的 enabled/trusted，也不动自定义扩展。
      (n.extensions = (() => {
        const V21_BUILTIN = ["compact", "long-task"];
        const cur = t.extensions?.length ? t.extensions : Ha();
        const have = new Set(cur.filter((x) => x && x.id).map((x) => x.id));
        const missing = Ha().filter((x) => V21_BUILTIN.indexOf(x.id) >= 0 && !have.has(x.id));
        return missing.length ? cur.concat(missing) : cur;
      })()),'''

# ── 改动 2：long-task 定义补 enabled/trusted ─────────────────────────────────
LT_OLD = '''    {
      id: "long-task",
      name: "长程任务",
      kind: "context",
      group: "context-budget",
      priority: 90,
      trustLabel: "需显式信任",
      prompt: "长程任务模式：用 todo 工具维护分步清单并按进度推进；上下文接近上限时优先压缩为结构化摘要（目标/决策/路径/未完成项）；给出终答前核对清单与产物证据。",
      config: {},
    },'''
LT_NEW = '''    {
      id: "long-task",
      name: "长程任务",
      enabled: !1,
      trusted: !1,
      kind: "context",
      group: "context-budget",
      priority: 90,
      trustLabel: "需显式信任",
      prompt: "长程任务模式：用 todo 工具维护分步清单并按进度推进；上下文接近上限时优先压缩为结构化摘要（目标/决策/路径/未完成项）；给出终答前核对清单与产物证据。",
      config: {},
    },'''

# ── 改动 3：concise 补 group，使同组互斥生效 ─────────────────────────────────
CONCISE_OLD = '''    {
      id: "concise",
      name: "精简上下文",
      enabled: !1,
      trusted: !1,
      kind: "context",
      prompt: "工具大输出被请求级截断，原会话保留。",
      config: { maxToolChars: 5e3 },
    },'''
CONCISE_NEW = '''    {
      id: "concise",
      name: "精简上下文",
      enabled: !1,
      trusted: !1,
      kind: "context",
      group: "context-budget",
      priority: 10,
      prompt: "工具大输出被请求级截断，原会话保留。",
      config: { maxToolChars: 5e3 },
    },'''

MARK = "V21_BUILTIN"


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
        print("[SKIP] 已包含 v21 补丁标记，疑似已打补丁（用 --force 强制）")
        return 0

    for label, anchor in [
        ("MERGE 合并逻辑", MERGE_OLD),
        ("long-task 定义", LT_OLD),
        ("concise 定义", CONCISE_OLD),
    ]:
        c = text.count(anchor)
        if c != 1:
            print(f"[FAIL] 前置校验 {label}: count={c}", file=sys.stderr)
            return 2

    patched = text
    patched = apply_once(patched, MERGE_OLD, MERGE_NEW, "改动1 合并逻辑补全部内置 id")
    patched = apply_once(patched, LT_OLD, LT_NEW, "改动2 long-task 补 enabled/trusted")
    patched = apply_once(patched, CONCISE_OLD, CONCISE_NEW, "改动3 concise 补 group")

    post = {
        "V21_BUILTIN 标记": patched.count(MARK) >= 1,
        "long-task enabled:!1": 'id: "long-task",\n      name: "长程任务",\n      enabled: !1,' in patched,
        "concise group": 'id: "concise",\n      name: "精简上下文",\n      enabled: !1,\n      trusted: !1,\n      kind: "context",\n      group: "context-budget",' in patched,
        "resolver 仍在": patched.count("function __piResolveExts(") == 1,
        "manifest 仍在": patched.count("const __piLongTaskManifest") == 1,
        "toggle 联动仍在": "__piSyncLongTask(n), U.refresh()" in patched,
        "内核 Gl 仍在": "async function Gl(" in patched,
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

    print("[OK] v21 补丁完成")
    print(f"  基线: {src.name}")
    print(f"  产物: {new_name}")
    print(f"  sha256: {hashlib.sha256(patched.encode()).hexdigest()}")
    print(f"  改动点: 3 (MERGE/long-task/concise)")
    print(f"  index.html -> {new_name}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
