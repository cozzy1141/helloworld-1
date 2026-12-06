# Kaggle claim dataset 挂载竞态修复（分支-only）

- 分支：`fix/kaggle-claim-dataset-mount-20261207`
- 基线：`main b5d9650ef0dadbecfce41d1f1d5d68e0fb03a011`
- 远端：https://github.com/stickland1101/colab-lab.git
- 状态：实现完成，分支-only（未合 main、未部署、未重启控制器）
- 骨架提交：`4d48cbe`；代码 checkpoint：`d57d42b`

## 1. 故障证据（2026-12-07 05:48-05:58 CST）

- balsercamps 四台 kernel 排队 18601-18669s 后准入（started 05:48:11 x2、05:49:18 x2）。
- 1-2 号 kernel 约 10 分钟后 kernel_error；bootstrap 日志：claim dataset 未就绪，
  attempt 1..40、elapsed 0..585s、timeout_s=600、poll_s=15、
  pattern=/kaggle/input/*/bridge-claim.json，600s 重试耗尽仍未见 claim 文件。
- 控制器侧 `dataset_ready_wait_s=2`：status 轮询 2s 即判就绪，与 kernel 侧
  `/kaggle/input` 未见文件矛盾（dataset status ready ≠ kernel 挂载完成）。
- `nonce_dataset_deleted_at` 与 `started_at` 相同：控制器在 kernel 首次 RUNNING
  时即删 dataset，删除时序与挂载快照存在竞态。

## 2. 定因（代码证据链，行号基于基线 b5d9650）

### 主因 (a)：dataset 在 kernel 首次 RUNNING 时立即被删除，早于 claim 被消费

- `harness/kaggle_lease.py:1228`：首次观测到 RUNNING 时写入
  `rec["started_at"] = now`。
- `harness/kaggle_lease.py:1238`：同一分支紧接着调用
  `self._delete_nonce_dataset(rec, now)`，没有任何“claim 已消费/已挂载”的前置条件。
- `harness/kaggle_lease.py:907`：删除成功即写
  `rec["nonce_dataset_deleted_at"] = int(now)`。
  → 代码上 `nonce_dataset_deleted_at == started_at` 是必然结果，与实证完全一致。
- `harness/kaggle_lease.py:882-908`：`_delete_nonce_dataset` 直接调用
  `datasets delete`；Kaggle 侧 dataset 版本删除后，尚未挂载/尚未被 kernel 读到的
  `/kaggle/input/<slug>/bridge-claim.json` 不再可见。
- 时序：dataset 创建/ready（`:1009-1010`）→ push kernel → kernel 排队 18601s →
  首次 RUNNING（`:1228`）→ **同秒删 dataset（`:1238`）** → kernel 挂载/轮询
  `/kaggle/input/*/bridge-claim.json`（`kaggle/bootstrap.py:87`）→ 600s 耗尽
  （`kaggle/bootstrap.py:104-108`）→ kernel_error。
  删除发生在 kernel 真正读到 claim 之前，挂载快照缺文件，600s 重试注定失败。

### 次因 (b)：ready 判定只看 status，不看文件清单

- `harness/kaggle_lease.py:926-975`：`_wait_for_nonce_dataset_ready` 只轮询
  `datasets status`，`:957-958` 见 `ready` 即返回。
- Kaggle 的 `ready` 是 dataset 处理完成，不是 kernel 输入卷挂载完成；实证
  `dataset_ready_wait_s=2` 与 kernel 侧 600s 无文件直接矛盾。
- 该缺陷放大了 (a)：控制器误以为“已就绪”，随后立即删除。

### 次因 (c)：bootstrap 600s 等待不足以覆盖挂载滞后

- `kaggle/bootstrap.py:104-105`：`CLAIM_DATASET_RETRY_TIMEOUT_S` 默认 600.0。
- `kaggle/bootstrap.py:356`：超时日志保留 attempt/elapsed/timeout/poll/pattern。
- 排队 18601s 后准入，挂载滞后叠加 600s 上限，实证 40 次重试仍无文件。

### 结论

主因是 **(a) 删除时序**：dataset 在 kernel 首次 RUNNING 时即被删除，早于 claim
被消费/挂载完成；(b) ready 判定过早与 (c) 600s 上限是放大因素。修复按三者组合
最小改动落地。

## 3. 改动（分支头相对基线）

### 3.1 bootstrap claim 等待 600s → 1800s（poll 15s 不变）

- `kaggle/bootstrap.py:104-108`：默认 `CLAIM_DATASET_RETRY_TIMEOUT_S=1800.0`，
  `CLAIM_DATASET_RETRY_POLL_S=15.0`；同名 env / `acquire_relay` 参数覆盖语义不变。
- `kaggle/bootstrap.py:322-362`：`wait_for_claim_dataset` 日志仍保留
  `attempt/elapsed_s/timeout_s/poll_s/pattern`（`:356`），便于复核挂载滞后。

### 3.2 dataset 删除推迟到 claim 被消费之后

- `harness/kaggle_lease.py:1091`：push 成功后仅把 nonce 明文保存在控制器内存
  `self._pending_claims[spec.ref]`（不写租约文件/日志/快照）。
- `harness/kaggle_lease.py:1245-1254`：`_claim_consumed` 通过
  `claimer.is_consumed(nonce, backend)` 查询；无查询能力/查询失败按未消费处理。
- `harness/kaggle_lease.py:1256-1296`：`_maybe_delete_nonce_dataset`
  - claim 已消费 → 立即 `_delete_nonce_dataset`；
  - 未消费 → 保留 dataset（不再在首次 RUNNING 删除）；
  - 兜底：`nonce_dataset_delete_grace_s=2700`（`:89`）后删除，覆盖控制器重启丢失
    内存 nonce 的情况；未消费且卡住的 kernel 会先由 register_timeout 退休删除。
- `harness/kaggle_lease.py:1359,1366`：首次 RUNNING 与后续 active tick 都走
  `_maybe_delete_nonce_dataset`，替换原 `:1238` 的立即删除。
- `harness/claim.py:225-243`：新增 `NonceStore.is_used()`（只查询、不消耗、
  不改状态、不写存储、backend 不符为 False）。
- `harness/kaggle_lease.py:638-640`：`LocalClaimIssuer.is_consumed()` 委托
  `NonceStore.is_used()`；控制器与 8790 claim 端点共享同一状态目录。

### 3.3 ready 判定加强：status ready 且文件清单含 bridge-claim.json

- `harness/kaggle_lease.py:85`：`DATASET_CLAIM_FILE = "bridge-claim.json"`。
- `harness/kaggle_lease.py:192-203`：`dataset_file_listed()` 按 basename 边界
  匹配，避免 `bridge-claim.json.bak` 误判。
- `harness/kaggle_lease.py:838-840`：`CliKaggleApi.datasets_files()` →
  `kaggle datasets files <ref>`。
- `harness/kaggle_lease.py:962-1035`：`_wait_for_nonce_dataset_ready`
  - status 非 ready → 继续等；
  - status ready 但清单无 claim 文件 → 记 `file_missing=1` 并继续等到截止；
  - status ready 且清单含 claim 文件 → 记 `dataset_ready ... file=...` 返回；
  - 旧 fake API 无 `datasets_files` → 记 `dataset_files_skip` 并退回仅状态判定
    （兼容既有注入面）。
- 超时日志新增 `file_missing=`，可区分“status 未 ready”与“ready 但文件不可见”。

### 3.4 保持不变的语义

- 坏 nonce / 重放 / 过期 / backend 不符仍 403（`tests/test_claim.py` 全绿）。
- claim 只经 `POST /v1/executor/claim` 进入 serve 子进程环境；dataset 内只有
  `claim_url/claim_backend/lease_id/nonce`，无 relay token；kernel 代码/metadata
  无 nonce 明文（既有测试继续通过）。
- nonce 明文不落盘、不进日志/租约文件；`_pending_claims` 仅在内存。

## 4. 测试证据

### 4.1 定向测试（新增/改写的时序覆盖）

`tests/test_kaggle_lease.py`：

- `test_dataset_ready_requires_claim_file_in_listing`：status 恒 ready，文件清单
  先无 claim 文件、后出现；断言 push 只在文件可见后发生、两次清单调用、
  `dataset_ready_wait_s=10`、日志含 `file_missing=1`。
- `test_dataset_ready_file_listing_timeout_cleans_up`：ready 但文件始终不出现，
  30s 截止；断言不 push、走 push_failed 清理删 dataset、`file_missing=1`。
- `test_dataset_file_listed_matches_basename_only`：basename 边界/空输入。
- `test_dataset_nonce_is_not_deleted_until_claim_consumed`：首次 RUNNING 不删
  dataset；claim 消费后下一 tick 删除，`nonce_dataset_deleted_at` 正确。
- `test_dataset_nonce_delete_fallback_after_grace`：宽限期内不删，超过 100s
  兜底删除并记 `nonce_dataset_delete_fallback`。
- 既有 `test_dataset_delete_failure_is_recorded_without_secret` 改为先消费
  claim，删除失败仍只记异常类型、无密钥泄漏。
- 既有 `test_dataset_ready_processing_then_ready_waits_before_push` 等保持通过
  （无 `datasets_files` 的旧 fake 走兼容路径）。

`tests/test_claim.py`：

- `NonceStoreTest.test_is_used_queries_without_consuming`：查询不消耗、消费后
  True、未知 nonce/backend 不符 False。
- `BootstrapClaimTest.test_claim_dataset_retry_defaults_are_1800s_15s`：
  默认 1800/15，且 `CLAIM_DATASET_WAIT_*` 对齐。
- 既有 403/重放/过期/backend 不符/限流/审计无秘密测试全部通过。

定向执行结果：

```
tests/test_kaggle_lease.py -k dataset   12 passed
tests/test_claim.py -k 'is_used or retry_defaults'  2 passed
tests/test_kaggle_lease.py tests/test_claim.py     103 passed
```

### 4.2 全量双侧对账（基线 b5d9650 vs 分支头 d57d42b）

- 基线：`25 failed, 1373 passed, 8 skipped in 383.05s`
- 分支：`25 failed, 1378 passed, 8 skipped in 380.38s`
- 失败集对称差：**0**（`diff` 为空，`SYMMETRIC_DIFF_EMPTY`）。
- 25 个失败均为基线既有的环境/依赖缺失（`ModuleNotFoundError`，如
  `google.auth`、`mcp_server_colab_exec` 等），与本次改动无关；分支新增 5 个
  通过用例（1373→1378）。
- flake 证伪：对上述 25 个失败在分支隔离复跑，结果逐项一致
  （`RERUN_IDENTICAL`，25 failed in 2.66s）；未使用 sleep/retry/Skip/放宽断言
  掩盖失败（测试中的假 sleep/假时钟仅为注入式确定性时钟）。

## 5. 合入后部署与重验步骤（归监督/tonight-watch，本 lane 不执行）

1. 合 main：分支头 → main（保持 b5d9650 为基线，合并后回读 main SHA）。
2. 推远端 main。
3. 拉取/构建 GHCR 镜像（不在控制面构建）。
4. 控制器重启冒烟：单实例；claim 端点坏 nonce/重放仍 403；`kaggle-lease-state`
   持续 ticking；新租约 push 前日志出现 `dataset_ready ... file=bridge-claim.json`
   （或 `dataset_ready_wait ... file_missing=1` 后成功），且无秘密外泄。
5. 秒级准入 kernel 验证 REGISTER：观察 `started_at` 与
   `nonce_dataset_deleted_at` 不再相同；claim 消费后才删 dataset；bootstrap
   日志 `claim dataset 未就绪` 的 `timeout_s=1800`。
6. 重验归监督/tonight-watch；本 lane 不执行部署、不重启控制器、不合 main。

## 6. 分支头回读

- 代码 checkpoint：`d57d42ba024569d85e02490a7f1661dcceee6216`
- 最终分支头：见最终回复的 `ls-remote` 回读（本报告提交后更新）。