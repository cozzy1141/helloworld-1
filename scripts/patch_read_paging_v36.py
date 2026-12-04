#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v36 read 分页（大文件可寻址读取）

问题（真实产物静态证据 + 回测）：
  1) read 工具的参数只有 path，没有 offset/limit；执行体在 `T.content.length > 6e4`
     处硬截断，附一句「…(已截断)」——不告诉模型文件有多少行、截断在哪一行、
     更没有任何续读入口。> 60000 字符的文件，后半段对模型永久不可见。
  2) 默认开启的 context-budget 扩展（maxToolChars=5000）在请求投影上再次截断工具
     输出，模型实际只能看到文件开头几 KB；没有分页时，这个上限等于「文件尾部不可达」。
  3) 截断提示没有可执行的下一步，模型只能改用 grep 猜正则，读不到上下文。

上游对标（2026-11）：
  - Claude Code Read：offset（行）/ limit（默认 2000 行）、返回 <system> 提示可续读。
  - OpenAI Codex CLI read_file：offset/limit 行窗口，超限要求分段读取。
  - Aider `/read`：按 token 预算添加文件片段，而不是整文件硬截断。
  - SWE-agent：`open` 带行窗口与「view next lines」提示。

修复（只改 read 工具 + 新增 2 个 helper）：
  A. 新增可选 offset（1 起行号）/ limit（默认 400 行，夹取 [1,2000]）。
  B. 行号使用绝对行号（与默认路径一致），续读后模型的行号引用不漂移。
  C. 单次返回受 60000 字符上限约束；截断时给出 `offset=<nextOffset>` 续读提示。
  D. 默认路径（不传 offset/limit）保持原行为；仅在发生 60000 字符截断时追加可执行提示。
  E. details 增加 totalLines/startLine/endLine/truncated/nextOffset，便于 UI 与日志核对。
  F. offset 越界、空文件、非法参数（0/负数/NaN/小数/字符串）都有确定行为。

用法：
  python3 scripts/patch_read_paging_v36.py \
      --src tests/fixtures/legacy-index/index-b6279fe4db.js \
      --out public/assets/ --html public/index.html
"""
import argparse
import hashlib
import re
import sys
from pathlib import Path

MARK = "__piReadPagingV36"

READ_OLD = '''      name: "read",
      label: "读取文件",
      description:
        "读取虚拟文件系统中的文本文件（返回带行号的内容）。文件按会话隔离，共享引导文件只读可见。",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "文件路径，相对 /workspace 或绝对路径" },
        },
        required: ["path"],
      },
'''

READ_NEW = '''      name: "read",
      label: "读取文件",
      description:
        "读取虚拟文件系统中的文本文件（返回带行号的内容）。文件按会话隔离，共享引导文件只读可见。大文件用 offset/limit 分段读取：默认最多返回前 60000 字符，截断时会提示下一个 offset；指定 offset 时按行读取（默认 400 行，上限 2000 行），行号为文件绝对行号。",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "文件路径，相对 /workspace 或绝对路径" },
          offset: {
            type: "number",
            description: "可选：起始行号，从 1 开始。读取大文件后半段/日志尾部时使用",
          },
          limit: {
            type: "number",
            description: "可选：最多返回多少行（默认 400，最大 2000）",
          },
        },
        required: ["path"],
      },
'''

EXEC_OLD = '''      async execute(y, f) {
        const k = e(String(f.path || "")),
          T = await s(k);
        if (!T) return X(`文件不存在：${k}`);
        if (T.blob)
          return X(
            "此文件是二进制附件。请在文件面板下载查看；/artifacts/ 下的文件任务可用 extract 工具提取内容。read 仅读取文本。",
          );
        const _ =
          T.content.length > 6e4
            ? T.content.slice(0, 6e4) +
              `
…(已截断)`
            : T.content;
        return de(
          `文件 ${k}：
${sg(_)}`,
          { path: k, bytes: T.content.length },
        );
      },
'''

EXEC_NEW = '''      async execute(y, f) {
        const k = e(String(f.path || "")),
          T = await s(k);
        if (!T) return X(`文件不存在：${k}`);
        if (T.blob)
          return X(
            "此文件是二进制附件。请在文件面板下载查看；/artifacts/ 下的文件任务可用 extract 工具提取内容。read 仅读取文本。",
          );
        const __content = String(T.content == null ? "" : T.content);
        if (f.offset !== void 0 || f.limit !== void 0) {
          const __p = __piReadPageV36(__content, f.offset, f.limit);
          return de(`文件 ${k}：
${__p.text}`, {
            path: k,
            bytes: __content.length,
            totalLines: __p.totalLines,
            startLine: __p.startLine,
            endLine: __p.endLine,
            truncated: __p.truncated,
            nextOffset: __p.nextOffset,
          });
        }
        const _ = __content.length > 6e4 ? __content.slice(0, 6e4) : __content;
        let __body = `文件 ${k}：
${sg(_)}`;
        if (__content.length > 6e4) {
          const __total = __content.replace(/\\n$/, "").split("\\n").length;
          __body +=
            _.indexOf("\\n") === -1
              ? "\\n…(已在 60000 字符处截断：该文件只有 1 行且超过 60000 字符，无法整行返回；请用 grep 定位或把文件拆成多行)"
              : `\\n…(已在 60000 字符处截断，共 ${__total} 行；用 offset=${_.split("\\n").length} 继续读取，或用 offset/limit 分段读取大文件)`;
        }
        return de(__body, { path: k, bytes: __content.length });
      },
'''

HELPERS = r'''
// ── v36: read 分页（大文件可寻址读取）──
// 对标 Claude Code / OpenAI Codex CLI / Aider / SWE-agent 的 read(offset, limit)。
// 旧实现在 60000 字符处硬截断且没有续读入口，大文件尾部/日志后段对模型不可达。
const __piReadPagingV36 = { defaultLimit: 400, maxLines: 2000, maxChars: 6e4 };
function __piReadNumV36(v) {
  if (v === null || v === void 0 || v === "") return null;
  const n = Math.floor(Number(v));
  return Number.isFinite(n) ? n : null;
}
function __piReadPageV36(content, offset, limit) {
  const raw = String(content == null ? "" : content).replace(/\n$/, "");
  const lines = raw === "" ? [] : raw.split("\n");
  const totalLines = lines.length;
  const __o = __piReadNumV36(offset),
    __l = __piReadNumV36(limit);
  const start = __o === null || __o < 1 ? 1 : Math.min(__o, 1e9);
  const want =
    __l === null || __l < 1
      ? __piReadPagingV36.defaultLimit
      : Math.min(__l, __piReadPagingV36.maxLines);
  if (totalLines === 0)
    return {
      text: "(空文件)",
      totalLines: 0,
      startLine: 0,
      endLine: 0,
      truncated: !1,
      nextOffset: null,
    };
  if (start > totalLines)
    return {
      text: `(offset=${start} 超出文件末尾：文件共 ${totalLines} 行，可用 1..${totalLines})`,
      totalLines,
      startLine: 0,
      endLine: 0,
      truncated: !1,
      nextOffset: null,
    };
  const out = [];
  let used = 0,
    idx = start - 1,
    capped = !1;
  while (idx < totalLines && out.length < want) {
    const line = `${String(idx + 1).padStart(4)} | ${lines[idx]}`;
    const add = (out.length ? 1 : 0) + line.length;
    if (out.length > 0 && used + add > __piReadPagingV36.maxChars) {
      capped = !0;
      break;
    }
    if (out.length === 0 && line.length > __piReadPagingV36.maxChars) {
      // 单行就超过字符上限：返回截断后的该行并前进一行，避免原地循环。
      out.push(line.slice(0, __piReadPagingV36.maxChars));
      capped = !0;
      idx++;
      break;
    }
    out.push(line);
    used += add;
    idx++;
  }
  const endLine = idx;
  const truncated = idx < totalLines;
  const nextOffset = truncated ? idx + 1 : null;
  let text = out.join("\n");
  if (truncated)
    text += `\n…(本段 ${start}-${endLine} 行，共 ${totalLines} 行${
      capped ? "；单行或本段超过 60000 字符上限" : ""
    }；用 offset=${nextOffset} 继续读取)`;
  return { text, totalLines, startLine: start, endLine, truncated, nextOffset };
}
'''


def apply(src: str) -> str:
    if MARK in src:
        return src
    for name, anchor in (("READ_OLD", READ_OLD), ("EXEC_OLD", EXEC_OLD)):
        n = src.count(anchor)
        if n != 1:
            raise SystemExit(f"锚点 {name} 命中 {n} 次（应为 1），拒绝打补丁")
    for anchor in ("function ig(t) {",):
        if src.count(anchor) != 1:
            raise SystemExit(f"锚点 {anchor!r} 命中 {src.count(anchor)} 次，拒绝打补丁")
    src = src.replace(READ_OLD, READ_NEW, 1)
    src = src.replace(EXEC_OLD, EXEC_NEW, 1)
    src = src.replace("function ig(t) {", HELPERS + "\nfunction ig(t) {", 1)
    if src.count("const __piReadPagingV36 = {") != 1 or src.count("function __piReadPageV36(") != 1:
        raise SystemExit("帮助函数未注入")
    return src


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True)
    ap.add_argument("--out", required=True, help="产物目录（public/assets/）")
    ap.add_argument("--html", default=None, help="public/index.html：同步主 JS 引用")
    args = ap.parse_args()

    src_path = Path(args.src)
    text = src_path.read_text(encoding="utf-8")
    new = apply(text)
    digest = hashlib.sha256(new.encode("utf-8")).hexdigest()
    short = digest[:10]
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    out_name = f"index-{short}.js"
    (out_dir / out_name).write_text(new, encoding="utf-8")

    if args.html:
        html_path = Path(args.html)
        html = html_path.read_text(encoding="utf-8")
        old_ref = re.findall(r"index-[a-f0-9]{10}\.js", html)
        if not old_ref:
            raise SystemExit("index.html 未找到主 JS 引用")
        if len(set(old_ref)) != 1:
            raise SystemExit(f"index.html 主 JS 引用不唯一: {set(old_ref)}")
        if old_ref[0] != out_name:
            html_path.write_text(html.replace(old_ref[0], out_name), encoding="utf-8")

    print(f"patched: {src_path} -> {out_dir / out_name}")
    print(f"sha256 : {digest}")
    print(f"bytes  : {len(new.encode('utf-8'))}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
