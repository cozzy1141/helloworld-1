
function __piResolveExts(list) {
  const arr = Array.isArray(list) ? list : [];
  const enabled = arr.filter((x) => x && x.enabled && x.trusted);
  if (enabled.length < 2) return { active: enabled, suppressed: [] };
  const prio = (x) => Number(x && x.priority) || 10;
  const activeSet = new Set(enabled);
  const suppressed = [];
  // 1) group 互斥
  const groups = new Map();
  for (const x of enabled) {
    const g = x.group;
    if (!g) continue;
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(x);
  }
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    const order = members.slice().sort((a, b) => prio(b) - prio(a));
    const winner = order[0];
    for (const x of order.slice(1)) {
      if (activeSet.has(x)) { activeSet.delete(x); suppressed.push({ id: x.id, name: x.name, reason: "同组互斥 → " + winner.name }); }
    }
  }
  // 2) prompt 语义去重（归一化：去空白/标点，小写）
  const norm = (s) => String(s || "").replace(/\s+/g, "").replace(/[，。、；：""''（）()《》<>\[\]【】,.!?;:'"()]/g, "").toLowerCase().slice(0, 160);
  const seen = new Map();
  for (const x of enabled) {
    if (!activeSet.has(x)) continue;
    const key = norm(x.prompt);
    if (!key) continue;
    if (seen.has(key)) {
      activeSet.delete(x);
      suppressed.push({ id: x.id, name: x.name, reason: "prompt 重复 → " + seen.get(key) });
    } else seen.set(key, x.name);
  }
  const active = enabled.filter((x) => activeSet.has(x));
  return { active: active, suppressed: suppressed };
}
// 供面板渲染读取「被抑制」清单（不落盘，仅当前会话内存）
function __piSuppressedExts() {
  try { return (__piResolveExts(w && Array.isArray(w.extensions) ? w.extensions : []).suppressed) || []; }
  catch (e) { return []; }
}
// UI 开关联动 HookBus 注册/启停 + todo 工具挂载
function __piSyncLongTask(ext) {
  try {
    if (!ext || ext.id !== "long-task" || typeof window === "undefined") return;
    const bus = window.__piHookBus;
    if (!bus) return;
    const listed = (typeof bus.list === "function" ? bus.list() : []);
    const exists = listed.some((x) => x && x.id === "long-task");
    if (ext.enabled && ext.trusted) {
      if (!exists) {
        const m = JSON.parse(JSON.stringify(__piLongTaskManifest));
        m.enabled = true; m.trusted = true;
        bus.register(m);
      } else {
        if (typeof bus.trust === "function") bus.trust("long-task");
        if (typeof bus.enable === "function") bus.enable("long-task", true);
      }
      if (typeof window.__piLongTaskAttach === "function") window.__piLongTaskAttach();
    } else if (exists && typeof bus.enable === "function") {
      bus.enable("long-task", false);
    }
  } catch (err) {}
}

// v15: compact 内置扩展默认开启，并接管「自动压缩上下文」开关。
// 老状态里还没有该扩展时按开启处理，避免迁移完成前丢失自动压缩能力。
function __piCompactExtEnabled() {
  try {
    if (typeof w === "undefined" || !w || !Array.isArray(w.extensions)) return !0;
    const x = w.extensions.find((e) => e && e.id === "compact");
    return x ? !!(x.enabled && x.trusted) : !0;
  } catch (err) {
    return !0;
  }
}
function cp() {
  return [
    {
      id: "page",
      name: "landing",
      content:
        "请为 {{input}} 制作一个精美、自适应的自包含 HTML 落地页（内联 CSS/JS、无外部依赖），写入 /workspace 下的文件并预览。",
    },
    {
      id: "story",
      name: "story",
      content:
        "请围绕 {{input}} 撰写一篇结构完整、有起承转合的中短篇作品，保存为 /workspace 下的 Markdown 文件。",
    },
  ];
}
function Ga(t, e = "custom") {
  const n = t.match(/^---\s*\n([\s\S]*?)\n---\s*\n/),
    s = (r) =>
      n?.[1]
        .match(new RegExp("^" + r + ":\\s*(.+)$", "m"))?.[1]
        .replace(/^['"]|['"]$/g, "")
        .trim(),
    i =
      s("name") ||
      e
        .replace(/\.[^.]+$/, "")
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, "-");
  if (!/^[a-z0-9_-]+$/.test(i)) throw new Error("Skill 名称只允许小写字母、数字、-、_");
  return {
    id: Fs(),
    name: i,
    description: s("description") || "导入的本地 skill",
    content: t.replace(/^---\s*\n[\s\S]*?\n---\s*\n/, ""),
    enabled: !0,
    disableModelInvocation: s("disable-model-invocation") === "true",
    path: `/skills/${i}/SKILL.md`,
  };
}
const __piLongTaskManifest = {
  id: "long-task", apiVersion: 1, enabled: true, trusted: true,
  state: { scope: "global", persist: false },
  hooks: [
    { point: "getSteeringMessages", use: "counter", priority: 1,
      when: { field: "state.round", op: "!=", value: 1 } },
    { point: "getSteeringMessages", use: "checklist-init", priority: 2,
      when: { field: "state.round", op: "!=", value: 1 },
      opts: { items: [{ role: "user",
        content: "<long_task_hint>长程任务已启用：先用 todo 工具列出分步清单，逐步推进；给出终答前核对清单与产物证据。</long_task_hint>",
        timestamp: 0 }] } },
    { point: "transformContext", use: "summarize", priority: 10,
      opts: { maxChars: 2000, injectTodo: true } },
    { point: "beforeToolCall", use: "step-gate", priority: 10,
      opts: { block: false } },
    { point: "finishTurn", use: "evidence-check", priority: 12,
      opts: { verify: true, maxRetries: 2, expectAny: ["/workspace/", "已写入"] } },
    { point: "finishTurn", use: "delivery-check", priority: 14,
      opts: { maxRetries: 1, requirePaths: ["/workspace/"], requirePreview: false } },
  ],
};
const cases = [{"name": "zero_ext", "exts": []}, {"name": "single_ext", "exts": [{"id": "a", "name": "A", "enabled": true, "trusted": true, "prompt": "p-a"}]}, {"name": "no_group_distinct_prompt", "exts": [{"id": "a", "name": "A", "enabled": true, "trusted": true, "prompt": "prompt alpha"}, {"id": "b", "name": "B", "enabled": true, "trusted": true, "prompt": "prompt beta"}]}, {"name": "group_conflict_longtask_wins", "exts": [{"id": "concise", "name": "精简上下文", "enabled": true, "trusted": true, "prompt": "精简工具输出", "group": "context-budget", "priority": 10}, {"id": "long-task", "name": "长程任务", "enabled": true, "trusted": true, "prompt": "长程清单投影", "group": "context-budget", "priority": 90}]}, {"name": "group_high_priority_wins", "exts": [{"id": "x", "name": "X", "enabled": true, "trusted": true, "prompt": "px", "group": "g", "priority": 5}, {"id": "y", "name": "Y", "enabled": true, "trusted": true, "prompt": "py", "group": "g", "priority": 50}, {"id": "z", "name": "Z", "enabled": true, "trusted": true, "prompt": "pz", "group": "g", "priority": 20}]}, {"name": "prompt_dedup", "exts": [{"id": "a", "name": "A", "enabled": true, "trusted": true, "prompt": "相同的提示词内容", "priority": 30}, {"id": "b", "name": "B", "enabled": true, "trusted": true, "prompt": "相同的提示词内容", "priority": 10}]}, {"name": "disabled_ignored", "exts": [{"id": "a", "name": "A", "enabled": false, "trusted": true, "prompt": "p-a"}, {"id": "b", "name": "B", "enabled": true, "trusted": true, "prompt": "p-b"}]}, {"name": "untrusted_ignored", "exts": [{"id": "a", "name": "A", "enabled": true, "trusted": false, "prompt": "p-a"}, {"id": "b", "name": "B", "enabled": true, "trusted": true, "prompt": "p-b"}]}, {"name": "dedup_punct_and_space", "exts": [{"id": "a", "name": "A", "enabled": true, "trusted": true, "prompt": "交付自检，检查文件 是否写入。", "priority": 20}, {"id": "b", "name": "B", "enabled": true, "trusted": true, "prompt": "交付自检检查文件是否写入", "priority": 5}]}, {"name": "mixed_group_and_dedup", "exts": [{"id": "review", "name": "交付自检", "enabled": true, "trusted": true, "prompt": "给出终答前核对产物证据", "priority": 20}, {"id": "long-task", "name": "长程任务", "enabled": true, "trusted": true, "prompt": "核对产物证据", "group": "verify", "priority": 90}, {"id": "compact", "name": "上下文压缩", "enabled": true, "trusted": true, "prompt": "压缩对话", "group": "context-budget", "priority": 15}, {"id": "concise", "name": "精简上下文", "enabled": true, "trusted": true, "prompt": "精简输出", "group": "context-budget", "priority": 10}]}];
const out = [];
for (const c of cases) {
  const r = __piResolveExts(c.exts);
  out.push({
    name: c.name,
    active: r.active.map((x) => x.id),
    suppressed: r.suppressed.map((x) => x.id + '<-' + x.reason),
  });
}
const mf = __piLongTaskManifest;
console.log(JSON.stringify({
  cases: out,
  manifest: {
    id: mf.id, apiVersion: mf.apiVersion, enabled: mf.enabled, trusted: mf.trusted,
    points: mf.hooks.map((h) => h.point),
    uses: mf.hooks.map((h) => h.use),
    checklistItemIsObject: mf.hooks.some((h) => h.use === 'checklist-init') ?
      (mf.hooks.find((h) => h.use === 'checklist-init').opts.items[0] && typeof mf.hooks.find((h) => h.use === 'checklist-init').opts.items[0] === 'object') : null,
  },
}, null, 2));
