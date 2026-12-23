# Merge bridge batch r26 → beta（MERGE-BRIDGE-R26-DONE）

marker: `MERGE-BRIDGE-R26-DONE`

- repo: `bridge`；主 workdir `/work/bridge`；本路 linked worktree
  `/work/bridge-wt-merge-r26-20261224`
- 工作分支: `merge/bridge-batch-r26-20261224`（只处理 beta，未推 main）
- 目标 beta 起点: `f880fcffe614491425630f9e3ba1c1b8b36a94fe`（ls-remote 实核）
- main 起点: `7526cbb0ea002d296a263d1331dfdd67405203d7`（ls-remote 实核；
  本路未推 main）
- 本批候选: 8509/8510 `fix/bridge-db-backup-retention-20261224`
  `ff072f9fc212fab68ad50a1e817c87f0f9027fd3`
- 结论: **源支缺结算报告/marker/冒烟结果节，按规则跳过点名，不硬合；本批仅入结算报告。**

## 0. Gate0 / 仓绑定

- `hostname` = `iZt4ne9ksbcci0hfki66o3Z`（非控制面 `hcss-ecs-47d5`）；未在控制面构建。
- `origin` fetch = `https://github.com/stickland1101/bridge.git`；pushurl = broker
  `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`；
  `credential.helper=!cred-git-helper`。未记录任何凭据值。
- `df -h /work`：`/dev/vda3` 20G，已用 17G，可用 1.6G（92%）。未触碰生产备份文件。
- 写报告前 `git ls-remote origin refs/heads/beta refs/heads/main
  refs/heads/fix/bridge-db-backup-retention-20261224` 实核：
  - beta = `f880fcffe614491425630f9e3ba1c1b8b36a94fe`
  - main = `7526cbb0ea002d296a263d1331dfdd67405203d7`
  - 源支 = `ff072f9fc212fab68ad50a1e817c87f0f9027fd3`

## 1. 源支核对（ls-remote / 祖先 / 独有 commit / 树内报告）

| 项 | 实核结果 | 判定 |
|---|---|---|
| 源支 `fix/bridge-db-backup-retention-20261224` 头 | `ff072f9fc212fab68ad50a1e817c87f0f9027fd3`；与 ls-remote 一致，头 != beta | 存在且可核 |
| 源支是否为 beta 祖先 | 否；`git merge-base --is-ancestor origin/beta origin/fix/...` rc=0，即 beta `f880fcff` 是源支祖先 | 非已合入 |
| merge-base | `f880fcffe614491425630f9e3ba1c1b8b36a94fe`（= beta 起点） | 落后 beta = 0 |
| 独有 commit vs beta | 1：`ff072f9f fix(bridgedb): retain bridge.db backups in the write path` | 有代码独有提交 |
| 源支改动文件 | 10 个：`cmd/bridge/db.go`、`cmd/bridge/reconciler_owner.go`、`deploy/bridge-db-backup-policy.json`、`deploy/retention-surface-manifest.json`、`docs/db-backup-retention.md`、`docs/lifecycle-registry.md`、`internal/bridgedb/{backup.go,backup_policy.json,backup_test.go}`、`internal/stateowner/owner.go` | **无任何 `reports/` 报告文件** |
| 源支树内 marker | `git grep -n 'BRIDGE-DB-BACKUP-RETENTION-DONE' ff072f9f -- .` rc=1（全树 0 命中） | **缺 marker** |
| 源支树内结算/冒烟节 | `docs/db-backup-retention.md` 仅说明文档与 `## 5. 验证命令`（命令清单），无 marker、无实际冒烟结果/PASS 记录（无 kept=1/deleted=2、坏最新 fail-closed 结果）；源支无 `reports/` 结算报告 | **缺结算报告与冒烟结果节** |

任务书背景提到 marker `BRIDGE-DB-BACKUP-RETENTION-DONE` 与冷启动 `db serve` 冒烟 PASS
摘要，但源支树内没有对应结算报告、marker 或冒烟结果节；按“先核源支树内报告、缺则
跳过点名不硬合”规则，以树内证据为准。

**决定：SKIP `fix/bridge-db-backup-retention-20261224`（不 merge、不 --force、不改写源支
代码语义、不删源支）。** 源支保留在 `ff072f9fc212fab68ad50a1e817c87f0f9027fd3`，待
源 lane 将结算报告（含 marker、模块/命令/结果原文 rc 的冒烟节）提交入源支树后再合。

## 2. 合并结果

- 本批未合入任何源支：无 merge commit，工作分支在结算报告提交前保持 beta 起点
  `f880fcffe614491425630f9e3ba1c1b8b36a94fe`。
- 未尝试合并，因此无冲突、无跳过冲突文件；未改源支代码语义。
- 跳过清单：`fix/bridge-db-backup-retention-20261224`（原因：源支树缺结算报告/
  marker/冒烟结果节）。
- 源支删除：**未尝试**（规则为 merged-only；该支未合入，保留远端分支）。

## 3. 合后整树门 / 修改模块冒烟

- 因源支跳过、无代码合入，合并代码 diff 为空；整树 `go build ./...` / `go vet ./...`
  与 `internal/bridgedb` backup retention 的 `prune-backups` dry-run/apply 模块冒烟
  对本批 **NOT RUN / N/A**（不把未运行或仅报告变更冒充 PASS）。
- 本批实际变更仅为新增本结算报告；`git diff --check origin/beta..HEAD` 将在提交后
  复核（rc 记录见任务回执）。未在控制面构建，未触碰生产备份文件。

## 4. 登记面 / 新问题

- 登记面：本批未合入代码，无新增 registry/env/双写/schema 变更。
- 新问题：`fix/bridge-db-backup-retention-20261224`（8510）代码提交已存在且以 beta
  `f880fcff` 为父，但源支树内缺结算报告、缺 marker
  `BRIDGE-DB-BACKUP-RETENTION-DONE`、缺冒烟结果节（仅验证命令）。按规则本批跳过，
  未硬合；需源 lane 补报告后重走 merge。
- 既有背景未在本路验证：控制面 df 4.7G/88% 与 bridge.db ~914M 的现网状态、部署后
  启动钩子自动 prune 均未在本路触碰或验证（生产备份文件禁止触碰）。

## 5. push / beta 新头 / ahead-behind

- 结算报告提交后仅 push 显式 ref `HEAD:refs/heads/beta` 一次；最终 beta 新头为
  push 后 `git ls-remote origin refs/heads/beta` 实核的结算提交 SHA（见任务回执）。
- push 前基线（`origin/main...origin/beta`）：`git rev-list --left-right --count`
  = `4 0`，即 beta 相对 main ahead=0 / behind=4；beta 相对本批起点 ahead=0 / behind=0。
- 源支相对 beta 起点：beta 落后源支 1（`origin/beta...源支` = `0 1`）。
- main 未动，仍为 `7526cbb0ea002d296a263d1331dfdd67405203d7`。
- 工作分支 checkpoint 未单独推远端；结算报告随 beta 单次 push 交付。

MERGE-BRIDGE-R26-DONE
