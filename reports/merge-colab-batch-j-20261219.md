# MERGE-COLAB-BATCH-J-20261219：批 J 合入 beta（核头 + 祖先 + 冒烟）

- 分支：`fix/merge-colab-batch-j-20261219`
- Marker：`MERGE-COLAB-BATCH-J-DONE`
- 性质：merge 类（目标 `beta`）；本批 1 支实际合入；未直推 `main`，未 force，未部署/重启。
- 仓库：`stickland1101/colab-lab`
- 隔离目录：`/work/colab-merge-j-0533`（独立 clone，未改共享 `/work/colab-lab` 工作树）
- 会话临时目录：`/tmp/colab-merge-j-0533/`

## Gate0

| 检查 | 实测 |
|---|---|
| hostname | `9a6d10f0bbfa`（12 位 hex，非控制面 `hcss-ecs-47d5`；未单独据此判沙箱，继续正面核验） |
| `/work/colab-lab` | 存在；`git rev-parse --is-inside-work-tree` = `true` |
| 磁盘 | overlay 108G，可用 `106G`（满足 ≥20G 门槛） |
| remote | `origin` = broker `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git` |
| insteadOf | 4 条：GitHub HTTPS / `git@github.com:` / CNB HTTPS / `git@cnb.cool:` |
| credential helper | `!cred-git-helper`（凭据走 capability，未写入本报告） |
| 隔离方式 | `git clone --filter=blob:none https://github.com/stickland1101/colab-lab.git /work/colab-merge-j-0533`（全局 insteadOf 重写到 broker） |

结论：Gate0 通过，未 BLOCKED。

## 合并前 ls-remote / 祖先核

```text
0ec54707c2a61bc1326a97dac6c3799619b2234d  refs/heads/beta
57a86df1bf446e82ddf0d4c6cab79e9da4ba902d  refs/heads/fix/colab-kaggle-shaping-sim-20261219
```

- 基线 `beta` = `0ec5470`（与任务给定一致）。
- `57a86df` 不是 `beta` 祖先（`git merge-base --is-ancestor` = NO），需要实际合入。
- 源支相对 beta 的差异：仅新增 `reports/kaggle-shaping-sim-20261219.md`（+175）。

## 合入

- merge commit：`b8962bdd2e40625b07e3854f77eb473adbaafb07`（`--no-ff --no-edit`）。
- 冲突：0；跳过项：0。
- 合入内容：`reports/kaggle-shaping-sim-20261219.md` 新增 175 行，无代码变更。

## 合并后冒烟（确切命令 + 结果原文，已脱敏）

1) 相关 pytest（shaping sim + lead stagger）：

```text
$ python -m pytest -q tests/test_kaggle_stagger_sim.py tests/test_kaggle_lead_stagger_20261215.py
.............                                                            [100%]
13 passed in 252.12s (0:04:12)
rc=0
```

2) Kaggle shaping 仿真真跑（min-online 路径，24h 验收窗口）：

```text
$ python harness/kaggle_stagger_sim.py --hours 48 --warmup-h 24 --min-online 1 --tick-s 300 --json --workdir /tmp/colab-merge-j-0533/sim-48h-w24-t300
rc=0
"ok": true
"window_h": 24.0
"online_min": 3
```

3) 空窗口路径（`summarize` 窗口无样本）：

```text
$ python - <<'PY'  # run_sim(2h, tick=300); summarize(start=end=1799000000.0)
{'ok': False, 'error': 'empty_window'}
rc=0  # 断言返回值等于预期
```

- 全保真 72h@60s 在本环境单跑超过 600s 超时，故冒烟用 24h 验收窗口 + tick 300；语义路径均真实执行，非 unit/build 替代。

## 源支删除结果

- `fix/colab-kaggle-shaping-sim-20261219`：**未删除**。本 lane 规则禁止删除分支，未发起删除尝试；403 清单：空（无尝试）。

## 推送结算

- 单次推送目标：`beta`，范围 `0ec5470` → 本报告提交；未推送本 lane 的 fix 分支，未直推 `main`，未 force。
- 推后以 `ls-remote` 自核 beta 头，并以 `lane_notify done` 的 `commit` 字段记录。

## 新问题

- 无阻塞/新增代码问题。
- 观察（非阻塞）：全保真 72h@60s 仿真单跑超过 10 分钟，建议后续冒烟统一用 `--tick-s 300` + 24h 验收窗口，或为仿真加性能基准。
