
const handler = (ctx, st, o) => {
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
      }).join("\n");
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
    };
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
const cases = [{"name": "tool_round_skip", "ctx": {"turnResult": {"toolResults": [{"ok": true}], "context": {"messages": [{"role": "toolResult", "content": [{"type": "text", "text": "some output"}]}]}}}, "st": {}, "opts": {}, "base_msg_count": 1}, {"name": "final_no_evidence_continue", "ctx": {"turnResult": {"toolResults": [], "context": {"messages": [{"role": "assistant", "content": [{"type": "text", "text": "任务完成"}]}]}}}, "st": {}, "opts": {"maxRetries": 1, "requirePaths": ["/workspace/"]}, "base_msg_count": 1}, {"name": "write_path_hit", "ctx": {"turnResult": {"toolResults": [], "context": {"messages": [{"role": "toolResult", "content": [{"type": "text", "text": "已写入 /workspace/report.md"}]}]}}}, "st": {}, "opts": {"maxRetries": 1, "requirePaths": ["/workspace/"]}, "base_msg_count": 1}, {"name": "written_keyword_hit", "ctx": {"turnResult": {"toolResults": [], "context": {"messages": [{"role": "toolResult", "content": [{"type": "text", "text": "File written successfully at result.md"}]}]}}}, "st": {}, "opts": {"maxRetries": 1, "requirePaths": ["/workspace/"]}, "base_msg_count": 1}, {"name": "custom_path_hit", "ctx": {"turnResult": {"toolResults": [], "context": {"messages": [{"role": "toolResult", "content": [{"type": "text", "text": "saved to /data/out.json"}]}]}}}, "st": {}, "opts": {"maxRetries": 1, "requirePaths": ["/data/"]}, "base_msg_count": 1}, {"name": "preview_required_missing", "ctx": {"turnResult": {"toolResults": [], "context": {"messages": [{"role": "toolResult", "content": [{"type": "text", "text": "已写入 /workspace/a.md"}]}]}}}, "st": {}, "opts": {"maxRetries": 1, "requirePaths": ["/workspace/"], "requirePreview": true}, "base_msg_count": 1}, {"name": "preview_required_hit", "ctx": {"turnResult": {"toolResults": [], "context": {"messages": [{"role": "toolResult", "content": [{"type": "text", "text": "已写入 /workspace/a.md 并 preview 预览"}]}]}}}, "st": {}, "opts": {"maxRetries": 1, "requirePaths": ["/workspace/"], "requirePreview": true}, "base_msg_count": 1}, {"name": "circuit_break", "ctx": {"turnResult": {"toolResults": [], "context": {"messages": [{"role": "assistant", "content": [{"type": "text", "text": "final"}]}]}}}, "st": {"deliveryChecks": 1}, "opts": {"maxRetries": 1}, "base_msg_count": 1}, {"name": "string_content_evidence", "ctx": {"turnResult": {"toolResults": [], "context": {"messages": [{"role": "toolResult", "content": "written /workspace/x.md ok"}]}}}, "st": {}, "opts": {"maxRetries": 1, "requirePaths": ["/workspace/"]}, "base_msg_count": 1}];
const out = [];
for (const c of cases) {
  const ctx = c.ctx;
  const st = JSON.parse(JSON.stringify(c.st || {}));
  let patch;
  try { patch = handler(ctx, st, c.opts || {}); } catch (e) { patch = { __throw: String(e) }; }
  out.push({
    name: c.name,
    action: patch.action || null,
    msgs_delta: ((ctx && ctx.turnResult && ctx.turnResult.context && Array.isArray(ctx.turnResult.context.messages))
      ? ctx.turnResult.context.messages.length : 0) - c.base_msg_count,
    deliveryChecks: st.deliveryChecks || 0,
    injected: (patch.action === 'continue') ? (ctx.turnResult.context.messages.slice(-1)[0].content.slice(0, 30)) : null,
  });
}
const ft = __piLongTaskManifest.hooks.filter((h) => h.point === 'finishTurn');
console.log(JSON.stringify({
  cases: out,
  finishTurnUses: ft.map((h) => h.use),
  finishTurnPriorities: ft.map((h) => h.priority),
  deliveryOpts: (ft.find((h) => h.use === 'delivery-check') || {}).opts,
}, null, 2));
