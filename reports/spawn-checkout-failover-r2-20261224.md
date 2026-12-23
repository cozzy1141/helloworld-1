# spawn checkout/lease-token candidate failover R2 (8501/8502 -> 本支)

- marker: `SPAWN-CHECKOUT-FAILOVER-R2-DONE`
- 分支: `fix/spawn-checkout-candidate-failover-r2-20261224`
- 基线: `origin/beta` @ `5931b059c79067a595474a9cf7bb20c22e70f0e5`（ls-remote 实核）
- 目标: 只推本分支；不推 beta/main，不碰 judgment lane；合入由 merge 批执行。
- 代码提交: `f24dff25`（主修复）、`cc9cea7d`（共享 token reader 校验 + 状态单测）；结算报告提交见分支最终头。
- 最终分支头 / refspec / 传输量级: 见文末“最终核头”；push 只走 `pushurl`，显式 refspec
  `HEAD:refs/heads/fix/spawn-checkout-candidate-failover-r2-20261224`；fetch 0（未 clone/fetch，
  复用共享 worktree/对象），push 字节量级 **UNKNOWN**（git 未报告，不猜）。

## Gate0 / 仓绑定

- `hostname` = `iZt4ne9ksbcci0hfki66o3Z`（非控制面 `hcss-ecs-47d5`），`/work` 存在，
  `/work/bridge-wt-spawn-precheck-20261224` 可读写；未 BLOCKED。
- `git ls-remote origin refs/heads/beta refs/heads/main`：
  - `5931b059c79067a595474a9cf7bb20c22e70f0e5 refs/heads/beta`
  - `bec55ff956deb43240b501df46101376568baf18 refs/heads/main`（未动 main）
- origin fetch = `https://github.com/stickland1101/bridge.git`（`promisor=true`、
  `partialclonefilter=tree:0`）；pushurl = `https://code.stickland.top/v1/.../github/stickland1101/bridge.git`。
  未把 broker 写成 fetch 源，未用 insteadOf 绕行，未全量 clone/fetch，未用 `--no-filter`/`--unshallow`/`--find-object`/bulk blob。
- 本路工作树 `/work/bridge-wt-spawn-precheck-20261224`；未改 `/work/bridge` 主工作树。

## 源支核对（旧支未续做，按 beta 重解）

- 旧支 `fix/spawn-checkout-candidate-failover-20261224` 远端不存在（ls-remote 无此 ref）；
  本地头 `bec55ff9`（同 `origin/main`）包含 beta 为祖先，但树与 beta 完全一致
  （`15c1d16a...`，内容 diff 为空）⇒ 无独有内容可续，按任务书从 beta 重做最小实现。
- 旧支文件已保留在 `/tmp/spawn-r2-ref/`（未入库）；本支重写并修正了旧补丁中
  `token=<redacted>` 污染路径的问题：决策日志字段统一用 `leasefile=`，token 值永不落日志。

## 修复语义（单点分类 + 预检跳过 + 明确终点）

- 新增 `cmd/acp-remote/spawn_candidate_precheck.go`：
  - `classifySpawnCandidateIssue` 是唯一 transient/permanent 分类点；只有探测不确定
    (`spawn_checkout_probe_unknown`) 为 transient 且不淘汰候选；确认缺 checkout
    (`spawn_checkout_missing`)、缺/坏/未映射 lease token
    (`spawn_lease_token_missing/invalid/unmapped`)、repo 绑定失败
    (`spawn_repo_binding_failed`)、凭据配置非法 (`spawn_credential_config_invalid`)
    均为 permanent。
  - 候选选择前先做只读预检：按 repo/workdir 解析 checkout 与 parent lease token 文件；
    permanent 缺陷直接跳过该候选，不调用 `endAttempt`、不打开 spawn breaker、不等待退避、
    不消耗 transient 重试预算；只有 transient-only 发现记录可见日志但保留候选。
  - 所有候选均被预检拒绝时，`spawnCandidateUnavailable` 返回 `stepFatal`，
    `error_code=spawn_candidate_unavailable`，并点名 repo / checkout / leasefile /
    issue 与候选列表，不再落到 `dispatch_queue_exhausted`/NOEXT 无声终点。
  - token 校验复用 `readLeaseTokenFile`（0600 普通文件、非 symlink、单 token、非空）；
    只校验不记录 token 值。
- `cmd/acp-remote/cred_dispatch.go`：抽出共享 `resolveDispatchRepo`，dispatch 与预检
  共用同一 repo 绑定口径，避免两套解析漂移。
- `cmd/acp-remote/main.go`：`runTargets` 候选选择前接入预检；全候选预检失败走
  `spawnCandidateUnavailable`。
- 判定面（judgment lane）未改；只改 spawn 候选预检与凭据 repo 解析复用。

## fail-first（红 -> 绿）

夹具：`cmd/acp-remote/spawn_candidate_precheck_acceptance_test.go`
（`TestAcceptanceSpawnPrecheckMissingCheckoutAndTokenSkipsWithoutBudgetBurn`），
只使用父提交已有 helper，父提交可编译；复现 8502：两个候选的 checkout 目录缺失 +
parent lease token 文件缺失，要求预检跳过不烧预算并明确报 `spawn_candidate_unavailable`。

- 红（修复前树）：
  - 命令：`go test ./cmd/acp-remote -run '^TestAcceptanceSpawnPrecheckMissingCheckoutAndTokenSkipsWithoutBudgetBurn$' -count=1 -v`
  - rc=1；日志 `/tmp/spawn-r2-failfirst.log`。原文关键行：
    `stage=checkout outcome=not_ready error_code=checkout_not_ready ... reason=工作区目录不存在`
    `stage=checkout outcome=fail error_code=dispatch_queue_exhausted ... reason=transient_retry_budget_exhausted`
    `--- FAIL: TestAcceptanceSpawnPrecheckMissingCheckoutAndTokenSkipsWithoutBudgetBurn (0.25s)`
- 绿（本支）：
  - 同一命令 -> rc=0；日志 `/tmp/spawn-r2-green2.log`；关键原文：
    `stage=spawn outcome=skip error_code=spawn_lease_token_missing ... leasefile=... class=permanent`
    `stage=spawn outcome=skip error_code=spawn_checkout_missing ... checkout=... class=permanent`
    `stage=spawn outcome=fatal error_code=spawn_candidate_unavailable repo=stickland1101/colab-lab.git; checkout=...; leasefile=...`
    `--- PASS: TestAcceptanceSpawnPrecheckMissingCheckoutAndTokenSkipsWithoutBudgetBurn (0.02s)`
  - 断言同时确认无 `dispatch_queue_exhausted` / `transient_retry_budget_exhausted` /
    `checkout_backoff`，且两个 backend 的 spawn breaker 未打开。
- 单测：`go test ./cmd/acp-remote -run '^(TestSpawnCandidateIssueClassificationSingleSource|TestPrecheckSpawnCandidateLeaseTokenStates)$' -count=1 -v`
  -> rc=0（分类单点、缺 token / 权限非 0600 / 空 token / 有效 token 状态）；日志 `/tmp/spawn-r2-precheck-unit.log`。

## PASS_TO_PASS

- acp-remote 关键面（正常 spawn / lane_notify / four-repo 读 / 401 短路 / 既有 checkout 修复）：
  `go test ./cmd/acp-remote -run '^(TestCheckoutGatePartialCloneRepairsMissingFourRepos|TestCheckoutGateReadyLeaseSkipsCloneRepair|TestCheckoutOriginProbeShortCircuitsWithoutCredential|TestCheckoutOriginProbeStillRunsWithCredential|TestIssueDispatchFourReposBindTheirOwnLease|TestMigrationProbeDeterministic401Terminal|TestAcceptanceSpawnPrecheckMissingCheckoutAndTokenSkipsWithoutBudgetBurn|TestSpawnShapeRemoteSessionCwdSkipsLocalMirrorPushAndAllows)$' -count=1 -v`
  -> rc=0，8/8 PASS，`ok .../cmd/acp-remote 1.505s`；日志 `/tmp/spawn-r2-p2p-acp.log`。
  其中 `TestMigrationProbeDeterministic401Terminal` 确认 401 仍确定性短路；判定 lane 相关测试未改。
- lane_notify inbox：`python3 deploy/test_lane_notify_inbox.py` -> rc=0，`Ran 19 tests in 0.465s OK`；日志 `/tmp/spawn-r2-lane-notify.log`。
- four-repo 精确租约读写：`go test ./internal/credbroker -run '^TestExactRepoFourRepoLeaseReadWriteE2E$' -count=1 -v`
  -> rc=0，`--- PASS: TestExactRepoFourRepoLeaseReadWriteE2E (1.28s)`；日志 `/tmp/spawn-r2-fourrepo.log`。
- 额外回归（spawn/checkout/cred/dispatch 既有路径 14 项，其中 2 项 smoke 在未设 SMOKE_ACP_BIN 时 SKIP）：
  `go test ./cmd/acp-remote -run '^(TestArtifactSpawnOASingleCandidateExit3BackoffRequeue|TestArtifactSpawnOADualCandidateExit3FallsOverAndBreakersFirst|TestCheckoutNotReadySpawnOANonFatalBackoffRequeue|TestArtifactSpawnOAConfigInvalidFatalNamed|TestSpawnBudgetF1PrepDelayDoesNotConsumeReadyBudget|TestSpawnBudgetF2CanceledContextNeverNextOrBreaker|TestSpawnBudgetF3DeadAdapterQueueClassified|TestCredDispatchLeaseModeUsesParentBindingNotSchedulerLease|TestCredDispatchLeaseModeRefusesUnboundParent|TestDispatchRepoProbeTransientSwitchesLeaseAndRetries|TestDispatchRepoProbeTransientRetryBounded|TestDispatchRepoProbeMissingFailsClosedWithoutRetry|TestSmokeRealBinarySpawnBudgetF1|TestSmokeRealBinarySpawnBudgetF3)$' -count=1 -v`
  -> rc=0，前 12 项 PASS（最后两项在未设 `SMOKE_ACP_BIN` 时按既有逻辑 SKIP；随后在“冒烟”节设置后真实运行 PASS）；日志 `/tmp/spawn-r2-regression.log`（含 checkout_not_ready 非 fatal 退避路径未回归）。

## 冒烟（修改模块 cmd/acp-remote 真实启动 + 真实 API 调用）

- 构建：`go build -o /tmp/spawn-r2-smoke/acp-remote ./cmd/acp-remote` -> rc=0；日志 `/tmp/spawn-r2-build-final.log`。
- 真二进制入口：`/tmp/spawn-r2-smoke/acp-remote -h` -> rc=0；首行 `Usage of acp-remote:`；日志 `/tmp/spawn-r2-smoke-h-final.log`。
- 真二进制失败路径（写真实 decision log/tasks.jsonl）：
  `HOME=/tmp/spawn-r2-smoke/home /tmp/spawn-r2-smoke/acp-remote -adapter /bin/true -config /tmp/spawn-r2-smoke/nonexistent.json -cwd /tmp`
  -> rc=1；原文：
  `[dispatch-decision] ... stage=spawn outcome=fail error_code=config_load_failed backend=spawn exit=1 err=加载配置 ...`
  `[acp-remote] SPAWN-GATE-FAIL ... error_code=config_load_failed exit=1`
  `acp-remote: 加载配置 /tmp/spawn-r2-smoke/nonexistent.json: open ...: no such file or directory`
  日志 `/tmp/spawn-r2-smoke-badcfg-final.log`；同时落盘 `/tmp/spawn-r2-smoke/home/.local/state/bridge/{dispatch-decision.log,tasks.jsonl}`。
- 真二进制 spawn 失败转移冒烟（真实进程 + fake lease 真实 HTTP API）：
  `SMOKE_ACP_BIN=/tmp/spawn-r2-smoke/acp-remote go test ./cmd/acp-remote -run '^(TestSmokeRealBinarySpawnBudgetF1|TestSmokeRealBinarySpawnBudgetF3)$' -count=1 -v`
  -> rc=0，`--- PASS: TestSmokeRealBinarySpawnBudgetF1 (0.61s)`、`--- PASS: TestSmokeRealBinarySpawnBudgetF3 (0.20s)`，
  `ok .../cmd/acp-remote 0.835s`；日志 `/tmp/spawn-r2-realbinary-smoke-final.log`。
- 预检关键路径由上述 fail-first 绿测覆盖：真实 `runTargets` -> 真实 decision log ->
  `spawn_candidate_unavailable`（非纯构建/单测）。

## 登记面

- registry/env：无新增 env、无新增 registry/config 键、无新依赖。可观测面为既有
  `dispatch-decision.log` 的加法字段：`stage=spawn outcome=skip|fatal`、
  `error_code=spawn_{checkout_missing,lease_token_missing,lease_token_invalid,lease_token_unmapped,repo_binding_failed,credential_config_invalid,candidate_unavailable}`、
  `repo=` / `checkout=` / `leasefile=` / `class=` / `detail=`；token 值不入日志。
- 双写面：无新增双写。预检只读 checkout/lease token 文件，唯一写入是既有
  `dispatch-decision.log` 单写者（`r.decisionf`）与既有 tasks.jsonl 收尾；不写远端、不写 DB。
- 与在飞/已结算未合支重叠：
  - 旧支 `fix/spawn-checkout-candidate-failover-20261224` @ `bec55ff9`（本地，远端不存在）：
    树与 beta 相同、无独有内容，不续做、不删除。
  - `fix/cred-helper-direct-fetch-r7-20261223` @ `27a7034f`、
    `fix/wsync-four-repo-checkout-20261223` @ `0f7bf14b`、
    `docs/spawn-folder-landing-r2-20261223` @ `bf580c5c` 均已为 `origin/beta` 祖先（已结算在基线内，无未合重叠）。
  - 本地 refs 扫描未发现其他支相对 beta 改动 `cmd/acp-remote/main.go` 或
    `cmd/acp-remote/cred_dispatch.go`；未 fetch 的远端支未逐支展开比对（UNKNOWN），不猜。
- schema/表登记：无。不涉及数据库表/字段/迁移；改动仅 Go 代码、决策日志字段与测试。

## 全流程（资源与生命周期）

| 资源 | 建立 | 生命周期/释放 |
| --- | --- | --- |
| 候选 checkout 探测 Exec（`probeCheckoutFacts`，只读 `/bin/sh -c`） | 每个候选选择前 1 次 | `context.WithTimeout(ctx, 15s)` + `defer cancel()`；同步返回，不保留后台进程/连接 |
| parent lease token 文件读取（`readLeaseTokenFile`） | 每个候选预检 1 次 | `os.Lstat` + `os.ReadFile` 自动关闭 fd；仅内存校验，token 值不落日志/不双写 |
| 预检缺陷列表 `[]*spawnCandidateDefect` | `precheckSpawnCandidate` 栈/堆分配 | 同步随 `runTargets` 返回或 fatal 释放，无全局缓存 |
| 决策日志 `dispatch-decision.log` | 既有 `r.decisionf` 追加写 | 每条 issue / 终点一行；既有 writer 生命周期，无新增常驻句柄；`tasklog.RedactSecrets` 兜底 |
| 验收/单测临时目录与 fake lease HTTP | `t.TempDir()`、`newFakeLease`/`newOARunner` | 测试结束 `t.Cleanup`/`defer` 关闭 server、清理临时目录 |
| 真二进制冒烟进程与 scratch | `/tmp/spawn-r2-smoke/acp-remote` + 隔离 HOME | 子进程由测试/命令等待退出；fake lease server 随测试关闭；scratch 在仓库外，不入库 |

## 新问题

无阻塞/里程碑级新问题；未发现需即时 `lane_notify(blocked|milestone)` 的事项。
（说明：本会话工具集没有 MCP `lane_notify` 工具，且默认 `~/.local/state` 父目录为
root-owned；已按文档用同仓 `deploy/lane_inbox.py --backfill-done` 写真实 lane-inbox
done 事件，最终 head 以 `git ls-remote` 与 done 事件的 commit 字段为准。）

## 最终核头

- 推送后 `git ls-remote origin refs/heads/fix/spawn-checkout-candidate-failover-r2-20261224`
  与本地 `HEAD` 一致，且相对 `origin/beta` 独有提交 > 0（代码提交 2 个 + 本报告提交）；
  具体 SHA 以推送后 ls-remote 回执及 lane_inbox done 事件为准，不在此自引用。
- 未推 beta / main；未改 judgment lane。

SPAWN-CHECKOUT-FAILOVER-R2-DONE
