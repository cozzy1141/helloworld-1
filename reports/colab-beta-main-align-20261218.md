# COLAB-BETA-MAIN-ALIGN-20261218

Marker: `COLAB-BETA-MAIN-ALIGN-DONE`

- 仓库：`stickland1101/colab-lab`
- 分支：`fix/colab-beta-main-align-20261218`（基于 `main`，供主会话 PR；未推 beta/main，未直推 main）
- 隔离目录：`/work/colab-lab-lane-ign-20261218`；会话目录：`/tmp/lane-ign-20261218/`
- 性质：beta 独有提交语义集成到 main 基线；no-ff 合并提交，零冲突、零 force。

## 0. Gate0 / 环境迁移说明

- 原会话因网关错误迁移，旧主机上的 `/work/colab-lab-lane-ign-20261218` 与
  `/tmp/lane-ign-20261218/` 在新主机不存在；未假设旧工作保留，按磁盘现状重建
  隔离 clone 并在新主机重跑全部测试与冒烟。
- 新主机 `3d046ec2cb49` 非 `hcss-ecs-47d5`；`/work` 存在，`/work/colab-lab` 为
  git 仓；`url.*.insteadOf` 已指向 broker `code.stickland.top`；`/work` 可用约
  107G（>=20G）。隔离 clone 经 `https://github.com/stickland1101/colab-lab.git`
  + broker rewrite 完成，未匿名克隆、未输出凭据。

## 1. 远端现头与分叉关系

`git ls-remote https://github.com/stickland1101/colab-lab.git refs/heads/main refs/heads/beta`

| 引用 | 远端头 |
| --- | --- |
| `origin/main` | `d61da98f3642e8a68e3d2792d5f79684a6e7a601` |
| `origin/beta` | `92271c7734c1c06f52f51e63aac96333cbb283d6` |

- `main` 是 `beta` 祖先：`origin/main..origin/beta = 26`，`origin/beta..origin/main = 0`。
- `git merge-tree --write-tree origin/main origin/beta` -> rc=0，无冲突。
- 以 `origin/main` 建本支并执行 `git merge --no-ff origin/beta`（非 FF、非 force），
  首笔 merge commit `3d3b1f2`；合并结果 tree `bfca5820bf8fbc5a14af852744a25d037f19dc08`
  与 beta tree 完全相同。随后仅追加本报告文件。

## 2. beta 独有项逐项判定（26/26）

判定口径：已含/等价（main 已有等价补丁）｜集成（随 no-ff 合并进入本支）｜
冲突跳过（无）。共 26 个 beta-only 提交：1 个已等价、7 个代码/测试集成、
9 个文档/报告集成、9 个结构 merge（无独立内容）。

| 提交 | 类型 | 标题/内容 | 判定 |
| --- | --- | --- | --- |
| `801d508` | fix | stop re-hitting dead kernel on heartbeat/okx sweep | **已含**：patch-id `9fd9f5e` 与 main `6f1da6e` 相同（`git show 801d508 \| git patch-id --stable` = `git show 6f1da6e \| git patch-id --stable`） |
| `e0dcb76` | merge | cred module branch into beta | 结构 merge，无独立内容；集成 |
| `859647e` | merge | cred resign/refresh branch into beta | 结构 merge；集成 |
| `2b5f17a` | fix | executor-telemetry missing colab session no_data | **集成** |
| `a1fbc8e` | fix | harness cred import config via harness path | **集成** |
| `afcef73` | wip | kaggle stagger PLAN lead 5.2h / shaping floor | **集成**（历史 wip，由后续 `abcd934`/`a1899e1` 收敛） |
| `abcd934` | fix | reconcile PLAN lead/shaping params + tests | **集成** |
| `a1899e1` | fix | resolve 4h shaping vs min-online conflict | **集成** |
| `1234619` | docs | kaggle shaping conflict report | **集成**（纯文档，无冒烟） |
| `1f8e49c` | docs | cred resign/refresh verification report | **集成**（纯文档，无冒烟） |
| `7486ead` | feat/fix | colab overflow/lease lifecycle/alive producer + JSONL store | **集成** |
| `36efb81` | docs | executor telemetry producer report | **集成**（纯文档，无冒烟） |
| `a2534d2` | merge | executor telemetry producer branch merge | 结构 merge；集成 |
| `835172f` | merge | executor telemetry branch into beta | 结构 merge；集成 |
| `b52773c` | merge | okx sweep dead lease branch into beta | 结构 merge（空 merge，等价于 main `6f1da6e`）；集成 |
| `70bcbdf` | docs | beta promotion preflight audit report | **集成**（纯文档，无冒烟） |
| `8aa74be` | merge | preflight branch into beta | 结构 merge；集成 |
| `19861ea` | docs | beta preflight merge report | **集成**（纯文档，无冒烟） |
| `bbc8b1a` | fix | emit explicit no_data for missing workspace source | **集成** |
| `3c48de8` | docs | workspace sync source missing no_data fix evidence | **集成**（纯文档，无冒烟） |
| `cf83b6d` | docs | colab shaping merge report | **集成**（纯文档，无冒烟） |
| `84a345f` | merge | shaping conflict branch into beta | 结构 merge；集成 |
| `f0392ae` | merge | shaping backtest branch commit into beta | 结构 merge；集成 |
| `b8d8679` | docs | 72h shaping backtest evidence | **集成**（纯文档，无冒烟） |
| `59a720a` | docs | record pushed head verification | **集成**（纯文档，无冒烟） |
| `92271c7` | merge | shaping backtest branch into beta | 结构 merge；集成 |

冲突跳过：**无**。main 无独有提交，合并无冲突。

## 3. 相关 Python 测试（真跑）

在隔离 clone `/work/colab-lab-lane-ign-20261218` 上执行 12 个相关测试文件（388 用例）：

- 组 1（9 文件）：
  `python3 -m pytest -q -p no:cacheprovider tests/test_colab_provider_status_20261216.py tests/test_executor_lease.py tests/test_executor_telemetry_colab_20261218.py tests/test_executor_telemetry_colab_producer_20261218.py tests/test_harness_main.py tests/test_kaggle_lead_stagger_20261215.py tests/test_kaggle_lease.py tests/test_kaggle_shaping_conflict_20261218.py tests/test_kaggle_stagger.py`
  -> rc=0，`375 passed, 23 subtests passed in 255.58s`
- 组 2（3 文件）：
  `python3 -m pytest -q -p no:cacheprovider tests/test_kaggle_stagger_phase_20261215.py tests/test_kaggle_stagger_plan_20261218.py tests/test_kaggle_stagger_sim.py`
  -> rc=0，`13 passed in 227.46s`

## 4. 冒烟（模块 + 确切命令 + 结果原文）

| 修改模块 | 冒烟命令（实际执行） | 结果原文（脱敏） |
| --- | --- | --- |
| `harness/executor_lease.py` | `python3 /tmp/lane-ign-20261218/smoke_lease_stack.py` | rc=0；`{"lease":{"alive_s":300,"overflow_events":1},...,"workspace_no_data":{"emit":true}}`；实际调用 LeaseManager.publish_provider_status + WorkspaceSyncBackoff.note_no_data |
| `harness/executor_telemetry.py` | `python3 harness/executor_telemetry.py --store-path /tmp/.../executor-telemetry.jsonl emit --backend colab-a --health-file ... --lease-file ... --now 1800000000` + `show`/`validate` | rc=0；emit 输出含 `"source":"measured","lease":{"alive_s":100,"activated_at":1799999900},"overflow":{"active":false}`；validate `{"count":1,"valid":true}` |
| `harness/provider_status.py` | 同上 `smoke_lease_stack.py`（normalize_backend/resident_readiness 真调用） | rc=0；`"missing_active":null,"explicit_zero":0,"readiness_real_session":null,"life_alive_s":300` |
| `harness/admin_pools.py` | 同上 `smoke_lease_stack.py`（discovered_snapshot 真调用） | rc=0；`"card_active":null,"card_telemetry_source":"measured","card_alive_s":300,"old_card_telemetry_source":"missing"` |
| `harness/survival_log.py` | `python3 harness/survival_log.py fold /tmp/.../fold-survival.jsonl --now 1800002000` | rc=0；输出含 `"alive_s":1000.0`、`"overflow_count":1`、`"last_overflow_at":1800000700.0` |
| `harness/cred.py` | `python3 -m harness cred --vault /tmp/.../vault.json --key-file /tmp/.../key.bin init` / `put smoke/dummy --value ...` / `list` / `doctor --strict`；`python3 -m harness cred --help` | 全部 rc=0；doctor `[ok] entry:smoke/dummy 解密通过`；help 正常输出 usage |
| `harness/kaggle_lease.py` + `harness/kaggle-accounts.json` | `python3 -m harness kaggle-lease --config harness/kaggle-accounts.json --state-dir /tmp/... --lease-file /tmp/.../kaggle-lease.json status`；配置/相位接口真调用 | status rc=0（输出 snapshot：`budget/leases/stagger/successor_lead...`）；config rc=0：`{"accounts":["balsercamps"],"default_stagger_min_interval_s":0,"interval_5slot_5h_queue_s":12240.0,"min_push_gap_const_default":1800,"stagger_min_push_gap_s":1800}` |
| `harness/kaggle_stagger_sim.py` | `python3 harness/kaggle_stagger_sim.py --hours 72 --warmup-h 24 --queue-h 5 --slots 5 --min-online 3 --tick-s 600 --json --workdir /tmp/.../sim-smoke` | rc=0；`{"expected_interval_s":12240,"ok":true,"online_avg":3.41,"online_min":3,"online_zero_hours":0.0,"ticks_with_batch_push":0}` |
| `docs/*`、`reports/*` | 无（纯文档/报告） | 无冒烟；文档纳入上述集成项 |

说明：`kaggle_stagger_sim.py` 默认 tick=60s 跑 72h 超过 240s 未在冒烟超时内完成（无结果文件，已按未完成处理）；改用与测试一致的 `--tick-s 600` 跑到 rc=0，结果如上。未把超时当作通过。

## 5. 新问题

- 无阻断性新问题。
- 观察（迁移）：会话迁移后旧隔离目录丢失，已在新主机重建并全量重跑测试/冒烟，
  本报告与最终分支均基于新主机实测结果。

## 6. 清理/权限

- 仅推本支 `fix/colab-beta-main-align-20261218`；未推/未删 beta、main。
- 未执行源分支删除（无此要求且不得动 beta/main），未放宽任何权限。
