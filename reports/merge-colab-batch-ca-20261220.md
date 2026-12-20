# Merge batch CA - colab-lab

- Marker: `MERGE-COLAB-CA-DONE`
- Repo: `colab-lab`
- 落点：`hcss-ecs-47d5` 容器名非匹配，但 `/work` 存在（hostname `f712afba7f15`，12 位 hex 不单独判沙箱）→ Gate0 通过
- 隔离目录：`/work/colab-lab-merge-colab-batch-ca-1533`（唯一后缀 1533）
- 会话临时：`/tmp/lane-merge-colab-batch-ca-1533/`
- 凭据：capability broker（`code.stickland.top`），`url.insteadOf` rewrite 已存在，未匿名/直连克隆
- 磁盘预检：`df` 可用 105G（>20G）→ 通过

## 1. 源支核验（合前 beta=`86130d3`，`ls-remote` 现查）

| 源支 | 任务 | ls-remote 头 | 与 beta 关系 | 独有提交 | 变更文件 |
|---|---|---|---|---|---|
| `fix/merge-colab-batch-bz-20261220` | 7012 | `4407c34` | merge-base=beta，ahead 1 / behind 0 | 1 (`4407c34`) | `reports/merge-colab-batch-bz-20261220.md`（新增 92 行） |
| `fix/cleanup-colab32-20261220` | 7014 | `98666a1` | merge-base=beta，ahead 1 / behind 0 | 1 (`98666a1`) | `reports/branch-cleanup-colab32-20261220.md`（新增 94 行） |

- 均非 beta 祖先（未合过），需合入。
- 冒烟节查收：BZ 报告含 `MERGE-COLAB-BZ-DONE`，冒烟节为 pytest 受影响模块 + CLI `env-report` 真执行；cleanup32 报告含 `CLEANUP-COLAB32-DONE`，注明纯报告、无模块可冒烟（N/A）。
- 冲突预判：两支各只新增一个互不相同的报告文件，无交集 → 无冲突。

## 2. 合并

- `git merge --no-ff --no-edit origin/fix/merge-colab-batch-bz-20261220` → `0ff9c26`（ort，1 file +92）
- `git merge --no-ff --no-edit origin/fix/cleanup-colab32-20261220` → `7ecb8d9`（ort，1 file +94）
- 无冲突，未强解。

## 3. 合后冒烟（beta 头 `7ecb8d9`，真执行）

```
$ python3 -m pytest -q tests/test_executor_units_backtest_20261215.py tests/test_executor_units_line_20261215.py tests/test_executor_units_phase5_20261212.py
............................                                             [100%]
28 passed in 2.01s
rc=0

$ python3 -m harness env-report --skip-net --quiet
rc=3
# 展开输出：host f712afba7f15 ... gpu (none) ... -> results/env.json usable=False
```

- CLI `rc=3` 为“无 GPU → usable=False”判定，CLI 正常执行并写 schema JSON，非崩溃。
- 本次仅合入报告文件，未改生产代码；仍真跑了受影响测试模块与 CLI 接口路径。

**判定：PASS**

## 4. 源支删除结果

- `fix/merge-colab-batch-bz-20261220`：`git push origin --delete` → `- [deleted]`，rc=0
- `fix/cleanup-colab32-20261220`：`git push origin --delete` → `- [deleted]`，rc=0
- **403 清单：无**
- 保护支（main/beta/crawl/备份/live/在飞/供 PR）未删。

## 5. 新问题

无。
