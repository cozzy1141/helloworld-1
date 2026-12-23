# BRANCH-INVENTORY-1218 结算：只读分支盘点切片

- lane: `fix/branch-inventory-1218-20261223`
- marker: `BRANCH-INVENTORY-1218-DONE`
- repo: `bridge`（`stickland1101/bridge`）
- 隔离 worktree: `/work/bridge-branch-inventory-1218-r2-st1bW0`（唯一后缀 `r2-st1bW0`）
- 会话专属 tmp: `/tmp/branch-inventory-1218-r2-st1bW0`
- 日期: 2026-12-23 UTC
- 性质: shadow-only、只读盘点。未删除任何分支，未 push `main`/`beta`，未改 broker/keeper 行为。
- broker delete shadow-first 六门未过，本 lane 不持有真删权威，也未尝试删除。

## 1. Gate0

| 检查 | 实测 | 结论 |
|---|---|---|
| hostname | `1ca04747aa65`；不是控制面主机 `hcss-ecs-47d5` | OK |
| `/work` | 存在 | OK |
| `/work/bridge` | git checkout，`origin` 指向 broker URL | OK |
| 磁盘 | `df -h /work /tmp` -> overlay 108G，Avail **106G**（>= 20G） | OK |
| 隔离 | worktree 带唯一后缀；`/tmp/branch-inventory-1218-r2-st1bW0` 为本会话专属 | OK |

现有 rewrite/credential 配方（不含凭据）：

```text
credential.helper !cred-git-helper
url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/
url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof git@github.com:
url.https://code.stickland.top/v1/cred/v1/git/git/cnb/.insteadof https://cnb.cool/
url.https://code.stickland.top/v1/cred/v1/git/git/cnb/.insteadof git@cnb.cool:
```

无缺失 rewrite，未需要手动补绕行。Gate0 PASS。

## 2. 交付物

| 文件 | 内容 |
|---|---|
| `internal/branchinventory/inventory.go` | 只读盘点决策：一次 `ls-remote --heads` 快照；逐支仅用本地对象做 `cat-file -e`、`merge-base --is-ancestor`、`merge-base`。从不 fetch/push/delete/update-ref。 |
| `internal/branchinventory/inventory_test.go` | fake runner 锁定分类与“永不 fetch/删除”；缺失对象用 `cat-file` 的真实退出码 128 做回归。 |
| `cmd/bridge/branch_inventory.go` | `bridge branch inventory` CLI：`summary`/`json`/`tsv`，退出码 0/4/1/2。 |
| `cmd/bridge/branch.go` | 注册 `inventory` 子命令与 usage。 |
| `internal/branchcleanup/branchcleanup.go` | 导出 `IsProtectedBranch`，复用现有 keep 规则，不复制保护名单。 |
| `reports/branch-inventory-1218-20261223.tsv` | 真实快照的逐支清单（442 heads + 表头）。 |

没有新增 DB 表、迁移、环境变量或开关。

## 3. 方法与分类

1. 只调用一次 `git ls-remote --heads origin` 取实时 heads 快照。
2. 对每个 head 只用本地对象：`git cat-file -e <tip>^{commit}`。缺失即 `unknown/local-object-missing`，**绝不**为该支 fetch。
3. base 为 `main`、`beta`；base tip 必须同时被远端广告且本地有对象，否则该 base 记 `object-missing`/`not-advertised`。
4. 祖先证明：`git merge-base --is-ancestor <tip> <base-tip>`，仅 rc=0 记已合入。
5. 共同祖先：`git merge-base <tip> <base-tip>`，rc=0 有共同祖先，rc=1 无共同祖先。

分类优先级（闭集）：

- `protected`：集成 base 本身；`branchpolicy` 的主线命名保护（main/beta/crawl*/backup*）；`branchcleanup` 的 keep 规则（master/backup*/live* 及 `-keep`）。
- `merged-not-deleted`：tip 是某个实时 base 的祖先。
- `orphan`：与所有 base 都无共同祖先（unrelated history）。
- `unmerged`：有共同祖先但未合入任何 base（有价值/在飞，保留）。
- `unknown`：本地对象缺失、base 不可用或 git 检查出错。UNKNOWN 不是 PASS。

## 4. 真跑快照与结果

- 运行时间: `2026-12-23T05:19:17Z`
- `git ls-remote --heads origin`: **442 heads**；排序前原文 sha256 `2a27901514fef44ae60ec1326fc1f6f520e1ebf34f4b8c14c9565791cf7d55e8`。
- base: `main=02af4fc3906491071951aaa20bddd9a6ffafc338`（ok），`beta=75851e64d0c2c4c0a8015aa98f4d10b7d0659c1d`（ok）。
- TSV: 442 行数据 + 表头；sha256 `0bb76a2c729a0ff021ce8610b9efaca6b448fcb8826d278e1c132e755185eb32`。

| 分类 | 数量 |
|---|---:|
| protected | 2 |
| merged-not-deleted | 79 |
| orphan（已证明） | 0 |
| unmerged | 17 |
| unknown | 344 |

`orphan=0` 只表示“没有已证明的孤儿”，不表示不存在孤儿：344 支因本地对象缺失而 UNKNOWN。`protected=2` 是当前快照的实际结果（本次没有 backup/live 命名 head；main/beta 之外的保护还依赖后续删除门的 keep 规则）。

删除尝试：**0**；删除成功：**0**；403/delete-denied：**无（未尝试，故无清单）**。源分支全部保留。

## 5. 登记面清单

| 面 | 是否有写入 | 证据/理由 |
|---|---|---|
| registry/env 登记 | 无 | 不新增开关或环境变量；纯只读 CLI 子命令，沿用现有 `bridge` 二进制与凭据注入。 |
| 双写面 | 无 | 不写 DB、不写 JSONL、不写 audit；TSV 是显式 shell 重定向的普通文件，不是第二真相源。 |
| 冲突面 | 有，见下 | 与在飞的 branch inventory / branch-delete shadow 家族在 `cmd/bridge/branch.go` 与 `internal/branch*` 可能重叠。 |
| schema/表登记 | 无 | 不新增/修改表、迁移、索引或事件类型；不接 `branch_events`/`branch_sla_metrics`。 |

冲突面（快照中的在飞/未合支；未取回其对象，文本冲突为 UNKNOWN）：

- `fix/branch-cleanup-inventory-20261223` @ `3e8ef184`：同属分支盘点，最可能改同一 CLI 文件。
- `fix/branch-delete-merged-gate-20261223` @ `7d943c28`
- `fix/branch-delete-shadow-20261223` @ `8db81ff3`
- `fix/branch-delete-shadow-apply-20261223` @ `65c85283`
- `fix/branch-delete-shadow-cutover-20261223` @ `d4bd0ca0`
- `fix/branch-delete-shadow-r2-20261223` @ `70607a58`
- `fix/branch-delete-trueswitch-gate-20261223` @ `b7adf837`
- `fix/branch-delete-propose-r2-20261222` @ `5c752a20`、`fix/branch-delete-propose2-20261222` @ `54a7a573`

理由：本 lane 只新增独立文件并对 `branch.go` 做一个 case/usage 小改；上述支是同一分支管理/删除 shadow 家族，合并时需按冲突文件逐个重跑。未 fetch 这些支，故不宣称无冲突。

## 6. 全流程节：资源清单与生命周期

| 资源 | 位置 | 何时创建/使用 | 生命周期/终态 |
|---|---|---|---|
| 隔离 worktree | `/work/bridge-branch-inventory-1218-r2-st1bW0` | 本 lane 开始 | 仅本 lane 使用；不触碰共享 `/work/bridge` 的 dirty 内容；结算后保留为审计证据，不删除远端支。 |
| 会话 tmp | `/tmp/branch-inventory-1218-r2-st1bW0` | 本 lane 开始 | 保存快照、日志、二进制、证据；不写入仓库。 |
| bridge 二进制 | `/tmp/branch-inventory-1218-r2-st1bW0/bin/bridge` | 冒烟构建 | 一次性冒烟产物，不是部署物。 |
| 盘点 TSV | `reports/branch-inventory-1218-20261223.tsv` | 真跑后 | 随本 fix 支提交，作为时点清单。 |
| fix 分支 | `origin/fix/branch-inventory-1218-20261223` | checkpoint + 结算 | 只推此支；不直推 main/beta；不删源支。 |

无服务、无 DB、无 cron、无容器、无 lease 资源。无“不适用”之外的生命周期动作。

## 7. 修改模块冒烟

模块：`internal/branchinventory` + `cmd/bridge branch inventory`。

构建：

```text
$ go build -o /tmp/branch-inventory-1218-r2-st1bW0/bin/bridge ./cmd/bridge
build_rc=0
```

整树门：

```text
$ go build ./...
build_rc=0
$ go vet ./...
vet_rc=0
```

定向测试：

```text
$ go test ./internal/branchinventory ./internal/branchcleanup ./cmd/bridge -count=1
tests_rc=0
ok  github.com/stickland1101/bridge/internal/branchinventory 0.009s
ok  github.com/stickland1101/bridge/internal/branchcleanup   7.707s
ok  github.com/stickland1101/bridge/cmd/bridge               87.460s
```

真实 CLI 冒烟（对 broker 远端真跑，非 unit/build）：

```text
$ /tmp/branch-inventory-1218-r2-st1bW0/bin/bridge branch inventory \
    -dir . -remote origin -repo bridge -base main,beta -format summary
status: partial
remote: origin
heads: 442
base: refs/heads/main tip=02af4fc3906491071951aaa20bddd9a6ffafc338 status=ok
base: refs/heads/beta tip=75851e64d0c2c4c0a8015aa98f4d10b7d0659c1d status=ok
protected: 2
merged-not-deleted: 79
orphan: 0
unmerged: 17
unknown: 344
unknown_reason: local-object-missing=344
summary_rc=4
```

清单输出同一快照：

```text
$ /tmp/branch-inventory-1218-r2-st1bW0/bin/bridge branch inventory \
    -dir . -remote origin -repo bridge -base main,beta -format tsv \
    > reports/branch-inventory-1218-20261223.tsv
tsv_rc=4
```

`rc=4` 是“分类完成但有 UNKNOWN/证据不完整”，不是 PASS；0 只在全部无 UNKNOWN 时返回。

## 8. 新问题

1. **本地对象不完整使多数分支只能 UNKNOWN**：442 支中 344 支的 tip 不在本地对象库；在不懒取回的前提下无法证明其 merged/orphan。影响：清单可安全列出已证 79 支已合未删，但不能把其余当可删。建议：由持有完整镜像的一方做只读对象补齐，或逐支显式授权核验，不扩大全量 fetch。
2. **`git cat-file -e` 对缺失对象返回 128 而非 1**：本支已修正为“任何正数非零都视为本地不可用”，并用 128 的回归用例锁住；否则会把缺失误记为 object-check-error。
3. **盘点期间 head 数量漂移**：同一会话内观察到 436 -> 442（并发 lane 推送）。任何批次必须带快照时间与原文 sha256，删除前重新核头。

## 9. 结算

- marker: `BRANCH-INVENTORY-1218-DONE`
- 分类结果：protected 2；merged-not-deleted 79；orphan（已证明）0；unmerged 17；unknown 344。UNKNOWN 明确不是 PASS。
- 删除：未尝试、未成功、未列 403 清单；broker delete shadow-first 六门未过，不持有真删权威。
- 推送：只推 `fix/branch-inventory-1218-20261223`；未直推 `main`/`beta`；未删除源支。
- 推送后自核：`git ls-remote --heads origin refs/heads/fix/branch-inventory-1218-20261223` 的头与本地 HEAD 一致（结果写入 lane_notify done 摘要）。
- 状态：DONE（本报告提交并推送后）。
