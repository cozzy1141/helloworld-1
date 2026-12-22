# merge 批 1403 · colab-lab · 7840 + 7822 合 beta

- 任务：`fix/merge-colab-batch-20261222-1403`
- 本支：`fix/merge-colab-batch-20261222-1403`
- marker：`MERGE-COLAB-BATCH-1403-DONE`
- 性质：单写者 merge 批，只合 `beta`；不合 `main`，不部署。
- `beta` before：`d6f88f8ef63c7cc921dcaa2fe63f6af290274d67`
- 源支：
  - 7840：`fix/colab-kaggle-autostart-verify-20261222@82995fb4ae6901650f5f9db8b3daf2f0b7e328e0`（纯报告 + 真实 entrypoint 冷启冒烟 rc0）
  - 7822：`fix/colab-broker403-audit-20261222@dc6312feb57924b7fde4466152f09d860c47a036`（代码修复 + 报告；报告随批）

## 0. Gate0 正面核验

| 项 | 实测 | 判定 |
|---|---|---|
| hostname | 首检 `6dfac419b1f4`；迁移后见过 `96519fc85868`、`b3c21dcf8a4d`、`15d0d82bfbf7` 等，均不是控制面 `hcss-ecs-47d5`；12 位 hex 不单独作为沙箱证据 | PASS |
| `/work` | 存在；`/work/colab-lab` 是 git 工作区（`git rev-parse --is-inside-work-tree` = `true`） | PASS |
| remote | `origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`；`insteadOf` 覆盖 GitHub HTTPS/SSH 与 cnb HTTPS/SSH 共 4 条 | PASS |
| df | overlay 108G，约 100G 可用 | PASS |
| 匿名直连 | 无；所有 fetch/push 均走 broker remote | PASS |
| 凭据 | 只从 capability broker/staging 读取；本报告与提交不含 token/lease 值 | PASS |

## 1. 合前源支核验

仓库是 shallow clone；为正确判断祖先关系，用允许的 `git fetch --deepen=1 origin main`（`rc=0`）加深，未使用 `--unshallow`。

| 项 | 7840 | 7822 |
|---|---|---|
| head | `82995fb4ae6901650f5f9db8b3daf2f0b7e328e0` | `dc6312feb57924b7fde4466152f09d860c47a036` |
| `beta` 是祖先 | `git merge-base --is-ancestor origin/beta <src>` → `rc=0` | 同左，`rc=0` |
| merge-base | `d6f88f8`（= `beta` head） | 同左 |
| 独有提交 | 3（`9af8612` main-only 结构父提交、`b553320` merge、载荷提交） | 3（同结构） |
| 内容足迹 | `reports/colab-kaggle-autostart-verify-20261222.md` +196 | `harness/workspace_provision.py` +197/−20；`reports/colab-broker403-audit-20261222.md` +213；`tests/test_colab_broker403_audit_20261222.py` +135 |
| marker | `COLAB-KAGGLE-AUTOSTART-VERIFY-DONE` | `COLAB-BROKER403-AUDIT-DONE` |
| 源报告冒烟 | entrypoint 冷启 `ENTRY_RC=0`；verify7 真 CLI `RC=0`；回归 `17 passed` + shaping 契约 `2 passed` | 真实 broker clone bridge `complete=true`、`SMOKE_RC=0`；相关 pytest `23 passed`、`74 passed`、`52 passed` |
| 结论 | 可合 | 可合 |

## 2. 合并

- 合前 `git merge-tree --write-tree origin/beta <src>` 两支均 `rc=0`，无冲突。
- 7840：`--no-ff` → `f821c9a78ad1ad3864b90ced9ac274861564c77f`（1 file，+196）。
- 7822：`--no-ff` → `2e705e00b1c5a6102e773e077ada30b8ed14ac94`（3 files，+545/−20，`ort` 策略）。
- 无冲突、无强解、无扣押；冲突面为空，因此没有跳过任何一支。
- checkpoint：首合后 15 分钟内推 `f821c9a`，二合后推 `2e705e0`；本支在多次会话迁移中均以此为恢复点。

## 3. 测试与冒烟

### 3.1 定向 pytest

```text
$ TMPDIR=/tmp/lane-merge-1403 PYTHONPATH=.:harness python3 -m pytest -q -p no:cacheprovider \
  tests/test_colab_broker403_audit_20261222.py tests/test_workspace_provision_4repo_20261217.py \
  tests/test_workspace_provision_okx_20261219.py tests/test_workspace_provision_per_repo_env_20261218.py \
  tests/test_workspace_provision_stage_repo_env_20261218.py tests/test_kaggle_autostart.py \
  tests/test_kaggle_shaping_conflict_20261218.py
37 passed in 10.23s
TARGET_RC=0
```

### 3.2 整树 pytest（覆盖 138/138 文件）

单进程整树命令：

```text
$ TMPDIR=/tmp/lane-merge-1403 PYTHONPATH=.:harness python3 -m pytest tests/ -q -p no:cacheprovider
```

两次分别跑到约 92% 时被网关错误/会话迁移杀掉，没有最终 `rc`（不是测试失败）。为得到完整覆盖，改为逐文件可恢复执行，命令模板：

```text
$ TMPDIR=/tmp/lane-tmp PYTHONPATH=.:harness timeout 1800 python3 -m pytest -q -p no:cacheprovider <tests/file.py>
```

结果（138 个测试文件全部执行）：

- `rc=0`：128 文件（含 3.3 长超时重跑通过的 `test_snt2_hazard_estimator.py`）
- `rc=1`：10 文件

`rc=1` 的 10 个文件在 `beta` 基线（`/tmp/beta-baseline`，`origin/beta`）用同命令复核：

| 文件 | 本支首次 | beta 基线 | 本支复跑 | 判定 |
|---|---|---|---|---|
| `test_chromium_deps.py` | `1 failed, 7 passed` | `8 passed` | `8 passed` | 负载相关 flaky，非合并回归 |
| `test_colab_auth.py` | `7 failed, 6 passed` | `7 failed, 6 passed` | — | 既有基线失败 |
| `test_config.py` | `1 failed, 9 passed` | `1 failed, 9 passed` | — | 既有基线失败 |
| `test_env_report.py` | `2 failed, 10 passed` | `2 failed, 10 passed` | — | 既有基线失败 |
| `test_executor_go_toolchain_20261215.py` | `1 failed, 8 passed` | `9 passed`（281s） | `9 passed`（242s） | 负载相关 flaky，非合并回归 |
| `test_login_finish.py` | `3 failed` | `3 failed` | — | 既有基线失败 |
| `test_login_start.py` | `4 failed` | `4 failed` | — | 既有基线失败 |
| `test_okx_sweep_lifecycle_20261211.py` | `1 failed, 7 passed` | `1 failed, 7 passed` | — | 既有基线失败 |
| `test_remote_runner.py` | `2 failed, 16 passed` | `2 failed, 16 passed` | — | 既有基线失败 |
| `test_run_remote.py` | `5 failed` | `5 failed` | — | 既有基线失败 |

结论：本批合入的文件与上述失败无因果关系；8 个文件在 beta 上同样失败，2 个文件在复跑时通过。没有合并引入的测试失败。

### 3.3 `test_snt2_hazard_estimator.py`：PASS（长超时重跑）

- 首次逐文件门：`rc=124`，输出 `.....`（前 5 条通过，第 6 条 `test_version_diff` 在高负载下超过 1800s）。
- 该文件及其依赖不在本批改动足迹内，无因果路径。
- 用 7200s 超时重跑：`9 passed in 437.18s (0:07:17)`，`rc=0`。判定 PASS；首次超时登记为高负载下的既有性能抖动，不按 FAIL 计。

### 3.4 entrypoint 冷启冒烟（7840 载荷，真实入口）

隔离 `HOME/state/lease/accounts`，`/app` 临时指向本仓，`admin --help` 走完 entrypoint `exec`：

```text
$ HOME="$T" COLAB_LAB_STATE="$T/state" KAGGLE_LEASE_FILE="$T/kaggle-lease.json" \
  KAGGLE_ACCOUNTS_FILE="$T/accounts.json" COLAB_LAB_KAGGLE_AUTOSTART=auto \
  timeout 30 bash /work/colab-lab/docker/entrypoint.sh admin --help
ENTRY_RC=0
```

实测：拉起 1 个 `kaggle-autostart --loop` 与 1 个 `kaggle-lease ... run` 控制器；autostart state：

```json
{"last_action": "launched", "last_alert_kind": "controller_missing", "last_pid": 124885, "launch_streak": 1, "version": 1}
```

lease 文件权限 `-rw------- (0600)`；冒烟后按 state 目录清理进程，`pgrep` 为空。判定 PASS。

### 3.5 `workspace_provision` 真冒烟（7822 载荷，真实 broker + 真 clone）

```text
$ cd /work/colab-lab
$ (set -a; . /tmp/.colab-lab/cred-broker/lane-colab-lab.env; set +a; python3 - <<'PY'
import json, os, sys
sys.path.insert(0, 'harness')
import workspace_provision as wp
env = dict(os.environ)
env.pop(wp.LEASE_ENV_FILE_ENV, None)
env['BRIDGE_CRED_EXPIRES'] = '2099-01-01T00:00:00Z'
env['BRIDGE_CRED_MAX_EXPIRES'] = '2099-01-02T00:00:00Z'
result = wp.provision_workspaces(
    work_root='/tmp/lane1403-prov-smoke/work',
    repos=[{'name': 'bridge', 'url': 'https://github.com/stickland1101/bridge.git'}],
    state_path='/tmp/lane1403-prov-smoke/state.json',
    env=env, timeout_s=180)
print(json.dumps(result, sort_keys=True, ensure_ascii=False))
PY
)
SMOKE_RC=0
PROVISION_SMOKE_RC=0
```

关键输出（无凭据值）：`complete=true`、`degraded=false`、`provisioned=["bridge"]`、`failed=[]`、`head=2b77471c6ba931d9d832f229a535de2d88468e11`、`capability.self_check="repo_match"`、`capability.repo_binding="bridge"`、`capability.source="lane_env"`、`version="provision-broker403-audit-20261222.1"`。判定 PASS。

## 4. `beta` 推送、PR 年龄与源支删除

- `beta` before：`d6f88f8ef63c7cc921dcaa2fe63f6af290274d67`
- 推送：`git push origin HEAD:beta`（只推一次；本报告随该次推送进入 `beta`）
- 新 `beta` head：推送后由 `git ls-remote origin refs/heads/beta` 自核，并在结算通知中报 keeper（不在报告内预写未知值）
- 自核：推送后验证新 head ≠ 基线 `d6f88f8`，且 `d6f88f8..origin/beta` 独有提交 > 0
- PR 年龄（结算时）：源支头约 5h（7840 `82995fb`、7822 `dc6312f`）；旧 beta 基线约 16h；新 beta head 约 0。
- 源支删除尝试：两支均 HTTP 403，未删除，头保持不变。

```text
$ git push origin --delete fix/colab-kaggle-autostart-verify-20261222
error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403
send-pack: unexpected disconnect while reading sideband packet
fatal: the remote end hung up unexpectedly
Everything up-to-date
DELETE_RC=1

$ git push origin --delete fix/colab-broker403-audit-20261222
error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403
send-pack: unexpected disconnect while reading sideband packet
fatal: the remote end hung up unexpectedly
Everything up-to-date
DELETE_RC=1

$ git ls-remote origin refs/heads/fix/colab-kaggle-autostart-verify-20261222 refs/heads/fix/colab-broker403-audit-20261222
82995fb4ae6901650f5f9db8b3daf2f0b7e328e0	refs/heads/fix/colab-kaggle-autostart-verify-20261222
dc6312feb57924b7fde4466152f09d860c47a036	refs/heads/fix/colab-broker403-audit-20261222
LS_RC=0
```

## 5. 登记面清单

| 面 | 逐项结果 | 判定 |
|---|---|---|
| env（7840） | `COLAB_LAB_KAGGLE_AUTOSTART`（默认 `auto`，`1/0` 强制开关）、`KAGGLE_LEASE_FILE`、`COLAB_LAB_STATE`、`KAGGLE_AUTOSTART_INTERVAL_S`、可选 `KAGGLE_ACCOUNTS_FILE`；无新增/漂移 | 无缺口 |
| env（7822） | 复用 `BRIDGE_CRED_{URL,TOKEN,EXPIRES,MAX_EXPIRES,ID,LANE,LEASE}`；新增默认 staging 常量 `REPO_ENV_STAGE_DIR=/tmp/.colab-lab/cred-broker`；`BRIDGE_CRED_LEASE_ENV_FILE` 仍是可选覆盖（冒烟中未设）；`CAPABILITY_SELF_PATH=/v1/capability/self`；`PROVISION_VERSION` → `provision-broker403-audit-20261222.1` | 无缺口 |
| registry | `harness/__main__.py:38` 已注册 `kaggle-autostart`；`Dockerfile` 安装 entrypoint 并设 `ENTRYPOINT`；`workspace_provision` 版本由 `executor_lease` 消费；仓内无中央服务注册表，无新增服务 | 无缺口 |
| schema | 无 DB schema/表变更；`kaggle-autostart.json`、`kaggle-accounts.json` 仍 `version=1`；workspace-provision 状态 JSON 仅增加可选 `self_check`/`repo_binding` 字段，无迁移；`PROVISION_VERSION` 是元数据字符串不是 schema | 无缺口 |
| systemd | 无新增 unit；生产自启走容器 entrypoint，非 systemd | 无缺口 |
| 双写 | 无。autostart 由 `kaggle-autostart.lock` flock 串行化；控制器只传一组 lease/state 参数；`PROVISION_VERSION` 单常量；本次合并只对 `beta` 推一次 | 无 |
| 冲突面 / 在飞 7834 shaping | shaping 支 `fix/colab-kaggle-shaping-conflict-20261222@16c5db9792392e184c50aa4ab6432181a6b2a72d`（在飞，不合并、不删除）。其改动面为 `harness/config.py`、`kaggle-accounts.json`、`kaggle_lease.py`、`rotation.py`、`supply_policy.py`、相关测试与文档；与本批 4 个文件足迹交集为空。仓内字面 `7834` 不可定位，按实际 shaping 代码面核对 | 无交集 |

## 6. 新问题与观察

- **会话迁移反复发生**：整树单进程 pytest 两次在约 92% 被杀；每次迁移会把 `/work/colab-lab` 的 `.git` 重置成 main 的 shallow clone。处理：从已推 checkpoint 分支恢复，逐文件测试结果每 10 个文件提交并推送，未丢已完成的测试结果。
- **broker 瞬时 502**：`ls-remote` 曾返回一次 502，重试成功；未当作硬失败。
- **`test_snt2_hazard_estimator.py` 首次超时**：见 3.3；7200s 重跑 `9 passed`（437s），已清。
- **既有测试基线失败**：9 个文件在 beta 上同样失败；2 个文件属负载相关 flaky。非本批引入。
- **7834 字面不可定位**：以在飞 shaping 支的实际文件面核对，无交集。
- 源支删除结果：`fix/colab-kaggle-autostart-verify-20261222`、`fix/colab-broker403-audit-20261222` 均 HTTP 403，保留待清理窗口重试；头未变。

## 7. 全流程资源与 PLAN 欠账

| 资源/路径 | 用途 | 不存在/异常时怎么办 |
|---|---|---|
| `/work/colab-lab` | 目标 git 仓（Gate0） | 缺失即 BLOCKED（lane_notify blocked + 零写停）；本次存在 |
| broker remote + `insteadOf` | fetch/push/删除 | 缺失先补 GitHub→broker rewrite，隔离 clone 验证；仍不通则 blocked 零写停 |
| `/tmp/.colab-lab/cred-broker/*.env` | capability 真冒烟 | 缺失/过期则冒烟 UNKNOWN，不伪造；绝不抄凭据值 |
| `/tmp` 测试目录 | 临时测试/冒烟 | 每次迁移后重建；不是真相源 |
| checkpoint 分支 | 迁移恢复点 | 已推 `2e705e0`；迁移后从远端恢复 |
| `beta` | 合入目标 | 只在整树/冒烟核验后推一次 |
| 源支 `fix/colab-kaggle-autostart-verify-20261222`、`fix/colab-broker403-audit-20261222` | 待合源支 | 删除失败则保留登记；绝不影响本地已合对象 |
| `.bridge-preserve/` | 迁移恢复包 | 未触碰；只读核对 manifest |

PLAN 欠账：

1. 只合 `beta`，未合 `main`、未部署；生产验收保持 UNKNOWN。
2. `test_snt2_hazard_estimator.py` 首次在高负载下 30min 超时，重跑 437s 通过；建议关注负载下的测试预算，非本批引入。
3. 既有基线失败（`test_colab_auth`、`test_config`、`test_env_report`、`test_login_finish`、`test_login_start`、`test_okx_sweep_lifecycle_20261211`、`test_remote_runner`、`test_run_remote`）待环境对齐。
4. 整树单进程 pytest 受会话迁移影响无法一次跑完；建议后续做可恢复 pytest 插件或固定分块 runner。
5. 在飞 shaping 支（`16c5db9`）未合；等其自身结算后再评估。
6. 源支删除遇 HTTP 403（两支），保留待清理窗口重试；未绕过保护。

`MERGE-COLAB-BATCH-1403-DONE`
