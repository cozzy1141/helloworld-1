# bridge 迁移故障注入修复（3602 FI）合入报告 — 只合入不部署

Status: **IN PROGRESS**（seg0 骨架检查点；双侧对账未完，不推 main）
Lane: merge lane（串行 main 写者，本仓唯一写者；只合入、不部署）
远端（任务显式给定，**未从租约文件推断**）: `https://github.com/stickland1101/bridge.git`
报告路径: `reports/migration-fi-merge-20261206.md`
合入对象: 实施分支 `feat/migration-takeover-retry-20261206` @ `97f30b3a2806682b5ee406d9623c24adf1d1cf9f`（FI-FIX-DONE，conv 3602）
解锁依据: 第6步独立复验 `MIGRATION-FI-STEP6-DONE`，`verify/migration-takeover-retry-20261206` @ `62a0bf72`（双侧对称差 0、真实长跑/stdin offset/ledger 探针 PASS，报告 `reports/migration-fi-step6-relay-20261206.md`）

## seg0 · Gate0 与合入面事实（实测 2026-12-06T01:45Z 起）

| 项 | 结果 |
|---|---|
| 凭据 | `mkdir -p ~/.config/git`；从 `/work/credstage/.git-credentials` 复制到 `~/.config/git/credentials`；`chmod 0600`（397 bytes，`stat` 600）；`git config --global credential.helper store`。凭据值永不打印、永不写入文件或本报告 |
| 连通性 | `git ls-remote https://github.com/stickland1101/bridge.git HEAD refs/heads/main refs/heads/feat/migration-takeover-retry-20261206 refs/heads/verify/migration-takeover-retry-20261206` **rc=0** |
| main（合入前回读） | `7b4adb2c96f30f56a307c8b1153a6b79f3e8e33b`（7b4adb2）— 与任务书预期一致，**未漂移** |
| feat（合入源） | `97f30b3a2806682b5ee406d9623c24adf1d1cf9f`（97f30b3）— 与任务书一致 |
| verify（复验分支现头） | `c3e2495f44a364b53e0a61fd41cb46105dca24d4`（c3e2495）— 比 step6 终稿 `62a0bf72` 多 1 个 docs-only 提交 `docs(migrate-fi-reverify2): Gate0+objects, independent V2/V3/V4 rerun plan`（仅新增复验2计划文档 33 行）；`62a0bf72` 为其父提交、是现头祖先，step6 证据对象未被改写。不构成合入阻塞，本节明记 |
| 取仓 | 独占目录 `/tmp/bridge-migration-fi-merge-20261206-20261206014552`（含 slug+时间戳）；`git clone --filter=tree:0 --no-checkout <显式 URL>`；仅按显式 refspec `fetch` main/feat/verify/gate 分支；未用 raw 全量 clone、未用 `--filter=blob:none`、未用 `fetch --all`；未使用、也禁止 force-push |
| 落点 | hostname（executor）`47c331fcc1c7`；控制面 `hcss-ecs-47d5`（workspace `/home/collin/bridge` ↔ executor `/work/bridge`）；backend 为 pi harness（Tinsel Alpha 部署呈现），HOME=/tmp，2 vCPU |
| 工具链（后续测试用） | 租约内 `/tmp/goroot/bin/go` = `go1.27.4 linux/amd64`，mod cache 预置于 `/tmp/go/pkg/mod`；构建只走本租约，未本地打包 Docker 镜像 |

### 合入面与 rebase（seg0 已执行）

| 项 | 值 |
|---|---|
| merge-base(main, feat) | `f0f697a16d4da83d03f7e14d63e65c1c700774bb`（f0f697a）= feat 基线；main 在其后推进 9 提交（pi-acp settled：`deploy/docker/pi-acp-mcp-patched-dist.js` + 3 份 piacp 报告），feat 在其后推进 10 提交（迁移 FI 修复） |
| 文件面交集 | main 后增量仅 `deploy/docker/pi-acp-mcp-patched-dist.js` + `reports/piacp-settled-*.md` 3 份；feat 增量仅 `cmd/acp-remote/{migrate.go,fatal.go}` + 两份 FI 测试 + `reports/migration-fault-injection-20261206.md` — **文件面不交叠** |
| merge-tree 预演 | `git merge-tree --write-tree origin/main origin/feat/...` → `7ee26d962a09fbda51a5934274fd870e50b29044`，**rc=0、0 冲突** |
| rebase | 新分支 `merge/migration-fi-merge-20261206` 自 feat 头 rebase 到现 main `7b4adb2`：10/10 提交干净重放，rc=0，无冲突、无手工改写；原 feat 分支未改写（不 force-push） |
| 候选头 / 候选树 | `53e2b8636b91475d113d6898b085bbc3582ccd86`（53e2b86）/ 树 `7ee26d962a09fbda51a5934274fd870e50b29044` — 与 merge-tree 预演树**逐字节一致**（main 的 dist.js 新版完整保留并入候选树；候选对 main 的 diff 恢复为 feat 原五文件面 +780/−17） |
| 合入纪律（本 lane 执行口径） | 候选树（rebased，含本报告 seg0 起的 docs 提交）与 main `7b4adb2` **同步双侧全量对账**：同工具链、同命令 `go test ./... -count=1 -json`，逐名失败集对称差 = 0 且双侧计数可对账才允许推 main；若推 main 时非 FF 被拒，停止、以届时远端 main 为新基 **rebase 重跑**双侧对账，不 force-push。长测试分段增量落盘：每段结论追加本报告并逐段 push 到 `merge/migration-fi-merge-20261206` 检查点后再继续 |
| 本 seg0 检查点 | 本提交（骨架）推 `refs/heads/merge/migration-fi-merge-20261206`，push 后 ls-remote 回读（SHA 见最终 §12，本文件内不自引用） |

## seg1 · 候选定向测试（rebased 候选 53e2b86 树 + seg0 报告，租约内 go1.27.4，`GOTOOLCHAIN=local`，`-count=1`）

| 命令 | 结果 |
|---|---|
| `go test ./cmd/acp-remote/ -run 'TestFI' -count=1 -v` | **PASS 7/7**，3.428s（Ledger/CooldownWaited/CooldownSkips/Teardown/RedriveOnce/SurfaceFatalRecoverable/LoadTimeoutRetriesOnSameLease rc=0，2026-12-06T01:52Z） |
| `go test ./cmd/acp-remote/ -run 'Migrat\|Takeover\|Load\|Exhaust' -count=1` | **PASS** ok 25.795s rc=0 |
| `go test ./internal/sessionclient/ -run 'TestPumpTakeoverStdinAckAndOffsetGap\|TestPumpLeaseDeath\|TestPumpTakeover\|TestPumpExecutorDeath\|TestPumpRetryBudget\|TestPumpResume' -count=1 -v` | **PASS** 9 项（含 stdin offset resume+reload 两子测），1.338s rc=0 |
| `go test ./cmd/acp-remote/ -run 'TestMigrationGetsFreshBudgetAfterSecondLeaseDies\|TestMigrationIntegrationDualLeases\|TestMigrationResumesAbortedTailWithTurnEnd\|TestMigrationDoesNotReplayCompletedTurn' -count=1 -v` | **PASS 4/4**（缩放版 budget/uptime），7.657s rc=0 |

**seg1 结论：PASS。** 本段结论随本提交逐段 push 到 merge 分支检查点（长全量测试前落盘）。

## seg2 · 双侧全量对账（候选树 vs main `7b4adb2`）

- 口径：失败集逐名对称差 = 0 才可推 main；包集合、pass/skip 用例名集合同时对账；任一侧计数异常（包数 <40）判 RED。
- 执行端：**GitHub Actions** `migration-fi-gate`（run **47595642661**，分支 `gate/migration-fi-gate-20261206` @ `8f87f74`，event=push）。理由：本租约 2 vCPU 在 seg1 后 loadavg ~12（1min），与 step6 R1 高负载 flake 窗口同类；全量判据改走干净的 Actions `ubuntu-latest` 双 job（base/head 并行独立 job），本机仅 seg1 定向留证。构建未走本地 Docker。
- 冻结对象：base = main `7b4adb2c96f30f56a307c8b1153a6b79f3e8e33b`（树 `83da79a6…`）；head = rebased 候选代码头 `53e2b8636b91475d113d6898b085bbc3582ccd86`（树 `7ee26d96…` = merge-tree 预演树；本报告 docs 提交只叠在其上、不改代码树）。
- 每侧：`go list ./...` 包表 + `node --check deploy/docker/pi-acp-mcp-patched-dist.js` + `go test -count=1 -timeout 1800s -json ./...`，逐名计数由两侧 `gotest.json` artifact 计算。
- 状态：run 47595642661 于双 job 的 full step 速败，经 artifact 取证为 **workflow 脚本 bug**（计数脚本误用 `python3 - <<PY > /tmp/count.py` 执行而非 `cat >` 写入，`sys.argv[1]` 索引错误后 `-e` 中止，全量测试未运行；head 侧 TestFI 定向步在 Actions 亦 PASS 7/7，artifact 15965061172）。该轮判 **INVALID**、不计对账；已修正 gate workflow（`cat > /tmp/count.py`）准备重推 gate 分支触发 R2。

## 后续段落（逐段填充）

- seg1：候选定向测试（TestFI 7 项 + 迁移/takeover 回归面）。
- seg2：双侧全量对账（候选 vs main 7b4adb2，失败集逐名对称差）。
- seg3：合入动作（FF 推 main、回读新头与树）与最终对账结论。
- §9 合入后冒烟任务书（本 lane 不执行）：迁移后 >10 分钟运行 + 租约 kill 故障注入复证；B 案 acp-remote 重建串行提示。
- §12 交付回读。

