# acp-remote 错误路径假关修复（fix/acp-errorpath-falseclose-20261207）

Status: 进行中（骨架检查点）

- 分支：`fix/acp-errorpath-falseclose-20261207`（基于 origin/main `ba61d69`）
- Gate0：`git ls-remote https://github.com/stickland1101/bridge main` rc=0（`ba61d69…`）
- 缺陷：pi 报告「Pi auto-retry exhausted; the turn failed」时 pi-acp/pump 立即以
  JSON-RPC error 结算 session/prompt，codeg 记 turn_end=rejected 并标 cancelled，
  但 pi agent 循环并未真正结束（rejected 后 1s 起 agent_thought_chunk 恢复、持续
  数千行）。
- 本报告随里程碑（定位结算点 / 修复落码 / 测试通过 / 终稿）逐节充实并 push。

ACP-ERRORPATH-FALSECLOSE-INPROGRESS
