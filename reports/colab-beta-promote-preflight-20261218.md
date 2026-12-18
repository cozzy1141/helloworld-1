# COLAB-BETA-PROMOTE-PREFLIGHT-20261218

- 分支：`fix/colab-beta-promote-preflight-20261218`
- 结算 marker：`COLAB-BETA-PROMOTE-PREFLIGHT-20261218-DONE`
- 性质：纯调查报告。**未提升 beta→main，未部署，未重启，未改配置，未删除任何源分支。**
- 隔离目录：`/work/colab-preflight-20261218-1797564803-20931/repo`（独立 clone）
- 会话临时目录：`/tmp/lane-colab-preflight/`（pytest/gocache/冒烟产物全部在其下，未直写 `/tmp` 根）

## 结论

**GO（可提升）**：`main=d61da98` 是 `beta=b52773c` 的祖先，`main-only=0`，beta→main 可快进，无合并冲突。
本次只出报告，不执行提升。

限定条件：
- `fix/kaggle-shaping-conflict-20261218@1234619` **仍未合入 beta，冲突仍在**（4 个文件）；不得随本次提升一并合入。
- 提升后按本报告「提升后回测清单」做 canary 四项与租约 E2E；telemetry JSONL 的磁盘增长/`sessions.active=null` 下游兼容性列为观察项。

## Gate0（先做，已通过）

- 执行主机 hostname：`d1a95a89c38f`（不是控制面 `hcss-ecs-47d5`）。12 位 hex 本身不作为沙箱证据，另做正面落点核验：
  - `/work` 存在；`df -h /work` 可用约 `105G`（≥20G）。
  - 目标私仓经 broker 隔离 clone 成功（`git clone` rc=0）。
  - `git config --get-regexp 'url\..*\.insteadof'` 已注入 GitHub→`code.stickland.top`（及 CNB）rewrite。
  - 凭据通路：`credential.helper=!cred-git-helper` 存在。**未读取、未回显任何凭据值。**
- 结论：PASS，未 BLOCKED。

## 拓扑与祖先核实（隔离 clone 实测）

| ref | head |
|---|---|
| `origin/main` | `d61da98f3642e8a68e3d2792d5f79684a6e7a601` |
| `origin/beta` | `b52773cf5e86707a4e2089c4d21a9a2a0a4fb254` |
| `fix/colab-beta-main-audit-20261218` | `c458650bb058b8749a2f081e286258f6ab4d84e9` |
| `fix/kaggle-shaping-conflict-20261218` | `1234619fed8e63be41e74de9b91cb4c39f7cb051` |

- `git merge-base --is-ancestor main origin/beta` → `rc=0`（main 是 beta 祖先）。
- `git log origin/beta..main` → 空（main-only = 0）。
- `git log main..origin/beta` → 11 个提交 = 6 内容 + 5 merge。
- main 已是 beta 祖先，因此 beta/main 的 merge-tree 无冲突（快进）。

## beta-only 的 6 个内容提交（逐条）

### 1. `801d508` fix(lease): stop re-hitting dead kernel on heartbeat/okx sweep

- 头/父：`801d50841083593427e0baaa22681e3d09e49085`，父 `6b1c968a7853aa6a0416eea65a45e3d80bf017ad`
- 改动：`harness/executor_lease.py`（+268/−77）、`tests/test_executor_lease.py`（+73）
- 内容：WS404/kernel-missing 证据落盘后，心跳与 OKX sweep 不再向同一 kernel 重发维护 cell；按 `KERNEL_DEAD_RECHECK_S=5s` 用已落盘证据推进共享 strike 计数；请求前状态门（已退休/已换 kernel/已有 dead 证据即跳过）；心跳与 sweep 共享单飞集合。
- 测试证据：`pytest -q tests/test_executor_lease.py -k KernelDeadRetire` → `13 passed, 188 deselected`，rc=0；完整 `tests/test_executor_lease.py` 在下方 238 项子集中通过。
- 部署风险：中。热路径行为变化：一次明确 404 后不再二次请求，strike 可由定时 recheck 无网络推进，约 5s 后可能退休；若 404 被误判，租约会在缺少二次新鲜探针的情况下退休。旧租约记录用 `.get` 默认值兼容，无需迁移。canary 需盯 `reclaim_reason`、是否重复打同一 kernel、以及健康租约心跳/sweep 节拍。

### 2. `2b5f17a` fix(executor-telemetry): keep missing colab session telemetry no_data

- 头/父：`2b5f17a5901b24e0b8676eef7efcd2b47a1b65a6`，父 `761754c634c929b52eb19309368e17554f4eeb72`
- 改动：`harness/admin_pools.py`、`harness/provider_status.py`、`tests/test_colab_provider_status_20261216.py`、`tests/test_executor_telemetry_colab_20261218.py`，另加 producer 报告
- 内容：未知 `sessions.active` 保持 `null`（no_data），不再伪造 0；显式 0 原样保留；`resident_readiness.real_session` 未知时为 `null`；旧 provider-status 文档缺 telemetry 时显式投影 `source=missing`。
- 测试证据：`pytest -q tests/test_colab_provider_status_20261216.py tests/test_executor_telemetry_colab_20261218.py` → `25 passed`，rc=0。
- 部署风险：低-中。字段类型由 int 变为 int|null，所有消费方必须容忍 null。仓内 rotation 已按 None=未知处理（`harness/rotation.py`），admin 卡片已同步；仓外 bridge/看板若强转 int 需在 canary 验证。

### 3. `a1fbc8e` fix(harness): make python -m harness cred import config via harness path

- 头/父：`a1fbc8e9e267fb67a582d70929deb194ff1bdfcf`，父 `761754c634c929b52eb19309368e17554f4eeb72`
- 改动：`harness/cred.py`（+4）、`tests/test_harness_main.py`（+10）
- 内容：`cred.py` 导入前把自身目录插入 `sys.path`，修复 `python -m harness cred` 下 `import config` 失败。
- 测试证据：`pytest -q tests/test_harness_main.py` → `6 passed`，rc=0；冒烟中 `python3 -m harness cred --help` rc=0、临时 vault `doctor` rc=0。
- 部署风险：低。仅改动导入路径；副作用是 cred 进程内 `sys.path[0]` 指向 `harness/`，可能遮蔽同名模块。不涉及凭据算法或存储格式。

### 4. `1f8e49c` docs(cred): record resign/refresh main integration verification and bridge gaps

- 头/父：`1f8e49cd76571c337a42b4850741eeb199e9bfb8`，父 `d61da98f3642e8a68e3d2792d5f79684a6e7a601`
- 改动：`docs/cred-resign-refresh-main-20261218.md`（+87）
- 内容：记录 resign/refresh 已在 main、无重复改动，以及 bridge 侧缺口/部署后 refresh E2E 方法。
- 测试证据：纯文档，无测试改动；文档内自述的 133 passed 未在本路重跑（本路独立跑了相关代码子集）。
- 部署风险：无运行时风险。文档中的 bridge 缺口需在部署后 E2E 关注。

### 5. `7486ead` executor-telemetry: colab overflow/lease lifecycle/alive producer + JSONL store

- 头/父：`7486eadb1ddd5e9fd3c99e9a00ff3e547f6c6890`，父 `a2534d2c4933727c74578e154a6ded53e344538c`
- 改动：`harness/executor_telemetry.py`（+464）、`harness/executor_lease.py`（+191）、`harness/provider_status.py`（+31）、`harness/admin_pools.py`（+7）、`harness/survival_log.py`（+15）、新增 `tests/test_executor_telemetry_colab_producer_20261218.py`（+389）
- 内容：overflow（内存/负载 admit 拒绝）识别与事件节流；租约 `activated_at/reclaimed_at/reclaim_reason/alive_s` 生命周期；alive 事件带 `alive_s`；JSONL store（`COLAB_LAB_EXECUTOR_TELEMETRY_PATH` 可覆盖，默认 state dir 的 `executor-telemetry.jsonl`）；`emit/show/validate` CLI；schema v1 校验；provider-status 增加 `overflow` 事件。
- 测试证据：`pytest -q tests/test_executor_telemetry_colab_producer_20261218.py` → `6 passed`，rc=0；238 项相关子集通过；`python3 harness/executor_telemetry.py ... emit --no-write` 冒烟 rc=0。
- 部署风险：中-高（运维面，非阻断）。①JSONL 只追加，**未见轮转/保留/上限**，按每租约每次发布一条长期增长；②每条 `append_record` 都 `flush+fsync`，批量写为逐条 fsync，发布路径有额外 I/O 延迟；③新增 state dir 写文件，需确认目录权限/磁盘；④overflow 启发式可能误报（仅事件/遥测，不直接驱动退休）；⑤provider-status/survival 新增字段与 `overflow` 事件，仓外消费方需容忍未知字段/事件；⑥store 路径依次取显式配置→env→provider-status 父目录→state_file 父目录，配置缺失时落点需 canary 核对。

### 6. `36efb81` docs(executor-telemetry): colab producer report + EXECUTOR-TELEMETRY-COLAB-DONE

- 头/父：`36efb81e9237f8e5a716f48c3f7b1415d98729d8`，父 `7486eadb1ddd5e9fd3c99e9a00ff3e547f6c6890`
- 改动：`reports/executor-telemetry-colab-20261218.md`（+123）
- 内容：telemetry producer 的 Gate0、基线、测试与冒烟记录。
- 测试证据：纯文档；所述测试/冒烟未在本路重跑，本路独立验证见上。
- 部署风险：无运行时风险。

## beta-only 的 5 个 merge 提交

| head | 说明 |
|---|---|
| `e0dcb76` | Merge `origin/fix/colab-harness-cred-module-20261218` into beta |
| `859647e` | Merge `fix/cred-resign-refresh-main-20261218` (`1f8e49c`) into beta |
| `a2534d2` | Merge `origin/fix/executor-telemetry-colab-producer-20261218` into `fix/executor-telemetry-colab-20261218` |
| `835172f` | Merge `fix/executor-telemetry-colab-20261218` (`36efb81`) into beta |
| `b52773c` | Merge `fix/okx-sweep-dead-lease-20261217` (`801d508`) into beta |

`git log --no-merges main..origin/beta` 恰好是上述 6 个内容提交，无遗漏。

## shaping 核验（`fix/kaggle-shaping-conflict-20261218@1234619`）

- `git merge-base --is-ancestor 1234619 origin/beta` → `rc=1`：**未合入 beta**。
- `git merge-tree --write-tree --messages origin/beta 1234619` → `rc=1`，冲突仍在：
  - `harness/kaggle_lease.py`（content）
  - `harness/kaggle_stagger_sim.py`（content）
  - `tests/test_kaggle_lease.py`（content）
  - `tests/test_kaggle_stagger_plan_20261218.py`（add/add）
- 影响：不影响 beta→main 提升；但 shaping 不得搭车，需先解冲突再单独合。

## telemetry / sweep 已入 beta

`git merge-base --is-ancestor <c> origin/beta` 实测：

| commit | in beta |
|---|---|
| `7486ead` telemetry producer | rc=0 |
| `36efb81` telemetry docs | rc=0 |
| `2b5f17a` no_data | rc=0 |
| `801d508` dead-kernel sweep | rc=0 |

## 测试（相关 pytest 子集，beta 树）

```bash
cd /work/colab-preflight-20261218-1797564803-20931/repo   # beta = b52773c
TMPDIR=/tmp/lane-colab-preflight/tmp \
python3 -m pytest -q --no-header -p no:cacheprovider \
  tests/test_harness_main.py \
  tests/test_executor_telemetry_colab_20261218.py \
  tests/test_executor_telemetry_colab_producer_20261218.py \
  tests/test_colab_provider_status_20261216.py \
  tests/test_executor_lease.py
```

结果原文：`238 passed, 23 subtests passed in 49.20s`，`rc=0`。

按提交拆分：

| 范围 | 命令 | 结果 |
|---|---|---|
| `a1fbc8e` | `pytest -q tests/test_harness_main.py` | `6 passed` rc=0 |
| `7486ead` | `pytest -q tests/test_executor_telemetry_colab_producer_20261218.py` | `6 passed` rc=0 |
| `2b5f17a` | `pytest -q tests/test_colab_provider_status_20261216.py tests/test_executor_telemetry_colab_20261218.py` | `25 passed` rc=0 |
| `801d508` | `pytest -q tests/test_executor_lease.py -k KernelDeadRetire` | `13 passed, 188 deselected` rc=0 |

另：改动模块 `py_compile`（`executor_lease/executor_telemetry/provider_status/admin_pools/survival_log/cred`）→ rc=0（`PYTHONPYCACHEPREFIX` 在会话临时目录）。

## 冒烟

本路是纯调查报告（只新增报告文档），**无部署/启动类冒烟**；按要求仍做只读真调用取证。所有命令在 beta 树执行，`TMPDIR=/tmp/lane-colab-preflight/tmp`，无凭据值输出。

| # | 确切命令 | rc | 结果原文（节选/脱敏） |
|---|---|---|---|
| 1 | `python3 -m harness` | 2 | 打印用法与工具列表（无参数预期 rc=2） |
| 2 | `python3 -m harness cred --help` | 0 | `usage: cred.py ... {init,put,get,list,rm,rotate,materialize-rclone,doctor}` |
| 3 | `python3 -m harness kaggle-lease --help` | 0 | `usage: ... {status,tick,run,smoke-list,stop}` |
| 4 | `python3 harness/executor_telemetry.py --help` | 0 | `usage: executor_telemetry.py ... {emit,show,validate}` |
| 5 | `python3 harness/executor_telemetry.py --store-path /tmp/lane-colab-preflight/smoke/telemetry.jsonl show --validate` | 0 | `{"count": 0, "empty": true, "failures": [], "records": [], "valid": true, ...}` |
| 6 | `python3 harness/executor_telemetry.py --store-path /tmp/lane-colab-preflight/smoke/telemetry.jsonl validate` | 0 | `{"count": 0, "empty": true, "failures": [], "valid": true, ...}` |
| 7 | `python3 harness/executor_telemetry.py --store-path /tmp/lane-colab-preflight/smoke/telemetry.jsonl emit --backend colab --health-file .../health.json --now 1766000000 --no-write` | 0 | `{"acp_sessions": 2, "backend": "colab", "lease": {"alive_s": null, ...}, "overflow": {"active": true, "kind": "memory", "reason": "mem_rejected", ...}, "source": "measured", "synthetic": false, "version": 1}` |
| 8 | `python3 -m harness cred --vault /tmp/lane-colab-preflight/smoke/vault.json --key-file /tmp/lane-colab-preflight/smoke/vault.key init` | 0 | `仓库已就绪：.../vault.json`（临时隔离 vault） |
| 9 | `python3 -m harness cred --vault /tmp/lane-colab-preflight/smoke/vault.json --key-file /tmp/lane-colab-preflight/smoke/vault.key doctor` | 0 | `[ok] config_dir/master_key/vault`；`[info] kdf {"algo":"keyfile","key_id":"d6d632223c3667de"}` |

说明：第 7 项是真实 producer 代码路径（解析 health、overflow、lease 生命周期、schema），`--no-write` 不落盘；第 8/9 项在会话临时目录建临时 vault，未触真实凭据。

## 提升后回测清单

### Canary 四项（单账号灰度，提升/部署后）

1. **provider-status/telemetry 契约**：`colab.json` 正常发布；`backends[].lease` 含 `activated_at/reclaimed_at/reclaim_reason/alive_s`；未知 `sessions.active` 为 `null`（不是 0），显式 0 保留；admin 卡片缺 telemetry 时 `source=missing`，不显示假 0。
2. **executor-telemetry JSONL**：新记录增量落盘且 `validate` 全绿；overflow 事件只在真实 admit 拒绝时出现，恢复后 `active=false`；无重复双写；文件增长与磁盘占用符合预期（观察项：无轮转/保留）。
3. **心跳 / OKX sweep**：健康租约保持正常心跳与 sweep 节拍；命中一次 kernel-missing/404 后只记一次证据，不再向同一 kernel 发维护 cell；按共享阈值退休并释放槽位、置 `successor_needed`；无死 kernel 重复命中。
4. **cred CLI / 凭据通路**：仓库根 `python -m harness cred --help` 与 `doctor` 正常；credential helper/insteadOf 未被改动；全程不输出凭据。

### 租约 E2E

单账号 canary 上走一遍真实租约生命周期：

1. 创建并激活一个 colab 租约，确认 provider-status 的 `activated_at` 存在、`alive_s` 随时间增长。
2. 制造/命中一次 kernel missing（真实 404 或受控模拟），确认 `kernel_dead_streak` 只增加一次网络证据；后续 5s 退避 recheck **无新维护请求**。
3. 达到共享阈值后确认租约 `lost/retired`、账号槽位释放、`successor_needed` 置位，下一租约补位成功。
4. 核对 `survival_log` 的 alive/overflow（如有）事件与 provider-status 一致；最后 stop/回收 canary 租约，确认无残留 kernel 与无重复 sweep。

提升后另跑：本报告 238 项 pytest 子集（此时 main 应等于 beta 树）＋ shaping 仍需单独解冲突后再合。

## 新问题

无阻塞提升的新缺陷。非阻塞观察已写入各提交的「部署风险」与 canary 清单：telemetry JSONL 无轮转/保留、逐条 fsync；`sessions.active` 改为 nullable 需仓外消费方容忍。
