# bridge acp-remote pump settle 宽限层（第二层防御）

- 分支：`fix/acp-pump-settle-grace-20261206`（基线 `fix/acp-terminal-display-20261206 @d744cbf`，分支-only，不合 main、不部署）
- 状态：骨架检查点（实现进行中）

## 合入顺序与发布车

0.1.26 发布车合入顺序：FI → termdisplay (`fix/acp-terminal-display-20261206`) → 本层 (`fix/acp-pump-settle-grace-20261206`)；合入时 rebase 到当时 main。

## 机制（计划）

在 `internal/sessionclient` 既有 `TurnRetrier` 扣响应机制上扩展（不新造平行状态机），状态随 TurnRetrier 生命周期存活（跨 serve 重连/迁移，acp-remote 复用同一 writer/retrier）。

- 触发：本 turn 出现 pi 重试证据（`Retrying (attempt N/M` / `Retry finished, resuming.` / `_meta.piAcp` 重试字段）且 stopReason ∈ {end_turn, empty} 且 tool_call≥1 → 扣住 session/prompt 响应，不注入 continue，继续转发后续 session/update。与 L4 空转重试路径互斥（无实质产出走既有 L4）。
- 释放（任一命中、只放行一次、原请求 id 与原 stopReason 不变）：(1) 终局信号 session_info_update 且 _meta.piAcp.running==false；(2) 静默窗 QuietWindow 默认 180s（BRIDGE_SETTLE_GRACE_QUIET）；(3) 总扣留上限 30min（BRIDGE_SETTLE_GRACE_CAP）；(4) session/cancel 到达：转发 cancel，等终局信号至多 5s 后放行；(5) adapter 退出/传输死亡随既有 result 路径处置（Flush 放行不悬挂）。
- 日志：扣留开始/释放原因（terminal/quiet/cap/cancel）+ prompt id + 扣留时长。

## 验收（计划）

确定性测试（禁 sleep/retry/Skip 糊弄时序，fake clock + 帧注入范式）：

1. 重试横幅+tool_call+end_turn → 响应被扣；+10s 更新被转发且仍扣；running=false → 只放行一次、id/stopReason 不变。
2. 重试横幅+end_turn、无后续更新 → 静默窗到期放行。
3. 无重试横幅 → 响应立即直通。
4. 重试横幅+无 tool_call+end_turn → 走既有 L4 continue 路径，宽限层不触发。
5. 扣留期 cancel → cancel 被转发且扣住响应放行。
6. 总上限到期 → 放行。
7. empty+横幅+tool_call → 同样扣留。
8. 扣留期 serve 重连 → 状态存活、不重复放行。

全仓 go test 双侧失败集对称差 0（基线为 termdisplay 分支头同步重跑，不预设）。

## step6 判据（真会话重试注入）

横幅后全程 prompting、真完成只发一次 turn_end、扣留日志原因=terminal。

## 进展

- Gate0：显式远端 ls-remote rc=0；凭据 helper=store（0600，值不输出）；骨架先推。
