#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v43 压缩保真度补丁（压缩输入投影 + 确定性事实台帐）

问题（真实端点复现，见 tests/live_compaction_v43.py）：
  `__piCompactSource()` 是「单向前缀投影」——
    1) 单条消息硬截断到 1400 字符：长工具输出（回测日志 / 堆栈 / 文件内容）的
       尾部被砍掉，而失败断言 `FAILED …::test_x - assert 31 == 30` 恰好都在尾部；
    2) 总预算（32% 窗口）用完后 `break`，把后面的消息整条丢弃（只留一句
       「更早的 N 条消息因长度限制未纳入摘要」）——被丢的正好是最近的进展。
  叠加 `jg()` 只有一句「保留：目标/决策/文件/未完成/下一步，不超过 500 字」，
  压缩后的摘要里既没有失败用例名、也没有断言值、也没有复跑命令与端口。
  实测（deepseek-flash + 20k token 会话）：5 条关键事实只有 1 条活下来，
  长工具输出尾部的证据 0 条。

修法（三步，都不改变「什么时候压缩」的判定）：
  1) 投影改为「头部锚点（用户目标/约束）+ 最近尾部（当前进展）+ 显式省略标记」，
     单条超长时保留 head+tail 并标注省略了多少字符；
  2) 一旦发生裁剪，额外生成【确定性事实台帐】：路径 / 命令 / 常量 / 失败行 /
     约束句 / 端口数字，由脚本逐字抽取、不经模型改写，直接并进最终摘要
     （模型漏写也丢不掉，模型摘要与本地兜底摘要都会拼上）；
  3) 摘要提示词改为固定 7 段结构 + 「逐字保留标识符/命令/断言/禁令」，
     并记录 `__piCompactStats`（runs/clipped/droppedChars/digestRuns）供回测断言；
  注：压缩目标（`d`）与切点（`sc`）不动。摘要（含台帐）自身仍会占几百 token，
     因此 after 可能略高于 trigger（实测 12503 vs 12288）——这是 v16 既有行为，
     本补丁不扩大改动面（见 tests/live_compaction_v43.py 的 L1 说明与遗留清单）。

不改的东西：触发阈值 `Or()`、切点 `sc()`、会话树 `Bm()`、无裁剪时的输出形状
（小历史逐字不变，零回归）。

用法：
  python3 scripts/patch_compaction_v43.py \
      --src tests/fixtures/legacy-index/index-a53b9e082d.js [--dry-run]
"""
import argparse
import hashlib
import re
import sys
from pathlib import Path

MARK = "__piCompactionV43"

HELPER = r"""
// v43 · 压缩输入投影。v16 的 __piCompactSource 是「单向前缀投影」：单条超过 1400
// 字符就截断（长工具输出的关键信息常在尾部），总预算用完后把后面的消息整条丢弃
// ——被丢的正好是最近的进展。结果压缩后的摘要只剩开场白：失败用例名、断言值、
// 复跑命令、端口、硬约束全部消失，模型于是重复劳动 / 改错文件 / 违反禁令。
// v43：头部锚点 + 最近尾部 + 显式省略标记；发生裁剪时再补一份脚本逐字抽取的
// 【确定性事实台帐】并直接并进摘要（不依赖模型是否听话）。
function __piCompactV43Text(m) {
  const c = m && m.content;
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return typeof c === "undefined" ? "" : String(c);
  const parts = [];
  for (const x of c) {
    if (!x || typeof x !== "object") continue;
    if (x.type === "text") parts.push(String(x.text || ""));
    else if (x.type === "toolCall")
      parts.push(
        String(x.name || "tool") +
          " " +
          (typeof x.arguments === "string" ? x.arguments : JSON.stringify(x.arguments || {})),
      );
    else if (x.type === "image") parts.push("[图片]");
  }
  return parts.join("\n");
}
function __piCompactV43Size(c) {
  return typeof c === "string" ? c.length : JSON.stringify(c || "").length;
}
// 确定性抽取：只做正则匹配 + 去重，不做任何改写，保证「逐字」。
function __piCompactV43Facts(list) {
  const F = { paths: [], cmds: [], consts: [], fails: [], rules: [], nums: [] };
  const push = (arr, v, cap) => {
    v = String(v == null ? "" : v).replace(/\s+/g, " ").trim();
    if (!v || arr.length >= cap || arr.indexOf(v) >= 0) return;
    arr.push(v);
  };
  const RE_PATH =
    /(?:[\w.@-]+\/)*[\w.@-]+\.(?:js|mjs|cjs|ts|tsx|jsx|py|rb|go|rs|java|kt|md|json|jsonc|html|css|scss|toml|ya?ml|sh|sql|txt|log)\b/g;
  const RE_CMD =
    /^(?:\$\s+|>\s+)?(?:python3?|npm|npx|pnpm|yarn|bun|node|deno|curl|wget|git|make|cargo|go|pytest|wrangler|docker|psql|bash|sh)\b[^\n]{2,200}$/;
  const RE_FAIL = /(?:FAILED|FAIL|AssertionError|Traceback|panic:|ERROR|Error:|✗|×|expected\b.*\bactual)/;
  const RE_RULE = /(不要|必须|只允许|不许|禁止|不得|务必|只能|忽略|记住|only|must|never|do not|don't|always)/i;
  const RE_CONST = /\b([A-Z][A-Z0-9_]{2,})\s*[:=]\s*([^\s,;]{1,48})/;
  const RE_NUM =
    /(?:端口|port|PORT)\s*(?:用|是|为|[:=：])?\s*(\d{2,5})|localhost:(\d{2,5})|127\.0\.0\.1:(\d{2,5})/g;
  for (const m of list || []) {
    const txt = __piCompactV43Text(m);
    if (!txt) continue;
    let mm;
    RE_PATH.lastIndex = 0;
    while ((mm = RE_PATH.exec(txt)) && F.paths.length < 24) push(F.paths, mm[0], 24);
    RE_NUM.lastIndex = 0;
    while ((mm = RE_NUM.exec(txt)) && F.nums.length < 6)
      push(F.nums, mm[1] || mm[2] || mm[3], 6);
    for (const raw of txt.split(/\n+/)) {
      const line = raw.trim();
      if (!line) continue;
      if (RE_CMD.test(line)) push(F.cmds, line.replace(/^(?:\$\s+|>\s+)/, ""), 10);
      if (RE_FAIL.test(line)) push(F.fails, line.slice(0, 170), 8);
      const c2 = line.match(RE_CONST);
      if (c2) push(F.consts, c2[1] + "=" + c2[2], 12);
      if (line.length > 6 && RE_RULE.test(line)) push(F.rules, line.slice(0, 170), 8);
    }
  }
  return F;
}
// 台帐文本：只列非空段，总长封顶 1900 字符（避免台帐本身撑爆摘要请求）。
function __piCompactV43Digest(list) {
  const F = __piCompactV43Facts(list);
  // 每段单独封顶，保证「失败断言」不会被一堆路径挤掉（顺序 = 优先级）。
  const join = (arr, sep, cap) => {
    const s = arr.join(sep);
    return s.length > cap ? s.slice(0, cap) + "…" : s;
  };
  const rows = [];
  if (F.rules.length) rows.push("硬约束/禁令：" + join(F.rules, "；", 430));
  if (F.cmds.length) rows.push("命令（逐字）：" + join(F.cmds.map((c) => "`" + c + "`"), "；", 430));
  if (F.fails.length) rows.push("失败/断言（逐字）：" + join(F.fails, "；", 470));
  if (F.paths.length) rows.push("涉及文件：" + join(F.paths, "、", 300));
  if (F.consts.length) rows.push("常量/配置：" + join(F.consts, "；", 200));
  if (F.nums.length) rows.push("端口/关键数字：" + join(F.nums, "、", 80));
  if (!rows.length) return "";
  return (
    "【确定性事实台帐（脚本逐字抽取，压缩后仍然有效，不得丢弃或改写）】\n" +
    rows.join("\n").slice(0, 1900)
  );
}
// 统计口径：只累加，不参与任何判定（UI/回测可读）。
function __piCompactV43Stats(rep, summary) {
  const s = (globalThis.__piCompactStats = globalThis.__piCompactStats || {
    runs: 0,
    clipped: 0,
    droppedMsgs: 0,
    droppedChars: 0,
    digestRuns: 0,
    lastAt: 0,
  });
  s.runs += 1;
  if (rep && rep.clipped) s.clipped += 1;
  s.droppedMsgs += (rep && rep.droppedMsgs) || 0;
  s.droppedChars += (rep && rep.droppedChars) || 0;
  if (rep && rep.digest) s.digestRuns += 1;
  s.lastSummaryChars = String(summary || "").length;
  s.lastAt = Date.now();
  return s;
}
"""

NEW_SOURCE = r"""// v43 · 压缩摘要请求的输入投影（头部锚点 + 最近尾部 + 事实台帐）。
function __piCompactSource(list, cfg) {
  const cap = Math.max(4000, Math.floor((cfg?.contextWindow || 65536) * 0.32) * 4);
  const per = 1400,
    perTail = 600;
  globalThis.__piCompactV43Last = { clipped: !1, droppedMsgs: 0, droppedChars: 0, digest: "" };
  // 单条裁剪：保留 head 1400 + tail 600，并显式标注省略了多少字符。
  const clip = (m) => {
    const c0 = m.content;
    let c = c0,
      cut = 0;
    if (typeof c0 === "string") {
      if (c0.length > per + perTail) {
        cut = c0.length - per - perTail;
        c = c0.slice(0, per) + `\n…[本条已裁剪，省略 ${cut} 字符]…\n` + c0.slice(-perTail);
      }
    } else if (Array.isArray(c0)) {
      const raw = JSON.stringify(c0);
      if (raw.length > per + perTail) {
        cut = raw.length - per - perTail;
        c = raw.slice(0, per) + `\n…[本条已裁剪，省略 ${cut} 字符]…\n` + raw.slice(-perTail);
      }
    }
    return { msg: m, content: c, cut };
  };
  const items = (list || []).map(clip);
  const headCap = Math.max(1200, Math.floor(cap * 0.34)),
    tailCap = Math.max(1200, cap - headCap);
  // 1) 头部锚点：第一条（用户目标）一定进，其余按预算。
  const head = [];
  let used = 0;
  for (let i = 0; i < items.length; i++) {
    const size = __piCompactV43Size(items[i].content);
    if (head.length && used + size > headCap) break;
    used += size;
    head.push(i);
  }
  // 2) 最近尾部：从最后一条往前装（当前进展 / 最后一条失败输出）。
  const tail = [];
  let tUsed = 0;
  for (let i = items.length - 1; i >= head.length; i--) {
    const size = __piCompactV43Size(items[i].content);
    if (tail.length && tUsed + size > tailCap) break;
    tUsed += size;
    tail.unshift(i);
  }
  const tailStart = tail.length ? tail[0] : items.length;
  const out = [];
  for (const i of head) out.push({ ...items[i].msg, content: items[i].content });
  const dropped = items.slice(head.length, tailStart);
  let droppedChars = 0;
  for (const d of dropped) droppedChars += __piCompactV43Size(d.content);
  if (dropped.length) {
    out.push({
      role: "user",
      content: `[已省略中间 ${dropped.length} 条消息（约 ${droppedChars} 字符）：它们的关键事实已由脚本抽取到下方事实台帐]`,
      timestamp: Date.now(),
    });
  }
  for (const i of tail) out.push({ ...items[i].msg, content: items[i].content });
  const cutChars = items.reduce((a, x) => a + x.cut, 0);
  const clipped = dropped.length > 0 || cutChars > 0 || items.length > head.length + tail.length;
  // 3) 发生裁剪才补台帐：小历史逐字保持 v16 的输出形状（零回归）。
  let digest = "";
  if (clipped) {
    digest = __piCompactV43Digest(list);
    if (digest) out.push({ role: "user", content: digest, timestamp: Date.now() });
  }
  globalThis.__piCompactV43Last = {
    clipped,
    droppedMsgs: dropped.length,
    droppedChars,
    cutChars,
    digest,
    sourceChars: out.reduce((a, m) => a + __piCompactV43Size(m.content), 0),
  };
  return out;
}
"""

NEW_PROMPT = r"""function jg(t) {
  return [
    "请把以上对话压缩成一份「可继续执行」的技术摘要，直接输出正文（不要客套、不要复述指令）。",
    "必须逐字保留（不要改写、不要翻译、不要概括掉数字）：",
    "1) 文件路径、函数名、常量名、配置键；",
    "2) 可执行命令的完整字符串（含全部参数）；",
    "3) 失败/断言的原文与错误码；",
    "4) 用户的硬约束与否决项（只允许改哪个文件、禁止做什么、端口/阈值）。",
    "结构固定为 7 段：## 目标 / ## 硬约束 / ## 关键决策 / ## 文件与改动 / ## 失败与阻塞 / ## 未完成事项 / ## 下一步。",
    "若末尾给出【确定性事实台帐】，其中的硬约束、命令、失败行必须原样出现在摘要里。",
    "信息不足就写「未知」，不要臆造进展、不要编造文件名或命令。不超过 700 字。",
  ].join("\n");
}"""


def apply(src: str) -> str:
    # A. 事实台帐 helper 放在 __piCompactSource 之前（函数声明提升，保持可读）
    a = "function __piCompactSource(list, cfg) {"
    if src.count(a) != 1:
        raise SystemExit("__piCompactSource 锚点不唯一，拒绝修改")
    i = src.index(a)
    j = src.index("\n}\n", i) + 3
    old_source = src[i:j]
    if "__piCompactV43Last" in old_source:
        raise SystemExit("已是 v43 投影，拒绝重复修改")
    src = src[:i] + HELPER.lstrip("\n") + "\n" + NEW_SOURCE + src[j:]

    # B. 摘要提示词：单段 500 字 → 7 段结构 + 逐字保留清单
    a = "function jg(t) {"
    if src.count(a) != 1:
        raise SystemExit("jg 锚点不唯一，拒绝修改")
    i = src.index(a)
    j = src.index("\n}\n", i) + 3
    src = src[:i] + NEW_PROMPT + "\n" + src[j:]

    # C. Fg：摘要（模型或本地兜底）定稿后并入事实台帐 + 记统计
    a = "    if (!String(k || \"\").trim()) k = __piLocalSummary(h);\n"
    if src.count(a) != 1:
        raise SystemExit("Fg 兜底摘要锚点不唯一，拒绝修改")
    src = src.replace(
        a,
        a
        + """    // v43：投影发生过裁剪时，把脚本逐字抽取的事实台帐并进摘要（模型漏写也丢不掉）。
    try {
      const __v43 = globalThis.__piCompactV43Last || {};
      if (__v43.digest && String(k).indexOf("确定性事实台帐") < 0)
        k = String(k).trim() + "\\n\\n" + __v43.digest;
      __piCompactV43Stats(__v43, String(k || ""));
      globalThis.__piCompactV43Last = {};
    } catch (_) {}
""",
        1,
    )
    return src


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", default="tests/fixtures/legacy-index/index-a53b9e082d.js")
    ap.add_argument("--out", default=None)
    ap.add_argument("--html", default="public/index.html")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    src_path = Path(args.src)
    src = src_path.read_text(encoding="utf-8")
    if MARK in src:
        print(f"已是 {MARK}，跳过（幂等）")
        return 0
    out_src = apply(src)
    out_src += f"\n// MARK {MARK}\n"

    h = hashlib.sha256(out_src.encode("utf-8")).hexdigest()
    name = f"index-{h[:10]}.js"
    out_dir = Path(args.out) if args.out else src_path.parent
    print(f"新产物：{out_dir / name}  ({len(out_src)} chars, sha256 {h[:16]}…)")
    if args.dry_run:
        return 0
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / name).write_text(out_src, encoding="utf-8")

    html_path = Path(args.html)
    if html_path.exists():
        html = html_path.read_text(encoding="utf-8")
        if name in html:
            print("index.html 已引用新产物")
        elif src_path.name in html:
            html_path.write_text(html.replace(src_path.name, name), encoding="utf-8")
            print(f"index.html: {src_path.name} → {name}")
        else:
            new_html, k = re.subn(r"assets/index-[0-9a-f]{6,}\.js", f"assets/{name}", html)
            if k:
                html_path.write_text(new_html, encoding="utf-8")
                print(f"index.html: 旧 hash 引用 → {name}（{k} 处）")
            else:
                print("警告：index.html 未引用旧产物，未改动", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
