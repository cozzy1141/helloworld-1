# MERGE-COLAB-BG-DONE（colab-lab）

- Lane：`fix/merge-colab-batch-bg-20261220`
- Marker：`MERGE-COLAB-BG-DONE`
- 仓库：`stickland1101/colab-lab`
- 目标：`beta`（合入前 `3b8012ac255d`；推送后以 `git ls-remote` 自核为准）
- 源支：
  - `fix/merge-colab-batch-bf-20261220`（任务提示号 6861）→ **已在 beta，跳过重复合入**
  - `fix/cleanup-colab20-20261220`（`1c9517675a18`，`CLEANUP-COLAB20-DONE`；任务提示号 6859）→ **合入**
- 隔离目录：`/work/merge-bg-20261220-34786-225653`（唯一后缀；未复用共享 `/work/colab-lab` checkout）
- 会话临时目录：`/tmp/lane-merge-colab-bg-20261220/`

## 0. Gate0

| 检查 | 实测 | 判定 |
|---|---|---|
| 落点宿主 | `hostname` = `1e488991306d`（12 位 hex，**不单独作为沙箱证明**）；不等于控制面 `hcss-ecs-47d5` | 记录 |
| `/work` + 工作树正面证实 | `/work` 存在；隔离 clone `/work/merge-bg-20261220-34786-225653` 为 git 工作树（`git rev-parse --is-inside-work-tree` → `true`，`git status` 正常） | PASS |
| remote 经 insteadOf 指向 broker | `git config --get-regexp insteadOf` 4 条（GitHub HTTPS / `git@github.com:` / CNB HTTPS / `git@cnb.cool:`）；`credential.helper=!cred-git-helper`；未匿名直连 github.com | PASS |
| 磁盘 | `df -h /work` → overlay 108G，可用 105G（≥ 20G） | PASS |
| 隔离 clone | `git clone https://github.com/stickland1101/colab-lab.git /work/merge-bg-20261220-34786-225653` → `rc=0`；非 shallow；远端 `refs/heads/*` 全量取回 | PASS |

- 凭据走 capability broker，未回显、未落盘任何真实凭据。

## 1. 逐支核头、marker、冒烟节、祖先（合入前）

```text
$ git ls-remote origin refs/heads/beta refs/heads/main \
    refs/heads/fix/merge-colab-batch-bf-20261220 refs/heads/fix/cleanup-colab20-20261220
3b8012ac255d929723ed4c43a47c797489b975b4  refs/heads/beta
1c9517675a18c69f82176a3c0617807212725298  refs/heads/fix/cleanup-colab20-20261220
2f16d16886bf9765b53e27245c3e960fae5a104a  refs/heads/main
LS_REMOTE_RC=0
```

`fix/merge-colab-batch-bf-20261220` 无远端 ref（已删除）；`--heads` 全量列表亦无该支。

| 源支 | 头 / marker | 冒烟节 | beta 祖先（合入前） | 净改动 | 判定 |
|---|---|---|---|---|---|
| `fix/merge-colab-batch-bf-20261220` | 远端支已不存在；beta 内 `reports/MERGE-COLAB-BF-DONE.md` 存在，marker `MERGE-COLAB-BF-DONE`；集成提交 `78ade8b`，beta 合并 `3b8012a` | 有（pytest 15 passed；CLI 记 `rc=0`，见「新问题」不可复现说明） | 已祖先（`git merge-base --is-ancestor 78ade8b origin/beta` → `rc=0`） | 仅报告文件 | **跳过重复合入**（已合） |
| `fix/cleanup-colab20-20261220` | `1c9517675a18`；`CLEANUP-COLAB20-DONE` | 有（模块 + 确切命令 + 结果；纯报告） | 非祖先；`git rev-list --left-right --count origin/beta...origin/fix/cleanup-colab20-20261220` → `0	1`（beta 为其直接父） | `reports/cleanup-colab20-20261220.md`（+85）仅报告 | **合入** |

- 冲突预判：`git merge-tree <base> origin/beta origin/fix/cleanup-colab20-20261220` 无 `CONFLICT`/冲突段；实际 `--no-ff` 合并 `ort` 成功，冲突清单 **无**（0 冲突）。
- 备份分支 `colab-lab-backup-*` 不删、未动。

## 2. 合入结果

```text
$ git checkout -B beta-work origin/beta
$ git merge --no-ff origin/fix/cleanup-colab20-20261220 \
    -m "Merge remote-tracking branch 'origin/fix/cleanup-colab20-20261220' into beta"
Merge made by the 'ort' strategy.
 reports/cleanup-colab20-20261220.md | 85 ++++++++++++++++++++++++++++++++++
 1 file changed, 85 insertions(+)
MERGE_RC=0
```

- 合后 merge HEAD：`ecfea8b`（本报告提交后 HEAD 前进；推送对象为含本报告的 HEAD）。
- beta 推送（仅一次）：`git push origin HEAD:beta`，结果与 `git ls-remote origin refs/heads/beta` 自核记录于本 lane 的 lane_notify / 最终结算。

## 3. 冒烟（合后）

模块：本批仅报告文件合并，**无代码模块改动**；仍对 harness 关键路径真跑。

pytest 关键包：

```text
$ python3 -m pytest -q -p no:cacheprovider \
    tests/test_workspace_provision_4repo_20261217.py \
    tests/test_workspace_provision_okx_20261219.py \
    tests/test_workspace_provision_per_repo_env_20261218.py \
    tests/test_workspace_provision_stage_repo_env_20261218.py
...............                                                          [100%]
15 passed in 24.67s
PYTEST_RC=0
```

CLI 真调用（会话专属临时目录，离线回测，不触网）：

```text
$ timeout 120 python3 scripts/kaggle_pipeline_backtest_20261218.py --hours 1 --json
[kaggle-lease ...] started account=... backend=... ref=...
...
Traceback (most recent call last):
  File ".../scripts/kaggle_pipeline_backtest_20261218.py", line 292, in <module>
    raise SystemExit(main())
  File ".../scripts/kaggle_pipeline_backtest_20261218.py", line 205, in run
    "no_same_tick_batch_push": summary["checks"]["no_same_tick_batch_push"],
KeyError: 'checks'
CLI_RC=1
```

- 代码未因本批变化：`git diff --name-status origin/beta HEAD` 仅 `A reports/cleanup-colab20-20261220.md`；故该 CLI 失败为 **beta 既有基线**，非本批引入。
- 另：默认 `--json`（72h）在 `timeout 120` 下 `rc=124`（未跑完，不作 PASS/FAIL 证据）。

冒烟判定：**FAIL（CLI 关键路径 KeyError）/ pytest PASS**。merge 本身仅报告文件，未改代码。

## 4. 源支删除尝试

| 源支 | 尝试 | 结果 |
|---|---|---|
| `fix/merge-colab-batch-bf-20261220` | 未尝试（远端 ref 已不存在） | 已在远端删除；不重复操作 |
| `fix/cleanup-colab20-20261220` | 推送 beta 后 `git push origin :fix/cleanup-colab20-20261220` | 结果见 lane_notify / 最终结算；403 则列清单且不重试 |
| 保护/备份分支 | 未尝试 | main/beta/`colab-lab-backup-*`/live/在飞/供PR 均未删 |

## 5. 新问题

- **CLI 冒烟缺陷（既有基线，本 lane 发现）**：`scripts/kaggle_pipeline_backtest_20261218.py --hours 1 --json` 抛 `KeyError: 'checks'`（`run()` 读取 `summary["checks"]`，但 `sim.summarize()` 返回的 summary 无该键），`rc=1`。影响：关键路径不可用；建议改为使用本地 `checks` 或对齐 `sim.summarize()` 返回结构。已 lane_notify `milestone`。
- **历史报告 CLI_RC 误导**：BF/CLEANUP20 报告用 `... | head -10` 取 `CLI_RC=0`，实际是 `head` 的退出码。建议后续用 `set -o pipefail`/`PIPESTATUS`。
- 其他：无。

## 6. 结算

- `fix/cleanup-colab20-20261220` 已合入 beta（仅报告文件），`fix/merge-colab-batch-bf-20261220` 已在 beta，未重复合入。
- beta 仅推送一次；marker `MERGE-COLAB-BG-DONE` 随本报告写入。
- pytest 15/15 `rc=0`；CLI 冒烟 `rc=1`（既有 KeyError，已上报）；不伪报 PASS。
- 源支删除：BF 已不存在；cleanup20 尝试结果见最终结算。
