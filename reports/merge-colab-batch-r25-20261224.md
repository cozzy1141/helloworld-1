# Colab merge batch r25 · colab-lab · 2026-12-24

- 分支：`merge/colab-batch-r25-20261224`
- Marker：`MERGE-COLAB-R25-DONE`
- 仓库：`colab-lab`；主 workdir：`/work/colab-lab`（seed checkout，仅 master/README，未直接写入）
- 隔离 clone：`/tmp/colab-merge-r25-20261224`（github 直连 fetch，`--filter=tree:0`，单支 beta；非 shallow）
- 基线 beta：`53b3a43fff4f5a5db07d1c5c0f46b40feb4320c4`
- 结论：唯一源支 `fix/colab-vault-mirror-failopen-r4-20261224` 缺少仓库内结算报告（marker 与冒烟节均缺），按任务书“缺件或冲突跳过点名不硬合”**跳过点名**，未 merge；本结算报告提交后 beta 单次推送。

## 0. Gate0 / 仓绑定 / 取数

- `hostname` = `iZt4ne9ksbcci0hfki66o3Z`（非 `hcss-ecs-47d5`），`/work` 存在，`/work/colab-lab` 可进入且为 colab-lab git 仓；未触发 BLOCKED 零写。
- 首步在 `/work/colab-lab` 实核 `git ls-remote origin refs/heads/beta refs/heads/fix/colab-vault-mirror-failopen-r4-20261224`：beta=`53b3a43fff4f5a5db07d1c5c0f46b40feb4320c4`，源支=`46e5bbc71313fc34874020503aef271e6f691305`。
- `/work/colab-lab` 为 seed checkout：当前分支 `master`（仅 `README.md`、`.pi/mcp.json`，无 beta 工作树）；其 `origin` pushurl 为 `https://code.stickland.top/v1/git/git/github/stickland1101/colab-lab.git`（缺 `/v1/cred`，与 8508 实证一致）。已查全局 `insteadOf`：`git@github.com:`→broker、`https://cnb.cool/`→broker、`git@cnb.cool:`→broker、`pushInsteadOf https://github.com/`→broker；fetch 的 `https://github.com/...` 未被 insteadOf 改写，仍 github 直连。
- 按任务书在 `/tmp/colab-merge-r25-20261224` 建隔离 clone 续跑：`git clone --filter=tree:0 --branch beta --single-branch --no-tags https://github.com/stickland1101/colab-lab.git`；pushurl 显式设为 broker 正确路径 `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`；origin fetch 仍 `https://github.com/stickland1101/colab-lab.git`（直连、未写死 broker、未用 insteadOf 绕行）。
- 单支显式 refspec 取源支：`git fetch origin --filter=tree:0 +refs/heads/fix/colab-vault-mirror-failopen-r4-20261224:refs/remotes/origin/fix/colab-vault-mirror-failopen-r4-20261224`；`git rev-parse --is-shallow-repository` = `false`。未做全量 clone/fetch、未 `--no-filter`、未 `--unshallow`、未 `--find-object`、未批量 blob；传输字节量级取不到 **UNKNOWN**。
- 全局 env：`BRIDGE_CRED_LEASE=lease-cred-colab-lab-20261216`、`BRIDGE_CRED_DIRECT_FETCH=1`、`BRIDGE_CRED_URL=https://code.stickland.top/v1/cred`、`BRIDGE_TASK_ID=9ad024b5`、`BRIDGE_CRED_LANE=9ad024b5`。

## 1. 逐支核头与合并前检查

| 支 | 远端头（fresh ls-remote） | 存在 | 头!=beta | 独有 vs beta | 落后 beta | marker / 冒烟节在结算报告 | 冲突预判 | 判定 |
|---|---|---|---|---|---|---|---|---|
| `fix/colab-vault-mirror-failopen-r4-20261224` | `46e5bbc71313fc34874020503aef271e6f691305` | 是 | 是 | 1（>0，`46e5bbc fix(vault): mirror fail-open degrade + bounded retry`） | 0（merge-base=beta `53b3a43`） | **缺件**：源支树无结算报告文件（`reports/` 下仅有既有 `colab-broker403-audit-20261222.md`、`relay-supply-r4-20261223.md`；无 r4/8508 结算文档）；改动仅 3 文件：`harness/vault_backup.py`、`harness/drive_scheduler.py`、`tests/test_colab_vault_mirror_failopen_r4_20261224.py`；文件内无 `COLAB-VAULT-MIRROR-R4-DONE`，无冒烟节；commit message 仅 `COLAB-VAULT-MIRROR-R4:`（非 `-DONE`） | 无冲突（源支以 beta `53b3a43` 为基，仅 3 文件，825+/27-） | **跳过点名，不硬合**（缺 marker 与冒烟节结算报告） |

- 合并前检查结论：beta 存在；源支头存在、头!=beta、独有 commit=1>0；冲突预判无冲突；但 **marker 与冒烟节在结算报告缺件**，按任务书跳过，未执行 merge。
- 源支代码预检（未合入，仅验证源支实现可用）：`python3 -m unittest tests.test_colab_vault_mirror_failopen_r4_20261224 -v` → `Ran 7 tests in 0.410s / OK`（rc=0）；`python3 -m unittest tests.test_vault_backup tests.test_drive_scheduler -v` → `Ran 41 tests in 2.304s / OK`（rc=0）。

## 2. 合并结果

- 源支：跳过，未产生 merge commit；未把源支代码合入 beta。
- 工作分支当前仅含本结算/检查报告提交；beta 仅执行一次推送（`HEAD:refs/heads/beta`，FF）。

## 3. 整树门与修改模块冒烟（三态）

### 3.1 整树门（colab-lab 等价全树 pytest）

- 确切命令：`cd /tmp/colab-merge-r25-20261224 && PYTHONPATH=/tmp/pytest-site python3 -m pytest -q`
- 结果原文（结尾）：`42 failed, 2564 passed, 12 skipped, 4 warnings, 70 subtests passed in 873.34s (0:14:33)`（pytest 失败退出码=1）。
- 三态：**FAIL**。失败原因以既有环境/存量为主：缺可选依赖 `google_auth_oauthlib`（9 处）、`mcp_server_colab_exec`（8 处）、`cred_mirror`（8 处）、`google.auth`（3 处）及存量断言（如 OAuth 500、okx 文档/卫生、rotation controller 等）；本批未合入源支代码，未引入新代码差异（失败基线未另行全量复跑对照，归因范围=环境/存量）。
- 失败清单摘要（42 条，节选原文）：`FAILED tests/test_admin_drive.py::AdminDriveTest::test_oauth_start_builds_auth_url - AssertionError: 500 != 200`；`FAILED tests/test_login_start.py::PkceTest::test_charset_and_length - ModuleNotFoundError`；`FAILED tests/test_cred_traffic_s2_mirror_gate_20261223.py::test_gate_mirror_freshness`；`FAILED tests/test_rotation_controller.py::ControllerTest::test_legacy_active_name_resolves_to_mapped_proxy_target`。

### 3.2 修改模块冒烟（真 CLI 调用，源支预检；未合入）

源支改动模块：`harness/vault_backup.py`、`harness/drive_scheduler.py`。在源支 worktree `/tmp/r25-src-check`（`46e5bbc`）用真实 CLI 入口 + fake rclone（返回 503）走 mirror 失败降级关键路径：

- 准备：`/tmp/r25-module-smoke/vault.json` + `master.key`（`cred.Vault.init/put`）；`rclone.conf`（`[fake] type = drive`，0600）；`fake-rclone`（`#!/bin/sh echo '503 Service Unavailable' >&2; exit 1`）。
- 命令 1：`python3 harness/vault_backup.py --vault /tmp/r25-module-smoke/vault.json --key-file /tmp/r25-module-smoke/master.key --remote fake:vault --config /tmp/r25-module-smoke/rclone.conf --state-file /tmp/r25-module-smoke/vault-backup.json --rclone /tmp/r25-module-smoke/fake-rclone backup`
  - rc=**0**；输出原文：
    `vault_backup_mirror_retry attempt=1 error_class=transient delay=0.250 error=rclone copyto 失败（rc=1）：503 Service Unavailable`
    `vault_backup_mirror_retry attempt=2 error_class=transient delay=0.500 error=rclone copyto 失败（rc=1）：503 Service Unavailable`
    `backup degraded (fail-open)：fake:vault/vault.json  error_class=transient  attempts=3  error=MirrorTransientError: rclone copyto 失败（rc=1）：503 Service Unavailable`
  - 状态文件 `/tmp/r25-module-smoke/vault-backup.json`：`result=degraded, status=degraded, degraded=True, fail_open=True, error_class=transient, consecutive_failures=1`。
- 命令 2：`python3 harness/drive_scheduler.py --vault /tmp/r25-module-smoke/vault.json --config /tmp/r25-module-smoke/rclone.conf --state-file /tmp/r25-module-smoke/drive-sync.json --cache-file /tmp/r25-module-smoke/index.json --backup-remote fake:vault --rclone /tmp/r25-module-smoke/fake-rclone once --trigger t5`
  - rc=**0**；输出原文：`vault_backup_mirror_retry attempt=1 ... 503 Service Unavailable`、`vault_backup_mirror_retry attempt=2 ... 503 Service Unavailable`；stdout 为 JSON，含 `"trigger": "t5", "status": "fail", "degraded": true, "fail_open": true, "error_class": "transient", "error": "MirrorTransientError: rclone copyto 失败（rc=1）：503 Service Unavailable", "backoff_s": 60.0, "vault_backup": "degraded", "attempts": 3`。
  - 状态文件 `/tmp/r25-module-smoke/drive-sync.json`：`result=degraded, status=degraded, degraded=True, fail_open=True, error_class=transient, consecutive_failures=1`。
- 三态：**PASS**（源支预检冒烟；因源支未合入，合并后受影响模块冒烟=N/A，不可计作本批合入代码冒烟）。

## 4. 登记面清单

| 面 | 情况 | 说明 |
|---|---|---|
| registry/env | 无 | 本路为 merge lane；未改 env/config/registry；源支跳过未合入 |
| 双写面 | 无 | 未改统一 DB/legacy 双写；仅写 git 报告文件 |
| 与在飞/已结算未合支重叠 | 无合入 | 源支未合入，无代码文件重叠；未展开其它在飞支 diff（UNKNOWN） |
| schema/表登记 | 无 | 无 schema/表/迁移变更 |

## 5. 全流程节

- 资源清单：隔离 clone `/tmp/colab-merge-r25-20261224`（partial clone tree:0，单支 beta + 单支源支 refspec）；源支 detached worktree `/tmp/r25-src-check`（`46e5bbc`）；模块冒烟临时目录 `/tmp/r25-module-smoke`（vault/key/config/fake-rclone/state）；本 lane 日志 `/tmp/r25-*.log`、`/tmp/r25-whole-tree.log`；无新增常驻进程/端口/凭据。
- 生命周期：Gate0/绑仓核头 → /tmp 隔离 clone 与双 URL → 源支单支 fetch → 合并前逐项检查（发现缺件跳过）→ 源支单测/CLI 冒烟预检 → 全树 pytest → 提交结算报告 → push beta 一次 → 清理临时 scratch（保留报告与必要证据）。
- 不适用项：真实 provider/lane/canary/colab 补台 true lane 未跑 = **UNKNOWN**（不报 PASS）；生产部署不在本批范围。

## 6. 新问题节

- **源支缺少结算报告/marker/冒烟节（阻断合入）**：`fix/colab-vault-mirror-failopen-r4-20261224` 只有代码+单测提交，无仓库内结算报告文件；无法核对 `COLAB-VAULT-MIRROR-R4-DONE` 与冒烟节，按规则跳过不硬合。建议 8508 补交结算报告并更新源支头后再合。
- `lane_notify` CLI/MCP 在本执行端不可用（PATH 无 `lane_notify`，工具面未暴露），已在本报告记录新问题；如控制面需 inbox 通知请补发。
- 本路 checkpoint push（`HEAD:refs/heads/merge/colab-batch-r25-20261224`）返回 rc=1 / `HTTP 403`（`error: RPC failed; HTTP 403 curl 22 ...`），按不重试规则只记录一次；不影响后续 beta 单次 push。

## 7. 源支删除尝试

- 源支未合入，按“跳过点名保留源支”处理，**未执行实际删除**；dry-run 探测 `git push --dry-run origin --delete refs/heads/fix/colab-vault-mirror-failopen-r4-20261224` 返回 rc=0（broker 输出 `- [deleted] ...`，说明若实际删会成功，故为避免丢失未合入提交 `46e5bbc` 不执行）。删支结果=**未删（保留）**；无 403 删支记录。

## 8. 结算

- 新 beta 头：本结算提交随单次 push 入 beta；push 后 `git ls-remote origin refs/heads/beta` 实核见任务回执/终核日志（本地终核头 `git rev-parse HEAD` 在 push 前记录）。
- ahead/behind（结算提交前相对基线）：相对 beta 起点 `origin/beta...HEAD` = `0 1`（新分支 ahead=1、behind=0）；相对源支 `origin/fix/... ... HEAD` = `1 1`（各 1 个独有 commit）；main 未推送、未改动（ls-remote 头 `897afbfb93d1e2db00e99fc388f89000b7bfb08a`）。
- push 字节量级：**UNKNOWN**（git 未报告，不猜）。
- 整树门：**FAIL**（42 failed / 2564 passed / 12 skipped）；源支预检模块冒烟：**PASS**（未合入）；合并后受影响模块冒烟：**N/A（无合入）**；colab 补台 true lane：**UNKNOWN**（不报 PASS）。

MERGE-COLAB-R25-DONE
