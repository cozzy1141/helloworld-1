# merge-colab-batch-bz-20261220

- Marker: `MERGE-COLAB-BZ-DONE`
- repo: `colab-lab`
- 隔离目录：`/work/colab-merge-bz-7012`（唯一后缀 `7012`，未共用共享 checkout）
- 会话专属 tmp：`/tmp/lane-bz-7012/`
- 任务：merge 批 BZ。合 7009 的 merge 批 BY 报告支 `fix/merge-colab-batch-by-20261220` 入 `beta`；合前 `ls-remote` 核头/祖先/独有，已祖先或不存在则 no-op 入清理清单；合后冒烟；源支删除尝试；只推 `beta` 不直推 `main`；本支推报告。

## 0. Gate0 / 环境正面核

- `hostname` → `86670f958b39`（12 位 hex，**不单独**作为沙箱证明）。
- `/work` 存在：`ls -d /work` → `/work`；`/work/colab-merge-bz-7012` 为隔离工作目录。
- 磁盘：`df -h /work` → `overlay 108G 3.0G 105G 3% /`（可用 105G ≥ 20G）。
- rewrite 通路：`git config --global --get-regexp 'url\..*\.insteadof'` 已有
  `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/` 等 4 条，无需手动补。
- 克隆经 broker：`git fetch origin beta`（origin=`https://github.com/stickland1101/colab-lab.git`，由 insteadOf 重写到 `code.stickland.top`），rc=0。未匿名克隆私仓。
- 凭据值未写入任何文件/报告，也未回显。

## 1. 会话迁移说明（不影响结论）

- 前一租约传输中断；控制面周期快照（`2026-12-20T07:20:08Z`，`/home/collin/.local/state/bridge/session-git/3488c330.json`）恢复后的 `/work/colab-merge-bz-7012` 无 `.git`，`work.patch`/`untracked.txt` 均为空（`.bridge-preserve/3488c330/`）。
- 按“磁盘现状为准”重建：`git init` + `git remote add origin https://github.com/stickland1101/colab-lab.git` + `git fetch origin beta` + `git checkout -f -B beta origin/beta` → `86130d3`。
- 迁移前已完成并记录：源支不存在核验、beta 冒烟（pytest 28 passed；CLI `env-report` rc=3）、源支删除尝试（remote ref does not exist）。迁移后对同一 beta 头重跑冒烟，结论一致。

## 2. 源支核验（合前 beta=`86130d3`，`ls-remote` 现查）

`git ls-remote origin beta fix/merge-colab-batch-by-20261220 fix/merge-colab-batch-bz-20261220` 仅返回：

```
86130d3d488afd19e7a18838cb5c1b1d9baee273	refs/heads/beta
```

- **源支头：不存在**（`fix/merge-colab-batch-by-20261220` 在 origin 无 ref，无法做祖先/独有 diff）。
- 7009 转录（`/tmp/.pi/agent/sessions/2026-12-20T07-00-57-978Z_01a29240-ebc2-771f-a173-cd9791bb0a1e.jsonl`）显示：BY lane 已把 `fix/merge-colab-batch-bx-20261220@08cefd4` 与 `fix/executor-units-backtest-fix-20261220@556537c` 合入 beta（`aa0ef3b`、`86130d3`），只 push 了 beta（`fd383ef..86130d3`），`lane_notify done` 的 branch 字段为 `beta`；**未创建/推送报告支**。
- 故 BY 的工作已全部在 beta 中；报告支从未上远端。**no-op，入清理清单**（无需合并、无冲突）。
- 7009 冒烟节（转录尾）已查收：`pytest -q tests/test_executor_units_backtest_20261215.py tests/test_executor_units_line_20261215.py tests/test_executor_units_phase5_20261212.py` → `28 passed in 44.84s`（rc=0）；CLI `python3 -m harness env-report --skip-net --quiet` → rc=3（无 GPU 判定），CLI 正常执行并写出 schema JSON。冒烟节存在，非“缺冒烟”。

## 3. 合入结果

- 本批合并：无（源支不存在且其内容已在 beta）。
- 合后 beta 头：`86130d3d488afd19e7a18838cb5c1b1d9baee273`（与合前相同，`ls-remote` 现查一致，未 push beta）。
- 冲突：无。

## 4. 合后冒烟（beta 头 `86130d3`，真执行）

### 4.1 受影响模块 pytest

确切命令：

```
python3 -m pytest -q tests/test_executor_units_backtest_20261215.py tests/test_executor_units_line_20261215.py tests/test_executor_units_phase5_20261212.py
```

结果原文（rc=0）：

```
............................                                             [100%]
28 passed in 3.10s
```

### 4.2 CLI 真执行

确切命令：

```
python3 -m harness env-report --skip-net --quiet --out /tmp/lane-bz-7012/env.json
```

结果原文（脱敏）：`rc=3`；输出文件 `schema: colab-lab/env_report/1`；
`verdict: {"gpu_name": null, "is_gpu_runtime": false, "torch_cuda_ok": false, "usable": false}`；
`torch 2.14.1+cpu`、`cuda_available=false`。CLI 正常执行并写出 schema JSON；rc=3 为无 GPU 环境判定，与本次合并无关。

**判定：PASS**（pytest 受影响模块 + CLI 路径；GPU 可用性不适用）。仅 unit/build 不单独算冒烟，此处已含 CLI 真执行。

## 5. 源支删除结果

尝试：`git push origin --delete fix/merge-colab-batch-by-20261220` → rc=1：

```
error: unable to delete 'fix/merge-colab-batch-by-20261220': remote ref does not exist
```

非 403；该支本就不存在（已入清理清单）。

## 6. 新问题节

- 7009（BY lane）未按 lane 结算格式推送自己的报告支 `fix/merge-colab-batch-by-20261220`，只 push 了 `beta` 并写 `lane_notify done`。影响：本批无可合分支，只能 no-op；BY 的 markdown 报告未进 beta（内容仅存在于 7009 最终消息与 lane inbox）。证据：`ls-remote` 无该 ref；7009 转录与 `lane_notify` 记录（branch=`beta`, commit=`86130d3`）。非本次合并引入。

## 7. 推送

- 本支 `fix/merge-colab-batch-bz-20261220` 推报告（见推送输出）。
- `beta` 无变化，未推送；未触碰 `main`。
