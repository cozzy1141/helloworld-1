# Merge bridge batch r24 → beta（MERGE-BRIDGE-R24-DONE）

marker: `MERGE-BRIDGE-R24-DONE`

- repo: `bridge`，主 workdir `/work/bridge`，本路 linked worktree
  `/work/bridge-wt-merge-r24-20261224`
- 工作分支: `merge/bridge-batch-r24-20261224`（只合 beta，未直推 main）
- 目标 beta 起点: `5931b059c79067a595474a9cf7bb20c22e70f0e5`（ls-remote 实核）
- main 起点: `bec55ff956deb43240b501df46101376568baf18`（ls-remote 实核，
  与任务给定已部署 `sha-bec55ff` 一致；本路未推 main）
- 本批三支:
  1. 8505 `fix/spawn-checkout-candidate-failover-r2-20261224`
     `cbbfe3b304b9312aa3db409597c619933924a39f`
  2. 8506 `fix/eth-rx-github-pages-loop-r2-20261224`
     `85e3be57816ca12dc04ea61a5f2d993f6c113934`
  3. 8502 `fix/colab-vault-mirror-failopen-r3-20261224`
     `2a5557a0fa1ade748978fe3ea5e2b3bb3d1f6ed0`（纯 docs 支，随批附带，不占代码名额）

## 0. Gate0 / 仓绑定

- `hostname` = `iZt4ne9ksbcci0hfki66o3Z`（非控制面 `hcss-ecs-47d5`）；`/work`
  存在且可进入 `/work/bridge`，Gate0 不 BLOCKED，未触发零写。
- `origin` fetch = `https://github.com/stickland1101/bridge.git`（直连，
  `promisor=true`、`partialclonefilter=tree:0`）；pushurl = broker
  `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`。
  broker 未写死为 fetch 源；`insteadOf` 仅配置 `git@github.com:` 与 cnb 前缀，
  本路未用作 fetch 绕行。
- 写结算前 `git ls-remote origin refs/heads/beta refs/heads/main`：
  beta=`5931b059c79067a595474a9cf7bb20c22e70f0e5`、main=`bec55ff9`；目标三支头也
  逐支 ls-remote 实核存在且与本地一致。绑仓正确，未绑错。

## 1. 取数 / 工作区

- 复用共享仓库 `/work/bridge` 对象库；`git worktree add -B
  merge/bridge-batch-r24-20261224 /work/bridge-wt-merge-r24-20261224 5931b059c`。
- 三支均以 `ls-remote` 核头；spawn/eth 本地 refs 已存在且头一致；colab 用显式
  refspec `+refs/heads/fix/colab-vault-mirror-failopen-r3-20261224:refs/remotes/origin/fix/colab-vault-mirror-failopen-r3-20261224`
  且 `--filter=tree:0` 单支取回（无全量 clone/fetch，无 `--no-filter`/`--unshallow`/
  `--find-object`/批量 blob；merge 未 shallow）。
- 合并前 head=`5931b059c`；fetch refspec 如上；push 仅推显式 ref
  `HEAD:refs/heads/beta`（一次）；工作分支 checkpoint push
  `HEAD:refs/heads/merge/bridge-batch-r24-20261224` 尝试一次得 HTTP 403（broker
  ref_allow 限制，不重试；checkpoint commit `a3cc39d3` 保留在本地分支）。
  传输字节量级 **UNKNOWN**（git 未报告，push-shadow manifest 无，不猜）。

## 2. 逐支核对

| 支（任务号） | ls-remote 头 | 独有 vs beta | 落后 beta | marker / 冒烟节 | 登记面 | 冲突预判 | 合并 |
|---|---|---|---|---|---|---|---|
| 8505 `fix/spawn-checkout-candidate-failover-r2-20261224` | `cbbfe3b3` 实核一致，头!=beta | 3（>0） | 0 | `SPAWN-CHECKOUT-FAILOVER-R2-DONE`；结算报告含 fail-first 红绿 + acp-remote 真二进制冒烟 rc0 | 无新 env/registry、无双写、无 schema；仅既有 decision log 加法字段 | 改动 `cmd/acp-remote/*` + report，与另两支无文件交集，干净 | 合入 `a73e45fb` |
| 8506 `fix/eth-rx-github-pages-loop-r2-20261224` | `85e3be57` 实核一致，头!=beta | 2（>0） | 0 | `ETH-RX-GHPAGES-R2-DONE`；结算报告含 fail-first 红绿 + run.sh rc0 + probe_artifact_http 冒烟 rc0 | 无新 env/registry、无双写、无 schema；仅本地 cache 文件 | 改动 `internal/artifact/*` + reports/scripts，与另两支无文件交集，干净 | 合入 `f4f6877a` |
| 8502 `fix/colab-vault-mirror-failopen-r3-20261224` | `2a5557a0` 实核一致，头!=beta | 2（>0） | 0 | `COLAB-VAULT-MIRROR-R3-DONE`；结算文档含冒烟节（docs-index rc0，修改模块 N/A） | 无（纯文档） | 仅新增 `docs/investigations/2026-12-24-colab-vault-mirror-failopen-r3.md`，与另两支无交集，干净 | 合入 `72e84db4` |

- 三支 merge-base 均为 beta 起点 `5931b059c79067a595474a9cf7bb20c22e70f0e5`，
  落后 beta=0；改动文件集合互不相交，预判无冲突，实际三次 merge 均无冲突、无跳过。
- 8502 为纯文档支，随批附带，不占代码名额；无代码模块可冒烟，不把 docs-index
  工具链冒烟冒充模块真冒烟。

## 3. 合并结果

- `a73e45fb` merge 8505；`f4f6877a` merge 8506；`72e84db4` merge 8502。
- 合后 `git merge-base --is-ancestor origin/<src> HEAD`：三支均 rc=0（YES）。
- 未合/跳过支：无（三支全部满足 ls-remote 头存在、头!=beta、独有>0、
  marker 与冒烟节在结算报告、无冲突）。

## 4. 整树 build / vet（合后）

```
$ go build ./...
rc=0
$ go vet ./...
rc=0
```

## 5. 修改模块关键路径冒烟复跑（合后，真启动/真接口）

### 5.1 acp-remote（8505，真二进制启动 + 真实进程失败转移）

模块：`cmd/acp-remote`。确切命令与结果：

```
$ go build -o /tmp/r24-smoke/acp-remote ./cmd/acp-remote   # rc=0
$ /tmp/r24-smoke/acp-remote -h                             # rc=0
Usage of acp-remote:
$ HOME=/tmp/r24-smoke/home /tmp/r24-smoke/acp-remote -adapter /bin/true \
    -config /tmp/r24-smoke/nonexistent.json -cwd /tmp       # rc=1（预期失败路径）
[dispatch-decision] ... stage=spawn outcome=fail error_code=config_load_failed backend=spawn exit=1 ...
[acp-remote] SPAWN-GATE-FAIL ... error_code=config_load_failed exit=1 ...
$ SMOKE_ACP_BIN=/tmp/r24-smoke/acp-remote go test ./cmd/acp-remote \
    -run '^(TestSmokeRealBinarySpawnBudgetF1|TestSmokeRealBinarySpawnBudgetF3)$' -count=1 -v
--- PASS: TestSmokeRealBinarySpawnBudgetF1 (0.49s)
--- PASS: TestSmokeRealBinarySpawnBudgetF3 (0.24s)
ok  github.com/stickland1101/bridge/cmd/acp-remote  0.756s   # rc=0
$ go test ./cmd/acp-remote \
    -run '^TestAcceptanceSpawnPrecheckMissingCheckoutAndTokenSkipsWithoutBudgetBurn$' -count=1 -v
--- PASS: TestAcceptanceSpawnPrecheckMissingCheckoutAndTokenSkipsWithoutBudgetBurn (0.02s)
PASS   # rc=0
$ go test ./cmd/acp-remote \
    -run '^(TestSpawnCandidateIssueClassificationSingleSource|TestPrecheckSpawnCandidateLeaseTokenStates)$' -count=1 -v
--- PASS: TestSpawnCandidateIssueClassificationSingleSource (0.00s)
--- PASS: TestPrecheckSpawnCandidateLeaseTokenStates (0.00s)
PASS   # rc=0
```

### 5.2 internal/artifact（8506，真 /bin/sh + 真 curl + 本地 HTTP）

模块：`internal/artifact`。确切命令与结果：

```
$ go run ./scripts/acceptance/eth-rx-ghpages-loop-r2-20261224/probe_artifact_http
{"concurrent_bytes_sent":65536,"concurrent_full_bodies":1,"concurrent_requests":1,"ok":true,"repeat_bytes_sent":[131072,131072,131072,262144],"repeat_conditional":[0,0,1],"repeat_full_bodies":[1,1,1,2],"repeat_not_modified":[0,0,1],"repeat_requests":[1,1,2,3]}
rc=0
$ ./scripts/acceptance/eth-rx-ghpages-loop-r2-20261224/run.sh
== FAIL_TO_PASS: same URL short window must not repeat a full pull ==
PASS  internal/artifact 0.412s
== REAL SMOKE: artifact.EnsureScript executed by /bin/sh + curl ==
{... "ok":true ...}
== PASS_TO_PASS: artifact legacy behavior ==
ok internal/artifact 0.695s
== PASS_TO_PASS: four-repo lease read/write ==
PASS TestExactRepoFourRepoLeaseReadWriteE2E 1.470s
== PASS_TO_PASS: deploy-canary four_repo_read registration ==
ok internal/bridgedb 11.107s
ok internal/stateowner 1.221s
== PASS_TO_PASS: spawn real entrypoint ==
spawn acp-remote -h rc=0
== PASS_TO_PASS: lane_notify real inbox write ==
lane_notify inbox file present
ETH-RX-GHPAGES-R2-DONE
rc=0
```

### 5.3 8502 docs 支

模块：无代码模块修改（仅新增 docs/investigations 文档），修改模块冒烟 **N/A**。
合后核文档存在且含 marker `COLAB-VAULT-MIRROR-R3-DONE` 与 `## 6. 冒烟` 节；
不把 build/vet 或 docs-index 工具链检查冒充模块冒烟。合后整树 build/vet rc=0。

## 6. 登记面清单

- **registry/env**
  - 8505：无新增 env/registry/config 键；仅既有 `dispatch-decision.log` 加法字段。
  - 8506：无变更；未改 `internal/artifact/agents.json` 的 URL/pin/dest，未新增 env。
  - 8502：无；纯文档。
- **双写面**
  - 8505：无新增双写；预检只读 checkout/lease token，写入仅既有 decision log/tasks.jsonl。
  - 8506：无 DB/控制面双写；仅执行端本地 `$CACHE/sha256` 与 `$CACHE/http` 元数据。
  - 8502：无；仅 git 文档文件。
- **与在飞/已结算未合支重叠**
  - 三支之间无文件交集（见第 2 节）。
  - 8505 前路旧支 `fix/spawn-checkout-candidate-failover-20261224` @ `bec55ff9` 与
    `origin/main` 同点，树无独有内容，本批不合、不删。
  - 8506 前路支 `fix/eth-rx-github-pages-loop-20261224` @ `cc9de18b` 已包含在 8506
    历史内（续跑保留），本批只合 r2。
  - 8502 相关在飞支 `feat/cred-broker-mirror-singleflight-20261223`（`7a54dbcb`）
    与本批无文件交集；其余 `fix/spawn-*` 远端支未逐支展开 diff（UNKNOWN），不猜。
- **schema/表登记**
  - 三支均无：无 SQL/schema/migration/新表/列/索引变更；8505/8502 不触 DB，
    8506 缓存元数据为文件级 `<sha>.<key>` 非数据库表。

## 7. 全流程节

- 资源清单：临时 linked worktree `/work/bridge-wt-merge-r24-20261224`；共享
  `/work/bridge` 对象库（partial clone tree:0）；Go build/vet/test 缓存；
  `/tmp/r24-smoke` 真二进制与隔离 HOME；artifact probe 的临时本地 HTTP server
  与 `$CACHE` 目录（测试/脚本 trap 清理）；无新增常驻进程/监听端口/凭据。
- 生命周期：建 worktree → 显式 refspec 取 colab 支 → 逐支 merge → 整树
  build/vet → acp-remote 真启动 + artifact probe/run.sh 冒烟 → 推 beta（仅一次）
  → 删源支 → 回收临时 scratch/worktree。
- 不适用项：真实 provider/lane/canary、生产部署 = NOT RUN（不在本批范围，无凭据/端点）；
  docs-index 工具链冒烟不能替代模块冒烟（8502 纯文档 N/A）。

## 8. 新问题节

无新增需 `lane_notify(blocked|milestone)` 的 merge blocker/milestone。
记录性新事实（非阻塞，按任务书列清单不重试）：
- 工作分支 checkpoint push（`merge/bridge-batch-r24-20261224`）rc=1 HTTP 403；
  未重试，checkpoint commit `a3cc39d3` 保留本地分支，最终结算随 beta 单次 push 交付。
- 三支源支删除均 rc=1 HTTP 403（见第 9 节，逐支列清单不重试，远端支仍在）。
既有记录：8506 报告的 `pi-acp-pkg` 清单 pin 与线上 raw 不一致已由源支 milestone
通知，不属本批新增；真 provider/lane 能力仍 UNKNOWN。

## 9. 源支删除尝试（逐支记 rc，403 列清单不重试）

| 支 | 命令 | rc / 结果 | ls-remote 复核 |
|---|---|---|---|
| `fix/spawn-checkout-candidate-failover-r2-20261224` | `git push origin --delete fix/spawn-checkout-candidate-failover-r2-20261224` | rc=1；HTTP 403 / RPC failed，未重试 | 仍在 `cbbfe3b3` |
| `fix/eth-rx-github-pages-loop-r2-20261224` | `git push origin --delete fix/eth-rx-github-pages-loop-r2-20261224` | rc=1；HTTP 403 / RPC failed，未重试 | 仍在 `85e3be57` |
| `fix/colab-vault-mirror-failopen-r3-20261224` | `git push origin --delete fix/colab-vault-mirror-failopen-r3-20261224` | rc=1；HTTP 403 / RPC failed，未重试 | 仍在 `2a5557a0` |

403 清单：以上三支全部 403；按规则不重试，源支保留待有权限侧清理。

## 10. 发车三数 / beta 新头

实测时间 2026-12-23T23:14Z 前后（merge head `72e84db4`，结算提交前）。

| 数 | 值 | 来源 / 说明 |
|---|---|---|
| ahead | `ahead(main..HEAD)=10`；对 beta 起点 `ahead=10` | `git rev-list --left-right --count bec55ff9...72e84db4` = `3 10`；`5931b059...72e84db4` = `0 10` |
| behind | `behind=3`（vs main）；`behind=0`（vs beta 起点） | 同上；main 在 beta 之上另有 3 个 merge 提交（PR #75/#76/#77），本路未推 main |
| 最老未提 | `82ebcbdd`，`ct=1798064489` = 2026-12-23T22:21:29Z，年龄约 **53m**（3184s） | `git log --reverse --format='%ct %h' bec55ff9..72e84db4 \| head -1` |
| P1 年龄 | **FAIL / UNKNOWN（缺口点名）** | 本 executor 无 taskboard / lane queue priority 数据源；`/home/collin/.local/state/bridge` 仅有 lane-inbox，无 P1/priority/taskboard 文件；仓库 git 历史与 `trunk.Change` 无 P1 标记，算不出，不猜 |

- 新 beta 头：合并后（结算提交前）`72e84db423977a38f4105e5a16f7789b09f36fd4`；
  本结算提交随同单次 push 入 beta，最终 beta 头为 push 后 `ls-remote` 实核的结算提交 SHA
  （见任务回执；本地 merge 分支另记终核头）。
- main 未动，仍为 `bec55ff956deb43240b501df46101376568baf18`（与已部署 `sha-bec55ff` 一致）。

## 11. 完成判据 / 三态

- beta 新头 ls-remote 可核：push 后实核（见回执/终核记录）。
- 逐支合/跳判定：三支均合入（无跳过）；合后冒烟 acp-remote/artifact **PASS**；
  8502 docs-only 模块冒烟 **N/A**（build/vet PASS）；未直推 main。
- 删支结果：三支均 403（rc=1，列清单不重试）；登记面/全流程/新问题节齐全；
  P1 年龄 FAIL 并点名数据源缺口。

MERGE-BRIDGE-R24-DONE
