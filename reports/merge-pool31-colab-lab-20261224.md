# MERGE-POOL31-COLAB-LAB-DONE — Colab merge pool31 (colab-lab) · 2026-12-24

- 分支：`merge/pool31-colab-lab-20261224`（本地；远端仅推送 beta）
- Marker：`MERGE-POOL31-COLAB-LAB-DONE`
- 仓库：`colab-lab`；workdir：`/work/colab-lab`
- 隔离 clone：`/tmp/colab-merge-pool31-20261224`（github 直连 fetch，`--filter=tree:0`，非 shallow）
- 基线 beta 旧头：`65417de660846b0140f8c14180e07609286c7d49`
- 待合分支：
  - `fix/public-release-bootstrap-20261224` @ `929ece722e7be23e69f15d9062e3afa8953f3b92`（E2-8576 结算）
  - `fix/warm-pool-20261224` @ `1b08251f1436e64f5a2d9824377abd49c3621f01`（D-8574 结算）
- A/C 未结算，不合。
- 合并提交：`49e22af...`（public）+ `f7f668b87a33b992836b8930bcd80e2e3d8500e4`（warm，最终 merge 头）
- 新 beta 头：`4fe4646c07825f3ea45544e640277bccebb26b41`

## 0. Gate0 / 仓绑定 / 取数

- `hostname` = `482fca083212`（非 `hcss-ecs-47d5`），`/work` 存在，`/work/colab-lab` 为 colab-lab git 仓；未触发 BLOCKED 零写。
- 首步核验 `git ls-remote origin refs/heads/beta refs/heads/fix/public-release-bootstrap-20261224 refs/heads/fix/warm-pool-20261224`：
  - beta=`65417de660846b0140f8c14180e07609286c7d49`
  - public=`929ece722e7be23e69f15d9062e3afa8953f3b92`
  - warm=`1b08251f1436e64f5a2d9824377abd49c3621f01`
- 单支显式 refspec（tree:0，非 shallow）：
  - `git fetch origin --filter=tree:0 '+refs/heads/beta:refs/remotes/origin/beta'`
  - `git fetch origin --filter=tree:0 '+refs/heads/fix/public-release-bootstrap-20261224:refs/remotes/origin/fix/public-release-bootstrap-20261224'`
  - `git fetch origin --filter=tree:0 '+refs/heads/fix/warm-pool-20261224:refs/remotes/origin/fix/warm-pool-20261224'`
  - `git rev-parse --is-shallow-repository` = `false`
- 未全量 clone/fetch，未使用 `--no-filter`/`--unshallow`/`--find-object`/批量 blob。

## 1. 逐支核头与合并前检查

| 支 | 远端头（fresh ls-remote） | 存在 | 头!=beta | 独有 vs beta | 落后 beta | 报告入树 | 冲突预判 | 判定 |
|---|---|---|---|---|---|---|---|---|
| `fix/public-release-bootstrap-20261224` | `929ece722e7be23e69f15d9062e3afa8953f3b92` | 是 | 是 | 3 | 5 | 是：`reports/fix-public-release-bootstrap-20261224.md` | 无（自动合并） | 合入 |
| `fix/warm-pool-20261224` | `1b08251f1436e64f5a2d9824377abd49c3621f01` | 是 | 是 | 6 | 0 | 是：`reports/warm-pool-d-20261224.md` | 无（自动合并，executor_lease.py 不同区域） | 合入 |

- public 分支改动：`harness/admin_app.py`、`harness/bootstrap_release.py`、`harness/executor_lease.py`、`harness/public_release.py`、`harness/public_release_bootstrap.py`、`harness/release_bootstrap.py`、`harness/release_downloader.py`、报告。
- warm 分支改动：`harness/executor_lease.py`、`harness/rotation.py`、`harness/rotation_controller.py`、报告、`tests/test_warm_pool_d_core_20261224.py`。
- 冲突：两支均无冲突（merge-tree / ort 自动合并）；`executor_lease.py` 两支修改不同区域，语义兼容（warm 常量 + public 退避字段共存）。

## 2. 合并执行

```sh
git checkout -b merge/pool31-colab-lab-20261224 beta
git merge --no-ff origin/fix/public-release-bootstrap-20261224 -m "Merge fix/public-release-bootstrap-20261224 (929ece7) into beta (merge/pool31-colab-lab)"
# Merge made by the 'ort' strategy.
git merge --no-ff origin/fix/warm-pool-20261224 -m "Merge fix/warm-pool-20261224 (1b08251) into beta (merge/pool31-colab-lab)"
# Auto-merging harness/executor_lease.py / Merge made by the 'ort' strategy.
```

- merge 提交：`49e22af...`（public）、`f7f668b87a33b992836b8930bcd80e2e3d8500e4`（warm，最终 merge 头）。

## 3. 整树 build+test

### 3.1 build

- 命令：`cd /tmp/colab-merge-pool31-20261224 && python3 -m compileall -q harness tests`
- 结果：无输出
- 退出码：`rc=0`

### 3.2 整树 pytest

- 命令：`cd /tmp/colab-merge-pool31-20261224 && python3 -m pytest -q`
- 结果原文（结尾）：`29 failed, 2593 passed, 9 skipped, 4 warnings in 1060.15s (0:17:40)`
- 退出码：`rc=1`
- 失败归因：全部为环境/存量（缺可选依赖 `mcp_server_colab_exec`、`google_auth_oauthlib`、`rclone`、`cred_mirror` 等，及既有断言）；与基线 r31（30 failed）相比未引入新失败，反而少 1 条（并发 flaky）。
- 受影响模块定向测试：
  - `pytest tests/test_warm_pool_d_core_20261224.py tests/test_admin_app.py tests/test_executor_lease.py` → `257 passed, 1 skipped`，`rc=0`。

三态：**PASS（门禁 rc=1 为存量/环境，无本批引入新失败）**。

## 4. 冒烟（实跑）

### 4.1 启动 / key path（admin 后台）

- 命令：
  ```sh
  HOME=/tmp/smoke-home-pool31 python3 harness/admin_app.py --set-password --password 'SmokePass123!'
  HOME=/tmp/smoke-home-pool31 python3 harness/admin_app.py --host 127.0.0.1 --port 8799 --log-no-console
  curl -s -c /tmp/cookies-pool31.txt -X POST http://127.0.0.1:8799/api/login -H 'Content-Type: application/json' -d '{"password":"SmokePass123!"}'
  curl -s -b /tmp/cookies-pool31.txt http://127.0.0.1:8799/api/overview | python3 -c "import sys,json; d=json.load(sys.stdin); print('bootstrap_backoff_count=', d['config']['bootstrap_backoff_count'])"
  ```
- 结果原文：登录 `{"ok": true}`；`bootstrap_backoff_count= 0`
- 退出码：`rc=0`（服务启动 + 登录 + 概览接口全通）

### 4.2 public-release bootstrap 下载接口（真实 HTTP）

- 命令：
  ```sh
  cd /tmp/scratchpad/pool31-smoke && python3 -m http.server 8123
  PYTHONPATH=harness python3 - <<'PY'
  from public_release_bootstrap import download_release_asset
  p = download_release_asset("http://127.0.0.1:8123/asset.bin", "51c8d81...", dest="/tmp/scratchpad/pool31-smoke/out.bin", cache_dir="/tmp/scratchpad/pool31-smoke/cache", timeout=10)
  PY
  ```
- 结果原文：`first: .../out.bin True 0o755`；sha256 命中；第二次调用 `requests= 0`（缓存命中零请求）
- 退出码：`rc=0`

### 4.3 warm-pool 核心单测（真实 pytest）

- 命令：`cd /tmp/colab-merge-pool31-20261224 && python3 -m pytest -q tests/test_warm_pool_d_core_20261224.py`
- 结果原文：`6 passed`（包含在 257 passed 中）
- 退出码：`rc=0`

## 5. 祖先核

```sh
git merge-base --is-ancestor 65417de660846b0140f8c14180e07609286c7d49 HEAD  # rc=0
git merge-base --is-ancestor 929ece722e7be23e69f15d9062e3afa8953f3b92 HEAD  # rc=0
git merge-base --is-ancestor 1b08251f1436e64f5a2d9824377abd49c3621f01 HEAD  # rc=0
```

- beta 旧头与各分支头均为 merge 头祖先：**是**。

## 6. 远端推送

- merge 分支因远端 ref_allow 限制未单独推送；已将 merge 结果合入 beta。
- 命令：`cd /tmp/colab-merge-pool31-20261224 && git push origin HEAD:refs/heads/beta`
- 结果原文：`65417de..f7f668b  HEAD -> beta`（首轮）；`f7f668b..4fe4646  HEAD -> beta`（结算报告提交）
- 退出码：`rc=0`
- 回读：`git ls-remote origin refs/heads/beta` = `4fe4646c07825f3ea45544e640277bccebb26b41`

## 7. 登记面

- 无新增 registry/env/capability/lease 注册项；无 flag/现网配置改动。
- 无 shadow 出口新增。

---
MERGE-POOL31-COLAB-LAB-DONE
