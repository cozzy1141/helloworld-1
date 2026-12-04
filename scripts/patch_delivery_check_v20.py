#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v20 交付自检(delivery-check)补丁（确定性 / 可回滚 / 幂等）

目标：在长程任务 manifest 里集成交付自检 handler，与 v18 evidence-check 互补：
  - evidence-check(priority 12)：核对 todo 清单未完成项 + expectAny 文本证据；
  - delivery-check(priority 14)：核对交付物本体——工具结果里是否有文件写入路径证据
    （write/edit/preview），缺证据时在终答轮注入纠正消息，带 maxRetries 熔断。

设计原则（对齐内核 v10 约束）：
  - 不动内核循环、17 HookPoint、现有 handler；只新增 1 个 handler + 1 条 manifest hook。
  - 复用已接线的 finishTurn chain；纠正消息靠改 ctx.turnResult.context.messages 同一对象引用 push。
  - Decide 的 action 合并为 OR（end 优先于 continue），两 handler 共存不互相覆盖。
  - 零扩展/单扩展逐字节等价不变量保留；锚点唯一校验，任一不满足即拒绝。

用法：
  python3 scripts/patch_delivery_check_v20.py \
      --src tests/fixtures/legacy-index/index-e704608123.js \
      --out public/assets/ --html public/index.html
"""
import argparse
import hashlib
import re
import sys
from pathlib import Path

# 新增 handler：放在 USE 注册表 evidence-check 之后（注册表末尾 }, 之前）
NEW_HANDLER = '''    "delivery-check":  (ctx, st, o) => {
      // v20: 交付自检。核对交付物本体（文件写入/预览证据），仅终答轮生效。
      const tr = ctx && ctx.turnResult;
      if (tr && Array.isArray(tr.toolResults) && tr.toolResults.length > 0) return {}; // 工具轮跳过
      const msgs = tr && tr.context && Array.isArray(tr.context.messages) ? tr.context.messages : [];
      const n = (st.deliveryChecks = (st.deliveryChecks || 0) + 1);
      const max = Number(o && o.maxRetries) || 1;
      if (n > max) return {}; // 熔断：避免空转
      // 从工具结果文本里抽取交付物证据：写入路径 / 预览登记
      const toolText = msgs.filter((m) => m && m.role === "toolResult").map((m) => {
        const c = m.content;
        if (Array.isArray(c)) return c.map((b) => b && (b.text || b.content) ? String(b.text || b.content) : "").join(" ");
        return typeof c === "string" ? c : "";
      }).join("\\n");
      const paths = (o && Array.isArray(o.requirePaths)) ? o.requirePaths.map(String) : ["/workspace/"];
      const hasWrite = /已写入|写入成功|written|saved|created/i.test(toolText);
      const hasPath = paths.some((e) => toolText.indexOf(e) >= 0);
      const needPreview = !!(o && o.requirePreview);
      const hasPreview = /preview|预览|资源卡片/i.test(toolText);
      const bits = [];
      if (!hasWrite && !hasPath) bits.push("未发现文件写入证据（期望路径含 " + paths.join(" / ") + "）");
      if (needPreview && !hasPreview) bits.push("未发现产物预览登记证据");
      if (!bits.length) return {}; // 交付物充分，放行
      msgs.push({ role: "user", content: "[交付自检] " + bits.join("；") + "。请确认产物已真实写入工作区" + (needPreview ? "并登记预览" : "") + "，再给出终答；不要夸大未验证的结果。", timestamp: Date.now() });
      return { action: "continue" };
    },
'''

# manifest 里新增一条 finishTurn hook（放在 evidence-check 之后）
MANIFEST_HOOK_OLD = '''    { point: "finishTurn", use: "evidence-check", priority: 12,
      opts: { verify: true, maxRetries: 2, expectAny: ["/workspace/", "已写入"] } },
  ],
};'''
MANIFEST_HOOK_NEW = '''    { point: "finishTurn", use: "evidence-check", priority: 12,
      opts: { verify: true, maxRetries: 2, expectAny: ["/workspace/", "已写入"] } },
    { point: "finishTurn", use: "delivery-check", priority: 14,
      opts: { maxRetries: 1, requirePaths: ["/workspace/"], requirePreview: false } },
  ],
};'''

# USE 注册表末尾锚点：evidence-check 块结尾 + 注册表结束
USE_ANCHOR = '''      return { action: "continue" };
    },
  };

  // shim 的真实成本：每个 point 的入参归一化与返回值反解。'''


def sha10(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()[:10]


def apply_once(text, old, new, label, expect=1):
    c = text.count(old)
    if c != expect:
        print(f"[FAIL] {label} 锚点数量={c}，期望={expect}，拒绝打补丁", file=sys.stderr)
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

    if '"delivery-check"' in text and not args.force:
        print("[SKIP] 已包含 delivery-check，疑似已打补丁（用 --force 强制）")
        return 0

    # 前置校验
    for label, anchor in [("USE 末尾锚点", USE_ANCHOR), ("manifest finishTurn 锚点", MANIFEST_HOOK_OLD)]:
        c = text.count(anchor)
        if c != 1:
            print(f"[FAIL] 前置 {label}: count={c}，拒绝", file=sys.stderr); return 2

    patched = text
    # 1) 注入 handler：在注册表 }, 前
    patched = apply_once(patched, USE_ANCHOR,
                         USE_ANCHOR.replace('    },\n  };', '    },\n' + NEW_HANDLER + '  };'),
                         "改动1 注入 delivery-check handler")
    # 2) manifest 新增 hook
    patched = apply_once(patched, MANIFEST_HOOK_OLD, MANIFEST_HOOK_NEW, "改动2 manifest hook")

    # 后置校验
    post = {
        "delivery-check 定义": patched.count('"delivery-check":'),
        "manifest hook": patched.count('use: "delivery-check"'),
        "evidence-check 保留": patched.count('"evidence-check":'),
        "v19 resolver 保留": patched.count('function __piResolveExts('),
        "内核 Gl 保留": "async function Gl(" in patched,
        "chain finishTurn 保留": 'chain("finishTurn"' in patched,
    }
    for k, v in post.items():
        if v < 1:
            print(f"[FAIL] 后置 {k}={v}", file=sys.stderr); return 2
    print("[POST]", post)

    new_hash = sha10(patched.encode("utf-8"))
    m = re.search(r'index-([a-f0-9]{10})\.js', src.name)
    new_name = f"index-{new_hash}.js"
    (out / new_name).write_text(patched, encoding="utf-8")

    html = html_path.read_text(encoding="utf-8")
    if src.name not in html:
        print(f"[FAIL] index.html 未找到 {src.name}", file=sys.stderr); return 2
    html_path.write_text(html.replace(src.name, new_name), encoding="utf-8")

    print("[OK] v20 补丁完成")
    print(f"  基线: {src.name}")
    print(f"  产物: {new_name}")
    print(f"  sha256: {hashlib.sha256(patched.encode()).hexdigest()}")
    print(f"  index.html -> {new_name}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
