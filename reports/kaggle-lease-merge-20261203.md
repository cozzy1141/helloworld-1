# P1-S4A-MERGE kaggle-lease-20261203 合入 colab-lab main 报告

合并 lane（`s4a-merge-20261203`）。依据：独立复验报告
`reports/kaggle-lease-verify-20261203.md`（分支 `kaggle-lease-verify-20261203`，总裁定 PASS）及其 V5 合并任务书。
本 lane 只合并 + 推远端 main，**不部署**。

- 目标分支：`origin/kaggle-lease-20261203` @ `85e5cc2abee8142cb571d48a09b27044c854c4cf`
- 基线：`origin/main` @ `936b2122054520373fdb9525656616d13cc6e479`
- 合并分支：`s4a-merge-20261203`
- 环境：Python 3.13.18，pytest 8.4.2
- 凭据：仅由 git credential helper 使用，未读取/未落盘任何密钥或 nonce 明文

## 0. 前提核对

合并时点 `git ls-remote origin` 实测：

```
refs/heads/main                     936b2122054520373fdb9525656616d13cc6e479
refs/heads/kaggle-lease-20261203    85e5cc2abee8142cb571d48a09b27044c854c4cf
```

两者与任务书一致，`origin/main` **未前移**，无需复核 `936b212..origin/main` 是否触碰
`harness/__main__.py` / `harness/executor_lease.py` / `tests/test_harness_main.py`。

## 1. 合并差异面

从 `936b212` 建 `s4a-merge-20261203`，`git merge --no-ff origin/kaggle-lease-20261203`
由 `ort` 策略完成，**无冲突**：

```
 harness/__main__.py              |    2 +
 harness/kaggle-accounts.json     |   25 +
 harness/kaggle_lease.py          | 1040 ++++++++++++++++++++++++++++++++++++++
 reports/kaggle-lease-20261203.md |  217 ++++++++
 tests/test_kaggle_lease.py       |  546 ++++++++
 5 files changed, 1830 insertions(+)
```

合并提交：`06f3686`（`Merge remote-tracking branch 'origin/kaggle-lease-20261203' into s4a-merge-20261203'`）。
唯一被改动的既有文件是 `harness/__main__.py`（TOOLS 表新增两行），无实现文件、无 `tests/*` 冲突。

## 2. 悬空注册删行（V1 裁决）

`harness/__main__.py` 的 `TOOLS` 表在合并后含：

```python
    "kaggle-lease": "kaggle_lease",
    "modelscope-lease": "modelscope_lease",
```

目标分支无 `harness/modelscope_lease.py`，注册表为 `runpy` 懒加载，`modelscope-lease` 属**潜伏悬空**。
按 V1 裁决删除该行、保留 `kaggle-lease`，作为独立提交：

```
chore(harness): 删除悬空注册 modelscope-lease（V1 裁决，保留 kaggle-lease）
be14420  1 file changed, 1 deletion(-)
```

```
 -    "modelscope-lease": "modelscope_lease",
```

删行后 `python3 -m harness` 语义不变（帮助 + 退出码 2），`kaggle-lease` 派发不变。

## 3. 定向测试

```
$ python3 -m pytest tests/test_kaggle_lease.py -q --tb=short -p no:cacheprovider
30 passed in 1.32s

$ python3 -m pytest tests/test_harness_main.py -q --tb=short -p no:cacheprovider
5 passed in 0.70s

$ python3 -m harness kaggle-lease status        # exit 0，正常输出 JSON（不崩）
$ python3 -m harness | grep -c modelscope-lease # 0（工具表无 modelscope-lease）
$ python3 -m harness | grep kaggle-lease        # 存在 kaggle-lease
```

均达标：**30 passed / 5 passed**，`status` 退出码 0，工具表无 `modelscope-lease`、保留 `kaggle-lease`。

## 4. 全量回归与失败集一致性

命令：`python3 -m pytest -q --tb=no -p no:cacheprovider -rf`，同机双 worktree
（merge=`/work/s4a-merge` @ 合并树；baseline=`/work/s4a-baseline` @ `936b212`）。

| 运行点 | 提交 | 结果 | 耗时 |
|---|---|---|---|
| 合并后树 | `06f3686`+`be14420` | **25 failed, 949 passed** | 161.68s |
| 基线 `origin/main` | `936b212` | **25 failed, 919 passed** | 192.86s |

- 合并后 `949 = 919(基线通过) + 30(新增 kaggle 用例)`，与任务书预期 `25F/949P` 完全一致。
- 剔除 `tests/test_cpu_runner.py` 后双向 `comm` **均空**：

```
baseline_nodes=25  merge_nodes=25
comm -23 (baseline-only):  <空>
comm -13 (merge-only):     <空>
```

即合并后 25F 与基线 25F **逐行一致**，未引入任何新失败。25 项均为既有环境/依赖类
（缺 `mcp_server_colab_exec`/`google_auth_oauthlib`、`test_config` 干净环境断言、
`test_env_report` 主机字段断言、`test_login_*`/`test_run_remote` 环境相关），与本合并无关。

### 4.1 cpu_runner 抖动复述（V2 定性）

`tests/test_cpu_runner.py` 的两项进程组/计时用例在**两条分支**上均事先抖动：
`test_abort_event_terminates_quickly`、`test_timeout_kills_whole_process_group`
（V2 实测：整文件重跑 ×5，target/main 各 1–2 失败；隔离重跑 target 4/8、2/8，main 6/8、0/8）。
属**预先存在的进程组计时抖动**，与本分支代码无关，不构成失败节点集实质差异。
本次两次全量运行恰好均未触发 `cpu_runner` 抖动（baseline 0、merge 0），故整体即干净 25F；
该定性沿用 V2，不视为本合并引入。

## 5. 推送与远端核对

- 检查点分支 `s4a-merge-20261203` 已按阶段推送（合并提交 / 删行提交 / 本报告各一推）。
- 全部门禁达标后普通推送 `git push origin main`（**非 force**），随后核对远端 `main` 已含合并提交 `06f3686`。

## 6. 未部署声明

本 lane **不部署**：未 `docker build`、未重启 bridge/runner、未改动线上 `sched.json`/`backends.json`。
kaggle 执行端上线（18882 组 B 放行、`kaggle` 策略段、`BRIDGE_KAGGLE_LEASE` 路径、
`floor.include_leased_pools` 启用门）全部等 **S5 统一车**，从 GHCR 拉镜像部署，禁本地 build。

## 7. 结论

前提一致；`--no-ff` 合并无冲突；删悬空 `modelscope-lease` 注册行独立提交；
定向 30+5 全绿、`status` 不崩、工具表干净；全量 **25F/949P** 且失败集与基线 25F 逐行一致
（cpu_runner 抖动为预先存在、本次未触发）；main 已普通推送。**合并完成，未部署。**
