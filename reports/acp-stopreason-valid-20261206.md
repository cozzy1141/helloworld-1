# ACP stopReason 合法性修复（fix/acp-stopreason-valid-20261206）

状态：进行中（skeleton checkpoint）

## 背景
- 用户 2026-12-06 20:37 报 ACP 协议错误：codeg 反序列化拒绝 stopReason "error"（合法集仅 end_turn/max_tokens/max_turn_requests/refusal/cancelled）。
- 根源：2026-11-25 提交 0d6e275 让 pi-acp 终局错误以 "error" 结算。

## 计划
1. pi-acp prompt 终局错误改抛 JSON-RPC error（-32603），cancel 并发仍 cancelled；审计全部可达 stopReason。
2. pump 守卫（internal/sessionclient）：最终转发出口校验/改写 stopReason。
3. bundle 租约重建 + 三处 repin（分支-only）。
4. 全仓 go test 双侧对称差 0。

（详见最终报告）