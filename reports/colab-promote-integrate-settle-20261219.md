# COLAB-PROMOTE-INTEGRATE-20261219：结算报告（已结算待合）

- Lane：`fix/colab-promote-integrate-20261219`
- Marker：`COLAB-PROMOTE-INTEGRATE-DONE`
- 仓库：`stickland1101/colab-lab`
- 性质：**纯报告**。本 lane 未合并 main、未推送 main/beta、未部署/重启生产服务、未删除任何分支；只推本 lane 的 `fix/colab-promote-integrate-20261219`。
- 集成分支基点：`origin/beta@70ff3e6`（任务给定的最新 beta；本报告为其上唯一新增提交）。
- 隔离 clone：`/work/colab-int-1219`（唯一后缀 `1219`；未修改共享 `/work/colab-lab` checkout，其 `HEAD=05b1aba`、`status --porcelain` 空）。
- 会话临时目录：`/tmp/colab-int-1219/`（smoke 输出、临时合并检查、admin 临时 config/state/log 均在此）。

## Gate0（继续前正向条件）

| 检查 | 实测 | 判定 |
|---|---|---|
| hostname | `7dc80b524015` | 12 位 hex **未单独据此判沙箱**，仅记录 |
| 沙箱/隔离正向证据 | 隔离目录 `/work/colab-int-1219`（唯一后缀）+ 会话 `/tmp/colab-int-1219`；未共享 checkout | PASS |
| `/work/colab-lab` | `git rev-parse --show-toplevel` → `/work/colab-lab`；HEAD `05b1aba`；工作树干净 | PASS |
| remote | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git` | PASS |
| insteadOf | 4 条：GitHub HTTPS、`git@github.com:`、CNB HTTPS、`git@cnb.cool:` 均 rewrite 到 broker | PASS |
| 磁盘 | `df -h /work` → overlay 108G，可用 `106G`（≥ 20G） | PASS |
| clone 纪律 | 本地 clone 后 origin 设为 broker URL；未匿名直连 GitHub 私仓；未用 `--no-filter`/`--unshallow`/`--find-object` | PASS |

Gate0 正向条件全部满足，继续。

## 头、祖先、领先与冲突（隔离 clone 内实测）

```text
main = 05b1abaeed54b8c28d157e230e481ab8407c1b1c  (PR #9 merge)
beta = 70ff3e6d6e249287ff37b3dcd29a9bbb8c80c170  (batch S merge)
integration base = 70ff3e6  + 本报告提交
```

- `main` 头是 PR #9 merge，`git rev-list --parents -1 origin/main`：
  `05b1aba… d61da98… fb05771…`（父为 known-good `d61da98` 与旧集成支 `fb05771`）。
- **shallow 说明**：隔离 clone 为 shallow，边界正好在 main 头 `05b1aba`（`.git/shallow` 一行），因此
  `git merge-base --is-ancestor origin/main origin/beta` → `rc=1`、`git merge-base` 为空
  是 shallow 边界造成的**假阴性**；按纪律不执行 `--unshallow`，改用父提交方向直接核验：
  - `git merge-base --is-ancestor d61da98 origin/beta` → `rc=0`
  - `git merge-base --is-ancestor fb05771 origin/beta` → `rc=0`
  - 即 main 的**两个父提交都在 beta 历史内**，main 内容为 beta 的子集。
- 领先计数（绕开 shallow 根）：
  - `git rev-list --count origin/main --not origin/beta` = **1**（只有 main 的 merge commit 本身，无独有内容）
  - `git rev-list --count origin/beta --not d61da98 fb05771` = **9**
- 内容差：`git diff --numstat origin/main origin/beta` → 4 文件、**+669 / -0**（全部为 reports/ 下新增）。
- 冲突：临时 worktree 上 `git merge --no-commit --no-ff --allow-unrelated-histories origin/beta`
  → `merge rc=0`、`conflicts: 0`、`4 files changed, 669 insertions(+)`；随后 `merge --abort` 并移除 worktree。
  结论：**无冲突语义**（纯增量报告文件），但 main 头不是 beta 的严格祖先，合并时会生成 merge commit。

## 在位核验（任务引用的对象）

任务编号 `6340/6390/6471` **不是本仓 git 对象**：`6340`/`6390` 为 invalid object name，`6471` 仅巧合命中一个无关 blob；按语义映射核验如下，全部为 beta 祖先（`merge-base --is-ancestor` 均 `rc=0`）：

| 任务语义 | 证据提交 | 结果 |
|---|---|---|
| okx provisioning | `2fc3245`（OKX workspace provisioning 结算报告）、`7a203a2`（batch K 合入 beta） | 在位 |
| kaggle shaping | `7ceed32`（72h shaping re-verify + marker）、`443c88b`（batch N 合入 beta） | 在位 |
| merge-S 结算后头 | `807f7d0`（MERGE-COLAB-BATCH-R-DONE）、`70ff3e6`（batch S 合入 beta，当前 beta 头） | 在位 |

## known-good / manifest / ops env 保留提醒

- known-good 指针：`d61da98` 是 main 的第一父、beta 祖先（`rc=0`）；`deploy-atomic.py` 把它当 baseline 指针。
  本 lane 不改该指针，合并前仍以 `d61da98` 为已知良好基线。
- manifest：`reports/colab-promote-deploy-manifest-20261219.md`（beta 内）已记录 `config.keys` **只记 env 键名、不记值**；
  `colab_harness.tag` 无 VERSION sidecar 时为 `UNKNOWN`，必须由部署 lane 显式提供，不能猜。
- **ops env 三键 + 11 mounts（保留项）**：本 sandbox 无 `OPS_*`/ops env 组、无法 `docker inspect` 生产容器；
  三键键名/值与 11 mounts 完整清单**仍为 UNKNOWN**。本仓只能给出 5 个挂载候选；`docs/CONFIG.md` 前三项
  （`COLAB_LAB_CONFIG`/`COLAB_LAB_STATE`/`COLAB_LAB_LOG_DIR`）**不得**当作“ops env 三键”。填入前一律 UNKNOWN，
  需控制面 compose/run 参数或运维 manifest 逐项提供。

## 冒烟（模块 / 确切命令 / 结果原文）

### pytest（聚焦：okx provisioning、kaggle shaping、env-report）

```text
$ python3 -m pytest -q tests/test_workspace_provision_okx_20261219.py tests/test_kaggle_shaping_conflict_20261218.py tests/test_kaggle_stagger_plan_20261218.py tests/test_env_report.py
2 failed, 19 passed in 63.64s

分文件：
$ python3 -m pytest -q --tb=no tests/test_workspace_provision_okx_20261219.py
3 passed in 4.73s
$ python3 -m pytest -q --tb=no tests/test_kaggle_shaping_conflict_20261218.py
2 passed in 3.87s
$ python3 -m pytest -q --tb=no tests/test_kaggle_stagger_plan_20261218.py
4 passed in 6.47s
```

- 2 个失败均在 `tests/test_env_report.py`：`CollectHostTest::test_keys_present`、
  `CollectHostTest::test_runtime_quirks_keys`。原因：本宿主存在 `/content`，而测试断言
  `content_dir_exists` 为 False（环境假设，非本支引入；本支无代码改动，与基点行为一致）。
- 其余三文件 9 passed；env_report 文件内为 10 passed / 2 failed（19−9）。

### CLI（真调用）

```text
$ python3 -m harness env-report --help
rc=0
usage: env_report.py [-h] [--out OUT] [--quiet] [--skip-net]

$ python3 -m harness env-report --skip-net --quiet --out /tmp/colab-int-1219/env.json
rc=3   # 无 GPU runtime 时的既定返回；已写出 1468 字节 JSON
```

### 服务（真启动 admin HTTPServer 并请求）

```text
$ ADMIN_PASS=<临时口令，已脱敏> python3 -m harness admin --set-password
rc=0   口令已写入凭证库 admin/password

$ python3 -m harness admin --host 127.0.0.1 --port 18765 --lease-state-file "" --log-no-console &
$ curl -s -o session.out -w '%{http_code}' http://127.0.0.1:18765/api/session
http_code=200
{"authenticated": false, "configured": true}
$ kill <pid>    # SIGTERM 正常停止，wait rc=143
```

- 服务使用临时 `COLAB_LAB_CONFIG/STATE/LOG_DIR`（`/tmp/colab-int-1219/admin-*`），未触碰真实 home 状态。
- 启动日志如实记录缺失可选依赖（`mcp_server_colab_exec`、`rclone`），不影响 `/api/session` 响应。

## 新问题

无新增阻塞问题。唯一观察：`test_env_report.py` 两项失败依赖宿主是否存在 `/content`（见冒烟节），
与本支改动无关，未 lane_notify blocked。

## 风险与合并前置

1. **祖先核验受 shallow 限制**：main 头恰为 shallow 边界；本报告用父提交方向证明 main 内容 ⊆ beta。
   若主会话需要严格祖先判定，须在有完整历史的 checkout 上复核（本 lane 禁用 `--unshallow`）。
2. **合并仍会生成 merge commit**：main 头不是 beta 严格祖先（main-only=1 为 merge commit），但内容差为纯新增 4 文件，冲突为 0。
3. **ops env 三键 + 11 mounts 仍 UNKNOWN**：部署前必须由控制面/运维补齐，不能猜。
4. **并发推进**：merge lane 可能继续推进 beta；主会话 PR 合并前必须按 `ls-remote` 再核头。
5. 本支无代码改动，不改变运行行为；实际部署内容以合并时的 beta 头为准。

## 结论

- `main=05b1aba`、`beta=70ff3e6`；beta 领先 main 内容 4 个报告文件（+669/-0），无冲突。
- okx provisioning、kaggle shaping、merge-S 结算均在 beta 在位；known-good 仍为 `d61da98`；
  ops env 三键 + 11 mounts 保留为 UNKNOWN 提醒。
- **COLAB-PROMOTE-INTEGRATE-DONE**：已结算待合（未合并 main）。
