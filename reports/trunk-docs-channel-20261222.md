# Trunk docs channel + indexer (2026-12-22)

- 分支：`fix/trunk-docs-channel-20261222`
- 基线：`7b63ea2e`（本支起点；只推本支，不合并 beta/main，不部署）
- Marker：`TRUNK-DOCS-DONE`（文末）

## Gate0（正面核验）

| 落点 | 结果 |
| --- | --- |
| hostname | `c86c260e6661`，不是控制面 `hcss-ecs-47d5` |
| `/work` | 存在；`/work/bridge` 是 git 仓（`git rev-parse --show-toplevel` 成功） |
| remote | `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git` |
| insteadOf | `https://github.com/` -> `https://code.stickland.top/v1/cred/v1/git/git/github/` 已配置；未直连 github.com |
| 磁盘 | `df -h /work`：107G avail（> 需求） |

## 交付内容

- `internal/trunkdocs`：merge-base diff 白名单轻门；六查（无删/重命名、
  frontmatter schema、仓内链接、体积、二进制嗅探、密钥扫描）+ 支龄 <= 24h
  + 索引文件所有权；混合变更整支降级；lane 自报只记录不参与判定。
- `cmd/bridge docs gate|index|number`：真实 git 仓上的 CLI；索引单写者 +
  防抖 + lag/SLA 指标；ADR/RFC 编号预留/认领/列出。
- `internal/credbroker/refrestrict.go`：`investigate/report/audit/probe`
  新建 ref_allow 的过渡开关（默认 shadow 只告警，enforce 拒绝）。
- `internal/bridgedb/migration_20261222065500_docs_channel.go`：
  `docs_numbers`、`docs_index_state` 表。
- `docs/{investigations,adr,rfcs}` 骨架 + README 规范 + 首篇 ADR
  （trunk 设计精简版）+ 验收证据 investigation。

## 验证（确切命令与 rc 原文）

在 `/work/bridge-docs-wt`：

```text
$ go vet ./internal/trunkdocs ./internal/credbroker ./cmd/bridge
VET_RC=0
$ go test ./internal/trunkdocs ./internal/credbroker ./cmd/bridge -count=1
ok  github.com/stickland1101/bridge/internal/trunkdocs  3.678s
ok  github.com/stickland1101/bridge/internal/credbroker  446.494s
ok  github.com/stickland1101/bridge/cmd/bridge           373.825s
TEST_RC=0
$ go build ./...
BUILD_RC=0
```

门改动后的定向回归：

```text
$ go test ./internal/trunkdocs -count=1
ok  github.com/stickland1101/bridge/internal/trunkdocs  4.162s
RC=0
$ go test ./cmd/bridge -run 'TestDocs' -count=1
ok  github.com/stickland1101/bridge/cmd/bridge  2.969s
RC=0
```

真实二进制冒烟（隔离 git 仓 + SQLite；完整表格见
`docs/investigations/2026-12-22-trunk-docs-channel-acceptance.md`）：

```text
docs-only:        DOCS_GATE=DOCS-LIGHT  RC=0
mixed:            DOCS_GATE=DOWNGRADE  reason outside-whitelist: internal/x.go  RC=3
delete:           no-delete-rename ok=false  RC=4
secret:           secret-scan ok=false [aws-access-key@10]  RC=4
INDEX.md edit:    reason index-file-is-indexer-owned: docs/adr/INDEX.md  RC=4
same-branch num:  reason number-collision: docs/adr/0002-a.md and docs/adr/0002-b.md both use adr:2  RC=4
existing num:     reason number-collision-with-existing: docs/adr/0001-dup.md uses adr:1 already owned by docs/adr/0001-trunk-docs-channel.md  RC=4
index 1st run:    written=true  RC=0（lag 出数）
index 2nd run:    written=false debounced=true  RC=0
number reserve:   number=1  RC=0
number claim:     adr/rfc number already taken  RC=1
```

索引指标写入 `metrics_samples`（`subject=docs-indexer`）：
`docs_index_lag_seconds`、`docs_index_documents`、`docs_index_problems`；
超过 15min SLA 另记 `docs_index_lag_over_sla=1`（单测
`TestIndexerLagOverSLAIsRecordedNotWaived`）。

## 7847 汇编内容验收样本：UNKNOWN

本执行环境里找不到 7847 汇编内容：在 `/work`、`/tmp`、`/root`、`/home`
按文件名和正文搜 `7847`，并检查 `bridge`/`newapi`/`okx`/`one-agent`/
`colab-lab` 的全部分支历史，均无结果。没有样本就不能声称它通过了轻门，
也没有拿别的文档冒充。该样本状态为 **UNKNOWN，不是 PASS**；样本到位后
重跑 `bridge docs gate` + `bridge docs index` 即可补证。

## 登记面清单

- **registry**：DB 表 `docs_numbers`（`(kind,number)` 主键，
  `(kind,doc_path)` 唯一）、`docs_index_state`（`index_path` 主键 + 内容 hash/
  文档数/生成时间/lag）；指标 subject `docs-indexer`；CLI 子命令
  `bridge docs gate|index|number`。
- **env**：`BRIDGE_REF_ALLOW_RESTRICTED=off|shadow|enforce`（默认 shadow，
  非法值回落 shadow 并告警）；`BRIDGE_DOCS_INDEX_LOCK`、`BRIDGE_STATE_DIR`
  （索引锁路径）；`BRIDGE_DB`（`docs number/index -db default`）。
- **schema**：新迁移 `20261222065500_docs_channel`，只加两张新表和索引，
  不改旧表；`docs_numbers` 的 `kind` 有 CHECK，`docs_index_state` 有 hash
  长度 CHECK。
- **双写面**：索引内容写 `INDEX.md` 文件 + `docs_index_state`（hash/doc_count/
  lag），文件是展示面、DB 是 SLA/防抖证明；编号以 `docs_numbers` 为单真相源，
  frontmatter `number` 是镜像，indexer 用 `Claim` 校验后才入索引。
- **冲突面**：`INDEX.md` 只能 indexer 写（lane 改即拒）；编号并发用
  `BEGIN IMMEDIATE`（DSN `_txlock=immediate`）串行；同一路径幂等、不同路径
  撞号拒绝；ref_allow 与退役命名空间的交集在签发校验处统一判定；轻门与
  普通 queue 的边界是「整支」而不是单文件。

## 全流程

- **碰的资源**：`/work/bridge` 与其 worktree（本支）；远端
  `fix/trunk-docs-channel-20261222`；SQLite 冒烟库（/tmp，非生产）；
  `docs_numbers`/`docs_index_state`/`metrics_samples` 表；`BRIDGE_REF_ALLOW_RESTRICTED`
  开关。
- **不存在怎么办**：DB 不存在时 `docs index` 仍可只写文件（无 SLA 证明）；
  锁目录不存在时创建 0700；7847 样本不存在 -> 记 UNKNOWN，不伪造；worktree
  丢失时从已推分支重建（本支已多次如此恢复）。
- **欠账入 PLAN**：① 7847 样本补齐后重跑轻门 + 索引并回填本报告；② 全树
  `go test ./...` 未在本会话跑完（见新问题节），需在稳定会话补跑；③
  `BRIDGE_REF_ALLOW_RESTRICTED=enforce` 的切换与回滚演练；④ docs-indexer
  的常驻/定时接线与 SLA 告警（本任务只做 bridge 内功能，不接外部脚本）。

## 新问题

1. **会话迁移反复清掉临时 worktree 与未提交文件**：本会话多次在长命令
   （`go test`/`go run`）期间迁移，`/work/bridge-docs-wt` 和 `/tmp` 冒烟仓被
   重置。规避：每完成一块立即 commit + push；需要重建时从远端分支
   `git worktree add`。已推分支未丢。
2. **全树 `go test ./...` 结果 UNKNOWN**：在最终代码上启动过，但迁移中断且
   日志随环境重置丢失，不能记为 PASS。已完成的替代证据是 `go build ./...`
   RC=0 + 上述三个关键包全绿 + 门改动后的定向回归全绿。
3. **7847 汇编样本缺失**：见上，UNKNOWN。

TRUNK-DOCS-DONE
