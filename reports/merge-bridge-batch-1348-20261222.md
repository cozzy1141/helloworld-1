# MERGE-BRIDGE-BATCH-1348-20261222

MERGE-BRIDGE-BATCH-1348-DONE

- Marker: `MERGE-BRIDGE-BATCH-1348-DONE`
- repo: `bridge`
- 任务分支：`fix/merge-bridge-batch-20261222-1348`
- 合前 beta 基线（ls-remote 现查）：`cec4f8de24b6230154a155206e754dbb1725b6db`
- 新 beta 头（beta 仅 push 一次后 ls-remote 实核）：`da744932354f01e6f409a918057dec22ccd5ad33`
- 本报告提交位于任务分支（beta 头之上），不再次推 beta、不合 `main`、不部署。

## Gate0 正面核落点

- `hostname` = `9e9df5eaa5ca`，不是控制面 `hcss-ecs-47d5`；12 位 hex 主机名未单独作为沙箱证明。
- `/work` 存在；`/work/bridge` 是 git 仓（`git status` / `git rev-parse` 正常）；`df -h /work` 可用 107G（充足）。
- 全局 `/tmp/.gitconfig` 已存在 `insteadOf`：`https://github.com/`、`git@github.com:` → `https://code.stickland.top/v1/cred/v1/git/git/github/`；`origin` 即 broker URL；未匿名直连 github.com。
- 凭据走 capability broker / cred helper，未进入日志、报告、提交；未抄录凭据值。
- 全程未使用 `--no-filter` / `--unshallow` / `--find-object` / 批量 blob 比对；仓库保持原 shallow 边界。

## 载荷支核对与合入结果

合前用 `git ls-remote origin` 核实 beta 基线 = `cec4f8de24b6230154a155206e754dbb1725b6db`。各支逐支核祖先/基线/独有/冒烟节/冲突预判；`git merge-tree --write-tree origin/beta <branch>` 六支均 rc=0。随后在 `fix/merge-bridge-batch-20261222-1348`（从 `origin/beta@cec4f8de` 新建）逐支 `git merge --no-ff`，全部无冲突 rc=0。

| 支 | 头 SHA | merge-base(on beta 历史) | 头 != beta 基线 | 独有提交(vs cec4f8de) | 冒烟节核 | 实际合入提交 | 结果 |
|---|---|---|---|---|---|---|---|
| 7810 `fix/canary-train-changes-criterion-20261222` | `1d151fae` | `5b00853f` | 是 | 3 | 有（§5 整树门与 `--self-test` 真实 CLI 冒烟） | `925f33b0` | 合入 PASS |
| 7814 `fix/collect-install-fail-loud-20261222` | `aa629fd9` | `5b00853f` | 是 | 2 | 有（整树门 + install.sh 四态/真实写删 + disk-retention 真跑） | `a473cb8b` | 合入 PASS |
| 7819 `fix/dash-bypool-empty-20261222` | `60db187b` | `cec4f8de` | 是 | 1 | 有（§4 真实 `bridge dash` 请求冒烟；纯报告 NO-OP） | `6196c335` | 合入 PASS |
| 7826 `fix/transition-image-cleanup-verify-20261222` | `d1493b31` | `5b00853f` | 是 | 2 | 有（§7 纯只读 N/A 并附命令/rc） | `c765502c` | 合入 PASS |
| 7829 `fix/relay-detach-stream-20261222` | `7ae987dc` | `5b00853f` | 是 | 2 | 有（真实进程/真流冒烟命令与 rc；纯报告） | `9c844881` | 合入 PASS（前提偏差如实记录） |
| 7827 `fix/dup-code-inventory-bridge-20261222`（随批附带不占名额） | `b2a57a29` | `cec4f8de` | 是 | 2 | 有（§6 纯调查注明 + 证据脚本 rc=0） | `da744932` | 合入 PASS |

- **7829 前提偏差/不凑数说明**：报告前提“当前 detachBackend 仍直杀在飞流”与基线不符，当前 beta/main 已是 drain 修复态；该支只新增结算报告，无产品代码独有提交。相对旧 beta 的 2 个独有提交为 `0de6d2bc`（main 的 PR#57 merge，树与 beta 基线等价，来自 7826/7829 共同基线）+ `7ae987dc`（报告提交）；按要求如实列祖先/no-op 判定，不把纯报告包装成代码修复、不额外凑数。
- **7826 同样基于 `0de6d2bc`**：两提交为 `0de6d2bc` + 报告 `d1493b31`，仅新增只读报告，未改产品代码。
- 7829 报告中的纯报告冒烟草稿仍保留其原有回归/真流证据；本次批合未改 relay 代码，受影响代码模块冒烟集中在 7810/7814 及 7819 的真实 dash 路径。
- 7827 为纯代码盘点报告，只新增 `reports/dedup-inventory-20261222/**`，不占 5 个载荷名额。

## 冲突面逐支文件重叠预判

- 7810 与 7814 均触 `docs/lifecycle-registry.md`，但分别为 `owner-pipeline-off` 行（约 184 行）与 `disk-retention-dryrun-owner` 行（约 74 行），不同行/不同 hunk，无冲突。
- 7814 与 beta 现有内容在 `deploy/test_collect_dash_cron_install.py` 文件级重叠（基线已含前批 7808 的改动）；本支只在测试类前部新增两个测试方法，`git merge-tree` rc=0，实际合并无冲突，合并后 13 项测试 rc=0。
- 7819 仅新增 `reports/dash-bypool-empty-20261222.md`；与任何载荷支/基线无文件重叠。
- 7826 仅新增 `reports/transition-image-cleanup-verify-20261222.md`；无文件重叠。
- 7829 仅新增 `reports/relay-detach-stream-20261222.md`；无文件重叠。
- 7827 仅新增 `reports/dedup-inventory-20261222/**`；无文件重叠。
- 六支顺序合并全部 `rc=0`；无冲突跳过项。合后 `git diff --stat cec4f8de..da744932` 仅包含上述载荷文件，无额外夹带。

## 登记面清单（registry / env / schema / 双写与 shadow）

- **registry 撞号/冲突**：
  - 7810 更新 `docs/lifecycle-registry.md` 的 `owner-pipeline-off` 行（补 `train_changes` 非独立表、关系真行与孤儿 FAIL 说明）。
  - 7814 更新 `docs/lifecycle-registry.md` 的 `disk-retention-dryrun-owner` 行（`policy shadow.exit_date=2026-12-28 matches this hard expiry`）。
  - 两行互不重叠、无撞号；合后 `python3 scripts/validate-lifecycle-registry.py` = `GREEN registry=docs/lifecycle-registry.md rows=105 cap=42 dead-code=7 dual-write=13 kill-switch=21 shadow=14 workaround=8`，rc=0。
- **env**：无新增/修改 env registry 行；7814 沿用既有 `BRIDGE_COLLECT_DASH_CRON_DISABLED`；7810 self-test 仅以既有 `BRIDGE_OWNER_PIPELINE=0` 构造逃生态夹具；无新 env 撞号或双写。
- **schema**：全载荷无新表、无 migration、无 schema 版本变更；7810 只读既有 `changes/trains/pipeline_events` 关系，不引入 `train_changes` 表；无 schema 撞号/双写。
- **双写 / shadow**：
  - 7810 canary 只读打开 DB，`zero_writes` PASS，无写入、无双写。
  - 7814 仅同步既有 disk-retention shadow `exit_date` 单一真相（`2026-12-28`），不新增 shadow 写面/第二写者；`install.sh` 仍是受管 cron 文件单写者；手装 crontab 双写只做判定/告警/check 拒绝（不删除、owner keeper）。
  - 7819/7826/7829/7827 均纯报告，无 shadow 写、无双写。
  - 明写：**无新增 shadow 写面，无新增双写。**

## 整树门（合后 beta 头 `da744932` 树，确切命令 + rc 原文）

```text
$ go build ./...
GO_BUILD_RC=0
（无输出）

$ go vet ./...
GO_VET_RC=0
（无输出）

$ python3 scripts/validate-lifecycle-registry.py
GREEN registry=docs/lifecycle-registry.md rows=105 cap=42 dead-code=7 dual-write=13 kill-switch=21 shadow=14 workaround=8
VALIDATOR_RC=0
```

## 受影响模块冒烟（真启动/关键路径/接口真调用，确切命令 + rc 原文）

### 1) canary 准则脚本（7810）

```text
$ python3 -m py_compile scripts/acceptance-next-train-20261222.py
PY_COMPILE_RC=0

$ python3 scripts/acceptance-next-train-20261222.py --self-test
...
SUMMARY pass=18 fail=0 unknown=0 overall=PASS rc=0
CHILD_RC=0
SHAPE_B_REAL_ROWS_RC=0
...
FAIL    pipeline.relations           orphans trains.change_id=1 pipeline_events.change_id/train_id=0 (relation is trains.change_id -> changes.change_id; train_changes is not a table)
SUMMARY pass=17 fail=1 unknown=0 overall=FAIL rc=1
CHILD_RC=1
SHAPE_C_ORPHAN_RELATION_RC=1
SELFTEST=PASS acceptance_first_rc=1 real_rows_rc=0 orphan_relation_rc=1
SELFTEST_RC=0
```

该 self-test 会构建当前 `./cmd/bridge`、启动真实 child CLI、打开迁移后的 SQLite fixture，验证当前形状失败 rc=1、真实行形状 PASS rc=0、孤儿关系 FAIL rc=1，并含 owner healthcheck / spawn / zero-writes；非纯 unit。

### 2) collect install 四态（7814，隔离临时目录 `/tmp/merge1348-collect.zyqMX4`）

```text
# 状态 1：正常 --ensure 新建
$ bash deploy/collect-dash-cron/install.sh --ensure --cron-dir /tmp/merge1348-collect.zyqMX4/cron.d --log /tmp/merge1348-collect.zyqMX4/state/collect.log
已确保（新建）：/tmp/merge1348-collect.zyqMX4/cron.d/bridge-collect-dash
* * * * * root /usr/bin/flock -n /tmp/bridge-collect-dash.lock /usr/bin/docker exec bridge-dash /usr/local/bin/bridge db collect-dash -once >> /home/collin/.local/state/bridge/collect-dash.cron.log 2>&1
日志：/tmp/merge1348-collect.zyqMX4/state/collect.log
RC=0  TARGET=PRESENT

# 幂等重跑
$ bash deploy/collect-dash-cron/install.sh --ensure --cron-dir /tmp/merge1348-collect.zyqMX4/cron.d --log /tmp/merge1348-collect.zyqMX4/state/collect.log
RC=0 stdout=[] stderr=[]

# 状态 2：错误 cron-dir（普通文件）--ensure/--enable 必须 fail-loud
$ bash deploy/collect-dash-cron/install.sh --ensure --cron-dir /tmp/merge1348-collect.zyqMX4/not-a-dir --log /tmp/merge1348-collect.zyqMX4/state/bad.log
install: cannot create directory ‘/tmp/merge1348-collect.zyqMX4/not-a-dir’: File exists
无法创建目标目录：/tmp/merge1348-collect.zyqMX4/not-a-dir
ENSURE_RC=2  BAD_TARGET=ABSENT  BAD_LOG=ABSENT

$ bash deploy/collect-dash-cron/install.sh --enable --cron-dir /tmp/merge1348-collect.zyqMX4/not-a-dir --log /tmp/merge1348-collect.zyqMX4/state/bad.log
ENABLE_RC=2  BAD_TARGET=ABSENT  BAD_LOG=ABSENT

# 状态 3：内容冲突 --ensure 不覆盖
$ bash deploy/collect-dash-cron/install.sh --ensure --cron-dir /tmp/merge1348-collect.zyqMX4/cron.d --log /tmp/merge1348-collect.zyqMX4/state/collect.log
冲突：/tmp/merge1348-collect.zyqMX4/cron.d/bridge-collect-dash 已存在且与仓库源不同；ensure 不覆盖。先审计 diff，再用 --enable 显式接管，或 --disable 后重跑。
RC=1  TARGET_AFTER=conflict-content

# 状态 4：禁用逃生 --ensure 移除且幂等
$ BRIDGE_COLLECT_DASH_CRON_DISABLED=1 bash deploy/collect-dash-cron/install.sh --ensure --cron-dir /tmp/merge1348-collect.zyqMX4/cron.d --log /tmp/merge1348-collect.zyqMX4/state/collect.log
已禁用（BRIDGE_COLLECT_DASH_CRON_DISABLED）：已移除 /tmp/merge1348-collect.zyqMX4/cron.d/bridge-collect-dash
RC=0  TARGET_AFTER_DISABLE=ABSENT  RC2=0
```

补充模块测试（含 fake crontab 双写/UNKNOWN 判定与 shadow 日期）：

```text
$ python3 deploy/test_collect_dash_cron_install.py
Ran 13 tests in 0.744s
OK
COLLECT_TEST_RC=0

$ python3 deploy/test_disk_retention.py
Ran 19 tests in 16.643s
OK
DISK_RETENTION_TEST_RC=0
```

### 3) dash bypool（7819/基线真实 dash 路径复核，隔离 TMPDIR `/tmp/merge1348-dash.OitkPh`）

```text
$ TMPDIR=/tmp/merge1348-dash.OitkPh bash scripts/acceptance-dash-bypool-verify-20261221.sh
ALL PASS (per-pool relay agents + missing!=0 + freshness)
RC=0

$ TMPDIR=/tmp/merge1348-dash.OitkPh bash scripts/acceptance-dash-bypool-verify2-20261221.sh
ALL PASS (three-pool relay/transcript parity + missing!=0)
RC=0

$ TMPDIR=/tmp/merge1348-dash.OitkPh bash scripts/acceptance-dash-bypool-verify3-20261221.sh
ALL PASS (by_pool parity + missing!=0)
RC=0

$ go test ./internal/dash -run 'TestCloneSessionReconciliationKeepsByPool|TestSessionReconciliationRelayByPool' -count=1 -v
--- PASS: TestCloneSessionReconciliationKeepsByPool (0.00s)
--- PASS: TestSessionReconciliationRelayByPool (0.00s)
PASS
ok  	github.com/stickland1101/bridge/internal/dash	0.029s
DASH_TARGETED_RC=0
```

纯报告支 7826/7829/7827 无产品代码变更：7826 为纯只读调查（原报告 §7 已明写 N/A + 命令/rc），7829 为纯报告（原报告保留回归/真流冒烟证据），7827 为纯调查（原报告 §6 明写无产品冒烟 + 证据脚本 rc=0）；按任务要求“纯报告注明”。

## 推送、beta 头与源支删除尝试结果

- 任务分支 checkpoint 首次推送：`git push -u origin fix/merge-bridge-batch-20261222-1348` rc=0（`da744932`，在开始后 8 分钟内）。
- beta 只 push 一次：`git push origin HEAD:beta` rc=0，原文：

```text
To https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git
   cec4f8de..da744932  HEAD -> beta
BETA_PUSH_RC=0
```

- 推后自核：`git ls-remote origin refs/heads/beta` = `da744932354f01e6f409a918057dec22ccd5ad33`；新 beta 头 `da744932` != 旧基线 `cec4f8de`；`git rev-list --count cec4f8de..origin/beta` = `17` > 0。
- **最老未提时刻**：
  - 相对旧 beta 新可达提交中最老：`0de6d2bc` = `2026-12-22T04:43:28Z`（`2026-12-22T12:43:28+08:00`，`Merge pull request #57 from stickland1101/beta`，来自 7826/7829 共同基线，树与旧 beta 等价）。
  - 最早载荷作者提交：`f5205c0b` = `2026-12-22T05:11:13Z`（collect-install-fail-loud checkpoint）。
- 源支删除尝试（六支逐个执行 `git push origin --delete <branch>`，均 rc=0，远程分支均已删除）：

```text
- [deleted] fix/canary-train-changes-criterion-20261222        DELETE_RC=0
- [deleted] fix/collect-install-fail-loud-20261222             DELETE_RC=0
- [deleted] fix/dash-bypool-empty-20261222                     DELETE_RC=0
- [deleted] fix/transition-image-cleanup-verify-20261222       DELETE_RC=0
- [deleted] fix/relay-detach-stream-20261222                   DELETE_RC=0
- [deleted] fix/dup-code-inventory-bridge-20261222             DELETE_RC=0
```

删后 `git ls-remote --heads origin` 对上述六支检查 = `NONE_REMAIN`。
- `main` 未推、未合；未部署、未重启、未改生产配置。

## 全流程节（碰的资源 / 不存在怎么办 / 欠账入 PLAN）

- **碰的资源**：
  - 本地 `/work/bridge`（分支 `fix/merge-bridge-batch-20261222-1348`、本地 `master`/`main` 未推）；临时目录 `/tmp/merge1348-collect.zyqMX4`、`/tmp/merge1348-dash.OitkPh`、`/tmp/canary_selftest.out`、`/tmp/govet.out` 等验收现场。
  - 远端：`beta` 唯一一次 `cec4f8de..da744932`；任务分支 `fix/merge-bridge-batch-20261222-1348`（含本报告提交）；六个源支删除尝试均成功。
  - 未碰 `main`、生产路径、部署/配置、凭据文件与凭据值。
- **不存在怎么办**：
  - `/work`、目标 git 仓、insteadOf、broker remote、磁盘空间均存在且 Gate0 通过，无需补 rewrite/隔离 clone 兜底。
  - 仓库无顶层 `PLAN` 文件（`find . -maxdepth 2 -iname 'PLAN*'` 无结果）→ 欠账写入本报告 PLAN 节。
  - 报告/冒烟脚本缺失时按各源支报告的全流程节处理；本次均存在并实际执行。
  - 新问题出现即记录并 lane_notify，不以 UNKNOWN 冒充 PASS。
- **PLAN / 欠账**：
  - `[ ]` 生产 canary 实库 `pipeline.relations` 仍为 **UNKNOWN**（执行端无生产 DB；本批只证明脚本/fixture/整树门），由 keeper 在生产 canary 复跑同一命令。
  - `[ ]` 控制面 live crontab 双写状态仍为 **UNKNOWN**（执行端不可见）；受管文件部署后由 keeper 删除手装条目并复核 `--status --crontab-check`。
  - `[ ]` 7826 报告所述生产过渡镜像/容器当前状态仍为 **UNKNOWN**（无 Docker CLI/socket），由控制面 owner 按报告只读复验清单确认后再谈清理。
  - `[ ]` 7819 整包 `TestTwoPassiveDashboardsLeaveStateUntouched` 为已记录基线抖动（本批未改该路径，定点 ByPool + 三份真实接口脚本均 rc=0），由后续仓库测试治理处理。
  - `[x]` 1348 批 5 载荷支 + 7827 随附报告支合入 beta、整树 build/vet + validator + 三组受影响模块冒烟全绿、beta 单次推送、六源支删除成功。

## 新问题节

1. **执行侧瞬时资源竞争（非产品问题）**：首次将 `go vet ./...` 与 canary `--self-test`（内部再 `go build`）并行执行时，vet 墙钟超时、self-test 的 fixture `go build` 180s 超时返回 setup rc=2；改为串行重跑后 `go vet ./...` rc=0、self-test rc=0 PASS。已如实记录，不把首次超时当 PASS，也不误记为代码红项。
2. **7829 前提偏差**：原报告前提与基线不符，已按纯报告/no-op 口径如实合并，不重复实现等价补丁；该源支原有新问题“无”保持不变。
3. **7826 运行时不可观测**：生产过渡镜像/容器状态为 UNKNOWN（无 Docker 运行时），已入 PLAN 欠账。
4. 其余无新问题；无红项、无 UNKNOWN 冒充 PASS。

MERGE-BRIDGE-BATCH-1348-DONE
