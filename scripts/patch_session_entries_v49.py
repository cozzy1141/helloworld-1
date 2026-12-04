#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v49 会话 entry 类型 + 分支摘要 + /tree /fork /clone（P0 缺口）

背景
----
`PI_1TO1_CHECKLIST.md` S2/S3/S4/S5/S6：one-agent 会话树只实现 `message` /
`system_checkpoint` / `compaction` 三种 entry；Pi v1.6.0 有 11 种。缺
`branch_summary` / `model_change` / `thinking_level_change` / `usage` / `custom` /
`custom_message` / `context_edit` / `label` / `session_info`，并且 `/tree` `/fork`
`/clone` 没有 slash 命令入口，分支切换也不会生成摘要。

改法（保留 v3 append-only 树，不重写会话结构）
--------------------------------------------
1. `hn()` 写入时透传 Pi entry 的字段（provider/modelId/thinkingLevel/kind/usage/
   customType/data/content/display/details/targetId/replacement/label/name/fromId…）。
2. `or()` 投影新增：`custom_message` → user、`branch_summary` → Pi 的分支摘要
   user 文本、`context_edit` 的 replacement/省略语义；`model_change` /
   `thinking_level_change` / `usage` / `custom` / `label` / `session_info` 不进入上下文。
3. `Gm()` / `Km()` 按 Pi JSONL 字段名逐类型导出/导入（含 header `parentSession`），
   未知类型继续走 `meta.piRaw` 原样保留。
4. 分支摘要：复制上游 `branch-summarization.js` 的语义——
   `collectEntriesForBranchSummary`（旧 leaf → 公共祖先）→
   token 预算内取最近消息（`prepareBranchEntries`）→ 固定六段提示词 →
   生成摘要并前置 preamble + 追加 `<read-files>/<modified-files>` →
   在导航目标位置 append `branch_summary` entry（`fromId` = 旧 leaf）。
   浏览器无法保证每次模型调用成功，失败时退回**确定性本地摘要**（明确标注），
   与 one-agent 现有压缩兜底同一策略。
5. `/tree` `/fork` `/clone` 命令：
   - `/tree` 打开现有会话树面板；`/tree <序号|节点ID>` 切分支；
     `/tree summary <序号|节点ID>` 先写分支摘要再切。
   - `/fork [<序号|节点ID>]` 列用户消息并选择；从该用户消息**新建 fork 会话**
     （新 session + `parentSession` 头，只复制到该消息父节点的路径）。
   - `/clone` 用现有 `Wm()` 复制当前分支，补 `parentSession` 头。
   浏览器里文件按 sessionId 隔离，因此 fork/clone 会复制工作区文件
   （Pi 同 cwd 共享同一文件系统，这是浏览器等价）。

用法：
  python3 scripts/patch_session_entries_v49.py \
      --src tests/fixtures/legacy-index/index-96f833cf00.js \
      --out public/assets/ --html public/index.html
"""
import argparse
import hashlib
import re
import sys
from pathlib import Path

MARK = "__piSessionEntriesV49"

# ─────────────────────────────────────────────────────────────────────────────
# 1. hn(): 透传新 entry 字段
# ─────────────────────────────────────────────────────────────────────────────
HN_OLD = """function hn(t, e) {
  const n = e.id || et("e"),
    s = e.parentId !== void 0 ? e.parentId : t.leafId;
  if (t.entries.some((r) => r.id === n)) throw new Error("会话节点 ID 重复。");
  if (s !== null && !t.entries.some((r) => r.id === s)) throw new Error("会话父节点不存在。");
  const i = JSON.parse(
    JSON.stringify({
      id: n,
      parentId: s,
      type: e.type,
      message: e.message,
      summary: e.summary,
      firstKeptId: e.firstKeptId,
      meta: e.meta,
      time: e.time ?? Date.now(),
    }),
  );
  return t.entries.push(i), (t.leafId = i.id), (t.updated = Date.now()), i;
}
"""

HN_NEW = """function hn(t, e) {
  const n = e.id || et("e"),
    s = e.parentId !== void 0 ? e.parentId : t.leafId;
  if (t.entries.some((r) => r.id === n)) throw new Error("会话节点 ID 重复。");
  if (s !== null && !t.entries.some((r) => r.id === s)) throw new Error("会话父节点不存在。");
  // v49: Pi 的 11 种 entry 共享 id/parentId/timestamp，各自另有字段。原实现只透传
  // message/summary/firstKeptId/meta，新 entry 的 payload 会被静默丢掉。
  const __v49 = {};
  for (const __k of [
    "provider", "modelId", "thinkingLevel", "kind", "model", "usage", "note",
    "customType", "data", "content", "display", "details", "targetId",
    "replacement", "label", "name", "fromId", "tokensBefore", "fromHook",
    "systemMessage",
  ])
    e[__k] !== void 0 && (__v49[__k] = e[__k]);
  const i = JSON.parse(
    JSON.stringify({
      id: n,
      parentId: s,
      type: e.type,
      message: e.message,
      summary: e.summary,
      firstKeptId: e.firstKeptId,
      meta: e.meta,
      time: e.time ?? Date.now(),
      ...__v49,
    }),
  );
  return t.entries.push(i), (t.leafId = i.id), (t.updated = Date.now()), i;
}
"""

# ─────────────────────────────────────────────────────────────────────────────
# 2. or(): 投影新增 entry 类型 + context_edit
# ─────────────────────────────────────────────────────────────────────────────
OR_OLD = """function or(t) {
  const e = mt(t),
    n = new Set();
  let s = -1,
    i = 0;
  for (let c = 0; c < e.length; c++) {
    const d = e[c];
    if (
      (d.type === "compaction" && (s = c),
      d.type === "system_checkpoint" && d.meta?.checkpoint === !0 && (i = c),
      d.meta?.omission === !0 && Array.isArray(d.meta.entryIds))
    )
      for (const u of d.meta.entryIds) typeof u == "string" && n.add(u);
  }
  const r = [],
    o = e.slice(i).filter((c) => c.message?.role === "system"),
    l = Zs(o.map((c) => c.message));
  l && r.push({ entryId: o[o.length - 1].id, message: l });
  let a = 0;
  if (s >= 0) {
    const c = e[s],
      d = e.findIndex(
        (u, h) =>
          h < s && u.id === c.firstKeptId && u.type === "message" && u.message?.role !== "system",
      );
    d >= 0 &&
      ((a = d),
      n.has(c.id) ||
        r.push({
          entryId: c.id,
          isSummary: !0,
          message: {
            role: "user",
            content: `[此前对话的压缩摘要]
${c.summary || ""}`,
            timestamp: c.time,
          },
        }));
  }
  for (const c of e.slice(a))
    c.type === "message" &&
      c.message &&
      c.message.role !== "system" &&
      !n.has(c.id) &&
      r.push({ entryId: c.id, message: c.message });
  return JSON.parse(JSON.stringify(r));
}
"""

OR_NEW = """function or(t) {
  const e = mt(t),
    n = new Set(),
    __v49edits = new Map();
  let s = -1,
    i = 0;
  for (let c = 0; c < e.length; c++) {
    const d = e[c];
    // v49: context_edit 是 append-only 的「改写旧 entry 的上下文贡献」，取分支上最新一条。
    d.type === "context_edit" && typeof d.targetId == "string" && __v49edits.set(d.targetId, d);
    if (
      (d.type === "compaction" && (s = c),
      d.type === "system_checkpoint" && d.meta?.checkpoint === !0 && (i = c),
      d.meta?.omission === !0 && Array.isArray(d.meta.entryIds))
    )
      for (const u of d.meta.entryIds) typeof u == "string" && n.add(u);
  }
  const r = [],
    o = e.slice(i).filter((c) => c.message?.role === "system"),
    l = Zs(o.map((c) => c.message));
  l && r.push({ entryId: o[o.length - 1].id, message: l });
  let a = 0;
  if (s >= 0) {
    const c = e[s],
      d = e.findIndex(
        (u, h) =>
          h < s && u.id === c.firstKeptId && u.type === "message" && u.message?.role !== "system",
      );
    d >= 0 &&
      ((a = d),
      n.has(c.id) ||
        r.push({
          entryId: c.id,
          isSummary: !0,
          message: {
            role: "user",
            content: `[此前对话的压缩摘要]
${c.summary || ""}`,
            timestamp: c.time,
          },
        }));
  }
  for (const c of e.slice(a)) {
    if (n.has(c.id) || c.type === "compaction" || c.type === "context_edit") continue;
    const __v49m = __piV49ProjectEntry(c, __v49edits.get(c.id));
    __v49m &&
      r.push({
        entryId: c.id,
        message: __v49m,
        ...(c.type === "custom_message" ? { customMessage: !0 } : {}),
      });
  }
  return JSON.parse(JSON.stringify(r));
}
"""

# ─────────────────────────────────────────────────────────────────────────────
# 3. Gm(): Pi JSONL 导出（逐类型 + parentSession 头）
# ─────────────────────────────────────────────────────────────────────────────
GM_OLD = """function Gm(t) {
  const e = {
      type: "session",
      version: 3,
      id: t.id,
      timestamp: new Date(t.created).toISOString(),
      cwd: t.workspace,
    },
    n = [JSON.stringify(e)];
  for (const s of t.entries) {
    const i = { id: s.id, parentId: s.parentId, timestamp: new Date(s.time).toISOString() };
    s.type === "message" || s.type === "system_checkpoint"
      ? n.push(JSON.stringify({ ...i, type: "message", message: s.message }))
      : s.type === "compaction"
        ? n.push(
            JSON.stringify({
              ...i,
              type: "compaction",
              summary: s.summary || "",
              firstKeptEntryId: s.firstKeptId,
              tokensBefore: s.meta?.chars || 0,
            }),
          )
        : s.type === "context_omission"
          ? n.push(
              JSON.stringify({
                ...i,
                type: "custom",
                customType: "pi_web_context_omission",
                data: { entryIds: s.meta?.entryIds || [], reason: s.meta?.reason || "" },
              }),
            )
          : s.meta?.piRaw
            ? n.push(JSON.stringify({ ...i, ...s.meta.piRaw }))
            : n.push(
                JSON.stringify({
                  ...i,
                  type: "custom",
                  customType: `pi_web_${s.type}`,
                  data: s.meta ?? null,
                }),
              );
  }
  return (
    n.join(`
`) +
    `
`
  );
}
"""

GM_NEW = """function Gm(t) {
  const e = {
      type: "session",
      version: 3,
      id: t.id,
      timestamp: new Date(t.created).toISOString(),
      cwd: t.workspace,
      // v49: fork/clone 的父会话指针（Pi header.parentSession；浏览器里是源 session id）
      ...(t.parentSession ? { parentSession: t.parentSession } : {}),
    },
    n = [JSON.stringify(e)];
  for (const s of t.entries) {
    const i = { id: s.id, parentId: s.parentId, timestamp: new Date(s.time).toISOString() };
    // v49: 11 种 entry 逐类型映射，未知类型仍走 meta.piRaw 原样保留。
    n.push(JSON.stringify(__piV49ToPiEntry(s, i)));
  }
  return (
    n.join(`
`) +
    `
`
  );
}
"""

# ─────────────────────────────────────────────────────────────────────────────
# 4. Km(): Pi JSONL 导入（逐类型）
# ─────────────────────────────────────────────────────────────────────────────
KM_OLD = """function Km(t, e, n) {
  const s = Dt();
  typeof e.id == "string" && e.id && (s.id = e.id),
    typeof e.cwd == "string" && e.cwd && (s.workspace = e.cwd);
  const i = Date.parse(e.timestamp);
  Number.isFinite(i) && i > 0 && (s.created = i), (s.title = n);
  for (const r of t.split(/\\r?\\n/).slice(1)) {
    if (!r.trim()) continue;
    const o = Zl(r);
    if (!o || typeof o.id != "string" || !o.id || typeof o.type != "string") continue;
    const l = o.parentId ?? null;
    if (
      (l !== null && typeof l != "string") ||
      s.entries.some((d) => d.id === o.id) ||
      (l !== null && !s.entries.some((d) => d.id === l))
    )
      continue;
    const a = Date.parse(o.timestamp),
      c = { id: o.id, parentId: l, time: Number.isFinite(a) && a > 0 ? a : Date.now() };
    if (o.type === "message" && o.message) {
      const d = o.message.role;
      if (d === "system")
        (c.type = "system_checkpoint"), (c.message = o.message), (c.meta = { checkpoint: !0 });
      else if (["user", "assistant", "toolResult"].includes(d))
        (c.type = "message"), (c.message = o.message);
      else continue;
    } else
      o.type === "compaction"
        ? ((c.type = "compaction"),
          (c.summary = String(o.summary || "")),
          (c.firstKeptId = typeof o.firstKeptEntryId == "string" ? o.firstKeptEntryId : void 0),
          (c.meta = { chars: c.summary.length }))
        : o.type === "custom" && o.customType === "pi_web_context_omission"
          ? ((c.type = "context_omission"),
            (c.meta = {
              omission: !0,
              entryIds: Array.isArray(o.data?.entryIds)
                ? o.data.entryIds.filter((d) => typeof d == "string")
                : [],
              reason: String(o.data?.reason || ""),
            }))
          : ((c.type = o.type),
            (c.meta = { piRaw: o }),
            o.type === "session_info" && typeof o.name == "string" && o.name && (s.title = o.name));
    try {
      hn(s, c);
    } catch {
      continue;
    }
  }
  return s;
}
"""

KM_NEW = """function Km(t, e, n) {
  const s = Dt();
  typeof e.id == "string" && e.id && (s.id = e.id),
    typeof e.cwd == "string" && e.cwd && (s.workspace = e.cwd),
    // v49: fork/clone header.parentSession
    typeof e.parentSession == "string" && e.parentSession && (s.parentSession = e.parentSession);
  const i = Date.parse(e.timestamp);
  Number.isFinite(i) && i > 0 && (s.created = i), (s.title = n);
  for (const r of t.split(/\\r?\\n/).slice(1)) {
    if (!r.trim()) continue;
    const o = Zl(r);
    if (!o || typeof o.id != "string" || !o.id || typeof o.type != "string") continue;
    const l = o.parentId ?? null;
    if (
      (l !== null && typeof l != "string") ||
      s.entries.some((d) => d.id === o.id) ||
      (l !== null && !s.entries.some((d) => d.id === l))
    )
      continue;
    const a = Date.parse(o.timestamp),
      c = { id: o.id, parentId: l, time: Number.isFinite(a) && a > 0 ? a : Date.now() };
    if (o.type === "message" && o.message) {
      const d = o.message.role;
      if (d === "system")
        (c.type = "system_checkpoint"), (c.message = o.message), (c.meta = { checkpoint: !0 });
      else if (["user", "assistant", "toolResult"].includes(d))
        (c.type = "message"), (c.message = o.message);
      // v49: Pi 的 CustomMessage 也可能以 message 条目落盘（role:"custom"）
      else if (d === "custom")
        (c.type = "custom_message"),
          (c.customType = String(o.message.customType || "")),
          (c.content = o.message.content ?? ""),
          (c.display = o.message.display === !0),
          (c.details = o.message.details);
      else continue;
    } else if (o.type === "compaction")
      (c.type = "compaction"),
        (c.summary = String(o.summary || "")),
        (c.firstKeptId = typeof o.firstKeptEntryId == "string" ? o.firstKeptEntryId : void 0),
        (c.tokensBefore = typeof o.tokensBefore == "number" ? o.tokensBefore : void 0),
        (c.details = o.details),
        (c.usage = o.usage && typeof o.usage == "object" ? o.usage : void 0),
        (c.fromHook = typeof o.fromHook == "boolean" ? o.fromHook : void 0),
        (c.systemMessage = o.systemMessage && typeof o.systemMessage == "object" ? o.systemMessage : void 0),
        (c.meta = { chars: c.summary.length });
    else if (o.type === "custom" && o.customType === "pi_web_context_omission")
      (c.type = "context_omission"),
        (c.meta = {
          omission: !0,
          entryIds: Array.isArray(o.data?.entryIds)
            ? o.data.entryIds.filter((d) => typeof d == "string")
            : [],
          reason: String(o.data?.reason || ""),
        });
    else if (o.type === "branch_summary")
      (c.type = "branch_summary"),
        (c.fromId = String(o.fromId || "root")),
        (c.summary = String(o.summary || "")),
        (c.details = o.details),
        (c.usage = o.usage && typeof o.usage == "object" ? o.usage : void 0),
        (c.fromHook = typeof o.fromHook === "boolean" ? o.fromHook : void 0);
    else if (o.type === "model_change")
      (c.type = "model_change"),
        (c.provider = String(o.provider || "")),
        (c.modelId = String(o.modelId || ""));
    else if (o.type === "thinking_level_change")
      (c.type = "thinking_level_change"),
        (c.thinkingLevel = String(o.thinkingLevel || "off"));
    else if (o.type === "usage")
      (c.type = "usage"),
        (c.kind = String(o.kind || "")),
        (c.provider = String(o.provider || "")),
        (c.model = String(o.model || "")),
        (c.usage = o.usage && typeof o.usage == "object" ? o.usage : {}),
        typeof o.note == "string" && o.note && (c.note = o.note);
    else if (o.type === "custom")
      (c.type = "custom"),
        (c.customType = String(o.customType || "")),
        (c.data = o.data);
    else if (o.type === "custom_message")
      (c.type = "custom_message"),
        (c.customType = String(o.customType || "")),
        (c.content = o.content ?? ""),
        (c.display = o.display === !0),
        (c.details = o.details);
    else if (o.type === "context_edit") {
      const __ok =
        o.replacement === null ||
        (o.replacement &&
          typeof o.replacement == "object" &&
          (typeof o.replacement.content == "string" || Array.isArray(o.replacement.content)));
      if (!__ok) continue;
      (c.type = "context_edit"),
        (c.targetId = String(o.targetId || "")),
        (c.replacement =
          o.replacement === null ? null : { content: o.replacement.content });
    }
    else if (o.type === "label")
      (c.type = "label"),
        (c.targetId = String(o.targetId || "")),
        (c.label = typeof o.label == "string" ? o.label : void 0);
    else if (o.type === "session_info")
      (c.type = "session_info"),
        (c.name = typeof o.name == "string" ? o.name : void 0),
        c.name && (s.title = c.name);
    else
      (c.type = o.type),
        (c.meta = { piRaw: o }),
        o.type === "session_info" && typeof o.name == "string" && o.name && (s.title = o.name);
    try {
      hn(s, c);
    } catch {
      continue;
    }
  }
  return s;
}
"""

# ─────────────────────────────────────────────────────────────────────────────
# 4b. Wm(): clone 时同步重映射 context_edit/label 的 targetId
# ─────────────────────────────────────────────────────────────────────────────
WM_OLD = """function Wm(t, e) {
  const n = Dt();
  (n.title = `${t.title} · 副本`), (n.mode = t.mode), (n.workspace = t.workspace);
  let s = null;
  const i = new Map();
  for (const r of mt(t)) {
    const o = { ...JSON.parse(JSON.stringify(r)), id: et("e"), parentId: s };
    i.set(r.id, o.id), n.entries.push(o), (s = o.id);
  }
  for (const r of n.entries)
    r.firstKeptId && (r.firstKeptId = i.get(r.firstKeptId) || r.firstKeptId),
      r.meta?.omission === !0 &&
        Array.isArray(r.meta.entryIds) &&
        (r.meta.entryIds = r.meta.entryIds.map((o) => i.get(o) || o));
  return (n.leafId = s), n;
}
"""

WM_NEW = """function Wm(t, e) {
  const n = Dt();
  (n.title = `${t.title} · 副本`), (n.mode = t.mode), (n.workspace = t.workspace);
  let s = null;
  const i = new Map();
  for (const r of mt(t)) {
    const o = { ...JSON.parse(JSON.stringify(r)), id: et("e"), parentId: s };
    i.set(r.id, o.id), n.entries.push(o), (s = o.id);
  }
  for (const r of n.entries)
    r.firstKeptId && (r.firstKeptId = i.get(r.firstKeptId) || r.firstKeptId),
      // v49: context_edit / label 指向的旧 entry 若也在复制路径里，按新 id 重映射。
      r.targetId && i.get(r.targetId) && (r.targetId = i.get(r.targetId)),
      r.meta?.omission === !0 &&
        Array.isArray(r.meta.entryIds) &&
        (r.meta.entryIds = r.meta.entryIds.map((o) => i.get(o) || o));
  return (n.leafId = s), n;
}
"""

FC_OLD = "  (w.activeModelId = t), await De(e), await He(), ft();"

FC_NEW = """  (w.activeModelId = t), await De(e), await He(), ft();
  // v49: 模型切换写入 session entry（append-only；与 leaf 绑定的下一批消息成为它的子节点）
  try {
    __piV49RecordModelChange($(), pid || w.activeProviderId, t);
  } catch (__v49e) {}"""

# ─────────────────────────────────────────────────────────────────────────────
# 6. 输入框命令入口
# ─────────────────────────────────────────────────────────────────────────────
DC_OLD = """  const t = E("#prompt");
  let e = t.value.trim();
  if (!e && !nn.length && !Be.length) return;
"""

DC_NEW = """  const t = E("#prompt");
  let e = t.value.trim();
  if (!e && !nn.length && !Be.length) return;
  // v49: /tree /fork /clone（纯会话操作，不依赖模型请求）
  const __v49cmd = __piV49Cmd(e);
  if (__v49cmd) {
    (t.value = ""), (t.style.height = ""), await __piV49RunCmd(__v49cmd);
    return;
  }
"""

# ─────────────────────────────────────────────────────────────────────────────
# 7. 会话树面板：标签 + 新 entry 文本
# ─────────────────────────────────────────────────────────────────────────────
TREE_OLD = """      const __shown = t.entries.filter((n) => !(n.type === "system_checkpoint" && n.meta && n.meta.checkpoint === !0) || n.id === __keep);
      return `<div class="section-toolbar"><span>${__shown.length} 个节点</span><button class="secondary-button" data-action="fork">${S("git-branch")}派生新会话</button></div><div class="tree-list">${__shown.map((n) => `<button class="tree-node ${e.has(n.id) ? "active" : ""}" data-action="branch" data-id="${I(n.id)}"><span class="tree-dot"></span><code>${I(n.message?.role || n.type)}</code><span>${I((typeof n.message?.content == "string" ? n.message.content : n.message?.content?.find((s) => s.type === "text")?.text) || n.summary || n.meta?.reason || "系统配置检查点").slice(0, 110)}</span>${n.id === t.leafId ? "<small>当前</small>" : ""}</button>`).join("")}</div>`;"""

TREE_NEW = """      const __shown = t.entries.filter((n) => !(n.type === "system_checkpoint" && n.meta && n.meta.checkpoint === !0) || n.id === __keep);
      const __labels = __piV49Labels(t);
      return `<div class="section-toolbar"><span>${__shown.length} 个节点</span><button class="secondary-button" data-action="fork">${S("git-branch")}派生新会话</button></div><div class="tree-list">${__shown.map((n) => `<button class="tree-node ${e.has(n.id) ? "active" : ""}" data-action="branch" data-id="${I(n.id)}"><span class="tree-dot"></span><code>${I(n.message?.role || n.type)}</code><span>${I(__piV49TreeText(n)).slice(0, 110)}</span>${__labels.get(n.id) ? `<small class="tree-label">${I(__labels.get(n.id))}</small>` : ""}${n.id === t.leafId ? "<small>当前</small>" : ""}</button>`).join("")}</div>`;"""

# ─────────────────────────────────────────────────────────────────────────────
# 8. 树面板 branch 动作：支持 custom_message，支持回到根
# ─────────────────────────────────────────────────────────────────────────────
BRANCH_OLD = """      const n = $().entries.find((i) => i.id === e.dataset.id),
        s = n.message?.role === "user" ? n.parentId : n.id;
      s &&
        $r($(), s) &&
        (U.restore(),
        n.message?.role === "user" &&
          (E("#prompt").value = typeof n.message.content == "string" ? n.message.content : ""),
        await un(),
        Re(),
        le());"""

BRANCH_NEW = """      const n = $().entries.find((i) => i.id === e.dataset.id),
        __v49u = n && (n.message?.role === "user" || n.type === "custom_message"),
        s = __v49u ? n.parentId : n && n.id,
        __v49ok =
          n &&
          (s === null
            ? ((($()).leafId = null), ($()).updated = Date.now(), !0)
            : $r($(), s));
      __v49ok &&
        (U.restore(),
        __v49u && (E("#prompt").value = __piV49UserText(n)),
        await un(),
        Re(),
        le());"""

# ─────────────────────────────────────────────────────────────────────────────
# 9. fork 选择器按钮动作
# ─────────────────────────────────────────────────────────────────────────────
FORK_ACTION_OLD = """    if (t === "fork" && j()) {"""

FORK_ACTION_NEW = """    if (t === "fork-msg" && j())
      return await __piV49ForkById(String(e.dataset.id || ""));
    if (t === "fork" && j()) {"""


# ─────────────────────────────────────────────────────────────────────────────
# 附加 helper（函数声明会提升，供上面的调用点使用）
# ─────────────────────────────────────────────────────────────────────────────
HELPERS = r"""
// ═══════════════════════════════════════════════════════════════════════════
// v49 · session entry 类型 + 分支摘要 + /tree /fork /clone
// 全部是函数声明（提升），确保上面的既有代码在模块初始化阶段即可安全调用。
// ═══════════════════════════════════════════════════════════════════════════

// ── entry 基础 ──────────────────────────────────────────────────────────────
function __piV49Text(c) {
  if (typeof c == "string") return c;
  if (!Array.isArray(c)) return "";
  return c
    .filter((x) => x && x.type === "text")
    .map((x) => String(x.text || ""))
    .join("\n");
}

function __piV49UserText(entry) {
  if (!entry) return "";
  if (entry.type === "custom_message") return __piV49Text(entry.content);
  if (entry.type === "message") return __piV49Text(entry.message && entry.message.content);
  return "";
}

function __piV49BranchText(summary) {
  return (
    "The following is a summary of a branch that this conversation came back from:\n\n<summary>\n" +
    String(summary || "") +
    "</summary>"
  );
}

function __piV49ApplyEdit(msg, edit) {
  if (!edit) return msg;
  // 只有显式 null 表示「从上下文省略」；缺字段（损坏导入）视为无操作。
  if (edit.replacement === null) return null;
  if (edit.replacement === void 0) return msg;
  let content = edit.replacement.content;
  if (content === void 0) return msg;
  if ((msg.role === "assistant" || msg.role === "toolResult") && typeof content == "string")
    content = [{ type: "text", text: content }];
  return { ...msg, content };
}

function __piV49ProjectEntry(entry, edit) {
  if (!entry) return null;
  let msg = null;
  if (entry.type === "message") {
    if (!entry.message || entry.message.role === "system") return null;
    msg = entry.message;
  } else if (entry.type === "custom_message") {
    const content =
      typeof entry.content == "string"
        ? entry.content
        : Array.isArray(entry.content)
          ? entry.content
          : [];
    msg = { role: "user", content, timestamp: entry.time };
  } else if (entry.type === "branch_summary" && entry.summary) {
    msg = { role: "user", content: __piV49BranchText(entry.summary), timestamp: entry.time };
  } else return null;
  return __piV49ApplyEdit(msg, edit);
}

function __piV49Labels(t) {
  const m = new Map();
  for (const e of (t && t.entries) || [])
    if (e && e.type === "label" && typeof e.targetId == "string") {
      if (e.label) m.set(e.targetId, e.label);
      else m.delete(e.targetId);
    }
  return m;
}

function __piV49LabelOf(t, id) {
  return __piV49Labels(t).get(id);
}

function __piV49TreeText(n) {
  if (!n) return "";
  if (n.type === "message") {
    const txt =
      typeof n.message?.content == "string"
        ? n.message.content
        : n.message?.content?.find && n.message.content.find((s) => s && s.type === "text")?.text;
    return txt || n.message?.errorMessage || "(空消息)";
  }
  if (n.type === "branch_summary")
    return "分支摘要 " + (n.fromId || "root") + " · " + String(n.summary || "");
  if (n.type === "model_change") return "模型 " + (n.provider || "") + " / " + (n.modelId || "");
  if (n.type === "thinking_level_change") return "思考级别 " + (n.thinkingLevel || "off");
  if (n.type === "usage") return "用量 " + (n.kind || "") + " · " + (n.model || "");
  if (n.type === "custom") return "扩展状态 " + (n.customType || "");
  if (n.type === "custom_message")
    return "扩展消息 " + (n.customType || "") + " · " + __piV49Text(n.content);
  if (n.type === "context_edit")
    return "上下文编辑 → " + (n.targetId || "") + (n.replacement === null ? "（省略）" : "");
  if (n.type === "label") return "标签 " + (n.label || "（清除）");
  if (n.type === "session_info") return "会话名 " + (n.name || "");
  if (n.type === "compaction") return "压缩摘要";
  if (n.type === "context_omission") return "上下文省略 · " + (n.meta?.reason || "");
  return n.summary || n.meta?.reason || "系统配置检查点";
}

// ── Pi JSONL 导出（单个 entry） ─────────────────────────────────────────────
function __piV49ToPiEntry(s, base) {
  const i = { ...base };
  switch (s.type) {
    case "message":
    case "system_checkpoint":
      return { ...i, type: "message", message: s.message };
    case "compaction": {
      const o = {
        ...i,
        type: "compaction",
        summary: s.summary || "",
        firstKeptEntryId: s.firstKeptId,
        tokensBefore: s.tokensBefore != null ? s.tokensBefore : s.meta?.chars || 0,
      };
      s.details !== void 0 && (o.details = s.details);
      s.usage !== void 0 && (o.usage = s.usage);
      s.fromHook !== void 0 && (o.fromHook = s.fromHook);
      s.systemMessage !== void 0 && (o.systemMessage = s.systemMessage);
      return o;
    }
    case "context_omission":
      return {
        ...i,
        type: "custom",
        customType: "pi_web_context_omission",
        data: { entryIds: s.meta?.entryIds || [], reason: s.meta?.reason || "" },
      };
    case "branch_summary": {
      const o = { ...i, type: "branch_summary", fromId: s.fromId, summary: s.summary || "" };
      s.details !== void 0 && (o.details = s.details);
      s.usage !== void 0 && (o.usage = s.usage);
      s.fromHook !== void 0 && (o.fromHook = s.fromHook);
      return o;
    }
    case "model_change":
      return { ...i, type: "model_change", provider: s.provider || "", modelId: s.modelId || "" };
    case "thinking_level_change":
      return { ...i, type: "thinking_level_change", thinkingLevel: s.thinkingLevel || "off" };
    case "usage": {
      const o = { ...i, type: "usage", kind: s.kind || "", provider: s.provider || "", model: s.model || "", usage: s.usage || {} };
      s.note && (o.note = s.note);
      return o;
    }
    case "custom":
      return { ...i, type: "custom", customType: s.customType || "", data: s.data };
    case "custom_message": {
      const o = { ...i, type: "custom_message", customType: s.customType || "", content: s.content ?? "", display: s.display === true };
      s.details !== void 0 && (o.details = s.details);
      return o;
    }
    case "context_edit":
      return { ...i, type: "context_edit", targetId: s.targetId, replacement: s.replacement };
    case "label":
      return { ...i, type: "label", targetId: s.targetId, label: s.label };
    case "session_info":
      return { ...i, type: "session_info", ...(s.name !== void 0 ? { name: s.name } : {}) };
    default:
      if (s.meta?.piRaw) return { ...i, ...s.meta.piRaw };
      return { ...i, type: "custom", customType: `pi_web_${s.type}`, data: s.meta ?? null };
  }
}

// ── 路径 / 分支快照 ─────────────────────────────────────────────────────────
function __piV49PathTo(t, leafId) {
  const map = new Map((t.entries || []).map((e) => [e.id, e]));
  const out = [];
  const seen = new Set();
  let cur = leafId;
  while (cur) {
    const e = map.get(cur);
    if (!e || seen.has(cur)) break;
    seen.add(cur);
    out.push(e);
    cur = e.parentId;
  }
  return out.reverse();
}

// clone：沿用现有 Wm()（复制当前分支），补 Pi 的 parentSession 头。
function __piV49Clone(t) {
  const n = Wm(t);
  n.parentSession = t.id;
  if (!n.title) n.title = `${t.title} · 副本`;
  return n;
}

// fork：只保留 root→leaf 的路径（保留 entry id，与 Pi createBranchedSession 一致）。
function __piV49ForkAt(t, leafId, title) {
  const n = Dt();
  n.title = title || `${t.title} · fork`;
  n.mode = t.mode;
  n.workspace = t.workspace;
  n.parentSession = t.id;
  if (!leafId) return n;
  const path = __piV49PathTo(t, leafId);
  if (!path.length) return n;
  for (const e of path) n.entries.push(JSON.parse(JSON.stringify(e)));
  n.leafId = path[path.length - 1].id;
  return n;
}

// ── 分支摘要：收集 + 准备（复制 branch-summarization.js 语义） ──────────────
function __piV49Collect(t, oldLeafId, targetId) {
  if (!oldLeafId) return { entries: [], commonAncestorId: null };
  const oldPath = __piV49PathTo(t, oldLeafId);
  const oldIds = new Set(oldPath.map((e) => e.id));
  const targetPath = __piV49PathTo(t, targetId);
  let common = null;
  for (let i = targetPath.length - 1; i >= 0; i--)
    if (oldIds.has(targetPath[i].id)) {
      common = targetPath[i].id;
      break;
    }
  const entries = [];
  let cur = oldLeafId;
  while (cur && cur !== common) {
    const e = (t.entries || []).find((x) => x.id === cur);
    if (!e) break;
    entries.push(e);
    cur = e.parentId;
  }
  entries.reverse();
  return { entries, commonAncestorId: common };
}

function __piV49Tokens(m) {
  try {
    return typeof ht === "function" ? ht([m]) : Math.ceil(JSON.stringify(m || {}).length / 4);
  } catch (e) {
    return 0;
  }
}

function __piV49AddFileOp(name, args, ops) {
  const p = args && typeof args.path == "string" ? args.path : "";
  if (!p) return;
  if (name === "read") ops.read.add(p);
  else if (name === "write") ops.written.add(p);
  else if (name === "edit") ops.edited.add(p);
}

function __piV49FileOpsFromMessage(m, ops) {
  if (!m) return;
  if (m.role === "toolResult" && m.nestedCalls && Array.isArray(m.nestedCalls.calls)) {
    for (const c of m.nestedCalls.calls) __piV49AddFileOp(c && c.name, c && c.arguments, ops);
    return;
  }
  if (m.role !== "assistant" || !Array.isArray(m.content)) return;
  for (const b of m.content)
    if (b && b.type === "toolCall") __piV49AddFileOp(b.name, b.arguments, ops);
}

function __piV49EntryToMessage(entry, edit) {
  if (entry.type === "message") {
    if (!entry.message || entry.message.role === "system" || entry.message.role === "toolResult")
      return null;
    return __piV49ApplyEdit(entry.message, edit);
  }
  if (entry.type === "custom_message")
    return __piV49ApplyEdit(
      {
        role: "user",
        content:
          typeof entry.content == "string"
            ? entry.content
            : Array.isArray(entry.content)
              ? entry.content
              : [],
        timestamp: entry.time,
      },
      edit,
    );
  if (entry.type === "branch_summary" && entry.summary)
    return __piV49ApplyEdit(
      { role: "user", content: __piV49BranchText(entry.summary), timestamp: entry.time },
      edit,
    );
  if (entry.type === "compaction")
    return __piV49ApplyEdit(
      {
        role: "user",
        content: "[此前对话的压缩摘要]\n" + (entry.summary || ""),
        timestamp: entry.time,
      },
      edit,
    );
  return null;
}

function __piV49Prepare(entries, tokenBudget) {
  const ops = { read: new Set(), written: new Set(), edited: new Set() };
  const edits = new Map();
  for (const e of entries) {
    if (e.type === "context_edit" && typeof e.targetId == "string") edits.set(e.targetId, e);
    // 已有分支摘要的 details 累计文件（Pi 的 cumulative tracking）
    if (e.type === "branch_summary" && e.details) {
      if (Array.isArray(e.details.readFiles))
        for (const f of e.details.readFiles) ops.read.add(f);
      if (Array.isArray(e.details.modifiedFiles))
        for (const f of e.details.modifiedFiles) ops.edited.add(f);
    }
  }
  const messages = [];
  let total = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    const m = __piV49EntryToMessage(e, edits.get(e.id));
    if (!m) continue;
    __piV49FileOpsFromMessage(m, ops);
    const tok = __piV49Tokens(m);
    if (tokenBudget > 0 && total + tok > tokenBudget) {
      if (e.type === "compaction" || e.type === "branch_summary") {
        if (total < tokenBudget * 0.9) {
          messages.unshift(m);
          total += tok;
        }
      }
      break;
    }
    messages.unshift(m);
    total += tok;
  }
  return { messages, fileOps: ops, totalTokens: total };
}

function __piV49FileLists(ops) {
  const modified = new Set([...ops.edited, ...ops.written]);
  const readFiles = [...ops.read].filter((f) => !modified.has(f)).sort();
  return { readFiles, modifiedFiles: [...modified].sort() };
}

function __piV49FormatFiles(lists) {
  const secs = [];
  if (lists.readFiles.length)
    secs.push("<read-files>\n" + lists.readFiles.join("\n") + "\n</read-files>");
  if (lists.modifiedFiles.length)
    secs.push("<modified-files>\n" + lists.modifiedFiles.join("\n") + "\n</modified-files>");
  return secs.length ? "\n\n" + secs.join("\n\n") : "";
}

function __piV49Clip(text, max) {
  const s = String(text == null ? "" : text);
  if (s.length <= max) return s;
  return s.slice(0, max) + `\n\n[... ${s.length - max} more characters truncated]`;
}

function __piV49Serialize(messages) {
  const parts = [];
  for (const m of messages) {
    if (m.role === "user") {
      const t = __piV49Text(m.content);
      if (t) parts.push("[User]: " + t);
    } else if (m.role === "assistant") {
      const text = __piV49Text(m.content);
      const calls = [];
      if (Array.isArray(m.content))
        for (const b of m.content)
          if (b && b.type === "toolCall") {
            const args = Object.entries(b.arguments || {})
              .map(([k, v]) => k + "=" + JSON.stringify(v))
              .join(", ");
            calls.push(b.name + "(" + args + ")");
          }
      if (text) parts.push("[Assistant]: " + text);
      if (calls.length) parts.push("[Assistant tool calls]: " + calls.join("; "));
    } else if (m.role === "toolResult") {
      const t = __piV49Text(m.content);
      if (t) parts.push("[Tool result]: " + __piV49Clip(t, 2000));
    }
  }
  return parts.join("\n\n");
}

function __piV49BranchPrompt() {
  return `Create a structured summary of this conversation branch for context when returning later.

Use this EXACT format:

## Goal
[What was the user trying to accomplish in this branch?]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Work that was started but not finished]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [What should happen next to continue this work]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;
}

function __piV49BranchPreamble() {
  return "The user explored a different conversation branch before returning here.\nSummary of that exploration:\n\n";
}

function __piV49SummarySystemPrompt() {
  return "You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.\n\nDo NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.";
}

function __piV49LocalSummary(prep, lists) {
  const users = [];
  const asst = [];
  for (const m of prep.messages) {
    const t = __piV49Text(m.content).replace(/\s+/g, " ").trim();
    if (!t) continue;
    if (m.role === "user") users.push(t);
    else if (m.role === "assistant") asst.push(t);
  }
  const goal = (users[0] || users[users.length - 1] || "（未记录）").slice(0, 400);
  const done = asst
    .slice(-3)
    .map((x) => "- " + x.slice(0, 240))
    .join("\n") || "- （未记录）";
  const files = [];
  if (lists.modifiedFiles.length) files.push("- 修改：" + lists.modifiedFiles.join("、"));
  if (lists.readFiles.length) files.push("- 读取：" + lists.readFiles.join("、"));
  return [
    "（本地兜底摘要：未调用模型，仅按原文抽取）",
    "",
    "## Goal",
    goal,
    "",
    "## Constraints & Preferences",
    "- （未记录）",
    "",
    "## Progress",
    "### Done",
    done,
    "",
    "### In Progress",
    "- （未记录）",
    "",
    "### Blocked",
    "- （未记录）",
    "",
    "## Key Decisions",
    "- （未记录）",
    "",
    "## Next Steps",
    "1. 继续原任务；如需细节请重新读取相关文件。",
    files.length ? "\n文件变动：\n" + files.join("\n") : "",
  ].join("\n");
}

async function __piV49Summarize(entries, opts) {
  opts = opts || {};
  const reserve = typeof opts.reserveTokens == "number" ? opts.reserveTokens : 16384;
  const contextWindow =
    (opts.config && Number(opts.config.contextWindow)) || 128000;
  const prep = __piV49Prepare(entries, Math.max(1024, contextWindow - reserve));
  const lists = __piV49FileLists(prep.fileOps);
  const details = {
    readFiles: lists.readFiles,
    modifiedFiles: lists.modifiedFiles,
    tokensBefore: prep.totalTokens,
    messagesSummarized: prep.messages.length,
    source: "local",
  };
  if (!prep.messages.length)
    return { summary: "", details, usage: void 0 };
  let summary = "";
  if (opts.generate !== false && opts.config && opts.config.model) {
    try {
      const conversation = __piV49Serialize(prep.messages);
      const promptText = `<conversation>\n${conversation}\n</conversation>\n\n${
        opts.customInstructions
          ? __piV49BranchPrompt() + "\n\nAdditional focus: " + opts.customInstructions
          : __piV49BranchPrompt()
      }`;
      summary = await Cg(
        opts.config,
        [{ role: "user", content: promptText, timestamp: Date.now() }],
        __piV49SummarySystemPrompt(),
        opts.signal,
      );
      if (!summary) throw new Error("empty summary");
      details.source = "model";
    } catch (e) {
      summary = "";
      details.source = "local";
      details.error = String((e && e.message) || e);
    }
  }
  if (!summary) summary = __piV49LocalSummary(prep, lists);
  summary = __piV49BranchPreamble() + summary + __piV49FormatFiles(lists);
  return { summary, details, usage: void 0 };
}

function __piV49AppendBranchSummary(t, parentId, fromId, res) {
  return hn(t, {
    type: "branch_summary",
    parentId,
    fromId: fromId == null ? "root" : fromId,
    summary: res.summary,
    details: res.details,
    usage: res.usage,
    fromHook: false,
  });
}

async function __piV49Navigate(t, targetId, opts) {
  opts = opts || {};
  const target = (t.entries || []).find((e) => e.id === targetId);
  if (!target) throw new Error(`Entry ${targetId} not found`);
  const oldLeaf = t.leafId;
  if (targetId === oldLeaf) return { cancelled: false, noop: true };
  const isUserInput =
    (target.type === "message" && target.message?.role === "user") ||
    target.type === "custom_message";
  const newLeafId = isUserInput ? target.parentId : targetId;
  const editorText = isUserInput ? __piV49UserText(target) : void 0;
  let summary = null;
  if (opts.summarize) {
    const collected = __piV49Collect(t, oldLeaf, targetId);
    if (collected.entries.length)
      summary = await __piV49Summarize(collected.entries, {
        config: opts.config,
        signal: opts.signal,
        generate: opts.generate,
        customInstructions: opts.customInstructions,
        reserveTokens: opts.reserveTokens,
      });
  }
  let summaryEntry;
  if (summary && summary.summary) {
    summaryEntry = __piV49AppendBranchSummary(t, newLeafId, oldLeaf, summary);
  } else if (newLeafId === null) {
    (t.leafId = null), (t.updated = Date.now());
  } else {
    (t.leafId = newLeafId), (t.updated = Date.now());
  }
  return { cancelled: false, editorText, summaryEntry };
}

// ── 写入口（供宿主/测试调用） ───────────────────────────────────────────────
function __piV49Append(t, type, payload) {
  const allowed = [
    "message", "system_checkpoint", "compaction", "branch_summary",
    "model_change", "thinking_level_change", "usage", "custom",
    "custom_message", "context_edit", "label", "session_info",
  ];
  if (allowed.indexOf(type) < 0) throw new Error("未知的 session entry 类型：" + type);
  return hn(t, { ...(payload || {}), type });
}

function __piV49RecordModelChange(t, provider, modelId) {
  if (!t || !Array.isArray(t.entries)) return null;
  const chain = mt(t);
  const last = chain.length ? chain[chain.length - 1] : null;
  if (last && last.type === "model_change" && last.provider === provider && last.modelId === modelId)
    return last;
  const entry = hn(t, {
    type: "model_change",
    provider: String(provider || ""),
    modelId: String(modelId || ""),
  });
  try {
    pt(t).catch(() => {});
  } catch (e) {}
  return entry;
}

function __piV49ContextEdit(t, targetId, replacement) {
  if (
    replacement !== null &&
    (typeof replacement != "object" ||
      !("content" in replacement) ||
      (typeof replacement.content != "string" && !Array.isArray(replacement.content)))
  )
    throw new Error("Context edit replacement 必须是 null 或包含 string/array content");
  const target = (t.entries || []).find((e) => e.id === targetId);
  if (!target) throw new Error(`Entry ${targetId} not found`);
  if (!mt(t).some((e) => e.id === targetId))
    throw new Error(`Entry ${targetId} is not on the active branch`);
  const role = target.type === "message" ? target.message?.role : "custom";
  let content = replacement && replacement.content;
  if (
    replacement !== null &&
    (role === "assistant" || role === "toolResult") &&
    typeof content == "string"
  )
    content = [{ type: "text", text: content }];
  return hn(t, {
    type: "context_edit",
    targetId,
    replacement: replacement === null ? null : { content },
  });
}

function __piV49Label(t, targetId, label) {
  if (!(t.entries || []).some((e) => e.id === targetId))
    throw new Error(`Entry ${targetId} not found`);
  return hn(t, { type: "label", targetId, label: label || void 0 });
}

// ── slash 命令 ──────────────────────────────────────────────────────────────
function __piV49Cmd(text) {
  const m = String(text == null ? "" : text).trim().match(/^\/(tree|fork|clone)(?:\s+([\s\S]*))?$/);
  if (!m) return null;
  return { name: m[1], args: (m[2] || "").trim() };
}

function __piV49Resolve(t, arg) {
  const raw = String(arg == null ? "" : arg).trim();
  const a = raw.replace(/^#/, "").replace(/^id:/, "");
  if (!a) return null;
  const chain = mt(t);
  if (/^\d+$/.test(a)) {
    const i = parseInt(a, 10);
    return i >= 1 && i <= chain.length ? chain[i - 1] : null;
  }
  return (t.entries || []).find((e) => e.id === a) || null;
}

function __piV49UserMessages(t) {
  const out = [];
  mt(t).forEach((e, i) => {
    if (e.type === "message" && e.message?.role === "user") {
      const text = __piV49Text(e.message.content);
      if (text) out.push({ entry: e, text, index: i + 1 });
    }
  });
  return out;
}

function __piV49ForkPicker(t, users) {
  const rows = users
    .map(
      (u) =>
        `<button class="settings-row" data-action="fork-msg" data-id="${I(u.entry.id)}">${S("git-branch")}<span>#${u.index} ${I(u.text.slice(0, 140))}</span>${S("arrow-right")}</button>`,
    )
    .join("");
  Se(
    "从用户消息派生新会话",
    "选择一条用户消息：新会话只保留到它之前的历史，并把该消息放回输入框，可编辑后重新发送。",
    `<div class="settings-group">${rows}</div>`,
    "fork-picker",
    !0,
  );
}

async function __piV49ForkById(id) {
  const t = $();
  const entry = (t.entries || []).find((e) => e.id === id);
  if (!entry || entry.type !== "message" || entry.message?.role !== "user") {
    C("请选择一条用户消息");
    return;
  }
  await __piV49DoFork(t, entry);
}

async function __piV49DoFork(t, entry) {
  const text = __piV49UserText(entry);
  const fork = __piV49ForkAt(t, entry.parentId, `${t.title} · fork`);
  w.sessions.unshift(fork);
  await pt(fork);
  const copied = await Ep(t.id, fork.id);
  await Jn(fork.id);
  Re();
  const input = E("#prompt");
  if (input && text) {
    input.value = text;
    input.focus();
  }
  C(`已派生新会话${copied ? `（复制 ${copied} 个文件）` : ""}`);
}

async function __piV49TreeCmd(args) {
  if (!j()) return;
  const t = $();
  let parts = String(args == null ? "" : args).trim().split(/\s+/).filter(Boolean);
  const summarize = parts.some((p) => /^(summar|summary|summarize|摘要)$/i.test(p));
  parts = parts.filter((p) => !/^(summar|summary|summarize|摘要)$/i.test(p));
  if (!parts.length) {
    if (summarize) {
      C("用法：/tree summary <序号|节点ID>");
      return;
    }
    Cy();
    return;
  }
  const target = __piV49Resolve(t, parts[0]);
  if (!target) {
    C(`未找到节点：${parts[0]}`);
    return;
  }
  if (target.id === t.leafId) {
    C("已经在该节点");
    return;
  }
  let res;
  try {
    res = await __piV49Navigate(t, target.id, { summarize, config: w.config });
  } catch (e) {
    C(`切换失败：${e && e.message ? e.message : e}`);
    return;
  }
  if (res.cancelled) return;
  U.restore(), await un(), Re(), le();
  if (res.editorText) E("#prompt").value = res.editorText;
  C(res.summaryEntry ? "已切换分支并写入分支摘要" : "已切换分支");
}

async function __piV49ForkCmd(args) {
  if (!j()) return;
  const t = $();
  const users = __piV49UserMessages(t);
  if (!users.length) {
    C("当前分支还没有用户消息");
    return;
  }
  const raw = String(args == null ? "" : args).trim();
  if (!raw) {
    __piV49ForkPicker(t, users);
    return;
  }
  const target = __piV49Resolve(t, raw);
  if (!target || target.type !== "message" || target.message?.role !== "user") {
    C("请选择一条用户消息（/fork <序号|节点ID>）");
    return;
  }
  await __piV49DoFork(t, target);
}

async function __piV49CloneCmd(args) {
  if (!j()) return;
  if (String(args == null ? "" : args).trim()) {
    C("用法：/clone（复制当前节点）");
    return;
  }
  const t = $();
  if (!t.leafId) {
    C("还没有可复制的节点");
    return;
  }
  const clone = __piV49Clone(t);
  w.sessions.unshift(clone);
  await pt(clone);
  const copied = await Ep(t.id, clone.id);
  await Jn(clone.id);
  Re();
  C(`已复制当前会话${copied ? `（复制 ${copied} 个文件）` : ""}`);
}

async function __piV49RunCmd(cmd) {
  if (!cmd) return;
  if (cmd.name === "tree") return __piV49TreeCmd(cmd.args);
  if (cmd.name === "fork") return __piV49ForkCmd(cmd.args);
  if (cmd.name === "clone") return __piV49CloneCmd(cmd.args);
}

// 宿主 API（控制台/测试可驱动）
try {
  if (typeof window !== "undefined") {
    window.__piSessionV49 = {
      TYPE: MARK,
      append: __piV49Append,
      modelChange: __piV49RecordModelChange,
      contextEdit: __piV49ContextEdit,
      label: __piV49Label,
      branchSummary: __piV49AppendBranchSummary,
      collect: __piV49Collect,
      prepare: __piV49Prepare,
      summarize: __piV49Summarize,
      navigate: __piV49Navigate,
      clone: __piV49Clone,
      forkAt: __piV49ForkAt,
      cmd: __piV49Cmd,
      runCmd: __piV49RunCmd,
      project: __piV49ProjectEntry,
      toPiEntry: __piV49ToPiEntry,
      treeText: __piV49TreeText,
    };
  }
  if (typeof globalThis !== "undefined") {
    globalThis.__piSessionEntriesV49 = true;
  }
} catch (e) {}
"""


def apply(src: str) -> str:
    if "function __piV49ProjectEntry(" in src:
        return src
    anchors = [
        ("HN", HN_OLD),
        ("OR", OR_OLD),
        ("GM", GM_OLD),
        ("KM", KM_OLD),
        ("WM", WM_OLD),
        ("FC", FC_OLD),
        ("DC", DC_OLD),
        ("TREE", TREE_OLD),
        ("BRANCH", BRANCH_OLD),
        ("FORK_ACTION", FORK_ACTION_OLD),
    ]
    for name, anchor in anchors:
        n = src.count(anchor)
        if n != 1:
            raise SystemExit(f"锚点 {name} 命中 {n} 次（应为 1），拒绝打补丁")
    # 顺序：先做短锚点，避免长锚点被替换后包含关系变化
    src = src.replace(HN_OLD, HN_NEW, 1)
    src = src.replace(OR_OLD, OR_NEW, 1)
    src = src.replace(GM_OLD, GM_NEW, 1)
    src = src.replace(KM_OLD, KM_NEW, 1)
    src = src.replace(WM_OLD, WM_NEW, 1)
    src = src.replace(FC_OLD, FC_NEW, 1)
    src = src.replace(DC_OLD, DC_NEW, 1)
    src = src.replace(TREE_OLD, TREE_NEW, 1)
    src = src.replace(BRANCH_OLD, BRANCH_NEW, 1)
    src = src.replace(FORK_ACTION_OLD, FORK_ACTION_NEW, 1)
    src = src + "\n" + HELPERS
    for must in (
        "function __piV49ProjectEntry(",
        "function __piV49ToPiEntry(",
        "function __piV49Navigate(",
        "function __piV49RunCmd(",
        "window.__piSessionV49 = {",
        "if (__v49cmd) {",
        "__piV49RecordModelChange($(), pid || w.activeProviderId, t);",
    ):
        if must not in src:
            raise SystemExit(f"标记缺失：{must!r}")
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
    print(f"markers: {MARK}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
