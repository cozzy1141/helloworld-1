# MERGE-COLAB-SHAPING-20261218：kaggle-shaping-conflict@1234619 合入 beta

- 分支：`fix/merge-colab-shaping-20261218`
- Marker：`MERGE-COLAB-SHAPING-20261218-DONE`
- 性质：merge 类（合入目标 `beta`），未直推 `main`，未删除任何他人分支，未部署/重启。
- 仓库：`stickland1101/colab-lab`（隔离 clone：`/work/shaping2-iso-043031-17559`）
- 会话临时目录：`/tmp/lane-shaping2/`（pytest 临时/日志/冒烟状态均在子目录内）

## Gate0

| 检查 | 实测 |
|---|---|
| hostname | `04d9db3cf5f3`（12 位 hex，非 `hcss-ecs-47d5`；未单独据此判沙箱） |
| `/work` | 存在可写；`df -h /work` 可用 `107G`（>20G 门槛） |
| 目标仓 checkout | `/work/colab-lab` 存在（`origin` 经 broker 重写）；另做隔离 clone：`/work/shaping2-iso-043031-17559` |
| insteadOf 注入 | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof` 覆盖 `https://github.com/` 与 `git@github.com:`；`credential.helper=!cred-git-helper` |
| 隔离 clone | `git clone https://github.com/stickland1101/colab-lab.git /work/shaping2-iso-043031-17559` rc=0，remote 显示 broker URL；未用共享 checkout |

结论：Gate0 通过，未 BLOCKED。

## ls-remote 现状（合并前）

| ref | 远端实测 | 说明 |
|---|---|---|
| `refs/heads/beta` | `19861ea86a5e811243b5fe9816ba0b8ab923839b` | 目标 beta（12:23 核验一致） |
| `refs/heads/fix/kaggle-shaping-conflict-20261218` | `1234619fed8e63be41e74de9b91cb4c39f7cb051` | 待合入源分支 |
| `refs/heads/main` | `d61da98f3642e8a68e3d2792d5f79684a6e7a601` | 未触碰 |

- `git merge-base --is-ancestor 1234619 origin/beta` → rc=1（**未合入，非 no-op**）。
- merge-base：`8a28058c0498b930d145dd715154d7aacba40f40`。

## 冲突与语义裁决

`git merge --no-ff --no-commit 1234619` 产生 4 个冲突（与 preflight 报告一致）：

- content：`harness/kaggle_lease.py`
- content：`harness/kaggle_stagger_sim.py`
- content：`tests/test_kaggle_lease.py`
- add/add：`tests/test_kaggle_stagger_plan_20261218.py`

另发现 3-way 合并的“净零回退”陷阱：beta 已含源分支中间提交的等价内容（`38271b1`/`a3afa50`，4h shaping 硬底），而源分支最终 `a1899e1` 回到 30min 防连推底 + 3.4h 相位 + 5.2h lead + resident floor；对 `kaggle-accounts.json`、`tests/test_kaggle_stagger.py`、`tests/test_kaggle_stagger_sim.py` 等文件，源分支相对 merge-base 的净变化可能被 git 自动合并保留成 beta 的旧 4h 口径。

裁决：以源分支 `1234619` 的最终 shaping 语义为准，将其触碰的全部 11 个路径（代码/测试/报告）恢复为 `1234619` 树内容；核验 `git diff --cached 1234619 -- <11 paths>` 为空。beta 在这 11 个文件上无超出 `38271b1`/`a3afa50` 的其它改动，故未丢失 beta 独有内容。

- merge commit：`84a345f46adfc32e8b2e3e362d64c6212ee2b11b`
  - parents：`19861ea86a5e811243b5fe9816ba0b8ab923839b`（beta）+ `1234619fed8e63be41e74de9b91cb4c39f7cb051`（源）
  - 提交信息含 `MERGE-COLAB-SHAPING-20261218-DONE`

## 相关 pytest

全部离线执行，日志在 `/tmp/lane-shaping2/`；拆文件运行以避开慢仿真用例合并超时（超时非失败，逐文件均跑完）。

```
python3 -m pytest -q \
  tests/test_kaggle_shaping_conflict_20261218.py \
  tests/test_kaggle_stagger_plan_20261218.py \
  tests/test_kaggle_stagger_phase_20261215.py \
  tests/test_kaggle_stagger.py
```
→ `33 passed in 82.89s`，rc=0。

```
python3 -m pytest -q tests/test_kaggle_lease.py
```
→ `103 passed in 18.53s`，rc=0。

```
python3 -m pytest -q tests/test_kaggle_lead_stagger_20261215.py
```
→ `11 passed in 190.57s`，rc=0。

```
python3 -m pytest -q tests/test_kaggle_stagger_sim.py
```
→ `2 passed in 150.42s`，rc=0。

补充相关回归：

```
python3 -m pytest -q \
  tests/test_kaggle_successor_link.py \
  tests/test_lease_params.py \
  tests/test_kaggle_provider_sessions_max_20261215.py \
  tests/test_lease_no_reclaim_record_times_20261215.py \
  tests/test_claim.py \
  tests/test_survival_log.py
```
→ `139 passed in 69.67s`，rc=0。

合计：149 项 shaping/lease 主回归 + 139 项补充回归全部通过。

## 冒烟

修改模块：`harness/kaggle_stagger_sim.py`、`harness/kaggle_lease.py`（均为真实 CLI 调用，输出已去除逐 tick 日志，无凭据）。

1. 调度仿真 CLI（72h，tick=1800s）：

```
python3 harness/kaggle_stagger_sim.py --hours 72 --warmup-h 24 --queue-h 5 --tick-s 1800 --json
```

rc=0，关键输出（JSON 摘要）：

```
"ok": true
"online_min": 3
"online_avg": 3.41
"min_push_gap_s": 12600
"ticks_with_batch_push": 0
"slot_first_push_phase_h": {"0": 10.5, "1": 14.0, "2": 0.0, "3": 3.5, "4": 7.0}
"slot_avg_cycle_h": {"0": 17.5, "1": 17.5, "2": 17.5, "3": 17.5, "4": 17.5}
"checks": min_online ok=true (value=3 required=3), no_same_tick_batch_push ok=true,
          push_gap_floor ok=true (value_s=12600 required_min_s=1800),
          phase_cycle ok=true, phase_gap ok=true (value_s=12600 required_min_s=11628)
```

2. 租约控制器 CLI 只读状态（状态文件隔离在 `/tmp/lane-shaping2/smoke_state`）：

```
python3 harness/kaggle_lease.py --config harness/kaggle-accounts.json \
  --state-dir /tmp/lane-shaping2/smoke_state \
  --lease-file /tmp/lane-shaping2/smoke_state/kaggle-lease.json status
```

rc=0，关键输出：

```
"leases": [],
"successor_lead": {"effective_s": 18720, "hours": 5.2, "anchor": "drain_at",
                   "alert_horizon_s": 18720, "configured_s": 18720, "min_s": 18720, ...}
"stagger": {"min_push_gap_s": 1800, "default_queue_est_s": 18000,
            "accounts": {"balsercamps": {"cycle_s": 61200, "slots": 5,
            "interval_s": 12240, "slot_phase_s": [0, 12240, 24480, 36720, 48960]}}}
```

## 推送

单次 push（无 force，同一提交同时更新自己的 fix 分支与目标 beta）：

```
git push origin HEAD:refs/heads/fix/merge-colab-shaping-20261218 HEAD:refs/heads/beta
```

不直推 `main`，不删除 `fix/kaggle-shaping-conflict-20261218` 或任何他人分支。

## 新问题

无。
