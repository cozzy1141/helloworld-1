# COLAB-BETA-MAIN-FORK-20261220

Marker: `COLAB-BETA-MAIN-FORK-DONE`

- 仓库：`stickland1101/colab-lab`
- 任务支：`fix/colab-beta-main-fork-20261220`
- 分支@头（集成 merge 头）：`fix/colab-beta-main-fork-20261220@46f67d34751bbb8e1437b700c66ad77acb53f8ef`；随后仅追加本报告提交，未再改代码。
- 集成基线：`main=2f16d16886bf9765b53e27245c3e960fae5a104a`，`beta=f99803a458504c1df1ed434c860b7f0592a49916`
- 隔离目录：`/work/colab-lab-lane-colab-beta-main-fork-20261220-4200640a`（唯一后缀 `4200640a`，非共享 checkout）
- 会话临时目录：`/tmp/lane-colab-beta-main-fork-20261220/`
- 性质：beta/main 分叉核对 + 将可集成的 beta 整提合入本支供 PR（no-ff merge，非直推 main/beta；未改共享 `/work/colab-lab`）。
- 核对/执行时点：`2026-12-20T04:17Z` 前后；`ls-remote` 复核 `main`/`beta` 未变。

## 0. Gate0 与隔离 clone

| 检查 | 实测 | 判定 |
|---|---|---|
| hostname | `4200640a3a51`（12 位 hex，非控制面 `hcss-ecs-47d5`；不以 hex 主机名单独当沙箱证据） | PASS |
| `/work` 正面核实 | `ls -ld /work` 存在（目录）；隔离 clone 确认为真 git checkout | PASS |
| 磁盘 | `df -BG /work` → 文件系统 108G、已用 2G、可用 107G（>=20G） | PASS |
| insteadOf | 全局存在 4 条 broker 重写（github/cnb，含 `https://github.com/` 与 `git@github.com:`） | PASS |
| credential.helper | `!cred-git-helper` | PASS |
| 隔离 clone | `git clone https://github.com/stickland1101/colab-lab.git /work/colab-lab-lane-colab-beta-main-fork-20261220-4200640a` rc=0；clone 内 `git remote -v` 解析为 `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git` | PASS |
| 未直连/未泄密 | 未匿名直连 github 私仓，未在报告输出任何凭据值 | PASS |

结论：Gate0 PASS，未 BLOCKED，未零写退出；临时文件全部位于 `/tmp/lane-colab-beta-main-fork-20261220/`。

## 1. 远端头与祖先方向

`git ls-remote origin refs/heads/main refs/heads/beta` 原文：

```text
f99803a458504c1df1ed434c860b7f0592a49916	refs/heads/beta
2f16d16886bf9765b53e27245c3e960fae5a104a	refs/heads/main
```

- `git merge-base origin/main origin/beta` = `2f16d16886bf9765b53e27245c3e960fae5a104a`（即当前 main 头）。
- `git merge-base --is-ancestor origin/main origin/beta` → `rc=0`（**main 是 beta 祖先**）。
- `git merge-base --is-ancestor origin/beta origin/main` → `rc=1`（beta 不是 main 祖先）。
- `git rev-list --left-right --count origin/main...origin/beta` → `0	81`（**main-only=0，beta-only=81**）。
- beta-only 81 提交 = 非 merge 49 + merge 32。
- 提升/集成方向：只有 **beta → main**；本支基于 main，整提 beta 供 PR。

## 2. code/report 差异分开计（`main..beta`）

`git diff --numstat origin/main origin/beta` 分组统计：

| 分组 | 文件数 | 新增行 | 删除行 | 文件清单 |
|---|---:|---:|---:|---|
| 代码/配置/测试/部署文档（非 `reports/`） | 10 | 853 | 53 | `.cnb.yml`(+1)、`Dockerfile`(+4)、`docker/entrypoint.sh`(+28)、`docs/DEPLOY.md`(+29/-22)、`harness/executor_telemetry.py`(+260/-25)、`harness/kaggle_autostart.py`(+83/-3)、`harness/kaggle_lease.py`(+25/-3)、`tests/test_executor_telemetry_rotation_20261220.py`(+206)、`tests/test_kaggle_autostart.py`(+55)、`tests/test_kaggle_push_filenotfound_20261220.py`(+162) |
| `reports/` 报告/证据文件 | 45 | 6333 | 0 | 45 个 `reports/*.md` 及 1 个报告脚本 `reports/kaggle-push-smoke-20261220.py`（含历史 align/audit/cleanup/merge 报告） |

独立计数：非报告代码侧 `10 files, +853/-53`；报告侧 `45 files, +6333/-0`（全量相加 = 55 files, +7186/-53，与 merge 摘要一致）。

## 3. 当前远端分支与“独有代码支清单”

核对时 `git ls-remote --heads origin` 共 **23** 个 head（含 main、beta）。除 main/beta 外 21 支中：已为 beta 祖先 2 支（`colab-lab-backup-20261207` 保护备份、`fix/colab-beta-promote-integrate2-20261219` 供 PR 保护）；非 beta 祖先 19 支。按“非 merge 独有提交且触达 code/test 文件（排除 `reports/` 与根级纯报告 md）”筛出 **5 支独有代码支**：

| 独有代码支@头 | 非 merge 独有提交 | 独有代码/测试文件 | merge-tree vs main / beta | 处置 |
|---|---:|---|---|---|
| `fix/provision-auth403-20261218@35aed7770be7` | 1 | `harness/executor_lease.py`, `harness/gitcred_capability.py`, `tests/test_workspace_provision_stage_repo_env_20261218.py` | rc=0 / rc=0 | 可合但非本支 beta/main 整提范围；留待专门批次/owner |
| `fix/cred-lane-bridge-version-20261215@c80f2ce07cb2` | 2 | `docs/gitcred-envfile-20261214.md`, `harness/acp_env.py`, `harness/admin_app.py`, `harness/colab_templates.py`, `harness/executor_lease.py`, `harness/gitcred_capability.py`, `tests/test_cred_lane_bridge_version_20261215.py` | **rc=1 / rc=1（冲突）** | 冲突支跳过，本路不强解/不合 |
| `fix/executor-units-backtest-20261215@17a592ef0b96` | 1 | `tests/test_executor_units_backtest_20261215.py` | rc=0 / rc=0 | 可合测试证据支；留待专门批次 |
| `fix/executor-install-backtest-20261216@5d03e13f121b` | 1 | `tests/test_executor_units_line_20261215.py` | rc=0 / rc=0 | 可合测试证据支；留待专门批次 |
| `colab-lab-backup-20261207-local@e8c3c395f1bc` | 3 | 历史备份快照（38 个代码/测试路径，多为旧版已演进文件） | **rc=1 / rc=1（冲突）** | 备份保护，不自动合并 |

说明：
- `fix/colab-integration-20261215`、`fix/colab-integration2-20261215`、`fix/colab-integration2-20261215-probe-b55e33c9` 相对 beta 的 ahead 提交全是 merge-only 结构提交（非 merge 独有=0），无新增独有代码。
- 其余 14 支为纯报告/结构/调查支（`cleanup-colab16/19/5-fresh`、`colab-beta-main-audit`、`cred-beta-push-retest`、`merge-colab-batch-bi/bl`、4 个 `investigate/*` 等），非代码支。
- 本任务仅集成 beta/main 分叉（beta 全部内容），未把上述旁支合入本支。

## 4. 集成执行与合并判定

合并前预判：
- `git merge-tree --write-tree origin/main origin/beta` → `rc=0`，结果 tree `92deac3b7c59299873b8d37da43c2d106c409a41`，与 `origin/beta^{tree}` 完全相同，**0 冲突**。
- 因 main 是 beta 祖先，本支从 main 建出后执行 no-ff 合并，**不使用 fast-forward / force push**。

实际执行：

```text
git checkout -b fix/colab-beta-main-fork-20261220 origin/main
git merge --no-ff origin/beta -m "Merge beta@f99803a into fix/colab-beta-main-fork-20261220 (no-ff; PLAN§3)"
```

结果：`rc=0`；生成 merge commit `46f67d34751bbb8e1437b700c66ad77acb53f8ef`，其 tree = `92deac3b7c59299873b8d37da43c2d106c409a41`（等于 beta tree），55 files changed, 7186 insertions(+), 53 deletions(-)。报告提交仅追加 `reports/colab-beta-main-fork-20261220.md`。

合并后判定：**PASS**（无冲突、tree 与 beta 一致、pytest 与 CLI 冒烟均通过）。未直推 main/beta，未 force push；源分支删除尝试：**N/A（本任务仅推供 PR 分支，无待删源支；未对远端执行任何删除）**。

## 5. pytest 与 CLI 冒烟

### 5.1 pytest（隔离 clone 内实跑，均 rc=0）

```text
TMPDIR=/tmp/lane-colab-beta-main-fork-20261220 python3 -m pytest -q -p no:cacheprovider --basetemp=/tmp/lane-colab-beta-main-fork-20261220/pytest-tmp tests/test_executor_telemetry_rotation_20261220.py tests/test_executor_telemetry_colab_producer_20261218.py tests/test_executor_telemetry_colab_20261218.py tests/test_kaggle_autostart.py tests/test_kaggle_push_filenotfound_20261220.py tests/test_harness_main.py
```
结果原文：`50 passed in 42.46s`，`rc=0`。

```text
TMPDIR=/tmp/lane-colab-beta-main-fork-20261220 python3 -m pytest -q -p no:cacheprovider --basetemp=/tmp/lane-colab-beta-main-fork-20261220/pytest-tmp2 tests/test_kaggle_lease.py
```
结果原文：`103 passed in 91.46s (0:01:31)`，`rc=0`。

### 5.2 修改模块冒烟（模块 + 确切命令 + 结果原文含 rc）

`T=/tmp/lane-colab-beta-main-fork-20261220/smoke`；以下均在 merge 后的本支工作树执行。

| 修改模块 | 确切命令 | 结果原文（脱敏）/ rc |
|---|---|---|
| `harness/executor_telemetry.py`（轮转+校验） | `python3 harness/executor_telemetry.py --store-path "$T/telemetry/store.jsonl" --max-bytes 600 --max-backups 2 --max-age-s 3600 emit --backend colab-a --health-file "$T/telemetry/health.json" --now 1800000001`（同参 `--now 1800000002/3/4` 共 4 轮）；随后 `python3 harness/executor_telemetry.py --store-path "$T/telemetry/store.jsonl" validate`；`... show` | 4 轮 emit 均 `rc=0`（各输出含 `"backend": "colab-a"`、`"version": 1` JSON）；文件列表出现 `store.jsonl`、`store.jsonl.1`、`store.jsonl.2`（保留 2 份备份）；validate 输出 `{"count": 3, "empty": false, "failures": [], "path": "/tmp/lane-colab-beta-main-fork-20261220/smoke/telemetry/store.jsonl", "valid": true}`，`rc=0`；show `rc=0` 返回 3 条记录 |
| `harness/kaggle_autostart.py`（单次/loop/锁） | `python3 -m harness kaggle-autostart --lease-file "$T/autostart/missing-lease.json" --state-dir "$T/autostart/state" --root "$PWD" --dry-run --json --now 1800000000`；`python3 -m harness kaggle-autostart ... --dry-run --json --now 1800000000 --loop --loop-iterations 2 --interval 1` | 单次 `rc=0`，输出 `"action": "would_launch"`、`"controller_alive": false`、`"lease": {"exists": false, ... "reason": "missing"}`；loop `rc=0`，输出相同 JSON 两轮（2 次 would_launch，无 spawn）；state dir 生成单实例锁 `kaggle-autostart.lock` |
| `harness/kaggle_lease.py`（缺 bootstrap 路径保留） | `PYTHONPATH="$PWD" python3 "$T/smoke_kaggle_lease.py"`（调用 `KernelBuilder(missing).build(...)` 并检查 `_missing_path_suffix(exc)`）；`python3 -m harness kaggle-lease --help` | 脚本 `rc=0`，输出 `type=FileNotFoundError filename=/tmp/lane-colab-beta-main-fork-20261220/smoke/no-such-bootstrap.py suffix= path=/tmp/lane-colab-beta-main-fork-20261220/smoke/no-such-bootstrap.py`；help `rc=0`，输出 `usage: python3 harness/kaggle_lease.py ...` |
| `docker/entrypoint.sh`（语法 + 禁自启时 exec 路径） | `bash -n docker/entrypoint.sh`；`sed "s#cd /app#cd $PWD#" docker/entrypoint.sh > "$T/entrypoint_test.sh"` 后 `COLAB_LAB_KAGGLE_AUTOSTART=0 bash "$T/entrypoint_test.sh" cred --help` | `bash -n` `rc=0`；替换硬编码 `/app` 的临时副本执行 `rc=0`，输出 `usage: cred.py [-h] ...`（确认 `COLAB_LAB_KAGGLE_AUTOSTART=0` 时不后台拉起，最后 `exec python3 -m harness "$@"` 正常） |
| `Dockerfile` / `.cnb.yml` / `docs/DEPLOY.md` | 由 `pytest` 回归项 `tests/test_kaggle_push_filenotfound_20261220.py`（校验 `kaggle/bootstrap.py` 默认模板打包路径）覆盖，见 5.1 `50 passed`；未做镜像构建 | `rc=0`（50 passed 中包含该测试）；配置/文档为静态变更，无独立 daemon 冒烟 |

## 6. 新问题

无新发现阻断问题。既有未解项（非本 lane 新造）：`fix/cred-lane-bridge-version-20261215` 与备份支对 main/beta 仍有冲突，按规则跳过不强解；4 个可合代码/测试旁支保留待专门批次/owner 决定。

## 7. 权限与收口

- 仅推送任务支 `fix/colab-beta-main-fork-20261220` 一次；未直推 `main`/`beta`，未 force/FF 强推，未删除任何远端分支。
- 未修改共享 `/work/colab-lab`；所有代码合并/测试/冒烟/临时文件均在隔离目录与 `/tmp/lane-colab-beta-main-fork-20261220/`。
