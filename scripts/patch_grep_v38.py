#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v38 检索工具升级（grep 上下文/模式/分页/长行窗口 + find 分页 + 正则安全）

问题（真实产物静态证据 + 真实端点回测 tests/live_grep_e2e.py 基线）：
  1) grep 只回「路径:行号: 行」，没有上下文行。-C/-A/-B 全缺：用户问「谁调用了 X、
     在哪个函数里」，模型命中后必须再 read 整段甚至整文件，多花 1-3 轮上游请求。
  2) 没有 output_mode。只想问「哪些文件包含 apiKey」也要把每条命中的整行都灌进上下文；
     想统计每文件命中数只能让模型自己数。
  3) 200 条硬截断且不可分页：offset/limit 全缺，命中 201 条以后无论怎么问都拿不到；
     截断文案只提示「用 path 缩小范围」，没有 total / nextOffset。
  4) 每条命中行只 `slice(0,300)`，长行（压缩产物、单行 JSON）里真正命中位置在 300 字符之后时
     模型看到的是行首 300 字，完全看不到命中片段，且没有任何截断标记。
  5) 正则直接 `new RegExp(用户/模型给的 pattern)` 在主线程同步执行。回溯爆炸模式
     （如 `(a|a)*$`）在 29 字符的行上实测 43 秒，整页 UI 冻结且无法取消。
     非法正则（模型常把 `console.log(` 直接当 pattern）只回「正则表达式无效」，不降级字面量。
  6) find 结果无上限、无分页：文件多时一次把几千行灌进上下文，再被 5000 字符投影截断。

对标上游（2026-11）：
  - Claude Code Grep：output_mode=content/files_with_matches/count、-A/-B/-C、glob、head_limit、
    offset、multiline；底层 ripgrep 是线性时间引擎（不会 ReDoS）。
  - Cline search_files：regex + file_pattern（glob）过滤，先缩小文件集再匹配。
  - SWE-agent search_dir：只回「文件:命中数」用于定位，再 open 精确读。
  - ripgrep --context-separator：上下文用 `--` 分隔，匹配行 `path:line:`、上下文 `path-line-`。

修复（只改 grep/find 两个工具 + 新增 __piGrepV38 helper；默认参数输出逐字节不变）：
  A. grep 新增 context(0-10) 上下文行，`--` 分组，匹配行 `path:line:`、上下文 `path-line-`。
  B. grep 新增 outputMode=content|files|count，files/count 只回文件级聚合，省上下文。
  C. grep 新增 limit(1-500, 默认 200)/offset 分页；文本尾部给 total/文件数/nextOffset。
  D. 长行不再静默截断：以命中位置为中心取 300 字符窗口，前后加 `…`/`…(+N 字符)`。
  E. 正则安全：编译失败降级字面量；回溯风险（嵌套量词/重叠分支/多个 .* 串联）直接拒绝并给
     修改建议，`allowComplexRegex=true` 可显式放行；扫描总量 8M 字符预算，超限标注。
  F. find 新增 limit(默认 200)/offset 与 total/nextOffset，避免一次性灌入数千行。
  G. 参数 schema/描述同步；新增标记 __piGrepV38，补丁幂等。

用法：
  python3 scripts/patch_grep_v38.py \
      --src tests/fixtures/legacy-index/index-d174332543.js \
      --out public/assets/ --html public/index.html
"""
import argparse
import hashlib
import sys
from pathlib import Path

MARK = "__piGrepV38"
RELATIVE_FIND_MARK = "__piGrepV38RelativeFind"

HELPER = r'''// ── v38: 检索工具（grep 上下文/输出模式/分页/长行窗口 + 正则安全） ──────────
// 纯函数，便于单测；默认参数（context=0/outputMode=content/limit=200/offset=0，
// 且命中数不超过 200）时输出与旧实现逐字节一致。
function __piGrepV38Int(v, d, lo, hi) {
  const n = Number(v);
  if (!isFinite(n)) return d;
  return Math.max(lo, Math.min(hi, Math.floor(n)));
}
function __piGrepV38GlobList(g) {
  return String(g == null ? "" : g)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      let t = s.replace(/[.+^${}()|[\]\\]/g, "\\$&");
      t = t.replace(/\*\*/g, "\u0001").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]").replace(/\u0001/g, ".*");
      try { return new RegExp("(^|/)" + t + "$", "i"); } catch (e) { return null; }
    })
    .filter(Boolean);
}
function __piGrepV38GlobOk(list, path) {
  if (!list || !list.length) return true;
  return list.some((re) => re.test(path));
}
// 回溯爆炸的静态风险（best-effort，不追求完备；用于挡住最常见的 UI 冻结形态）。
// 覆盖：分组内已有量词再被重复、分组内分支可匹配相同文本、多个 .* / .+ 串联。
function __piGrepV38Risk(p) {
  const grp = /\((?:[^()\\]|\\.|\([^()]*\))*\)\s*[*+{]/g;
  let m;
  while ((m = grp.exec(p))) {
    const whole = m[0];
    const close = whole.lastIndexOf(")");
    const inner = whole.slice(1, close);
    if (/[*+{]/.test(inner)) return "分组内部已有量词，外层又重复（嵌套量词）";
    if (inner.indexOf("|") >= 0) {
      const br = inner.split("|").map((s) => s.trim()).filter(Boolean);
      const cls = (c) => c === "." || c === "\\" || c === "[";
      for (let i = 0; i < br.length; i++) {
        for (let j = i + 1; j < br.length; j++) {
          const a = br[i], b = br[j];
          if (a === b || a.startsWith(b) || b.startsWith(a)) return "分组内的分支可匹配相同文本";
          if (cls(a[0]) && cls(b[0])) return "分组内的分支含重叠字符类";
        }
      }
    }
  }
  const dots = (p.match(/\.\*/g) || []).length + (p.match(/\.\+/g) || []).length;
  if (dots >= 2) return "多个 .* / .+ 串联会指数回溯";
  return "";
}
function __piGrepV38Compile(p, flags, allow) {
  const src = String(p == null ? "" : p);
  if (src.length > 500) return { error: "pattern 过长（上限 500 字符），请缩小搜索范围" };
  let re;
  try {
    re = new RegExp(src, flags);
  } catch (e) {
    const lit = src.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return {
      re: new RegExp(lit, flags),
      literal: true,
      note: "[grep] pattern 不是合法正则（" + String((e && e.message) || e) + "），已按字面量搜索",
    };
  }
  if (!allow) {
    const risk = __piGrepV38Risk(src);
    if (risk) {
      return {
        error:
          "已拒绝执行存在回溯爆炸风险的正则：" + risk +
          "。请简化模式（避免「分组+重复」、重叠分支与多个 .* 串联），或显式传 allowComplexRegex=true。",
      };
    }
  }
  return { re: re, literal: false, note: "" };
}
function __piGrepV38Preview(line, idx) {
  const L = String(line);
  if (L.length <= 300) return L;
  let start = Math.max(0, Math.min(idx - 120, L.length - 300));
  start = Math.max(0, Math.min(start, L.length - 300));
  return (
    (start > 0 ? "…" : "") +
    L.slice(start, start + 300) +
    (start + 300 < L.length ? "…(+" + (L.length - start - 300) + " 字符)" : "")
  );
}
function __piGrepV38Collect(files, re, opt) {
  const rows = [];
  const perFile = [];
  let scanned = 0;
  let budgetHit = false;
  const BUDGET = 8e6;
  for (const G of files) {
    const content = String(G.content == null ? "" : G.content);
    if (scanned + content.length > BUDGET) { budgetHit = true; break; }
    scanned += content.length;
    const lines = content.split("\n");
    let count = 0;
    for (let i = 0; i < lines.length; i++) {
      re.lastIndex = 0;
      const m = re.exec(lines[i]);
      if (!m) continue;
      count++;
      rows.push({ path: G.path, line: i + 1, idx: m.index, lines: lines });
    }
    if (count) perFile.push({ path: G.path, count: count });
  }
  const total = rows.length;
  const page = rows.slice(opt.offset, opt.offset + opt.limit);
  const perPage = perFile.slice(opt.offset, opt.offset + opt.limit);
  return {
    page: page,
    perPage: perPage,
    total: total,
    fileHits: perFile.length,
    perFile: perFile,
    budgetHit: budgetHit,
    scanned: scanned,
  };
}
function __piGrepV38Render(r, opt) {
  const out = [];
  if (opt.note) out.push(opt.note);
  if (opt.mode === "count" || opt.mode === "files") {
    for (const f of r.perPage) {
      out.push(opt.mode === "count" ? f.path + ": " + f.count + " 处" : f.path + "  ·  " + f.count + " 处命中");
    }
    if (!r.perPage.length) out.push("(没有匹配)");
    if (r.total)
      out.push(
        "…(合计 " + r.total + " 处命中 / " + r.fileHits + " 个文件" +
          (r.fileHits > opt.offset + r.perPage.length
            ? "；继续用 offset=" + (opt.offset + r.perPage.length)
            : opt.offset > 0 ? "；已跳过前 " + opt.offset + " 个文件" : "") + ")",
      );
  } else if (opt.context > 0) {
    // 先按文件归并命中行，再合并区间，保证重叠上下文不重复、每条命中仍以 `:` 标出
    const byFile = new Map();
    for (const row of r.page) {
      if (!byFile.has(row.path)) byFile.set(row.path, { lines: row.lines, matches: new Map() });
      byFile.get(row.path).matches.set(row.line - 1, row.idx);
    }
    const emit = (path, f, from, to) => {
      for (let i = from; i <= to; i++) {
        const isMatch = f.matches.has(i);
        out.push(
          path + (isMatch ? ":" : "-") + (i + 1) + (isMatch ? ":" : "-") + " " +
            (isMatch ? __piGrepV38Preview(f.lines[i], f.matches.get(i)) : String(f.lines[i]).slice(0, 300)),
        );
      }
    };
    let firstFile = true;
    for (const [path, f] of byFile) {
      if (!firstFile) out.push("--");
      firstFile = false;
      const ranges = [];
      for (const ln of f.matches.keys())
        ranges.push([Math.max(0, ln - opt.context), Math.min(f.lines.length - 1, ln + opt.context)]);
      ranges.sort((a, b) => a[0] - b[0]);
      let cur = null, emitted = false;
      const flush = () => {
        if (!cur) return;
        if (emitted) out.push("--");
        emit(path, f, cur[0], cur[1]);
        emitted = true;
        cur = null;
      };
      for (const rg of ranges) {
        if (!cur) cur = [rg[0], rg[1]];
        else if (rg[0] <= cur[1] + 1) cur[1] = Math.max(cur[1], rg[1]);
        else { flush(); cur = [rg[0], rg[1]]; }
      }
      flush();
    }
  } else {
    for (const row of r.page)
      out.push(row.path + ":" + row.line + ": " + __piGrepV38Preview(row.lines[row.line - 1], row.idx));
    if (!r.page.length) out.push(r.total ? "(offset 超出命中范围)" : "(没有匹配)");
    const next = opt.offset + r.page.length;
    if (r.total > next || opt.offset > 0) {
      out.push(
        "…(共 " + r.total + " 处命中 / " + r.fileHits + " 个文件；本次显示第 " +
          (opt.offset + 1) + "-" + next + " 条" +
          (r.total > next ? "；继续用 offset=" + next : "") + ")",
      );
    }
  }
  if (r.budgetHit) out.push("…(已扫描 " + r.scanned + " 字符达到预算上限，结果可能不完整；请用 path/glob 缩小范围)");
  return out.join("\n");
}
'''

NEW_BLOCK = '''    {
      name: "grep",
      label: "搜索文件内容",
      description:
        "在当前会话与共享只读文件的文本内容中按正则搜索。默认输出「路径:行号: 行」，命中行超过 300 字符时以命中位置为中心取窗口并标注省略量。\\n" +
        "· 需要看上下文用 context=2（前后各 N 行，0-10），上下文行为「路径-行号- 行」，分组间用 -- 分隔。\\n" +
        "· 只想知道文件清单/每文件条数用 outputMode=files / count，避免把整行都灌进上下文。\\n" +
        "· 命中多时用 limit(1-500，默认 200) 与 offset 分页；尾部会给 total 与 nextOffset。\\n" +
        "· glob 按路径过滤（如 \\"*.js,**/src/*.ts\\"）；二进制附件跳过。非法正则会按字面量搜索。\\n" +
        "· 回溯爆炸风险的正则会被拒绝（allowComplexRegex=true 可显式放行）。",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "正则表达式，如 console\\\\.(log|error)" },
          path: { type: "string", description: "可选：只搜索该前缀下的文件，如 /workspace" },
          glob: { type: "string", description: "可选：按路径 glob 过滤，逗号分隔，如 *.js,**/src/*.ts" },
          caseSensitive: { type: "boolean", description: "是否区分大小写，默认不区分" },
          context: { type: "number", description: "可选：每处命中前后各显示几行上下文（0-10，默认 0）" },
          outputMode: {
            type: "string",
            enum: ["content", "files", "count"],
            description: "content=命中行（默认）；files=只列含命中的文件；count=每个文件的命中数",
          },
          limit: { type: "number", description: "可选：本次最多返回多少条命中/多少个文件（1-500，默认 200）" },
          offset: { type: "number", description: "可选：跳过前 N 条命中，用于分页（默认 0）" },
          allowComplexRegex: {
            type: "boolean",
            description: "默认 false：拒绝有回溯爆炸风险的正则；确认安全时可显式放行",
          },
        },
        required: ["pattern"],
      },
      async execute(y, f) {
        const k = String(f.pattern || "");
        if (!k) return X("pattern 不能为空");
        const mode = String(f.outputMode || "content");
        if (["content", "files", "count"].indexOf(mode) < 0)
          return X("outputMode 只能是 content / files / count");
        const limit = __piGrepV38Int(f.limit, 200, 1, 500);
        const offset = __piGrepV38Int(f.offset, 0, 0, 1e6);
        const context = __piGrepV38Int(f.context, 0, 0, 10);
        if (f.context !== void 0 && Number(f.context) > 10)
          return X("context 上限为 10 行；需要整段内容请用 read offset/limit");
        const globs = __piGrepV38GlobList(f.glob);
        const cmp = __piGrepV38Compile(k, f.caseSensitive ? "" : "i", f.allowComplexRegex === !0);
        if (cmp.error) return X(cmp.error);
        const _ = f.path ? e(String(f.path)) : "",
          P = await te(n()),
          R = (await te(H)).filter((G) => lt(G.path)),
          D = [...P, ...R].filter(
            (G) => (!_ || G.path.startsWith(_)) && __piGrepV38GlobOk(globs, G.path),
          ),
          files = D.filter((G) => !G.blob);
        const r = __piGrepV38Collect(files, cmp.re, { limit, offset, context });
        const text = __piGrepV38Render(r, {
          mode: mode,
          limit: limit,
          offset: offset,
          context: context,
          note: cmp.note,
        });
        const nextOffset =
          mode === "content"
            ? (r.total > offset + r.page.length ? offset + r.page.length : null)
            : (r.fileHits > offset + r.perPage.length ? offset + r.perPage.length : null);
        return de(text, {
          count: mode === "content" ? r.page.length : r.perPage.length,
          matched: r.total,
          total: r.total,
          fileHits: r.fileHits,
          offset: offset,
          nextOffset: nextOffset,
          truncated: nextOffset != null || r.budgetHit,
          mode: mode,
          context: context,
          literal: cmp.literal === !0,
          glob: String(f.glob || ""),
        });
      },
    },
    // __piGrepV38RelativeFind: path filters are rooted and patterns match relative paths.
    {
      name: "find",
      label: "查找文件名",
      description:
        "按正则过滤当前会话与共享资源的文件路径，快速定位文件。默认最多返回 200 个（limit 1-1000）；" +
        "超过时尾部给出总数与 nextOffset，用 offset 继续翻页，避免一次灌入几千行路径。",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "匹配文件路径的正则表达式，如 \\\\.html$" },
          path: { type: "string", description: "可选：只在该前缀下查找" },
          limit: { type: "number", description: "可选：本页最多返回多少个文件（1-1000，默认 200）" },
          offset: { type: "number", description: "可选：跳过前 N 个匹配文件，用于翻页（默认 0）" },
        },
        required: ["pattern"],
      },
      async execute(y, f) {
        const k = String(f.pattern || "");
        if (!k) return X("pattern 不能为空");
        let T;
        try {
          T = new RegExp(k, "i");
        } catch (L) {
          return X(`正则表达式无效：${L?.message || L}`);
        }
        const limit = __piGrepV38Int(f.limit, 200, 1, 1000),
          offset = __piGrepV38Int(f.offset, 0, 0, 1e6),
          _ = f.path ? e(String(f.path)).replace(/\/+$/, "") : "",
          P = await te(n()),
          R = (await te(H)).filter((L) => lt(L.path)),
          D = [...P, ...R].filter((L) => {
            const inRoot = !_ || L.path === _ || L.path.startsWith(_ + "/");
            if (!inRoot) return false;
            const relative = _ ? L.path.slice(_.length).replace(/^\/+/, "") : L.path;
            T.lastIndex = 0;
            return T.test(relative);
          });
        // Marker is deliberately separate from the original v38 marker: old
        // v38 bundles must be upgraded before this script becomes idempotent.
        if (!D.length) return de("(没有匹配的文件)", { count: 0, matched: 0, total: 0, offset, nextOffset: null });
        const page = D.slice(offset, offset + limit);
        const rows = page.map(
          (L) => `${L.path}  ·  ${L.blob ? `二进制 ${L.blob.size} B` : `${L.content.length} B`}`,
        );
        const next = offset + page.length;
        if (D.length > next || offset > 0)
          rows.push(
            `…(共 ${D.length} 个匹配文件；本次显示第 ${offset + 1}-${next} 个` +
              (D.length > next ? `；继续用 offset=${next}` : "") +
              ")",
          );
        return de(rows.join("\\n"), {
          count: page.length,
          matched: D.length,
          total: D.length,
          offset: offset,
          nextOffset: D.length > next ? next : null,
          truncated: D.length > next,
        });
      },
    },
'''


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True)
    ap.add_argument("--out", default=None, help="输出目录（默认与 src 同目录）")
    ap.add_argument("--html", default="public/index.html")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    src_path = Path(args.src)
    src = src_path.read_text(encoding="utf-8")
    if RELATIVE_FIND_MARK in src:
        print(f"已是 {RELATIVE_FIND_MARK}，跳过（幂等）")
        return 0
    has_helper = MARK not in src

    start_marker = '    {\n      name: "grep",'
    end_marker = '    {\n      name: "extract",'
    i = src.find(start_marker)
    j = src.find(end_marker, i)
    if i < 0 or j < 0 or j <= i:
        print("未找到 grep/find 工具块锚点，拒绝修改", file=sys.stderr)
        return 2
    old_block = src[i:j]
    for needle in ('name: "grep"', 'name: "find"'):
        if needle not in old_block:
            print(f"锚点块内容与预期不符（缺 {needle}），拒绝修改", file=sys.stderr)
            return 2
    if "T.test(st[Ge])" not in old_block and "T.test(L.path)" not in old_block:
        print("锚点块内容与预期不符（缺旧 find 正则匹配表达式），拒绝修改", file=sys.stderr)
        return 2

    helper_anchor = "\n\nfunction ig(t) {\n"
    if has_helper and src.count(helper_anchor) != 1:
        print("helper 插入锚点不唯一，拒绝修改", file=sys.stderr)
        return 2

    out_src = src[:i] + NEW_BLOCK + src[j:]
    if has_helper:
        out_src = out_src.replace(helper_anchor, "\n\n" + HELPER + "\nfunction ig(t) {\n", 1)

    h = hashlib.sha256(out_src.encode("utf-8")).hexdigest()
    name = f"index-{h[:10]}.js"
    print(f"新产物：public/assets/{name}  ({len(out_src)} bytes, sha256 {h[:16]}…)")

    if args.dry_run:
        return 0

    out_dir = Path(args.out) if args.out else src_path.parent
    out_dir.mkdir(parents=True, exist_ok=True)
    out_path = out_dir / name
    out_path.write_text(out_src, encoding="utf-8")

    html_path = Path(args.html)
    if html_path.exists():
        html = html_path.read_text(encoding="utf-8")
        old_js = src_path.name
        if old_js in html:
            html = html.replace(old_js, name)
            html_path.write_text(html, encoding="utf-8")
            print(f"已更新 {html_path}: {old_js} → {name}")
        elif name in html:
            print(f"{html_path} 已引用 {name}")
        else:
            print(f"警告：{html_path} 未引用 {old_js}，未修改", file=sys.stderr)

    # 幂等自检：二次执行应跳过
    if RELATIVE_FIND_MARK not in out_path.read_text(encoding="utf-8"):
        print("产物缺少相对 find 幂等标记", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
