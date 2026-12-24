# shadow 退出六项二值清单 2026-12-25（03:40 证据包）

判据总则：PASS 须二值 verdict + 真行句柄（命令+rc/DB 行/日志原文）；到期无二值 = FAIL 升 P0；FAIL 须 handle+owner+next_deadline。取证命令只写形状，本包不执行（禁并发 SSH，单路串行归 owner）。

## 中间截止 12:00（两个）
1. **InstaBox cred 认领**（owner 主会话）：cred 入密钥库句柄（cred://cloud/instabox 可解析、明文不落盘）。逾期 = canary 不启动，18:00 直接记 FAIL 关闭 shadow。
2. **trunk 入口裁决**（owner 主会话）：admin-land 接线 / CLI 为正式入口二选一写明，不并行双入口。未裁决 = 续 FAIL P0。

## 已逾期三项（12-24 18:00，升 P0 中）
- **trunk** FAIL 有 successor：PASS 须入口入 beta/main 树 + 一支真实待合支经入口合入（ls-remote beta 头前进含源支祖先）+ 未过门支被拒负例。取证形状：`git ls-remote beta` 头对账、admin 面探针非 404+鉴权拒绝。owner 主会话，裁决 12:00、接线+一班真走另定截止。
- **branch-delete** UNKNOWN：真删已 PASS（8516 130/130），缺常驻 enforce。PASS 须现网 env 回读 GATE/TRUE=enforce 态 + 已合支常驻路径真删 ls-remote=0 + 未合支被拒。取证形状：单路 SSH `docker inspect <容器> --format '{{range .Config.Env}}...'` grep GATE/TRUE。owner 主会话，截止今日 12:00 出回读结论。
- **channel-health** UNKNOWN：代码消费 PASS，缺生产真行。PASS 须最近 15min decision log 真行（时间/channel/判定/消费动作）+ router 侧拒绝行同窗对账。取证形状：单路 SSH 查 timer/容器 ticker + state 文件 mtime + 日志尾窗。owner 主会话，截止今日 12:00。

## 今日 18:00 到期三项
- **InstaBox**：PASS 须 1 路真 session 跑通（注册 backend=instabox、转录双快照增长、turn_end 结算）→ 切流；FAIL 条件：cred 12:00 未认领 / canary session 未启动 / 启动失败 → 关闭 shadow 写明。取证形状：判定器 04-instabox-canary 对真行输出 + session 转录句柄。owner 主会话。
- **routing 单池**：PASS 须生产 sched.json 含 dynamic_pools=["colab"] 回读 + DYN-APPLIED/DYN-ROUTE 真行 + decision log 消费行。FAIL：18:00 无真行。取证形状：单路 SSH 读 sched.json + grep DYN- 日志窗。owner 主会话/§2.2。
- **dash 切 DB**：PASS 须 db_read_shadow applied=true + diff 收敛（逐池 diff=0 或点名残差）+ per-pool 对账 + transcripts status=ok live>0（经 ui-proxy 认证查 /api/state）。FAIL：18:00 applied 仍 false。取证形状：dash 日志 db-read-shadow 行 + 认证 /api/state 原文。owner U1 dash 侧聊。

## 18:00 判定动作
keeper/主会话把真行句柄填回 evidence JSON 跑 `shadow_exit_gate.py`：overall PASS rc0 才算退出；任一 FAIL rc1 逐项点名 owner+新截止，不顺延无判定。
