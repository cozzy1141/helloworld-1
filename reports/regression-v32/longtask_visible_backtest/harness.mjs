
function Ha() {
  return [
    {
      id: "safe-delete",
      name: "删除保护",
      enabled: !0,
      trusted: !0,
      kind: "before-tool",
      prompt: "工作区删除保护开启：delete 工具被阻止。",
      config: { denyTools: ["delete"] },
    },
    {
      id: "concise",
      name: "精简上下文",
      enabled: !0,
      trusted: !0,
      kind: "context",
      group: "context-budget",
      priority: 10,
      defaultOnV22: !0,
      prompt: "工具大输出被请求级截断，原会话保留。",
      config: { maxToolChars: 5e3 },
    },
    {
      id: "review",
      name: "交付自检",
      enabled: !0,
      trusted: !0,
      kind: "prompt",
      prompt:
        "生成产物后检查文件是否实际写入、路径是否正确、交互是否实现。报告已经验证和未验证的部分，不夸大结果。",
    },
    {
      id: "compact",
      name: "上下文压缩",
      enabled: !0,
      trusted: !0,
      kind: "prompt",
      origin: "builtin",
      prompt:
        "上下文压缩（compact）默认开启，参考 Claude Code 的 auto-compact：对话接近上下文上限时，把较早的轮次压缩成结构化摘要，保留用户目标、关键决策、文件路径、未完成任务与工具结果要点；压缩后从摘要继续，不重复已完成的工作，也不丢失正在进行的任务细节。用户手动触发压缩时同样按此结构输出摘要。",
    },
    {
      id: "long-task",
      name: "长程任务",
      enabled: !1,
      trusted: !1,
      kind: "context",
      group: "context-budget",
      priority: 90,
      trustLabel: "需显式信任",
      prompt: "长程任务模式：用 todo 工具维护分步清单并按进度推进；上下文接近上限时优先压缩为结构化摘要（目标/决策/路径/未完成项）；给出终答前核对清单与产物证据。",
      config: {},
    },
  ];
}
function merge(t) {
  const n = {};
  (n.extensions = (() => {
        const V21_BUILTIN = ["compact", "long-task"];
        const cur = t.extensions?.length ? t.extensions : Ha();
        const have = new Set(cur.filter((x) => x && x.id).map((x) => x.id));
        const missing = Ha().filter((x) => V21_BUILTIN.indexOf(x.id) >= 0 && !have.has(x.id));
        const merged = missing.length ? cur.concat(missing) : cur;
        // v22：concise 默认由关改为开。只对从未迁移过（无 defaultOnV22 标记）的
        // 内置 concise 做一次性升级；用户之后手动关闭因标记已存在，不会被再次覆盖。
        const V22_DEFAULT_ON = ["concise"];
        return merged.map((x) =>
          x && V22_DEFAULT_ON.indexOf(x.id) >= 0 && !x.defaultOnV22
            ? { ...x, enabled: !0, trusted: !0, defaultOnV22: !0 }
            : x,
        );
      })());
  return n.extensions;
}
const resolverSrc = "__RESOLVER_PLACEHOLDER__";
const cases = [{"name": "old_session_adds_longtask", "snapshot": [{"id": "safe-delete", "name": "删除保护", "enabled": true, "trusted": true, "prompt": "删除保护", "kind": "before-tool"}, {"id": "concise", "name": "精简上下文", "enabled": false, "trusted": false, "prompt": "精简工具输出", "kind": "context"}, {"id": "review", "name": "交付自检", "enabled": true, "trusted": true, "prompt": "核对产物证据", "kind": "prompt"}, {"id": "compact", "name": "上下文压缩", "enabled": true, "trusted": true, "prompt": "上下文压缩默认开启", "kind": "prompt", "origin": "builtin"}]}, {"name": "empty_snapshot_uses_ha", "snapshot": []}, {"name": "already_has_all_no_dup", "snapshot": [{"id": "safe-delete", "name": "删除保护", "enabled": true, "trusted": true, "prompt": "删除保护", "kind": "before-tool"}, {"id": "concise", "name": "精简上下文", "enabled": false, "trusted": false, "prompt": "精简工具输出", "kind": "context"}, {"id": "review", "name": "交付自检", "enabled": true, "trusted": true, "prompt": "核对产物证据", "kind": "prompt"}, {"id": "compact", "name": "上下文压缩", "enabled": true, "trusted": true, "prompt": "上下文压缩默认开启", "kind": "prompt", "origin": "builtin"}, {"id": "long-task", "name": "长程任务", "enabled": false, "trusted": false, "prompt": "长程"}]}, {"name": "user_edited_compact_preserved", "snapshot": [{"id": "safe-delete", "name": "删除保护", "enabled": true, "trusted": true, "prompt": "删除保护", "kind": "before-tool"}, {"id": "compact", "name": "上下文压缩", "enabled": false, "trusted": false, "prompt": "上下文压缩", "kind": "prompt", "origin": "builtin"}]}, {"name": "custom_ext_untouched", "snapshot": [{"id": "safe-delete", "name": "删除保护", "enabled": true, "trusted": true, "prompt": "删除保护", "kind": "before-tool"}, {"id": "concise", "name": "精简上下文", "enabled": false, "trusted": false, "prompt": "精简工具输出", "kind": "context"}, {"id": "review", "name": "交付自检", "enabled": true, "trusted": true, "prompt": "核对产物证据", "kind": "prompt"}, {"id": "compact", "name": "上下文压缩", "enabled": true, "trusted": true, "prompt": "上下文压缩默认开启", "kind": "prompt", "origin": "builtin"}, {"id": "user-custom", "name": "自定义", "enabled": true, "trusted": true, "prompt": "自定义提示"}]}, {"name": "concise_user_closed_not_overridden", "snapshot": [{"id": "concise", "name": "精简上下文", "enabled": false, "trusted": false, "prompt": "用户主动关闭", "kind": "context", "defaultOnV22": true}]}];
const out = [];
for (const c of cases) {
  const t = { extensions: c.snapshot };
  const merged = merge(t);
  out.push({
    name: c.name,
    ids: merged.map((x) => x.id),
    longtask: (() => { const x = merged.find((z) => z.id === 'long-task'); return x ? {enabled:!!x.enabled, trusted:!!x.trusted, group:x.group, priority:x.priority} : null; })(),
    conciseGroup: (() => { const x = merged.find((z) => z.id === 'concise'); return x ? (x.group||null) : null; })(),
    conciseState: (() => { const x = merged.find((z) => z.id === 'concise'); return x ? {enabled:!!x.enabled, trusted:!!x.trusted, migrated:!!x.defaultOnV22} : null; })(),
    userExtKept: merged.some((z) => z.id === 'user-custom'),
    compactEnabledPreserved: (() => { const x = merged.find((z) => z.id === 'compact'); return x ? !!x.enabled : null; })(),
  });
}
console.log(JSON.stringify(out, null, 2));
