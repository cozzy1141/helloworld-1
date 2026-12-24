# Colab merge batch r26 · colab-lab · 2026-12-24

- 分支：`merge/colab-batch-r26-20261224`
- Marker：`MERGE-COLAB-R26-DONE`
- 仓库：`stickland1101/colab-lab`
- 任务工作目录：`/work/colab-lab`（folder74）
- 合并目标：`beta`（合并前 `67afbb1035b86e7e36b0f73df5821221fdc24258`）
- 源支：`fix/colab-vault-mirror-failopen-r5-20261224@9843e60cf3bd95057b3f81241f78061eb80f891d`
- 基线：源支 `fix/colab-vault-mirror-failopen-r4-20261224@46e5bbc71313fc34874020503aef271e6f691305`
- main（未改动）：`897afbfb93d1e2db00e99fc388f89000b7bfb08a`
- 结论：源支报告已补齐（含 `COLAB-VAULT-MIRROR-R5-DONE`、冒烟、登记面、全流程、新问题），合并前检查通过；已无冲突合入 `beta`（merge commit `d58a29fb39f64ce07b27e323beb1d3a320dff323`），整树门如实 **FAIL**（32 failed/2584 passed/9 skipped，均为存量/可选依赖类，本路合入模块与新增测试通过），修改模块 fake rclone 503 fail-open 冒烟两条均 **rc=0 PASS**；`colab` 补台 true lane **UNKNOWN（不报 PASS）**。

## 0. Gate0 / 绑仓核验 / 取数

- 首步在初始执行端（hostname `iZt4ne9ksbcci0hfki66o3Z`，非 `hcss-ecs-47d5`；`/work` 存在）执行 `hostname`、`ls /work`、`cd /work/colab-lab`，并 `git ls-remote origin refs/heads/beta refs/heads/main refs/heads/fix/colab-vault-mirror-failopen-r5-20261224`：`beta=67afbb1035b86e7e36b0f73df5821221fdc24258`、`main=897afbfb93d1e2db00e99fc388f89000b7bfb08a`、源支 `9843e60cf3bd95057b3f81241f78061eb80f891d`，绑仓正确，未触发 BLOCKED 零写。
- 任务中途发生网关错误与会话迁移；恢复执行端 hostname `5a27d0ac3994`，`/work` 存在但 `/work/colab-lab` 缺失（新问题，已 `lane_notify`）。按任务书“空仓/隔离续跑”在 `/tmp/colab-merge-r26-20261224` 重建隔离 partial clone 并复核远端三头与迁移前一致（见下），未改远端、未写控制面、未做控制面构建。
- 隔离 clone 双 URL（未写死 broker 为 fetch 源）：
  - fetch：`origin=https://github.com/stickland1101/colab-lab.git (fetch) [tree:0]`（github 直连）
  - push：`origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git (push)`（broker 显式 pushurl）
  - clone 命令：`git clone --filter=tree:0 --single-branch --branch beta --no-tags https://github.com/stickland1101/colab-lab.git /tmp/colab-merge-r26-20261224/repo`
  - 单支显式 refspec 取源支：`git fetch origin --filter=tree:0 --no-tags +refs/heads/fix/colab-vault-mirror-failopen-r5-20261224:refs/remotes/origin/fix/colab-vault-mirror-failopen-r5-20261224`
  - `git rev-parse --is-shallow-repository` = `false`；未做全量 clone/fetch、未 `--no-filter`、未 `--unshallow`、未 `--find-object`；传输/推送字节量级取不到 = **UNKNOWN**。
- 隔离 worktree：`/tmp/colab-merge-r26-20261224/wt`（从 `origin/beta` detached）；会话临时目录 `/tmp/colab-merge-r26-20261224`。

## 1. 合并前核验

| 检查 | 实测 | 判定 |
|---|---|---|
| 源支头 | `9843e60cf3bd95057b3f81241f78061eb80f891d` | PASS |
| 独有提交 vs beta | 2（`9843e60 docs(reports): colab vault mirror failopen r5 settlement report [COLAB-VAULT-MIRROR-R5-DONE]`、`46e5bbc fix(vault): mirror fail-open degrade + bounded retry`） | >0 PASS |
| 支树报告 | `reports/colab-vault-mirror-failopen-r5-20261224.md` 存在（298 行），含 marker `COLAB-VAULT-MIRROR-R5-DONE`、fake503 冒烟（`vault_backup backup`/`drive_scheduler once` rc=0 原文）、登记面清单、全流程、新问题 | PASS |
| 冲突预判 | beta 自 merge-base `53b3a43fff4f5a5db07d1c5c0f46b40feb4320c4` 仅新增 `reports/merge-colab-batch-r25-20261224.md`；源支改 `harness/drive_scheduler.py`、`harness/vault_backup.py`，新增源支报告与 `tests/test_colab_vault_mirror_failopen_r4_20261224.py`；无同文件修改重叠 | 无冲突，可合 |

## 2. 合并结果

- 合并命令：`git merge --no-ff --no-edit 9843e60cf3bd95057b3f81241f78061eb80f891d -m "Merge fix/colab-vault-mirror-failopen-r5-20261224 (9843e60) into beta"`
- 结果：`Merge made by the 'ort' strategy.`，无冲突。
- merge commit：`d58a29fb39f64ce07b27e323beb1d3a320dff323`
  - parent1（beta）：`67afbb1035b86e7e36b0f73df5821221fdc24258`
  - parent2（源支）：`9843e60cf3bd95057b3f81241f78061eb80f891d`
- 改动统计：4 files changed，1123 insertions(+)，27 deletions(-)；源支报告已入合并树；源支语义未改写。
- 未直推 main；beta 仅安排一次推送（本结算报告提交后 `git push origin HEAD:refs/heads/beta`）。

## 3. 整树门（python pytest）

- 确切命令：`cd /tmp/colab-merge-r26-20261224/wt && python3 -m pytest -q`
- 结果：**FAIL**（pytest 退出码 = 1）。原文结尾：

```text
32 failed, 2584 passed, 9 skipped, 4 warnings in 889.66s (0:14:49)
```

- 失败归因：均为存量/环境类，未见本路合入模块或新增测试失败；失败原文摘要：
  - `No module named 'mcp_server_colab_exec'`（21 处，含 `test_colab_auth`、`test_login_start/finish`、`test_run_remote`、`test_remote_runner` 等）
  - `No module named 'cred_mirror'`（8 处，`test_cred_traffic_s2_mirror_gate_20261223`）
  - 存量断言/环境：`test_config::NamedAccessorsTest::test_defaults_with_clean_env`、`test_env_report` 2 项、`test_executor_lease` 2 项、`test_okx_sweep_lifecycle_20261211`、`test_rotation_executor_events`。
  - 与 r25 实测 `42 failed, 2564 passed, 12 skipped` 的差异来自本次恢复执行端环境（Python `3.13.18`、pytest `8.4.2`）与 r25 环境不同；本路新增测试与修改模块目标测试另行实跑：`python3 -m pytest -q tests/test_colab_vault_mirror_failopen_r4_20261224.py tests/test_vault_backup.py tests/test_drive_scheduler.py` → `48 passed in 2.27s`（rc=0）。
- 三态：整树门 **FAIL（如实，不报 PASS）**；本路合入代码相关目标测试 **PASS**。

## 4. 修改模块真冒烟（fake rclone 503 fail-open）

环境：`/tmp/colab-merge-r26-20261224/smoke`；`rclone.conf`（0600，`[fake]\ntype = drive`）；fake rclone（0755，stderr 输出 `503 Service Unavailable` 并 `exit 1`）；vault 由 `cred.Vault.init/put` 在临时目录生成，`COLAB_LAB_CRED_SOURCE=vault`；未联网、未触碰生产配置/状态。

### 4.1 `vault_backup backup`

确切命令：

```sh
cd /tmp/colab-merge-r26-20261224/wt
COLAB_LAB_CONFIG=/tmp/colab-merge-r26-20261224/smoke \
COLAB_LAB_STATE=/tmp/colab-merge-r26-20261224/smoke/state \
COLAB_LAB_CRED_SOURCE=vault \
python3 harness/vault_backup.py \
  --vault /tmp/colab-merge-r26-20261224/smoke/vault.json \
  --remote fake:vault \
  --config /tmp/colab-merge-r26-20261224/smoke/rclone.conf \
  --state-file /tmp/colab-merge-r26-20261224/smoke/state/vault-backup.json \
  --rclone /tmp/colab-merge-r26-20261224/smoke/fake-rclone \
  backup
```

结果：`rc=0`；stdout 为空；stderr 原文：

```text
vault_backup_mirror_retry attempt=1 error_class=transient delay=0.250 error=rclone copyto 失败（rc=1）：503 Service Unavailable
vault_backup_mirror_retry attempt=2 error_class=transient delay=0.500 error=rclone copyto 失败（rc=1）：503 Service Unavailable
backup degraded (fail-open)：fake:vault/vault.json  error_class=transient  attempts=3  error=MirrorTransientError: rclone copyto 失败（rc=1）：503 Service Unavailable
```

落盘 `state/vault-backup.json` 原文：

```json
{
  "version": 1,
  "remote": "fake:vault",
  "remote_file": "fake:vault/vault.json",
  "result": "degraded",
  "status": "degraded",
  "degraded": true,
  "fail_open": true,
  "error_class": "transient",
  "last_error": "MirrorTransientError: rclone copyto 失败（rc=1）：503 Service Unavailable",
  "consecutive_failures": 1,
  "next_retry_at": 1798071649.8274906,
  "alert": false,
  "degraded_at": "2026-12-24T00:19:49Z",
  "last_attempt_at": "2026-12-24T00:19:49Z"
}
```

### 4.2 `drive_scheduler once`

确切命令：

```sh
cd /tmp/colab-merge-r26-20261224/wt
COLAB_LAB_CONFIG=/tmp/colab-merge-r26-20261224/smoke \
COLAB_LAB_STATE=/tmp/colab-merge-r26-20261224/smoke/state \
COLAB_LAB_CRED_SOURCE=vault \
python3 harness/drive_scheduler.py \
  --vault /tmp/colab-merge-r26-20261224/smoke/vault.json \
  --config /tmp/colab-merge-r26-20261224/smoke/rclone.conf \
  --state-file /tmp/colab-merge-r26-20261224/smoke/state/drive-sync.json \
  --cache-file /tmp/colab-merge-r26-20261224/smoke/state/drive-cache.json \
  --backup-remote fake:vault \
  --rclone /tmp/colab-merge-r26-20261224/smoke/fake-rclone \
  once --trigger t5
```

结果：`rc=0`；stdout 原文：

```json
{
  "trigger": "t5",
  "started_at": "2026-12-24T00:19:50Z",
  "status": "fail",
  "degraded": true,
  "fail_open": true,
  "error_class": "transient",
  "error": "MirrorTransientError: rclone copyto 失败（rc=1）：503 Service Unavailable",
  "backoff_s": 60.0,
  "vault_backup": "degraded",
  "attempts": 3
}
```

stderr 原文：

```text
vault_backup_mirror_retry attempt=1 error_class=transient delay=0.250 error=rclone copyto 失败（rc=1）：503 Service Unavailable
vault_backup_mirror_retry attempt=2 error_class=transient delay=0.500 error=rclone copyto 失败（rc=1）：503 Service Unavailable
```

落盘 `state/drive-sync.json` 原文：

```json
{
  "version": 2,
  "last_sync_at": "2026-12-24T00:19:51Z",
  "last_trigger": "t5",
  "result": "degraded",
  "status": "degraded",
  "degraded": true,
  "fail_open": true,
  "error_class": "transient",
  "consecutive_failures": 1,
  "last_error": "MirrorTransientError: rclone copyto 失败（rc=1）：503 Service Unavailable",
  "next_retry_at": 1798071650.6983032,
  "alert": false,
  "degraded_at": "2026-12-24T00:19:51Z",
  "vault_backup": {
    "status": "degraded",
    "sha256": "b4088fdbf3ad38743163487b08948447c2a5bbf56e98855fa50ae7ba4ff6ad1a",
    "remote_file": "fake:vault/vault.json",
    "error_class": "transient",
    "attempts": 3
  }
}
```

### 4.3 未跑项 / UNKNOWN

- **`colab` 补台 true lane：UNKNOWN（未跑，不报 PASS）**。本 lane 只做合并、整树门与模块冒烟，未跑真实补台 true lane，未访问真实 Drive/rclone 网络。
- 上述冒烟只证明 fake rclone 503 形态下模块 CLI fail-open（rc=0）与 degraded 状态可见。

## 5. 登记面清单（必填）

| 面 | 情况 | 说明 |
|---|---|---|
| vault mirror degraded 状态面 | 已登记（仅临时 smoke 状态） | `vault-backup.json` / `drive-sync.json` 落盘 `result=degraded`、`status=degraded`、`degraded=true`、`fail_open=true`、`error_class=transient`、`consecutive_failures=1`、`next_retry_at`、`last_error`；仅写 `/tmp/colab-merge-r26-20261224/smoke/state/`，未触碰生产状态/统一 DB。 |
| rclone 配置面 | 已登记（仅临时 smoke 配置） | 临时 `rclone.conf` 0600（`[fake] type = drive`）+ fake rclone 503；未改生产 rclone 配置，未访问真实 rclone/Drive。 |
| registry / env | 无 | 未新增/修改环境变量、capability、lease/broker registry 或 `harness/config.py` 注册项；smoke 仅临时 `COLAB_LAB_CONFIG/STATE/CRED_SOURCE`。 |
| 双写面 | 无 | 仅新增 git 受控报告文件，未写统一 DB/legacy 双写/远端共享状态。 |
| schema / 表注册 | 无新表 | 无 SQLite/DB/表迁移，不新增或修改状态文件 schema；沿用既有 `vault-backup.json` / `drive-sync.json` schema。 |
| 冲突面 | beta `67afbb1` 报告支 | beta 自 merge-base 仅新增 `reports/merge-colab-batch-r25-20261224.md`；源支改 `harness/vault_backup.py`、`harness/drive_scheduler.py`，新增源支报告与 R4 测试；无同文件重叠，合并无冲突。 |

## 6. 全流程

1. **Gate0/绑仓**：初始执行端 `hostname`/`ls /work`/`cd /work/colab-lab`，`git ls-remote` 核 beta=`67afbb1`、main=`897afbf`、源支=`9843e60`，绑仓正确。
2. **迁移恢复与隔离取数**：会话迁移后执行端 `/work/colab-lab` 缺失；按双 URL 在 `/tmp/colab-merge-r26-20261224/repo` 做 `--filter=tree:0 --single-branch --branch beta` partial clone（fetch=github 直连，pushurl=broker），单支显式 refspec 取源支；复核远端头未变，`is-shallow=false`；未全量 clone/fetch。
3. **合并前核验**：源支头 `9843e60`、独有提交 2>0、支树报告含 marker/冒烟/登记面/全流程/新问题、冲突预判无重叠。
4. **合并**：隔离 worktree `/tmp/colab-merge-r26-20261224/wt` 上 `git merge --no-ff 9843e60` 生成 merge commit `d58a29fb39f64ce07b27e323beb1d3a320dff323`，无冲突。
5. **整树门**：合并树真跑 `python3 -m pytest -q`，结果 `32 failed, 2584 passed, 9 skipped, 4 warnings in 889.66s`（rc=1，FAIL 如实）；修改模块目标测试 `48 passed in 2.27s`（rc=0）。
6. **模块冒烟**：在合并树真跑 `vault_backup backup`（rc=0）与 `drive_scheduler once --trigger t5`（rc=0），fake rclone 503 fail-open，degraded 状态落盘可见。
7. **结算与推送**：新增本报告并提交；仅对 `beta` 执行一次 `git push origin HEAD:refs/heads/beta`（不推 main、不改源支语义），push 后 `ls-remote` 复核 beta 新头与 ahead/behind。
8. **源支删支**：beta 推送后按 merged-only 条件尝试删除 `fix/colab-vault-mirror-failopen-r5-20261224` 并 `ls-remote` 复核；若 403 则列清单并 `lane_notify`，结果见终核输出。
9. **不适用项**：`colab` 补台 true lane = UNKNOWN（不报 PASS）；控制面构建未执行；生产部署不在本批范围。

## 7. 新问题

- **执行端迁移后 `/work/colab-lab` 缺失**：网关错误/会话迁移后 hostname 变为 `5a27d0ac3994`，`/work` 存在但 `/work/colab-lab` 不在该恢复容器；已按隔离 partial clone 续跑并复核远端头未变，未影响合并结果；已通过 `lane_notify`（`merge-colab-batch-r26-20261224`）登记。
- **整树失败基线与 r25 数量漂移**：本恢复执行端（Python `3.13.18`、pytest `8.4.2`）实测 `32 failed, 2584 passed, 9 skipped`，与 r25 实测 `42 failed, 2564 passed, 12 skipped` 不同；失败仍属缺可选依赖（`mcp_server_colab_exec`/`cred_mirror`）与存量断言，本路合入模块及新增测试无红，整树门仍如实判 **FAIL**。
- **源支删支结果**：beta 推送后执行 merged-only 删支尝试；若 broker 返回 403，将在终核输出列清单并 `lane_notify`（本报告随 beta 单次推送，不能二次追加）。
- **未验证项（非新缺陷）**：`colab` 补台 true lane 未跑，状态 **UNKNOWN**，不报 PASS。

## 8. 结算

- 合并状态：源支已合入 beta（merge commit `d58a29fb39f64ce07b27e323beb1d3a320dff323`，父提交 beta `67afbb1` + 源支 `9843e60`）；本结算报告随 beta 单次推送入树。
- 源支祖先：`9843e60` 为 merge commit 第二父提交，合并后 beta 新头包含源支祖先。
- 整树门：**FAIL**（32 failed / 2584 passed / 9 skipped，存量/可选依赖类）；修改模块冒烟：**PASS**（两条 CLI rc=0）；`colab` 补台 true lane：**UNKNOWN**（不报 PASS）。
- 推送字节量级：**UNKNOWN**（git 未报告，不猜）；main 未推送未改动。

MERGE-COLAB-R26-DONE
