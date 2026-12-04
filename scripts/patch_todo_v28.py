#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v28 可视化任务清单扩展补丁（确定性 / 可回滚 / 幂等 / 默认不挂载）

目标：把 Claude Code 风格的 Task list 卡片（✓ 完成 / spinner 进行中 / ○ 待办，
可折叠、随任务推进实时更新）做成纯新增、可插拔、可回测的扩展。

设计约束（对齐 DESIGN_TODO.md + 用户「不默认挂载」要求）：
  - 纯新增：不改 v10 `todo` 工具、不改 HookBus 内核、不改 __pcThink/__pcFold、
    不改工具结果渲染。新增平行实现 __piTodo* / todo_write / pi-todo 卡片。
  - 默认不挂载（关键）：新增 manifest id="todo-visual"，enabled:false, trusted:false。
    `todo_write` 工具默认不进 agent.state.tools。只有显式 register+trust+enable
    "todo-visual"（或调用便捷 API window.__piTodo.enable()）后才 attach。
    未启用时，工具清单与回退基线逐字节一致 —— 零扩展等价。
  - 单一事实源：状态只在 HookBus "todo" 命名空间保存一份；
    todo_write.execute → patchState("todo") + emit("todo:change") + render。
  - 有界安全：条数/长度上限、别名归一化、版本乱序丢弃、HTML 转义。
  - 可插拔：window.__piTodo 宿主 API + setFactory，供预览/回测驱动。

四个唯一锚点（均已核对 count==1）：
  A. __piTodoTool 定义之后 → 注入 __piTodo IIFE + __piTodoWriteTool + manifest
  B. __piLongTaskAttach 定义之后 → 注入 window.__piTodoAttach
  C. register() 的 long-task attach 判断 → 扩展为 todo-visual
  D. enable() 的 long-task attach 判断 → 扩展为 todo-visual

用法：
  python3 scripts/patch_todo_v28.py \
      --src tests/fixtures/legacy-index/index-bce50394f8.js \
      --out public/assets/ --html public/index.html \
      --css tests/fixtures/legacy-index/index-7282b95bd7.css
"""
import argparse
import hashlib
import sys
from pathlib import Path

MARK = "__piTodoVisualV28"

# ── 锚点 A：紧跟 __piTodoTool 定义之后的 `};\n\nfunction Rs(t, e) {` ──
OLD_A = '''    return de("已更新长程任务清单：\\n" + snap, { items: list });
  },
};

function Rs(t, e) {'''

NEW_A = r'''    return de("已更新长程任务清单：\n" + snap, { items: list });
  },
};

// ── v28: 可视化任务清单扩展（默认不挂载，纯新增）────────────────────────
// 状态只在 HookBus "todo" 命名空间保存一份；todo_write 仅在 todo-visual
// 扩展被显式 register+trust+enable（或 window.__piTodo.enable()）后挂载。
const __PI_TODO_MAX_ITEMS = 30, __PI_TODO_MAX_TEXT = 200, __PI_TODO_MAX_FORM = 120;
const __PI_TODO_STATUS = { pending: 1, in_progress: 1, completed: 1 };
function __piNormTodoStatus(v) {
  let s = String(v == null ? "" : v).toLowerCase().trim();
  if (s === "doing" || s === "running" || s === "in-progress" || s === "in progress" || s === "active") s = "in_progress";
  else if (s === "done" || s === "finished" || s === "complete" || s === "✓" || s === "x") s = "completed";
  else if (s !== "pending" && s !== "in_progress" && s !== "completed") s = "pending";
  return s;
}
function __piTodoEsc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
function __piNormalizeTodo(args, prev) {
  const a = args && typeof args === "object" ? args : {};
  const op = a.op === "update" || a.op === "clear" ? a.op : "replace";
  const P = prev && typeof prev === "object" ? prev : { items: [], version: 0 };
  let items = [];
  if (op === "update" && Array.isArray(P.items)) items = P.items.slice().map((x) => Object.assign({}, x));
  let raw = op === "clear" ? [] : (Array.isArray(a.items) ? a.items : []);
  const keyOf = (it) => (it && typeof it.id === "string" && it.id)
    ? "id:" + it.id : "tx:" + String((it && it.text) || "").trim().toLowerCase();
  const seen = new Set();
  for (const r of raw) {
    const o = r && typeof r === "object" ? r : { text: String(r) };
    const text = String(o.text == null ? "" : o.text).slice(0, __PI_TODO_MAX_TEXT);
    if (!text) continue;
    const item = {
      id: (typeof o.id === "string" && o.id) ? o.id : text,
      text: text,
      activeForm: String(o.activeForm == null ? "" : o.activeForm).slice(0, __PI_TODO_MAX_FORM),
      status: __piNormTodoStatus(o.status),
      note: String(o.note == null ? "" : o.note).slice(0, __PI_TODO_MAX_TEXT),
      updatedAt: Date.now(),
    };
    const k = keyOf(item);
    const idx = items.findIndex((x) => keyOf(x) === k);
    if (idx >= 0) items[idx] = item; else { items.push(item); seen.add(k); }
    if (items.length >= __PI_TODO_MAX_ITEMS) break;
  }
  // 去重兜底（同 id 或同 text 保留最后一次）
  const out = [], idx = new Map();
  for (const it of items) { const k = keyOf(it); if (idx.has(k)) out[idx.get(k)] = it; else { idx.set(k, out.length); out.push(it); } }
  return { items: out, version: (P.version || 0) + 1, updatedAt: Date.now(), source: "tool" };
}
function __piTodoGet() {
  try {
    const s = __piHookBus.getState("todo", "global") || {};
    return s.state && Array.isArray(s.state.items)
      ? s.state : { items: [], version: 0, updatedAt: 0, source: "none" };
  } catch (e) { return { items: [], version: 0, updatedAt: 0, source: "none" }; }
}
function __piTodoCommit(state) {
  try { __piHookBus.patchState("todo", { state: state }); } catch (e) {}
  try { __piHookBus.emit("todo:change", state); } catch (e) {}
  try { if (typeof window !== "undefined" && window.__piTodoRender) window.__piTodoRender(state); } catch (e) {}
  return state;
}

// 可视化任务清单工具（默认不挂载；见 __piTodoVisualManifest）。
const __piTodoWriteTool = {
  name: "todo_write",
  label: "任务清单",
  description: "维护可视化任务清单（Task list 卡片）。items 为 [{text,status,activeForm?}]，status 取 pending|in_progress|completed；op=replace|update|clear，默认 replace。用于让 Task list 卡片随任务进度实时更新。",
  parameters: {
    type: "object",
    properties: {
      op: { type: "string", enum: ["replace", "update", "clear"], description: "默认 replace" },
      items: { type: "array", items: { type: "object", properties: {
        text: { type: "string" },
        status: { type: "string", enum: ["pending", "in_progress", "completed"] },
        activeForm: { type: "string" },
      }, required: ["text"] } },
      note: { type: "string" },
    },
    required: ["items"],
  },
  async execute(y, f) {
    const prev = __piTodoGet();
    const state = __piNormalizeTodo(f, prev);
    __piTodoCommit(state);
    const done = state.items.filter((x) => x.status === "completed").length;
    const brief = state.items.map((x) =>
      (x.status === "completed" ? "✓" : x.status === "in_progress" ? "◐" : "○") +
      (x.status === "in_progress" && x.activeForm ? x.activeForm : x.text)
    ).join("  ");
    return de("任务清单(" + done + "/" + state.items.length + ")：\n" + brief, { state: state });
  },
};

// manifest 默认关闭：enabled/trusted 均为 false → 默认不挂载 todo_write。
const __piTodoVisualManifest = {
  id: "todo-visual", apiVersion: 1, enabled: false, trusted: false,
  state: { scope: "global", persist: false }, hooks: [],
};

// 宿主 API + 卡片渲染（纯新增，挂到 window，供工具/预览/回测驱动）。
(function () {
  let factory = null;
  const subs = [];
  function emitChange(state) { subs.slice().forEach((fn) => { try { fn(state); } catch (e) {} }); }
  try { __piHookBus.on("todo:change", emitChange); } catch (e) {}

  function defaultRender(state) {
    if (typeof document === "undefined") return;
    const host = document.querySelector(".pi-cards");
    if (!host) return;
    let card = host.querySelector("details.pi-todo");
    if (!card) {
      card = document.createElement("details");
      card.className = "pi-think pi-todo";
      card.open = true; // 未完成保持展开（对齐截图）；全部完成后下方 setTimeout 自动折叠
      card.innerHTML = '<summary><span class="pi-ico">▤</span>' +
        '<span class="pi-name">Task list</span>' +
        '<span class="pi-status" data-count="0/0">0/0</span>' +
        '<span class="pi-chev">›</span></summary><div class="pi-body"></div>';
      host.appendChild(card);
    }
    const cur = Number(card.getAttribute("data-version") || 0);
    if (state.version < cur) return; // 乱序保护：旧版本不回退
    card.setAttribute("data-version", String(state.version));
    const done = state.items.filter((x) => x.status === "completed").length;
    const st = card.querySelector(".pi-status");
    if (st) { st.textContent = done + "/" + state.items.length; st.setAttribute("data-count", done + "/" + state.items.length); }
    const body = card.querySelector(".pi-body");
    if (body) {
      body.innerHTML = state.items.map((x) => {
        const cls = x.status === "completed" ? "done" : x.status === "in_progress" ? "in_progress" : "pending";
        const ico = x.status === "completed" ? "✓"
          : x.status === "in_progress" ? '<span class="pi-todo-spin" aria-label="进行中"></span>' : "○";
        const txt = x.status === "in_progress" && x.activeForm ? x.activeForm : x.text;
        return '<div class="pi-todo-row ' + cls + '"><span class="pi-todo-ico">' + ico + '</span>' +
          '<span class="pi-todo-text' + (x.status === "in_progress" ? " strong" : "") + '">' +
          __piTodoEsc(txt) + '</span></div>';
      }).join("") || '<div class="pi-todo-empty">暂无任务 · 由 todo_write 维护</div>';
    }
    if (state.items.length && done === state.items.length) {
      card.classList.remove("running");
      setTimeout(function () { card.open = false; }, 3000);
    }
  }
  function doRender(state) {
    state = state || __piTodoGet();
    if (factory) { try { factory(state); return; } catch (e) {} }
    defaultRender(state);
  }
  window.__piTodoRender = doRender;
  window.__piTodo = {
    get: __piTodoGet,
    set: function (s) { return __piTodoCommit(__piNormalizeTodo(Object.assign({}, s || {}, { op: "replace" }), __piTodoGet())); },
    update: function (patches) { return __piTodoCommit(__piNormalizeTodo({ op: "update", items: patches || [] }, __piTodoGet())); },
    clear: function () { return __piTodoCommit(__piNormalizeTodo({ op: "clear" }, __piTodoGet())); },
    subscribe: function (fn) { if (typeof fn === "function") subs.push(fn); return function () { const i = subs.indexOf(fn); if (i >= 0) subs.splice(i, 1); }; },
    render: function (s) { doRender(s); },
    mount: function () { doRender(); },
    unmount: function () { if (typeof document !== "undefined") { const c = document.querySelector("details.pi-todo"); if (c && c.parentElement) c.parentElement.removeChild(c); } },
    setFactory: function (fn) { factory = fn; },
    // 便捷启用：显式 trust+enable todo-visual → 触发 attach（默认不调用）。
    enable: function () {
      try {
        let listed = false;
        try { listed = (__piHookBus.list() || []).some((x) => x && x.id === "todo-visual"); } catch (e) {}
        if (!listed) __piHookBus.register(__piTodoVisualManifest);
        __piHookBus.trust("todo-visual");
        __piHookBus.enable("todo-visual", true);
        return true;
      } catch (e) { return false; }
    },
    disable: function () { try { __piHookBus.enable("todo-visual", false); } catch (e) {} return true; },
  };
})();

function Rs(t, e) {'''

# ── 锚点 B：__piLongTaskAttach 定义之后注入 __piTodoAttach ──
OLD_B = '''    if (typeof window !== "undefined")
      window.__piLongTaskAttach = () => {
        const cur = e.state.tools;
        if (!cur.some((x) => x && x.name === "todo")) e.state.tools = cur.concat([__piTodoTool]);
      };
    return e.subscribe((n) => this.onPiEvent(n)), e;'''

NEW_B = '''    if (typeof window !== "undefined")
      window.__piLongTaskAttach = () => {
        const cur = e.state.tools;
        if (!cur.some((x) => x && x.name === "todo")) e.state.tools = cur.concat([__piTodoTool]);
      };
    if (typeof window !== "undefined")
      window.__piTodoAttach = () => {
        const cur = e.state.tools;
        if (!cur.some((x) => x && x.name === "todo_write")) e.state.tools = cur.concat([__piTodoWriteTool]);
      };
    return e.subscribe((n) => this.onPiEvent(n)), e;'''

# ── 锚点 C：register() 中的 attach 判断 ──
OLD_C = '''    if (id === "long-task" && e.enabled && e.trusted && typeof window !== "undefined")
      try { window.__piLongTaskAttach && window.__piLongTaskAttach(); } catch (err) { warns.push("todo 挂载失败: " + String(err)); }
    emit("hook:register", { id: id, warnings: warnings });'''

NEW_C = '''    if (id === "long-task" && e.enabled && e.trusted && typeof window !== "undefined")
      try { window.__piLongTaskAttach && window.__piLongTaskAttach(); } catch (err) { warns.push("todo 挂载失败: " + String(err)); }
    if (id === "todo-visual" && e.enabled && e.trusted && typeof window !== "undefined")
      try { window.__piTodoAttach && window.__piTodoAttach(); } catch (err) { warns.push("todo-visual 挂载失败: " + String(err)); }
    emit("hook:register", { id: id, warnings: warnings });'''

# ── 锚点 D：enable() 中的 attach 判断 ──
OLD_D = '''      if (id === "long-task" && e.enabled && e.trusted && typeof window !== "undefined")
        try { window.__piLongTaskAttach && window.__piLongTaskAttach(); } catch (err) { warns.push("todo 挂载失败: " + String(err)); }
    }
    re'''

NEW_D = '''      if (id === "long-task" && e.enabled && e.trusted && typeof window !== "undefined")
        try { window.__piLongTaskAttach && window.__piLongTaskAttach(); } catch (err) { warns.push("todo 挂载失败: " + String(err)); }
      if (id === "todo-visual" && e.enabled && e.trusted && typeof window !== "undefined")
        try { window.__piTodoAttach && window.__piTodoAttach(); } catch (err) { warns.push("todo-visual 挂载失败: " + String(err)); }
    }
    re'''

CSS_APPEND = r'''

/* ── v28 todo-visual 可视化任务清单（纯新增，默认不渲染）──────────────── */
.pi-cards details.pi-todo{--pi-todo-ink:var(--ink)}
.pi-cards details.pi-todo .pi-ico{color:var(--pi-brand)}
.pi-cards details.pi-todo .pi-status{display:inline-block;width:auto;height:auto;min-width:34px;padding:0;border-radius:0;background:none;box-shadow:none;animation:none;text-align:right;font-variant-numeric:tabular-nums;color:var(--muted);font-size:12px}
.pi-cards details.pi-todo .pi-body{padding:6px 13px 10px;display:flex;flex-direction:column;gap:2px}
.pi-todo-row{display:flex;align-items:center;gap:9px;min-height:21px;font-size:13.5px;line-height:1.5}
.pi-todo-row .pi-todo-ico{flex:0 0 15px;width:15px;text-align:center;color:var(--muted);font-weight:600}
.pi-todo-row .pi-todo-text{color:var(--muted);min-width:0}
.pi-todo-row .pi-todo-text.strong{color:var(--pi-brand);font-weight:600}
.pi-todo-row.done{opacity:.55}
.pi-todo-row.done .pi-todo-text{text-decoration:line-through}
.pi-todo-row.in_progress .pi-todo-ico{color:var(--pi-brand)}
.pi-todo-spin{display:inline-block;box-sizing:border-box;width:12px;height:12px;border:2px solid var(--hairline);border-top-color:var(--pi-brand);border-radius:50%;animation:piTodoSpin .7s linear infinite;vertical-align:-1px}
.pi-todo-empty{color:var(--muted);font-size:12.5px;padding:4px 0}
@keyframes piTodoSpin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.pi-todo-spin{animation:none}}
'''


def sha10(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()[:10]


def apply_once(s: str, old: str, new: str, tag: str) -> str:
    n = s.count(old)
    if n != 1:
        raise SystemExit(f"[FAIL] {tag} 锚点数量={n}，应为 1")
    return s.replace(old, new, 1)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--html", required=True)
    ap.add_argument("--css", required=True)
    args = ap.parse_args()

    import re
    src = Path(args.src); out = Path(args.out)
    html_path = Path(args.html); css_path = Path(args.css)

    # 幂等：以 index.html 当前引用的主 JS 为准判断是否已打过补丁。
    cur_html = html_path.read_text(encoding="utf-8")
    m = re.search(r"index-[a-f0-9]{10}\.js", cur_html)
    if m and "v28: 可视化任务清单扩展" not in src.read_text(encoding="utf-8"):
        cur_js = out / m.group(0)
        if cur_js.exists() and "v28: 可视化任务清单扩展" in cur_js.read_text(encoding="utf-8"):
            print(f"[SKIP] index.html 已引用打过补丁的产物 {m.group(0)}")
            return 0

    s = src.read_text(encoding="utf-8")
    if "v28: 可视化任务清单扩展" in s:
        print("[SKIP] 基线已含 v28 todo-visual 补丁")
        return 0

    patched = s
    for tag, old, new in [("A", OLD_A, NEW_A), ("B", OLD_B, NEW_B),
                          ("C", OLD_C, NEW_C), ("D", OLD_D, NEW_D)]:
        patched = apply_once(patched, old, new, tag)
        print(f"[ANCHOR-{tag}] OK")

    post = {
        "幂等标记": "v28: 可视化任务清单扩展" in patched,
        "工具定义": 'name: "todo_write"' in patched,
        "manifest 默认关闭": 'id: "todo-visual", apiVersion: 1, enabled: false, trusted: false' in patched,
        "宿主 API": "window.__piTodo = {" in patched,
        "便捷 enable": "enable: function ()" in patched,
        "attach 注入": "window.__piTodoAttach = () =>" in patched,
        "register 接线": 'if (id === "todo-visual" && e.enabled && e.trusted' in patched,
        "escape 转义": "function __piTodoEsc(s)" in patched,
        "乱序保护": "if (state.version < cur) return;" in patched,
        "spinner": "pi-todo-spin" in patched,
        "旧 todo 工具保留": 'name: "todo"' in patched and "__piLongTaskAttach" in patched,
        "内核未受影响": "function register(m)" in patched and "chain(point, original, feed)" in patched,
        "零扩展快返回锚点保留": "no_handlers" in patched,
        "无 import.meta": "import.meta" not in patched,
    }
    for k, v in post.items():
        print(f"[{'POST-OK' if v else 'POST-FAIL'}] {k}")
    if not all(post.values()):
        print("后置校验失败", file=sys.stderr); return 2

    new_name = f"index-{sha10(patched.encode('utf-8'))}.js"
    (out / new_name).write_text(patched, encoding="utf-8")

    html = html_path.read_text(encoding="utf-8")
    if src.name not in html:
        print(f"[FAIL] index.html 未找到 {src.name}", file=sys.stderr); return 2
    html_path.write_text(html.replace(src.name, new_name), encoding="utf-8")

    css = css_path.read_text(encoding="utf-8")
    if "v28 todo-visual 可视化任务清单" not in css:
        css_path.write_text(css + CSS_APPEND, encoding="utf-8")
        print("[CSS] 追加 pi-todo 样式")
    else:
        print("[CSS] 已存在，跳过")

    print("[OK] v28 todo-visual 补丁完成（默认不挂载）")
    print(f"  基线: {src.name}")
    print(f"  产物: {new_name}")
    print(f"  sha256: {hashlib.sha256(patched.encode()).hexdigest()}")
    print(f"  index.html -> {new_name}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
