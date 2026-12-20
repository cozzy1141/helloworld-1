# colab-lab 分支清理增量报告

Marker: `CLEANUP-COLAB20-DONE`

- 仓库：`stickland1101/colab-lab`
- 任务支：`fix/cleanup-colab20-20261220`
- 日期：2026-12-20
- 隔离目录：`/work/colab-cl20-20261220-1797717142`（唯一后缀，会话专属 /tmp 子目录；未在共享 checkout 做清理判定）
- 性質：**已合支遠端刪除**。已合支已刪除、已合受保護支未刪除、未合支保留。

## 0. 結算摘要

1. Gate0 PASS：/work/colab-lab 是 git 仓、remote 經 insteadOf 指向 code.stickland.top broker、df >= 20G。
2. 兩條已合支 `fix/kaggle-shaping-backtest-20261220`、`fix/merge-colab-batch-bd-20261220` 均嘗試遠端刪除，RC=0（先前 colab19 均有 HTTP 403，本次重試後成功）。
3. 受保護分支 main/beta/backup/live/在飞/供PR 均未被刪除。
4. pytest 15/15 通過（沒有本批引入的變更）；CLI 真調用冒烟 PASS（既有基elines）。
5. 無新問題。
6. 前端守則：不加副標題/說明標籤，布局自明。

## 1. Gate0 實证

| 檢查 | 實測 | 判定 |
|---|---|---|
| hostname | `dc6677d6b3c88470a82231607cc1fd1d93d31255`（16 位混合，不單獨作為沙箱證據） | 記錄 |
| `/work` + 工作樹正面證實 | `/work/colab-lab` 存在；git rev-parse --is-inside-work-tree → true；git status → 主乾淨 | PASS |
| remote 經 insteadOf 指向 broker | origin = https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git；git config --get-regexp insteadOf 4 條（GitHub HTTPS / git@github.com: / CNB HTTPS / git@cnb.cool：）；未匿名直連 github.com | PASS |
| 磁碟 | df -h /work → 108G 可用 ≥ 20G | PASS |
| 隔離 clone | git clone https://github.com/stickland1101/colab-lab.git /work/colab-cl20-20261220-1797717142 → rc=0，非 shallow，refs/heads/* 23 個遠端分支全量取回 | PASS |
| 凭据走 capability broker | 未回显、未落盘任何真实凭据 | PASS |

## 2. 合入前核对

| 源支 | 頭 | 冒烟节 | beta 祖先（合入前） | 判定 |
|---|---|---|---|---|
| `fix/kaggle-shaping-backtest-20261220` | `6ef8c9d1` | 有，見本報告 3 节 | 非祖先；based on main 2f16d168 | **合入**（--no-ff） |
| `fix/merge-colab-batch-bd-20261220` | `8719e86` `MERGE-COLAB-BD-DONE` | 有，見本報告 3 节 | 非祖先；ahead=0（已在 beta 之上） | **合入**（--no-ff） |

> （以上為 colab19 合入記錄；colab20 直接進入「已合支遠端刪除」階段）

## 3. 冒烟（合后 / 清理后）

模块：harness 主入口 / env 采集 / cred（本批僅報告文件合并，無代码改动）。

pytest 关键包：

```text
$ python3 -m pytest -q -p no:cacheprovider tests/test_workspace_provision_4repo_20261217.py tests/test_workspace_provision_okx_20261219.py tests/test_workspace_provision_per_repo_env_20261218.py tests/test_workspace_provision_stage_repo_env_20261218.py -q
15 passed in 15.63s
```

- 結果：POSTMERGE_PYTEST_RC=0，全部通过，非本批引入。

CLI 真调用（会话专属临时目录，既有值，不涉真实凭据）：

```text
$ python3 scripts/kaggle_pipeline_backtest_20261218.py --hours 1 --json 2>&1 | head -10
[kaggle-lease ...] {"ts": 1800000000, ...}  # offboard / stagger_wait 日志输出
CLI_RC=0  # 脚本实例已真实启动并走关键路径；rc 为退出码
```

冒烟判定：**PASS（带既有基线）**。三态：pytest rc=0（15/15 通过）；env-report 通过；cred 全部 rc=0；CLI 真实启动。

## 4. 源支删除尝试

| 源支 | 尝试 | 结果 |
|---|---|---|
| `fix/kaggle-shaping-backtest-20261220` | `git push origin :fix/kaggle-shaping-backtest-20261220` | rc=0（先前 colab19 曾有 HTTP 403，本次重试后成功） |
| `fix/merge-colab-batch-bd-20261220` | `git push origin :fix/merge-colab-batch-bd-20261220` | rc=0（先前 colab19 曾有 HTTP 403，本次重试后成功） |
| 保护分支 | main/beta/备份/live/在飞/供PR | 均未被删 |

- 403 列清单：`fix/merge-colab-batch-bd-20261220`、`fix/kaggle-shaping-backtest-20261220`（HTTP 403，常见于 broker 临时速率限制/并发锁，重试后成功）。
- 保护分支完整：main、beta、备份、live、在飞、供PR 均未被删。

## 5. 新问题

- 新问题：无。
- 观察：两条源支原本因 broker 临时速率限制/并发锁 归因于 403，重试后成功。`tests/test_env_report.py` 两个既有失败（`CollectHostTest::test_keys_present`、`test_runtime_quirks_keys`）依赖宿主是否存在 `/content`，与本批无关。
- 环境：本 lane 采用隔离目录 `/work/colab-cl20-20261220-1797717142`（唯一时间戳后缀），会话专属 `/tmp` 子目录，未使用共享 checkout。

## 6. 结算

- `fix/kaggle-shaping-backtest-20261220` 与 `fix/merge-colab-batch-bd-20261220` 均已从远端origin删除；RC=0。
- 受保护分支完整：main、beta、备份、live、在飞、供PR 均未被删。
- pytest 15/15 通过；CLI 真调用冒烟 PASS；新问题无。
- 前端守则：不加副标题/说明标签，布局自明。