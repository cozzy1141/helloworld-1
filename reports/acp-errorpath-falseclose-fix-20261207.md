# acp-remote 错误路径假关修复（fix/acp-errorpath-falseclose-20261207）

Status: 完成机制核对 / 缺口补齐 / 回归测试（终稿证据见下节）

- 分支：`fix/acp-errorpath-falseclose-20261207`（base origin/main `ba61d69`）
- 远端（显式，未从租约文件推断）：`https://github.com/stickland1101/bridge`
- WIP 起点：`b5f7f5b5f6322b2096452b8273eb97a40f302946`（+62/−1，turnretry.go）
- Gate0（本轮复核）：`mkdir -p ~/.config/git` + 从 `/work/credstage` 复制凭据并
  `chmod 600` 后，`git ls-remote https://github.com/stickland1101/bridge` rc=0
  （main `ba61d69…`，目标分支 `b5f7f5b…`）；凭据值未记录。

## 机制（已钉死）

1. pi 的「Pi auto-retry exhausted; the turn failed」与 provider_freeblock
   终局消息只是**单次 LLM 调用级**失败信号，不是 agent 循环终局。
2. pi-acp/pump 在 `settleTurn` 里立即以 JSON-RPC error 结算 `session/prompt`；
   出口守卫把非法 stopReason 改写为 `-32603`，codeg 记 `turn_end=rejected`
   并把会话标成 cancelled。
3. 同一 `settleTurn` 还发 `session_info_update running:false`，但约 1 秒后
   `agent_thought_chunk` 恢复并持续产出数千行——会话实际仍在跑，用户侧
   显示后台，即假关。错误路径的 `running:false` 不可信。
4. conv 4054 自身五次假关（rejected turn_end 后转录持续增长）；
   stopReason 解析崩溃已根除、end_turn 路径假关 0/20，本缺陷只在错误路径
   **结算时机**。

## 设计（WIP 机制保留，本轮核对后补齐缺口）

- pump settle-grace 扩展到 `error`/`rejected`：当
  `hasPiRetryEvidenceLocked() + sawToolCall + L4 未接管` 时，由
  `holdGraceLocked` 暂缓结算，不注入 continue（agent 已自行续跑）。
- 错误路径扣留打 `graceErrPath=true`：`running:false` 终局行对其不可信，
  只刷新静默窗；可见 fatal 文本也只显形、不当场放行结算。
- 释放条件仅 180s 静默 / 30min 上限 / cancel 后 5s / session-end；放行仍走
  出口守卫，保持合法 JSON-RPC error（S6 不回归）。
