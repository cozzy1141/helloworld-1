#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v37 edit 工具升级（多段批量 / replace_all / 容错匹配 / 失败诊断）

问题（真实产物静态证据 + 真实端点回测 tests/live_edit_e2e.py 基线）：
  1) 参数只有 path/old_text/new_text，执行体是「唯一精确子串」一次替换：
     `T.content.indexOf(_)`，找不到就返回「未找到 old_text，请先用 read 确认内容」。
  2) read 输出每行都带 `  12 | ` 行号前缀，模型照抄一行作为 old_text 必然失败；
     错误信息既不给最接近的片段也不提示行号前缀，模型只能整轮重读再猜（实测多轮）。
  3) 文件出现两处相同代码时直接拒绝（「出现多次，请提供更长上下文」），
     没有 replace_all，也无法只改第 N 处。
  4) 同一文件多处改动只能一次一处。真实端点实测（deepseek-flash，3 处常量修改）：
     5 轮上游请求 / 18.2s，且模型先尝试 shell + fs.writeFileSync 整文件重写（绕过工具层）。
     上游 Cline / Aider / Claude Code 都支持一次调用多段替换。
  5) 缩进/CRLF/行尾空格不一致时不匹配：Windows 上传的 CRLF 文件、复制时被重排缩进的代码
     都会稳定失败（确定性回测 T8/T9 证明）。

上游对标（2026-11）：
  - Cline `replace_in_file`：一次调用多个 SEARCH/REPLACE 块，逐块失败可诊断。
  - Aider editblock：`difflib` 模糊匹配 + 缩进归一化 + 失败后带上下文重试。
  - Claude Code Edit：`replace_all` + 「String to replace not found」附最接近片段提示。
  - OpenAI Codex CLI apply_patch：一次补丁多 hunk，原子应用。

修复（只改 edit 工具 + 新增 helper，默认路径逐字节不变）：
  A. 新增 edits: [{old_text,new_text,replace_all?}]，一次调用多段修改；
     全部成功才写盘（原子），任一段失败则整份不写并指明第几段。
  B. 新增 replace_all：全部替换；不给时仍要求唯一。
  C. 匹配阶梯：精确 → 去 read 行号前缀 → 行级空白/缩进/行尾归一化；
     归一化匹配仍要求唯一，多义时报行号而不是乱改。
  D. 容错命中时按文件实际缩进重排 new_text；CRLF 文件整体按原行尾写回。
  E. 失败诊断：给出最接近的片段（带行号）+ 行号前缀/缩进/CRLF 提示。
  F. 结果附 count/modes/行数增减；单段一次替换的文本与旧实现完全一致（零回归）。

用法：
  python3 scripts/patch_edit_v37.py \
      --src tests/fixtures/legacy-index/index-62d421990d.js \
      --out public/assets/ --html public/index.html
"""
import argparse
import hashlib
import re
import sys
from pathlib import Path

MARK = "__piEditV37"

EDIT_OLD = '''    {
      name: "edit",
      label: "编辑文件",
      description:
        "把文件中一段唯一出现的旧文本替换成新文本（局部修改，避免整体覆盖）。修改共享文件会在本会话生成副本。",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          old_text: { type: "string" },
          new_text: { type: "string" },
        },
        required: ["path", "old_text", "new_text"],
      },
      async execute(y, f) {
        const k = e(String(f.path || "")),
          T = await s(k);
        if (!T) return X(`文件不存在：${k}`);
        const _ = String(f.old_text ?? ""),
          P = String(f.new_text ?? "");
        if (!_) return X("old_text 不能为空");
        const R = T.content.indexOf(_);
        if (R < 0) return X("未找到 old_text，请先用 read 确认内容");
        if (T.content.indexOf(_, R + 1) >= 0)
          return X("old_text 出现多次，请提供更长的上下文保证唯一");
        const D = T.content.slice(0, R) + P + T.content.slice(R + _.length);
        return (
          await ne(n(), { ...T, content: D, updated: Date.now() }),
          t().onFileChange(k),
          de(`已编辑 ${k}`, {
            path: k,
            action: "edit",
            oldText: _.slice(0, 2e3),
            newText: P.slice(0, 2e3),
          })
        );
      },
    },
'''

EDIT_NEW = '''    {
      name: "edit",
      label: "编辑文件",
      description:
        "局部修改文件：把一段旧文本替换成新文本。\\n" +
        "· 默认要求 old_text 在文件中唯一；要重命名多处用 replace_all=true。\\n" +
        "· 一次改多处用 edits:[{old_text,new_text,replace_all?}]，全部成功才写盘（原子）。\\n" +
        "· 容错：old_text 带 read 输出左侧的行号前缀、缩进/行尾空格与文件不一致、CRLF 文件，\\n" +
        "  都会按文件真实内容匹配（归一化后仍需唯一）。\\n" +
        "· old_text 不要写行号前缀；不要用 shell/fs.writeFileSync 重写整份文件来改几行。",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          old_text: { type: "string", description: "要替换的原文（单段修改时用）" },
          new_text: { type: "string", description: "替换后的新文（单段修改时用）" },
          replace_all: {
            type: "boolean",
            description: "默认 false：old_text 必须唯一；true 时替换全部出现",
          },
          edits: {
            type: "array",
            description: "一次多段修改（最多 20 段，原子应用：任一段失败则整份不写）",
            items: {
              type: "object",
              properties: {
                old_text: { type: "string" },
                new_text: { type: "string" },
                replace_all: { type: "boolean" },
              },
              required: ["old_text", "new_text"],
            },
          },
        },
        required: ["path"],
      },
      async execute(y, f) {
        const k = e(String(f.path || "")),
          T = await s(k);
        if (!T) return X(`文件不存在：${k}`);
        const arr = Array.isArray(f.edits) && f.edits.length ? f.edits : null;
        if (arr && arr.length > __piEditV37.maxEdits)
          return X(`一次最多 ${__piEditV37.maxEdits} 段修改，请分批调用`);
        const list = (arr || [
          { old_text: f.old_text, new_text: f.new_text, replace_all: f.replace_all },
        ]).map((x, i) => ({
          i: i,
          oldText: String((x && x.old_text) ?? ""),
          newText: String((x && x.new_text) ?? ""),
          all: !!(x && x.replace_all),
        }));
        for (const it of list)
          if (!it.oldText) return X(`第 ${it.i + 1} 段修改失败：old_text 不能为空`);
        const eol = __piEditEolV37(T.content);
        const src = __piEditLfV37(T.content);
        let work = src;
        const applied = [];
        let total = 0;
        for (const it of list) {
          const r = __piEditApplyV37(work, it.oldText, it.newText, it.all);
          if (r.error)
            return X(`第 ${it.i + 1} 段修改失败：${r.error}${r.hint ? "\\n" + r.hint : ""}`);
          work = r.text;
          total += r.count;
          applied.push({ index: it.i + 1, mode: r.mode, count: r.count });
        }
        if (work === src)
          return de(`未修改 ${k}（old_text 与 new_text 相同）`, {
            path: k,
            action: "edit",
            changed: !1,
            count: 0,
            modes: applied.map((a) => a.mode),
          });
        const before = src === "" ? 0 : src.split("\\n").length;
        const after = work === "" ? 0 : work.split("\\n").length;
        const D = __piEditWithEolV37(work, eol);
        await ne(n(), { ...T, content: D, updated: Date.now() });
        t().onFileChange(k);
        const single = !arr && total === 1;
        const text = single
          ? `已编辑 ${k}`
          : `已编辑 ${k}（${total} 处，+${Math.max(0, after - before)}/-${Math.max(0, before - after)} 行）`;
        return de(text, {
          path: k,
          action: "edit",
          oldText: list[0].oldText.slice(0, 2e3),
          newText: list[0].newText.slice(0, 2e3),
          changed: !0,
          count: total,
          modes: applied.map((a) => a.mode),
          edits: applied,
        });
      },
    },
'''

HELPERS = '''// ── v37: edit 工具升级（多段批量 / replace_all / 容错匹配 / 失败诊断）──
// 对标 Cline replace_in_file 的多 SEARCH/REPLACE 块、Aider editblock 的缩进归一化模糊匹配、
// Claude Code Edit 的 replace_all + 最近似片段提示。旧实现只支持「一次性精确唯一替换」。
const __piEditV37 = { maxEdits: 20, hintLines: 8, hintMax: 700 };
function __piEditEolV37(s) {
  return String(s == null ? "" : s).indexOf("\\r\\n") >= 0 ? "\\r\\n" : "\\n";
}
function __piEditLfV37(s) {
  return String(s == null ? "" : s).replace(/\\r\\n/g, "\\n");
}
function __piEditWithEolV37(s, eol) {
  const lf = __piEditLfV37(s);
  return eol === "\\r\\n" ? lf.replace(/\\n/g, "\\r\\n") : lf;
}
function __piEditStripLnV37(s) {
  const lines = String(s == null ? "" : s).split("\\n");
  let hit = 0;
  const out = lines.map((l) => {
    const m = /^[ \\t]{0,10}(\\d{1,7}) \\| ?([\\s\\S]*)$/.exec(l);
    if (m) {
      hit++;
      return m[2];
    }
    return l;
  });
  return { text: out.join("\\n"), hit: hit };
}
function __piEditIndentV37(l) {
  const m = /^[ \\t]*/.exec(l);
  return m ? m[0] : "";
}
function __piEditShiftIndentV37(l, delta, unit) {
  if (!l.trim() || !delta) return l;
  const ind = __piEditIndentV37(l);
  const n = Math.max(0, ind.length + delta);
  return unit.repeat(n) + l.slice(ind.length);
}
function __piEditLineNosV37(work, posList) {
  return posList.slice(0, 8).map((p) => work.slice(0, p).split("\\n").length);
}
function __piEditExactV37(work, oldText, newText, replaceAll, mode) {
  const pos = [];
  let i = work.indexOf(oldText);
  while (i >= 0 && pos.length <= 500) {
    pos.push(i);
    i = work.indexOf(oldText, i + oldText.length);
  }
  if (!pos.length) return { error: "未找到 old_text" };
  const totalHits = replaceAll ? work.split(oldText).length - 1 : pos.length;
  if (pos.length > 1 && !replaceAll)
    return {
      error:
        `old_text 在文件中出现 ${pos.length} 处（行 ${__piEditLineNosV37(work, pos).join(", ")}）。` +
        `请提供更长的上下文保证唯一，或用 replace_all=true 全部替换`,
    };
  if (!replaceAll)
    return { text: work.slice(0, pos[0]) + newText + work.slice(pos[0] + oldText.length), count: 1, mode: mode };
  return {
    text: work.split(oldText).join(newText),
    count: totalHits,
    mode: mode === "exact" ? "exact-all" : mode + "-all",
  };
}
function __piEditHintsV37(work, oldText) {
  const fileLines = work.split("\\n");
  const keys = __piEditLfV37(oldText)
    .split("\\n")
    .map((l) => l.trim())
    .filter((l) => l);
  if (!keys.length) return "";
  const n = Math.max(1, Math.min(keys.length, 6));
  const scored = [];
  for (let i = 0; i + n <= fileLines.length; i++) {
    let s = 0;
    for (let j = 0; j < n; j++) if (fileLines[i + j].trim() === keys[j]) s++;
    if (s > 0) scored.push({ i: i, s: s });
  }
  scored.sort((a, b) => b.s - a.s || a.i - b.i);
  const parts = scored.slice(0, 2).map((t) => {
    const a = Math.max(0, t.i - 1),
      b = Math.min(fileLines.length, t.i + n + 1);
    const snip = fileLines
      .slice(a, b)
      .map((l, x) => `${String(a + x + 1).padStart(4)} | ${l}`)
      .join("\\n");
    return `最接近的片段（${a + 1}-${b} 行，相似 ${t.s}/${n} 行）：\\n${snip.slice(0, __piEditV37.hintMax)}`;
  });
  if (parts.length) return parts.join("\\n");
  // 兜底：整行都不完全相等时，用「公共前缀 + 词元交集」给出最接近的行
  const want = keys[0];
  const words = (x) => x.split(/[^A-Za-z0-9_\u4e00-\u9fa5]+/).filter((w) => w.length > 1);
  const bw = words(want);
  const near = [];
  for (let i = 0; i < fileLines.length; i++) {
    const l = fileLines[i].trim();
    if (!l) continue;
    let p = 0;
    const n2 = Math.min(l.length, want.length);
    while (p < n2 && l.charAt(p) === want.charAt(p)) p++;
    const sim = p / Math.max(1, Math.max(l.length, want.length));
    const aw = words(l);
    let inter = 0;
    for (const w of aw) if (bw.indexOf(w) >= 0) inter++;
    const tok = bw.length ? inter / bw.length : 0;
    const score = Math.max(sim, tok * 0.9);
    if (score >= 0.4) near.push({ i: i, score: score });
  }
  near.sort((a, b) => b.score - a.score || a.i - b.i);
  return near
    .slice(0, 2)
    .map(
      (t) =>
        `最接近的行（第 ${t.i + 1} 行，相似度 ${(t.score * 100).toFixed(0)}%）：\\n` +
        `${String(t.i + 1).padStart(4)} | ${fileLines[t.i].slice(0, 300)}`,
    )
    .join("\\n");
}
function __piEditFuzzyV37(work, oldText, newText, replaceAll) {
  const keys = oldText.split("\\n").map((l) => l.trim());
  if (!keys.some((k) => k)) return { error: "未找到 old_text" };
  const fileLines = work.split("\\n");
  const hits = [];
  for (let i = 0; i + keys.length <= fileLines.length; i++) {
    let ok = !0;
    for (let j = 0; j < keys.length; j++)
      if (fileLines[i + j].trim() !== keys[j]) {
        ok = !1;
        break;
      }
    if (ok) {
      hits.push(i);
      if (hits.length > 1 && !replaceAll) break;
    }
  }
  if (!hits.length) return { error: "未找到 old_text", hint: __piEditHintsV37(work, oldText) };
  if (hits.length > 1 && !replaceAll)
    return {
      error:
        `old_text 按缩进/空白归一化后仍有 ${hits.length} 处匹配（行 ` +
        `${hits.slice(0, 8).map((h) => h + 1).join(", ")}）。请提供更长上下文，或用 replace_all=true`,
    };
  const newLines = newText.split("\\n");
  const out = fileLines.slice();
  for (let h = hits.length - 1; h >= 0; h--) {
    const at = hits[h];
    const fileInd = __piEditIndentV37(fileLines[at]);
    const inInd = __piEditIndentV37(keys[0]);
    const delta = fileInd.length - inInd.length;
    const unit = fileInd.charAt(0) === "\\t" ? "\\t" : " ";
    const block = newLines.map((l) => __piEditShiftIndentV37(l, delta, unit));
    out.splice(at, keys.length, ...block);
  }
  return { text: out.join("\\n"), count: hits.length, mode: replaceAll ? "fuzzy-all" : "fuzzy" };
}
function __piEditApplyV37(work, oldTextIn, newTextIn, replaceAll) {
  const oldText = __piEditLfV37(oldTextIn),
    newText = __piEditLfV37(newTextIn);
  let r = __piEditExactV37(work, oldText, newText, replaceAll, "exact");
  if (!r.error) return r;
  const first = r;
  const st = __piEditStripLnV37(oldText);
  if (st.hit > 0 && st.text !== oldText) {
    // new_text 常来自同一段 read 输出，同样带行号前缀；否则会把 `  1 | ` 写进文件
    const stNew = __piEditStripLnV37(newText);
    const nt = stNew.hit > 0 ? stNew.text : newText;
    r = __piEditExactV37(work, st.text, nt, replaceAll, "line-number");
    if (!r.error) return r;
  }
  r = __piEditFuzzyV37(work, oldText, newText, replaceAll);
  if (!r.error) return r;
  const hint =
    r.hint ||
    first.hint ||
    __piEditHintsV37(work, oldText) ||
    "";
  const tip = "提示：read 输出的「行号 | 」是显示用的，old_text 不要带行号；也请核对缩进与行尾（CRLF/LF）。";
  return { error: first.error === "未找到 old_text" ? r.error : first.error, hint: hint ? hint + "\\n" + tip : tip };
}


'''


def apply(src: str) -> str:
    if MARK in src:
        return src
    if src.count(EDIT_OLD) != 1:
        raise SystemExit(f"锚点 EDIT_OLD 命中 {src.count(EDIT_OLD)} 次（应为 1），拒绝打补丁")
    if src.count("function ig(t) {") != 1:
        raise SystemExit(f"锚点 function ig(t) 命中 {src.count('function ig(t) {')} 次，拒绝打补丁")
    src = src.replace(EDIT_OLD, EDIT_NEW, 1)
    src = src.replace("function ig(t) {", HELPERS + "function ig(t) {", 1)
    for name in (
        "const __piEditV37 = {",
        "function __piEditApplyV37(",
        "function __piEditFuzzyV37(",
        "function __piEditHintsV37(",
    ):
        if src.count(name) != 1:
            raise SystemExit(f"helper 未注入或重复: {name}")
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
