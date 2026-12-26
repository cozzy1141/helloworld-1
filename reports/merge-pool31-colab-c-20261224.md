# MERGE-POOL31-COLAB-C-DONE — Colab merge pool31 (colab-c) · 2026-12-24

- 分支：`merge/pool31-colab-c-20261224`
- Marker：`MERGE-POOL31-COLAB-C-DONE`
- 仓库：`colab-lab`；workdir：`/work/colab-lab`
- 隔离 worktree：`/tmp/colab-merge-pool31-colab-c-20261224`（从 `origin/beta` 建立）
- 基线 beta 旧头（ls-remote）：`bcd6849c50c209cf5b75f9582582f258fb19000d`
- 待合分支：`fix/instabox-truelane-20261224` @ `9c2447fffc77d6829f3cbbe3d5feaf031b1b2f2c`（C1-8577 结算，unique 5，报告 `reports/instabox-truelane-20261224.md` 入树）
- A 路（8573）未结算/无分支，不合；不等待其他路。
- 合并提交：`2a6a7f9a6ab4054a8dcb4d7616ac0d5c424647d2`
- 新 beta 头（report 提交推送后回读）：`9a22c5ef0779141c6e39100ae9c7343ae39bb95a`

## 0. Gate0 / 仓绑定 / 取数

- `hostname` = `667071cb5826`；`/work` 存在；`/work/colab-lab` 为 colab-lab git 仓；未触发 BLOCKED 零写。
- 首步核验 `git ls-remote origin refs/heads/beta refs/heads/fix/instabox-truelane-20261224`：
  - beta=`bcd6849c50c209cf5b75f9582582f258fb19000d`
  - instabox=`9c2447fffc77d6829f3cbbe3d5feaf031b1b2f2c`
- 单支显式 refspec（tree:0，非 shallow）：
  - `git fetch origin --filter=tree:0 '+refs/heads/beta:refs/remotes/origin/beta'`
  - `git fetch origin --filter=tree:0 '+refs/heads/fix/instabox-truelane-20261224:refs/remotes/origin/fix/instabox-truelane-20261224'`
  - `git rev-parse --is-shallow-repository` = `false`
- 未全量 clone/fetch；未使用 `--no-filter`/`--unshallow`/`--find-object`/批量 blob。

## 1. 逐支核头与合并前检查

| 支 | 远端头（fresh ls-remote） | 存在 | 头!=beta | 独有 vs beta | 落后 beta | 报告入树 | 冲突预判 | 判定 |
|---|---|---|---|---|---|---|---|---|
| `fix/instabox-truelane-20261224` | `9c2447fffc77d6829f3cbbe3d5feaf031b1b2f2c` | 是 | 是 | 5 | 0（base `65417de` 为 beta 旧链祖先） | 是：`reports/instabox-truelane-20261224.md` | 无（新增 3 文件，自动合并） | 合入 |

- 分支改动：`harness/instabox_provider.py`、`reports/instabox-truelane-20261224.md`、`tests/test_instabox_truelane_checkpoint_20261224.py`。
- 冲突：无（`git merge-tree` 预判仅 `added in remote`）。

## 2. 合并执行

```sh
cd /tmp/colab-merge-pool31-colab-c-20261224
git merge --no-ff origin/fix/instabox-truelane-20261224 -m "Merge fix/instabox-truelane-20261224 (9c2447f) into beta (merge/pool31-colab-c)"
# Merge made by the 'ort' strategy.
```

- merge 提交：`2a6a7f9a6ab4054a8dcb4d7616ac0d5c424647d2`。

## 3. 整树 build+test

### 3.1 build

- 命令：`cd /tmp/colab-merge-pool31-colab-c-20261224 && python3 -m compileall -q harness tests`
- 结果：无输出
- 退出码：`rc=0`

### 3.2 整树 pytest

- 命令：`cd /tmp/colab-merge-pool31-colab-c-20261224 && python3 -m pytest -q`
- 结果：`29 failed, 2595 passed, 9 skipped, 4 warnings in 987.82s`
- 退出码：`rc=1`
- 失败归因：全部为环境/存量（缺可选依赖 `mcp_server_colab_exec`、`google_auth_oauthlib`、`rclone`、`cred_mirror` 等，及既有断言）；与基线 pool31（29 failed / 2593 passed）相比本批新增 2 条通过（instabox checkpoint），未引入新失败。无 instabox 相关失败。
- 受影响模块定向测试：
  - `pytest tests/test_instabox_truelane_checkpoint_20261224.py tests/test_provider_lifecycle.py tests/test_provider_status_tracking.py` → `28 passed`，`rc=0`。

三态：**PASS（门禁 rc=1 为存量/环境，无本批引入新失败）**。

## 4. 冒烟（实跑）

### 4.1 启动 / key path（InstaBox provider）

- 命令：
  ```sh
  cd /tmp/colab-merge-pool31-colab-c-20261224 && python3 harness/instabox_provider.py
  ```
- 结果原文：`{"config": {"backend": "instabox", ... "credential_resolved": false ...}, "start_error": "instabox start refused: missing cred (fail-closed)"}`
- 退出码：`rc=2`（无 cred 时 fail-closed，预期）

### 4.2 接口实跑（fake transport，无网络/无凭证）

- 命令：
  ```sh
  cd /tmp/colab-merge-pool31-colab-c-20261224 && PYTHONPATH=/tmp/colab-merge-pool31-colab-c-20261224 python3 /tmp/smoke_instabox_iface.py
  ```
- 结果原文：
  - `create: {'id': 'box-1', 'status': 'running'}`
  - `get: {'id': 'box-1', 'status': 'running'}`
  - `suspend: {'id': 'box-1', 'status': 'suspended'}`
  - `resume: {'id': 'box-1', 'status': 'running'}`
  - `exec: {'stdout': 'smoke-ok', 'exit_code': 0}`
  - `delete: {'deleted': True}`
  - `usage: {'spent': 0.0, 'currency': 'USD', 'tier': 'free', ...}`
  - `mutating_calls= 5 all_have_idempotency_key=true`
  - `error_map_ok: err402 InstaBoxPaymentRequired`
  - `error_map_ok: err429 InstaBoxRateLimited`
  - `error_map_ok: err409 InstaBoxConflict`
  - `error_map_ok: err503 InstaBoxNoCapacity`
  - `missing_cred_failclosed=true instabox_cred_missing`
  - `SMOKE_INSTABOX_INTERFACE_OK`
- 退出码：`rc=0`

## 5. 祖先核

```sh
git merge-base --is-ancestor bcd6849c50c209cf5b75f9582582f258fb19000d HEAD  # rc=0
git merge-base --is-ancestor 9c2447fffc77d6829f3cbbe3d5feaf031b1b2f2c HEAD  # rc=0
```

- beta 旧头与分支头均为 merge 头祖先：**是**。

## 6. 远端推送

- merge 分支推送因远端 ref_allow 限制被拒（HTTP 403），未单独创建远端 merge 分支；已将 merge 结果合入 beta。
- 命令：`cd /tmp/colab-merge-pool31-colab-c-20261224 && git push origin HEAD:refs/heads/beta`
- 结果原文：`bcd6849c..9a22c5ef  HEAD -> beta`
- 退出码：`rc=0`
- 回读：`git ls-remote origin refs/heads/beta` = `9a22c5ef0779141c6e39100ae9c7343ae39bb95a`

## 7. 登记面

- 无新增 registry/env/capability/lease 注册项；无 flag/现网配置/backends.json 改动。
- 未读取或录入任何凭证值；InstaBox key 入 cred store 归主会话，canary 前置 UNKNOWN 不在本路。

---
MERGE-POOL31-COLAB-C-DONE
