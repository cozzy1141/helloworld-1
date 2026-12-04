#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v46 出站工具消息配对修复（会话不再被悬空 tool_call 卡死）

问题（真实端点证据，见 tests/live_tool_pair_v46.py 与进度文件 v46 条目）
--------------------------------------------------------------------
内核真实会出现三类「工具消息不配对」的历史，而 `ss()` 把内核消息直接摊平成
OpenAI / Anthropic 的线上格式，不做任何配对校验。同一个上游端点对这三种形态
分别返回 400，而且是**永久性**的：历史已在会话里，用户之后每次提问都 400。

  ① assistant(tool_calls c1,c2,c3) 只有 c1 的结果  → 400 insufficient tool messages
     （用户点「停止」时工具批次正在执行；`Om()`/`Lm()` 里 `if (i?.aborted) break;`
       会把还没轮到的调用直接丢掉；子代理 / 长程任务固定 `toolExecution:"sequential"`）
  ② assistant(tool_calls) 后直接 user（零结果）     → 400
     （流式 response 在吐出 toolCall 块之后 error/aborted：`Pm()` 把这条带 toolCall 的
       assistant 消息推进 messages，`Gl()` 见 stopReason=error/aborted 立即 return，
       一个 toolResult 都不会产生）
  ③ 孤立 / 重复的 toolResult                        → 400
     （不是紧随其配对 assistant 的第一条；或同一 toolCallId 出现两次。压缩投影
       `sc()` 切头、会话导入、分支切换都可能造出这种历史；v44 只在压缩请求上
       局部修过，普通对话请求没有防线）

改法（只动一个函数，出站边界统一兜底）
------------------------------------
`ss()` 是唯一的线上 payload 构造点（主对话 / 压缩摘要 / 连通性探针 / 工具支持探针 /
标题生成全部经过它）。在它入口处对内核消息做一次**只读**配对修复：

  - 缺失结果的 toolCall → 补一条 isError 合成 toolResult（把"没跑/被中止"如实告诉模型）；
  - 孤立 / 重复的 toolResult → 降级成 user 文本（内容逐字保留，不丢信息）；
  - 合法配对的会话**逐字节零改动**（返回同一批对象，不 clone、不重排）；
  - 统计落 `globalThis.__piToolPairV46Stat = { runs, synthesized, orphaned, duplicated }`。

不持久化合成消息（只影响出站）：状态层保持原样，幂等、可回滚、不污染会话树。

用法：
  python3 scripts/patch_tool_pair_v46.py \
      --src tests/fixtures/legacy-index/index-<prev>.js \
      --out tests/fixtures/legacy-index/index-<new>.js
"""
import argparse
import hashlib
import sys
from pathlib import Path

MARK = "__piToolPairV46"

ANCHOR_SS = "function ss(t, e, n, s, i) {\n  const r = tc(t.baseUrl),"
NEW_SS = "function ss(t, e, n, s, i) {\n  // v46: 出站前修工具消息配对（悬空/零结果/孤立/重复 → 上游 400）\n  s = __piToolPairV46(s);\n  const r = tc(t.baseUrl),"

HELPERS = r"""
// ── v46 · 出站工具消息配对修复 ────────────────────────────────────────────────
// 上游（OpenAI 兼容）硬约束：assistant.tool_calls 里的每个 id 必须**恰好**有一条
// 紧随其后的 role=tool 响应。三类真实历史会破坏该约束，端点直接 400 且不可恢复：
//   ① 缺结果（停止/中止在批次中间）② 零结果（流式在 toolCall 之后 error/aborted）
//   ③ 孤立/重复 toolResult（压缩切头、会话导入、分支切换）
// 本函数只在**出站**修，不改 `agent.state.messages`：幂等、可回滚、不污染会话树。
function __piToolPairV46(msgs) {
  if (!Array.isArray(msgs) || msgs.length === 0) return msgs;
  var st = typeof globalThis !== "undefined" ? globalThis.__piToolPairV46Stat : null;
  if (!st || typeof st !== "object") {
    st = { runs: 0, synthesized: 0, orphaned: 0, duplicated: 0 };
    try { globalThis.__piToolPairV46Stat = st; } catch (e) { st = null; }
  }
  if (st) st.runs++;
  var out = [],
    openIds = null,
    openNames = null,
    answered = null,
    changed = false;
  function synth() {
    if (!openIds) return;
    for (var i = 0; i < openIds.length; i++) {
      var id = openIds[i];
      if (answered[id]) continue;
      answered[id] = 1;
      changed = true;
      if (st) st.synthesized++;
      out.push({
        role: "toolResult",
        toolCallId: id,
        toolName: openNames[id] || "unknown",
        content: [{ type: "text", text: "[v46] `" + (openNames[id] || "unknown") + "` 未执行：该工具调用在本轮返回结果前被中止或中断（用户停止 / 网络中断 / 响应被截断），因此没有输出。如需结果请重新发起调用。" }],
        isError: true,
        timestamp: Date.now(),
      });
    }
    openIds = null; openNames = null; answered = null;
  }
  function demote(m, why) {
    if (st) st[why]++;
    changed = true;
    out.push({
      role: "user",
      content:
        "[v46] 孤立工具结果（" + why + "）· 工具 " + (m.toolName || "?") + " · 调用 " + (m.toolCallId || "?") +
        "\n" + (typeof Pe === "function" ? Pe(m.content) : String(m.content == null ? "" : m.content)),
      timestamp: m.timestamp || Date.now(),
    });
  }
  for (var idx = 0; idx < msgs.length; idx++) {
    var m = msgs[idx];
    if (!m || typeof m !== "object") { changed = true; continue; }
    var role = m.role;
    if (role === "toolResult") {
      var tid = m.toolCallId;
      if (openIds && tid && openIds.indexOf(tid) >= 0 && !answered[tid]) {
        answered[tid] = 1;
        out.push(m);
      } else if (openIds && tid && openIds.indexOf(tid) >= 0) demote(m, "duplicated");
      else demote(m, "orphaned");
      continue;
    }
    synth();
    out.push(m);
    if (role === "assistant") {
      var content = Array.isArray(m.content) ? m.content : [];
      var calls = content.filter(function (c) { return c && c.type === "toolCall"; });
      if (calls.length) {
        openIds = []; openNames = {}; answered = {};
        for (var k = 0; k < calls.length; k++) {
          var cid = calls[k].id;
          if (!cid) { cid = "call_v46_" + (k + 1) + "_" + Math.random().toString(36).slice(2, 8); calls[k].id = cid; changed = true; }
          openIds.push(cid);
          openNames[cid] = calls[k].name;
        }
      }
    }
  }
  synth();
  return changed ? out : msgs;
}
"""


def sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True)
    ap.add_argument("--out", required=True)
    args = ap.parse_args()
    src, out = Path(args.src), Path(args.out)
    text = src.read_text(encoding="utf-8")
    if "function __piToolPairV46(" in text:
        print(f"[skip] 已是 v46 产物（{MARK}）")
        out.write_text(text, encoding="utf-8")
        print("sha256:", sha(out), out.stat().st_size, "bytes")
        return 0
    n = text.count(ANCHOR_SS)
    if n != 1:
        print(f"[fail] ss() 锚点命中 {n} 次（期望 1），产物版本不匹配？", file=sys.stderr)
        return 2
    text = text.replace(ANCHOR_SS, NEW_SS, 1)
    # helper 追加到顶层（函数声明提升），与 v45 相同的落位策略
    text = text + "\n" + HELPERS
    for must in ("function __piToolPairV46(", "s = __piToolPairV46(s);", MARK):
        if must not in text:
            print(f"[fail] 标记缺失：{must}", file=sys.stderr)
            return 2
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(text, encoding="utf-8")
    print("[ok] patched:", out)
    print("sha256:", sha(out), out.stat().st_size, "bytes")
    return 0


if __name__ == "__main__":
    sys.exit(main())
