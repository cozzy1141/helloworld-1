# COLAB-BETA-MAIN-ALIGN2-20261219

Marker: `COLAB-BETA-MAIN-ALIGN2-DONE`

- 仓库：`stickland1101/colab-lab`
- 分支：`fix/colab-beta-main-align2-20261219`（基于 `main=d61da98`，供主会话 PR；未直推 main、未改 beta、未 force/删分支）
- 隔离目录：`/tmp/lane-keeper0048-align2/repo`（唯一后缀 `keeper0048`，非共享 checkout）
- 性质：beta 独有可提升项整合到 main 基线的对齐分支；no-ff 合并后仅为报告追加提交。

## 0. Gate0 / 隔离 clone / 授权实证

- 主机名 `afa54bd423cc`（12 位 hex 不单独当沙箱证据）；`/work` 存在，`/work/colab-lab`
  为有效 checkout（`main=d61da98`）。
- `df -h /work`：总量 108G，可用约 107G（>=20G）。
- 读取现有 `/work/colab-lab` 配置：`remote.origin.url=https://github.com/stickland1101/colab-lab.git`；
  全局 `/tmp/.gitconfig` 含
  `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof=https://github.com/`
  与 `credential.helper=!cred-git-helper`。
- 在 `/tmp/lane-keeper0048-align2/` 执行
  `git clone --no-tags https://github.com/stickland1101/colab-lab.git repo` rc=0；
  clone 内 `git ls-remote --get-url origin` 输出
  `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`，
  `git config --show-origin --get-regexp '^(remote\.origin\.url|url\.|credential\.)'`
  显示同一 broker rewrite 与 credential helper。未匿名直连 github、未输出凭据值。
- 核对比对只使用 `ls-remote` + clone 内本地对象，无懒取回全量比对。

## 1. 远端现头（ls-remote 原文）

```text
$ git ls-remote origin refs/heads/main refs/heads/beta
bb2dd012d1391dd273deaa06afab97085e2f3bfa	refs/heads/beta
d61da98f3642e8a68e3d2792d5f79684a6e7a601	refs/heads/main
```

- 分叉计数：`git rev-list --left-right --count main...origin/beta` = `0 36`
  （main-only=0，beta-only=36；其中非 merge 24、merge 12）。
- `merge-base main beta = d61da98f3642e8a68e3d2792d5f79684a6e7a601`，main 是 beta 祖先。
- 批 D/F 结算分支 `fix/merge-colab-batch-d-20261218=2b75d76`、
  `fix/merge-colab-batch-f-20261218=88d4f61` 均**不是** beta 祖先（`is-ancestor rc=1`）；
  它们只是旁支文档提交，未作为 beta 头纳入本支。beta 头以 ls-remote 的 `bb2dd01` 为准。

## 2. beta 独有提交逐项清单（36/36）

判定口径：**已等价/已祖先** = 不需重复提升或已由 main 覆盖；**结构 merge** =
`git show --cc --format= --name-only` 为空，无独立内容；**集成** = 随 no-ff 合并进入本支。

| # | 提交 | 类型 | 标题/内容 | 判定 |
| --- | --- | --- | --- | --- |
| 1 | `801d508` | fix | stop re-hitting dead kernel on heartbeat/okx sweep | **已在 main 等价**：patch-id `9fd9f5e` = main `6f1da6e`；不产生净差异 |
| 2 | `e0dcb76` | merge | harness cred-module branch into beta | 结构性 merge；集成 |
| 3 | `859647e` | merge | cred resign/refresh branch into beta | 结构性 merge；集成 |
| 4 | `2b5f17a` | fix | executor-telemetry missing colab session no_data | 集成 |
| 5 | `a1fbc8e` | fix | harness cred import config via harness path | 集成 |
| 6 | `afcef73` | wip | kaggle stagger PLAN lead 5.2h / shaping floor | 集成（历史 wip，由 #7/#8 收敛） |
| 7 | `abcd934` | fix | reconcile PLAN lead/shaping params + tests | 集成 |
| 8 | `a1899e1` | fix | resolve 4h shaping vs min-online conflict | 集成 |
| 9 | `1234619` | docs | kaggle shaping conflict report + marker | 集成（纯文档，无冒烟） |
| 10 | `1f8e49c` | docs | cred resign/refresh verification report | 集成（纯文档，无冒烟） |
| 11 | `7486ead` | fix/feat | colab overflow/lease lifecycle/alive producer + JSONL store | 集成 |
| 12 | `36efb81` | docs | executor telemetry producer report + marker | 集成（纯文档，无冒烟） |
| 13 | `a2534d2` | merge | executor telemetry producer branch merge | 结构性 merge；集成 |
| 14 | `835172f` | merge | executor telemetry branch into beta | 结构性 merge；集成 |
| 15 | `b52773c` | merge | okx sweep dead lease branch into beta | 结构性 merge（且为等价空 merge）；集成 |
| 16 | `70bcbdf` | docs | beta promotion preflight audit report | 集成（纯文档，无冒烟） |
| 17 | `8aa74be` | merge | preflight branch into beta | 结构性 merge；集成 |
| 18 | `19861ea` | docs | beta preflight merge report | 集成（纯文档，无冒烟） |
| 19 | `84a345f` | merge | shaping conflict branch into beta | 结构性 merge；集成 |
| 20 | `cf83b6d` | docs | colab shaping merge report + marker | 集成（纯文档，无冒烟） |
| 21 | `bbc8b1a` | fix | emit explicit no_data for missing workspace source | 集成 |
| 22 | `3c48de8` | docs | workspace sync source missing no_data evidence | 集成（纯文档，无冒烟） |
| 23 | `f0392ae` | merge | shaping backtest branch commit into beta | 结构性 merge；集成 |
| 24 | `b8d8679` | docs | 72h shaping backtest evidence + marker | 集成（纯文档，无冒烟） |
| 25 | `59a720a` | docs | record pushed head verification | 集成（纯文档，无冒烟） |
| 26 | `92271c7` | merge | shaping backtest branch into beta | 结构性 merge；集成 |
| 27 | `9d4853c` | fix | enforce 4h shaping push gap with 4-of-5 rotation | 集成（4h 硬底=14400s，配置/测试同步） |
| 28 | `1ae3378` | docs | shaping pushgap 4h report + marker | 集成（纯文档，无冒烟） |
| 29 | `37f1910` | fix | keep online floor during proactive reclaim | 集成（主动排空不低于 min_online） |
| 30 | `a9e2b51` | docs | proactive reclaim online-floor report + marker | 集成（纯文档，无冒烟） |
| 31 | `3e04b0c` | fix | put harness dir on sys.path in -m entry | 集成（`python3 -m harness` 裸 import 修复） |
| 32 | `4e5f595` | merge | proactive reclaim branch into beta | 结构性 merge；集成 |
| 33 | `5355309` | fix | make dead-kernel 404 evidence terminal and shared | 集成（404 终态 + 共享 strike；换 kernel/成功清除） |
| 34 | `129360b` | docs | OKX sweep WS404 recheck report + reproducible smoke | 集成（报告+脚本，纯文档无冒烟） |
| 35 | `f054f45` | merge | harness cred-entry branch into beta | 结构性 merge；集成 |
| 36 | `bb2dd01` | merge | okx sweep ws404 recheck branch into beta（beta 头） | 结构性 merge；集成 |

- main 独有提交：**0**（无清单）。
- 冲突：**0**。`git merge-tree --write-tree origin/main origin/beta` rc=0，结果 tree
  `115b2c91423226f9fd45b23cfdb11e5f184504ef`；本支执行
  `git merge --no-ff origin/beta` 生成 `4fe7dbe`，其 tree 同为 `115b2c9...`，与 beta tree 完全相同。
- 不合 main/需排除项：**无**；未强推、未 force、未直推 main/beta。

## 3. pytest 相关回归（真跑）

隔离 clone 内执行（`-p no:cacheprovider`）：

- 组 A：
  `python3 -m pytest -q -p no:cacheprovider tests/test_harness_main.py tests/test_gitcred_dead_lease_20261218.py tests/test_executor_lease.py tests/test_colab_provider_status_20261216.py tests/test_executor_telemetry_colab_20261218.py tests/test_executor_telemetry_colab_producer_20261218.py`
  -> **rc=0；`247 passed, 23 subtests passed in 29.22s`**。
- 组 B：
  `python3 -m pytest -q -p no:cacheprovider tests/test_kaggle_autostart.py tests/test_kaggle_lead_stagger_20261215.py tests/test_kaggle_lease.py tests/test_kaggle_shaping_conflict_20261218.py tests/test_kaggle_stagger.py tests/test_kaggle_stagger_phase_20261215.py tests/test_kaggle_stagger_plan_20261218.py tests/test_kaggle_stagger_sim.py`
  -> **rc=0；`164 passed in 245.77s (0:04:05)`**。
- 说明：组 A 首次与组 B 并行运行时，`test_ttl_monitor_stops_expired_lease` 在
  tearDown 临时目录清理报 `OSError: [Errno 39] Directory not empty`（1 failed），
  顺序重跑整组 A 后 rc=0 全通过；未改代码/测试来掩盖。

## 4. 冒烟（修改模块 + 确切命令 + 结果原文脱敏）

| 修改模块 | 确切冒烟命令（均在本支实际执行） | 结果原文（脱敏，rc/状态码） |
| --- | --- | --- |
| `harness/__main__.py` | `python3 -m harness cred --help`；`python3 -m harness kaggle-lease --help`；`python3 -m harness env-report --help`；`python3 -m harness probe --help` | 均 rc=0；`usage: cred.py ...`、`usage: python3 harness/kaggle_lease.py ...`、`usage: env_report.py ...`、`usage: probe_assign.py ...` |
| `harness/env_report.py`（真命令） | `python3 -m harness env-report --skip-net --out /tmp/lane-keeper0048-align2/smoke/env-report.json --quiet` | rc=3（环境无 GPU：`{"gpu_name":null,"is_gpu_runtime":false,"torch_cuda_ok":false,"usable":false}`）；仍产出合法 JSON，`host.hostname=afa54bd423cc`、`disk_root_free_gib=106.1` |
| `harness/probe_assign.py`（真命令） | `python3 -m harness probe --help` | rc=0；输出 `read-only probe of Colab /tun/m/*` 用法 |
| `harness/cred.py` | `python3 -m harness cred --vault .../vault.json --key-file .../key.bin init|put smoke/dummy --value ...|list|doctor --strict` | 全部 rc=0；list `smoke/dummy ... {}`；doctor `[ok] entry:smoke/dummy 解密通过` |
| `harness/executor_telemetry.py` | `python3 harness/executor_telemetry.py --store-path .../executor-telemetry.jsonl emit --backend colab-a --health-file .../health.json --lease-file .../lease.json --now 1800000000`；同路径 `validate` | emit rc=0；validate rc=0 输出 `{"count":1,"empty":false,"failures":[],"valid":true}` |
| `harness/executor_lease.py` | `python3 /tmp/lane-keeper0048-align2/smoke_lease_stack.py`（真调用 `LeaseManager.publish_provider_status(force=True)`、`_note_gitcred_remote_failure`、`_gitcred_remote_skip`） | rc=0；输出含 `"lease": {"activated_at": 1799999700, "alive_s": 300, "expires_at": 1800001800, "reclaim_reason": "", "reclaimed_at": 0, "remaining_s": 1800, "role": "active"}`；404 同 kernel `skip_same_kernel="backoff:404"`，换 kernel `skip_new_kernel=""` 且 `state_after_new_kernel=null`（共享 strike 清除） |
| `harness/provider_status.py` | 同一 `smoke_lease_stack.py`（真调用 `normalize_backend`/`resident_readiness`） | rc=0；`"provider_norm": {"balance": null, "health_ok": null, "instance_id": "", "lease": {"activated_at": 1799999700, "alive_s": 300, "expires_at": 0, "remaining_s": null, "role": ""}, "load": null, "mem_pct": null, "name": "colab-a", "region": "", "sessions": {"active": null, "max": null}, "size": "", "state": ""}`；`"readiness": {"health_200": null, "migration_gate": null, "real_session": null}` |
| `harness/admin_pools.py` | 同一 `smoke_lease_stack.py`（`discovered_snapshot` 真调用） | rc=0；`card={"card_active":null,"card_alive_s":300,"card_telemetry_source":null}` |
| `harness/survival_log.py` | `python3 harness/survival_log.py fold .../survival-missing.jsonl --now 1800002000` | rc=0；输出 `{}`（缺失文件空态） |
| `harness/kaggle_lease.py` + `harness/kaggle-accounts.json` | `python3 -m harness kaggle-lease --config harness/kaggle-accounts.json --state-dir .../kgstate --lease-file .../kglease.json status` | rc=0；输出 JSON 含 `"now": 1797610661, "leases": [], "started": 0, "budget": {"day": "2026-12-18", "accounts": {}}, "last_error": "", "secret_channel": "dataset"` 与 `"stagger": {"enabled": true, ...}`，stderr 为空 |
| `harness/kaggle_stagger_sim.py` | `python3 harness/kaggle_stagger_sim.py --hours 72 --warmup-h 24 --queue-h 5 --slots 5 --min-online 3 --tick-s 600 --json`；追加 `--proactive-reclaim` 再跑 | 两次均 rc=0；均 `"ok":true,"online_min":3,"online_zero_hours":0.0,"min_push_gap_s":14400,"max_pushes_in_rolling_4h":1,"pushes":13,"ticks_with_batch_push":0` |
| 纯文档/报告（`docs/*`、`reports/*` 除可运行脚本） | 无 | 无冒烟；不伪装通过 |

## 5. 新问题

- 无阻断性新问题，未触发 blocked。
- 观察：beta 头为 `bb2dd01`；批 D/F 结算旁支 `2b75d76`/`88d4f61` 不在 beta 历史内，
  以 ls-remote 为准未纳入。首次并行 pytest 出现一次临时目录 teardown 竞态失败，
  顺序重跑已通过，已如实记录。

## 6. 清理/权限

- 仅推本支 `fix/colab-beta-main-align2-20261219`；未直推 main、未改/删 beta、未 force、
  未删除任何远端分支、未放宽权限。
