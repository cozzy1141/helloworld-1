# MERGE-COLAB-BATCH-G-20261219：批 G 合入 beta（逐支祖先核）

- 分支：`fix/merge-colab-batch-g-20261219`
- Marker：`MERGE-COLAB-BATCH-G-DONE`
- 性质：merge 类（目标 `beta`）；本次逐支核验后**无一支需要合并**，未直推 `main`，未删除分支，未部署/重启。
- 仓库：`stickland1101/colab-lab`
- 隔离 clone：`/work/colab-lab-keeper0048-mergeg`（唯一后缀 `keeper0048`，未用共享 checkout）
- 会话临时目录：`/tmp/lane-keeper0048-mergeg/`（日志/冒烟输出均在此）

## Gate0

| 检查 | 实测 |
|---|---|
| hostname | `1bf6412c9aef`（12 位 hex，非 `hcss-ecs-47d5`；未单独据此判沙箱） |
| `/work` | 存在；`/work/colab-lab` checkout 存在，另做隔离 clone 成功 |
| 磁盘 | `df -h /work`：`105G` 可用（>20G 门槛） |
| 现有仓 remote.origin.url 原文 | `https://github.com/stickland1101/colab-lab.git` |
| insteadOf 原文 | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/`；同前缀另覆盖 `git@github.com:`；另见 cnb 两条 |
| credential helper | `credential.helper !cred-git-helper` |
| 隔离 clone | `git clone https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git /work/colab-lab-keeper0048-mergeg` rc=0；clone 内 `remote.origin.url` 即 broker URL，未匿名直连 github |

结论：Gate0 通过，未 BLOCKED。

## ls-remote 现状（合并前原文）

```
bb2dd012d1391dd273deaa06afab97085e2f3bfa	refs/heads/beta
3e04b0cb24bdf4f928c0c09eaf42a7f782798689	refs/heads/fix/colab-harness-cred-entry-20261218
129360bba71db9bf9ecd795e8c52c8fbb5ed5061	refs/heads/fix/colab-okx-sweep-ws404-recheck-20261218
```

## 逐支祖先核验（只合非祖先）

| 源分支 | 头 | `git merge-base --is-ancestor <头> beta` | `beta..<头>` 提交数 | 裁决 |
|---|---|---|---|---|
| `fix/colab-harness-cred-entry-20261218` | `3e04b0cb24bd`（6212） | rc=0 | 0 | 已是 beta 祖先，跳过 |
| `fix/colab-okx-sweep-ws404-recheck-20261218` | `129360bba71d`（6208） | rc=0 | 0 | 已是 beta 祖先，跳过 |

- beta 当前头 `bb2dd012d139` 已分别包含两支：`f054f45 Merge fix/colab-harness-cred-entry-20261218 (3e04b0c) into beta`、`bb2dd01 Merge fix/colab-okx-sweep-ws404-recheck-20261218 (129360b) into beta`。
- 因此本次无 merge commit、无冲突；不存在“冲突跳过”的分支。
- `beta` 内容未变：仍为 `bb2dd012d139`。

## 推送

- `git push origin beta`：`Everything up-to-date`（beta 无新提交，远端仍 `bb2dd012d139`）。
- `git push -u origin fix/merge-colab-batch-g-20261219`：仅推本报告分支；首次尝试遇 `HTTP 502`（`RPC failed; curl 22`），重试成功。

## 冒烟（模块 + 确切命令 + 结果）

隔离 clone 内、beta 树上执行（日志 `/tmp/lane-keeper0048-mergeg/`）：

1) harness 真入口：

```
python3 -m harness
→ 用法：python3 -m harness <tool> [args...]（rc=2）
python3 -m harness env-report --help
→ usage: env_report.py [-h] [--out OUT] [--quiet] [--skip-net]（rc=0）
```

2) 相关 pytest：

```
python3 -m pytest -q tests/test_harness_main.py tests/test_executor_lease.py \
  tests/test_gitcred_capability.py tests/test_gitcred_dead_lease_20261218.py
→ 首轮：3 failed, 248 passed, 23 subtests passed in 20.62s（rc=1）
→ 复跑：251 passed, 23 subtests passed in 19.22s（rc=0）
```

- 首轮 3 个失败均在 `tests/test_executor_lease.py`（`test_concurrent_create_only_one_wins`、`test_maybe_rotate_switches_before_expiry`、`test_start_does_not_block_on_restore`）；3 个单独重跑 `3 passed in 0.64s`（rc=0），整文件单跑 `202 passed, 23 subtests passed in 16.98s`（rc=0）。判定为时序 flaky，复跑通过，非批 G 引入。

3) OKX WS404 复核脚本（`129360b` 自带可复现冒烟）：

```
python3 reports/colab-okx-sweep-ws404-recheck-20261218-smoke.py
→ remote_calls=1 kernels=['kernel-smoke']
→ final_status=lost lost_reason=kernel_dead_404 successor_needed=True kernel_dead_streak=2
→ inflight_after=heartbeat:[] sweep:[]
→ SMOKE_OK
→ gitcred_remote_dead_backoff ... failures=1 retry_in_s=never
→ GITCRED_SMOKE_OK（rc=0）
```

## 新问题

无新增阻塞问题。观察：`tests/test_executor_lease.py` 三个时序用例在混合跑首轮失败、复跑通过（既有 flaky），与批 G 无关，建议后续单独跟踪。

## 自评

自写自测最高 C：本人完成祖先核验、隔离 clone、真入口/相关 pytest/WS404 冒烟与推送；未做全仓回归，不称“回测完成”。
