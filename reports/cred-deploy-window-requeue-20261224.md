CRED-DEPLOY-WINDOW-REQUEUE-DONE

# 6246 部署窗 queueExhausted 分型 + inbox requeue 标记（2026-12-24）

## 交付

排队预算在 cred 面仍不可用（部署重建窗）时耗尽的终局，与普通无候选耗尽分型，
inbox blocked 带 requeue 标记供 successor 补派消费。不动排队预算（常量/env/
waitBudget 函数体零改动），不动 successor 消费端，不动部署配置。

冻结 schema 落地：

- 部署窗终局（仅 hold 因 deadline 到期且到期复探 cred 面仍不可用）：
  `error_code=dispatch_queue_exhausted_cred_deploy_window`（上游帧 data、任务
  终局、decision、inbox 四处一致），`stop_reason=<error_code>_blocked`，
  inbox `marker=<error_code>_blocked`、`requeue=true`（bool）、
  `classification="deploy-window"`，`recoverable` 保持 false。
- 普通终局：旧码 `dispatch_queue_exhausted` 不变，inbox 无 requeue/
  classification 字段。

判死因走类型化状态，不做字符串匹配（main.go 拼进 rejected 的
"credential plane deploy window" 文案不参与判定）：

- runner 新字段 `credDeployWindowExhausted`（main.go，仅状态字段）。
- `holdForCredPlane`（cred_deploy_hold.go）：deadline 到期时复探 cred 面，
  仍不可用才置位；到期恰恢复走 resume 清除；hold 恢复、ctx 取消（等待中/
  轮次头/到期复探前三处）一律清除；cred 面本就可用/非延迟模式清除。
- `awaitAdmission`（deferred.go）每轮入口清除上一轮分型，不跨轮次粘性
  （曾 hold 后恢复再普通耗尽 = 普通终局）。
- `queueExhausted`（deferred.go）只认类型化状态且 ctx 未取消时分型，
  四处 error_code 同源同值。
- `noteMigrationBlockedClassified`（migrate_inbox.go）：分型版才写
  requeue/classification；既有 `noteMigrationBlocked`（迁移、repo-probe
  调用方）走无标记版，标记不串过去。

## 文件清单

- `cmd/acp-remote/cred_deploy_hold.go`（改：分型常量 + hold 置位/清除/到期复探）
- `cmd/acp-remote/deferred.go`（改：awaitAdmission 清除 + queueExhausted 分型）
- `cmd/acp-remote/migrate_inbox.go`（改：分型版 inbox 写入）
- `cmd/acp-remote/main.go`（改：runner 状态字段一处）
- `cmd/acp-remote/cred_deploy_window_requeue_test.go`（新增黑盒测试）
- `reports/cred-deploy-window-requeue-20261224.md`（本报告）

基线 `internal/lanelledger/tasks.go`（beta overlay）未动、未打包。

## 红 / 绿（fail-first，黑盒）

新测试走 `runQueuedDispatch` 终局，断言上游帧 data、任务终局、decision、
inbox 恰一条 + 身份（lane_id/external_id）匹配。fixture：不存在的 unix
socket / 缺失 lease token 文件 + `BRIDGE_LANE_ID` + `BRIDGE_STATE_DIR=
t.TempDir()` + `BRIDGE_DISPATCH_WAIT=700ms` 短预算。

- P1 socket 全程缺失 → 新码 + inbox requeue=true/classification/身份匹配。
- P2 lease token 缺失 → 同断言。
- N1 普通无候选耗尽 → 旧码 + 无标记。
- N2 hold 后恢复再普通耗尽 → 旧码 + 无标记。
- N3 hold 中 ctx 取消 → 旧码 + 无标记。

红（基线 + 新测试，`~/workspace/tmp-spawn11-c10/red.log`，完整命令 + rc）：
P1/P2 在断言处红（旧码 dispatch_queue_exhausted），N1/N2/N3 绿，rc=1。
绿（实现后，`green.log`）：5/5 PASS，rc=0。

PASS_TO_PASS（`p2p.log`，flock 包裹，GOCACHE/GOPATH/GOTMPDIR 全在
`~/workspace/tmp-spawn11-c10/` 内）：指定 8 个既有测试 + 新测试 5 个 =
13/13 PASS，rc=0；`go vet ./cmd/acp-remote/` vet_rc=0。

## 指标差值

- 部署窗可恢复标记率：0/2 → 2/2（P1 socket 缺失、P2 lease token 缺失，
  本地夹具计数）。
- 误标率：0/3（N1 普通耗尽、N2 恢复后再耗尽、N3 ctx 取消均无标记）。
- frames/eth：UNKNOWN。本地夹具未部署，无帧流/网卡计量窗，不填 0。

## 登记面

- 上游帧：JSON-RPC error data `error_code/stop_reason/recoverable`。
- 任务终局：tasklog end 记录 `error_code`（endAttempt 同源）。
- decision：dispatch-decision.log `stage=spawn outcome=fail error_code=...`。
- inbox：lane-inbox blocked 事件 `error_code/marker/requeue/classification`
  + lane_id/external_id 身份。

## 未闭环

- successor 消费端不在本包：requeue/classification 只登记，补派消费另行接线。
- 身份 env（BRIDGE_LANE_ID 等）缺失时不写 inbox（既有残余，未改）：此时
  上游帧/任务/decision 仍带新码，但无 inbox 标记可供补派。
- 未部署、未真行验收：线上部署窗终局真行 UNKNOWN，待合并部署后以真
  session 终局 + inbox 事件复核。
