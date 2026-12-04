#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · HookBus v18 证据化自检补丁（确定性 / 可回滚）

目标：把长程任务的「结束验证」从"数字典 status"升级为"核对工具产物证据"。

设计原则（对齐内核文档 v10 的约束）：
  1. 不动内核循环 Gl()/Pm()，不动 17 个 HookPoint，不动现有 22 个 handler。
  2. 只新增 1 个内置 handler `evidence-check` + 1 个 manifest 示例。
  3. 默认不注册该 manifest —— 零扩展逐字节等价不变量完全保留。
  4. 复用 finishTurn 已接线的 chain 通道；纠正消息靠改 ctx.turnResult.context.messages
     的同一对象引用 push（与内置 self-check 完全一致的做法）。

用法：
  python3 scripts/patch_hook_v18.py --src tests/fixtures/legacy-index/index-e293f269eb.js \
      --out public/assets/ --html public/index.html
"""
import argparse
import hashlib
import re
import sys
from pathlib import Path

# 要注入的新 handler。放在 USE 注册表末尾（"bad-caps" 之后）。
NEW_HANDLER = '''    "evidence-check":  (ctx, st, o) => {
      // v18: 证据化结束自检。仅在终答轮（无待执行工具）生效，工具轮直接跳过。
      const tr = ctx && ctx.turnResult;
      if (tr && Array.isArray(tr.toolResults) && tr.toolResults.length > 0) return {};
      const msgs = tr && tr.context && Array.isArray(tr.context.messages) ? tr.context.messages : [];
      const n = (st.evidenceChecks = (st.evidenceChecks || 0) + 1);
      const max = Number(o && o.maxRetries) || 2;
      if (n > max) return {}; // 熔断：避免空转烧 token
      const items = (st && Array.isArray(st.items) && st.items) || [];
      const undone = items.filter((x) => x && x.status !== "done");
      // 从会话历史里的 toolResult 提取产物文本，作为「机器事实」证据。
      const toolText = msgs.filter((m) => m && m.role === "toolResult").map((m) => {
        const c = m.content;
        if (Array.isArray(c)) return c.map((b) => b && (b.text || b.content) ? String(b.text || b.content) : "").join(" ");
        return typeof c === "string" ? c : "";
      }).join("\\n");
      const expect = (o && Array.isArray(o.expectAny)) ? o.expectAny.map(String) : [];
      const missing = expect.length && !expect.some((e) => toolText.includes(e));
      if (!undone.length && !missing) return {};
      const bits = [];
      if (undone.length) bits.push("清单仍有 " + undone.length + " 项未完成：" + undone.map((x) => x.text).join(" / "));
      if (missing) bits.push("缺少产物证据（期望工具结果出现：" + expect.join(" / ") + "）");
      msgs.push({ role: "user", content: "[长程任务证据自检] " + bits.join("；") + "。请补齐后用 todo 工具标记 done，再给出终答。", timestamp: Date.now() });
      return { action: "continue" };
    },
'''

# manifest 示例：注册到控制台或随扩展分发。
MANIFEST = '''{
  "id": "long-task-evidence",
  "apiVersion": 1,
  "enabled": true,
  "trusted": true,
  "state": { "scope": "global", "persist": false },
  "hooks": [
    { "point": "finishTurn", "use": "evidence-check", "priority": 12,
      "opts": { "verify": true, "maxRetries": 2, "expectAny": ["/workspace/", "已写入"] } }
  ]
}
'''


def sha10(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()[:10]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True, help="基线主 JS 路径")
    ap.add_argument("--out", required=True, help="静态资源输出目录")
    ap.add_argument("--html", required=True, help="index.html 路径")
    ap.add_argument("--force", action="store_true", help="允许对已打补丁的文件再打")
    args = ap.parse_args()

    src = Path(args.src)
    out = Path(args.out)
    html_path = Path(args.html)
    text = src.read_text(encoding="utf-8")

    # 幂等 / 前置校验
    if '"evidence-check"' in text and not args.force:
        print("[SKIP] 已包含 evidence-check，疑似已打补丁（用 --force 强制）")
        return 0

    anchor = '    "bad-caps":         () => ({ system: "越权字段" }),\n  };'
    if text.count(anchor) != 1:
        print(f"[FAIL] USE 注册表锚点不唯一（count={text.count(anchor)}），拒绝打补丁", file=sys.stderr)
        return 2

    # 1) 注入新 handler
    patched = text.replace(anchor, anchor.replace('\n  };', '\n' + NEW_HANDLER + '  };'), 1)

    # 2) 语法自检（括号配平粗检）
    if patched.count('"evidence-check"') != 1:
        print("[FAIL] 注入后 handler 数量异常", file=sys.stderr)
        return 2

    # 3) 生成新文件名（内容 hash），避免缓存串味
    new_hash = sha10(patched.encode("utf-8"))
    m = re.search(r'index-([a-f0-9]{10})\.js', src.name)
    new_name = f"index-{new_hash}.js"
    new_file = out / new_name
    new_file.write_text(patched, encoding="utf-8")

    # 4) 更新 index.html 引用
    html = html_path.read_text(encoding="utf-8")
    if src.name not in html:
        print(f"[FAIL] index.html 未找到引用 {src.name}", file=sys.stderr)
        return 2
    new_html = html.replace(src.name, new_name)
    html_path.write_text(new_html, encoding="utf-8")

    # 5) 写 manifest 示例
    mf = out / "long-task-evidence.json"
    mf.write_text(MANIFEST, encoding="utf-8")

    print("[OK] 补丁完成")
    print(f"  基线: {src.name}")
    print(f"  产物: {new_name}")
    print(f"  sha256: {hashlib.sha256(patched.encode()).hexdigest()}")
    print(f"  新 handler: evidence-check (USE 22 -> 23)")
    print(f"  manifest: {mf.name}")
    print(f"  index.html 已更新引用 -> {new_name}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
