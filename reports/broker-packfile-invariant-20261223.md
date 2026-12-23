# broker 永不代理 packfile 不变量入测试（20261223）

- 分支：`feat/broker-packfile-invariant-test-20261223`
- 基线：`origin/beta@4572fd034`（开工 `ls-remote` 核实；原支当时不存在，无同题双合）
- 目标 marker：`BROKER-PACKFILE-INVARIANT-DONE` - **未声明（BLOCKED-DEP）**
- 状态：**BLOCKED-DEP**。测试已入仓并复现现网形态失败；使不变量成立所需的 cred 改动不在本支，也未合入 beta。

## 契约

PLAN §0：broker 只 mint / 鉴权 / `ref_allow`，packfile 永不经 broker/控制面。

- fetch 直连上游（单仓短时 token），broker 不转发 `upload-pack` pack；
- push 经 broker 只做 ref 更新，`receive-pack` pack 段为 0 字节；
- 直连 fetch `rc=0`，broker push 仍能更新允许的 ref。

## 交付物

- `internal/credbroker/packinvariant_test.go`（build tag `packinvariant`）：复用真实 `git-http-backend` 上游 + 真实 broker HTTP server + 记录跳，测量 broker 实际转发的 `upload-pack` 响应体与 `receive-pack` pack 段。
- `scripts/acceptance/broker-packfile-invariant-20261223/{run.sh,README.md}`：`--self-test` 要求现网形态（FAIL_TO_PASS 红、PASS_TO_PASS 绿）；`--strict` 是 cred 改动后的验收门。
- 本报告。

## Fail-first 证据（现网形态）

```
$ ./scripts/acceptance/broker-packfile-invariant-20261223/run.sh --self-test
== broker packfile invariant (self-test) ==
cmd: go test -tags packinvariant ./internal/credbroker/ -run '^TestPackfileInvariant$' -count=1 -v
=== RUN   TestPackfileInvariant
=== RUN   TestPackfileInvariant/DirectFetchRC0
=== RUN   TestPackfileInvariant/PushViaBrokerRefUpdate
=== RUN   TestPackfileInvariant/BrokerForwardedPackBytesZero
    packinvariant_test.go:194: broker forwarded upload-pack pack data: requests=4 response_bytes=515, want 0/0
    packinvariant_test.go:197: broker forwarded receive-pack pack data: requests=1 pack_bytes=281, want 0/0
--- FAIL: TestPackfileInvariant (6.40s)
    --- PASS: TestPackfileInvariant/DirectFetchRC0 (1.35s)
    --- PASS: TestPackfileInvariant/PushViaBrokerRefUpdate (2.10s)
    --- FAIL: TestPackfileInvariant/BrokerForwardedPackBytesZero (2.96s)
FAIL
FAIL	github.com/stickland1101/bridge/internal/credbroker	6.490s
SELF_TEST_OK current-shape FAIL_TO_PASS is red, PASS_TO_PASS is green
rc=0
```

现网形态根因：`internal/credbroker/gitrelay.go` 的 `handleReceivePack` 在解析/鉴权/ancestry 后 `g.forward(...)` 整个 body（含 pack），`upload-pack` 默认分支也逐字节转发上游响应。这正是本测试要禁止的形态。

## PASS_TO_PASS 证据

同一 e2e 夹具中的既有行为（默认 build，未加 tag）：

```
$ go test ./internal/credbroker/ -run 'TestE2ECloneFetchPushPartial|TestE2EGitTrafficBytesAudited|TestDirectFetch|TestE2EDenyMatrix' -count=1 -v -timeout 300s
--- PASS: TestDirectFetchMintNarrowingJWTClaimsCacheAndRevoke (1.76s)
--- PASS: TestDirectFetchBatchRevokeSettlesTokens (1.95s)
--- PASS: TestDirectFetchDefaultOffAndMethodAuth (4.30s)
--- PASS: TestDirectFetchRepoIDRequiresExactOwnerRepo (0.00s)
--- PASS: TestDirectFetchDefaultRepoIDsAreOwnerQualified (0.00s)
--- PASS: TestE2ECloneFetchPushPartial (9.13s)
--- PASS: TestE2EGitTrafficBytesAudited (2.73s)
--- PASS: TestE2EDenyMatrix (19.59s)
PASS
ok  	github.com/stickland1101/bridge/internal/credbroker	39.836s
rc=0
```

## 登记面清单

| 面 | 结论 |
|---|---|
| registry/env 登记 | **无**。纯测试+验收脚本，不新增 env/flag/registry 条目，不改部署配置。 |
| 双写面 | **无**。不写 DB/审计/状态，不引入第二写者。 |
| 与在飞/已结算未合支文件重叠 | **无文件重叠**：本支只新增 `packinvariant_test.go` 与 `scripts/acceptance/...`。语义重叠：`feat/cred-broker-mirror-singleflight-20261223`（在飞，未合）改 `internal/credbroker/gitrelay.go` 并新增 `gitmirror.go`，其 mirror 直接向 lane 提供 pack，与本不变量冲突；在该支收敛前不得据此宣称不变量成立。 |
| schema/表登记 | **无**。不建表、不迁移、不登记 schema。 |

## 冒烟（修改模块 + 确切命令 + rc/原文）

- 模块：`internal/credbroker`（真实 git 客户端 ↔ 真实 broker HTTP server ↔ 真实 `git-http-backend` 上游）。
- 命令：`./scripts/acceptance/broker-packfile-invariant-20261223/run.sh --self-test`
- 结果：`rc=0`，`SELF_TEST_OK current-shape FAIL_TO_PASS is red, PASS_TO_PASS is green`（完整原文见上）。
- 说明：不是 unit/build；真实 clone/fetch/push 全走 HTTP 接口。默认整树门 `go test ./...` 不受影响（文件带 `packinvariant` tag）。

## 新问题

1. **BLOCKED-DEP**：不变量尚未成立。broker 仍转发 `upload-pack` 响应与 `receive-pack` pack；要转绿需要单独 cred 改动（fetch 全走直连、push 只 ref 更新）。本支不假装 DONE。
2. **整包测试超时（UNKNOWN，未归因）**：`go test ./internal/credbroker/ -count=1 -timeout 600s` 在本环境 600s 超时（rc=1，goroutine dump 在 net/http 读等待）。本支新增文件默认 build 不参与，无法由其引起；未验证基线是否同样超时，故不声明 PASS。
3. **lane_notify 不可用**：本 harness 的 `bridge` 无 `lane-notify` 子命令（`bridge --help` 已核），无法即时通知；blocked 状态记录在本报告与验收 README。

## 结算

**BLOCKED-DEP**：fail-first 测试与 PASS_TO_PASS 已入仓，分支头 `c70fc3114`（报告提交前）。目标 marker `BROKER-PACKFILE-INVARIANT-DONE` 未声明；待 cred 改动合入后跑 `run.sh --strict` 转绿再结算 DONE。
