# Kaggle claim dataset 挂载竞态修复 — 合入报告（merge 车）

- 分支：`merge/kaggle-claim-dataset-mount-20261207`
- 远端（显式）：https://github.com/stickland1101/colab-lab.git
- 候选：`fix/kaggle-claim-dataset-mount-20261207` @ `62bb37d414f4504cfdba1435dad4c50477a3cda9`
  （代码 checkpoint `d57d42b`；62bb37d 相对 d57d42b 仅报告文件差异）
- 前提 main：`b5d9650ef0dadbecfce41d1f1d5d68e0fb03a011`
- 独立复验：`verify/kaggle-claim-dataset-mount-20261207` @ `4c7ce6a`，总判定 **PASS**（V1–V5 全 PASS，
  报告 `reports/kaggle-claim-dataset-step6-20261207.md`）
- 时间：2026-12-07（本机 UTC）
- 角色：本仓唯一 main 写者；只合入不部署（部署由监督判定）。

> 硬约束遵守声明：未本地打包 Docker、未在控制面构建、未部署、未重启控制器、
> 未启动任何 Kaggle kernel、未改候选代码语义（本刀合入无冲突，无取舍）。

## 修复语义（合入后应生效的三项）

1. nonce dataset 首次 RUNNING **不删**：claim 消费后删；未消费则 `nonce_dataset_delete_grace_s=2700` 宽限到期删。
2. dataset ready 判定须 `datasets files` 清单含 `bridge-claim.json`（状态 ready 不等于已挂载）。
3. bootstrap claim dataset 等待上限 1800s、poll 15s（原 600s 不足以覆盖挂载滞后）。

## Gate0：凭据自证 + 远端头一致

```
$ mkdir -p ~/.config/git
$ install -m 600 /work/credstage/.git-credentials ~/.config/git/credentials
$ install -m 600 /work/credstage/.git-credentials ~/.git-credentials
$ git config --global credential.helper store
$ GIT_TERMINAL_PROMPT=0 git ls-remote https://github.com/stickland1101/colab-lab.git \
    refs/heads/main refs/heads/fix/kaggle-claim-dataset-mount-20261207
62bb37d414f4504cfdba1435dad4c50477a3cda9	refs/heads/fix/kaggle-claim-dataset-mount-20261207
b5d9650ef0dadbecfce41d1f1d5d68e0fb03a011	refs/heads/main
rc=0
```

- rc=0；main 头 `b5d9650…` 与前提一致（**无漂移，无需 rebase**）；候选头 `62bb37d…` 与任务一致。
- 凭据只落盘 0600 于 `~/.config/git/credentials`、`~/.git-credentials`，未打印内容、未进任何日志。
- 判定：**PASS**

## S0：骨架

- `git checkout -b merge/kaggle-claim-dataset-mount-20261207 b5d9650…` → HEAD = `b5d9650`。
- 骨架提交 `529f012dd177dd47c19543ea0276c34703c88774`，已推远端。
- 回读：`git ls-remote … refs/heads/merge/kaggle-claim-dataset-mount-20261207` → `529f012…`，rc=0。
- 判定：**PASS**

## M1：合入

```
$ git merge --no-ff 62bb37d414f4504cfdba1435dad4c50477a3cda9 -m "merge: kaggle claim dataset mount race fix …"
6 files changed, 480 insertions(+), 21 deletions(-)
merge rc=0
$ git status --porcelain   # 空
```

- 合入头 `9279b37`；**零冲突**（无报告文件层面取舍，代码零冲突）。
- 改动面：`harness/claim.py`(M)、`harness/kaggle_lease.py`(M)、`kaggle/bootstrap.py`(M)、
  `tests/test_claim.py`(M)、`tests/test_kaggle_lease.py`(M)、`reports/kaggle-claim-dataset-mount-fix-20261207.md`(A)。
- 合入树定向测试（`/work/colab-lab` @ 9279b37）：

```
$ python3 -m pytest -q -p no:cacheprovider tests/test_kaggle_lease.py tests/test_claim.py
103 passed in 18.19s
$ python3 -m pytest -q -p no:cacheprovider tests/test_kaggle_lease.py -k dataset
12 passed, 51 deselected in 0.58s
```

- 与复验基准（103 passed）一致。
- 判定：**PASS**

## M2：双侧对账

隔离 worktree（同机同解释器 Python 3.13.18 / pytest 8.4.2），命令
`python3 -m pytest -q -p no:cacheprovider`：

| 侧 | HEAD | 结果 | 耗时 |
|---|---|---|---|
| 前提 main | `b5d9650` | `25 failed, 1373 passed, 8 skipped` | 380.43s |
| 合入树 | `9279b37` | `25 failed, 1378 passed, 8 skipped` | 1450.20s |

失败集逐项对比（`grep '^FAILED' \| sort` 后 `diff`）：

```
$ diff /tmp/mg-base.failed /tmp/mg-merged.failed && echo SYMMETRIC-DIFF-EMPTY
SYMMETRIC-DIFF-EMPTY
$ wc -l /tmp/mg-base.failed /tmp/mg-merged.failed
25 /tmp/mg-base.failed
25 /tmp/mg-merged.failed
```

- 对称差 = **0**；两侧 25 个失败节点 id 完全一致（test_admin_app 1、test_colab_auth 7、
  test_config 1、test_env_report 2、test_login_finish 3、test_login_start 4、
  test_remote_runner 2、test_run_remote 5）。与复验基准 25F/1373P/8S vs 25F/1378P/8S 一致。
- flaky 证伪（双侧隔离复跑，无 sleep/retry/Skip/放宽断言）：

```
# 合入树：只跑那 25 个节点 id
$ python3 -m pytest -q -p no:cacheprovider <25 ids>
25 failed in 3.23s        # 失败集逐项一致
# 前提 main：同一做法
25 failed / 失败集逐项一致（diff 为空，BASE-RERUN-IDENTICAL）
```

- 失败归因（双侧一致，非本刀引入）：21 个 `ModuleNotFoundError: No module named
  'mcp_server_colab_exec'`（环境缺依赖）+ 4 个环境相关断言（`test_config` HOME 路径
  `/tmp/.config/colab-lab` vs `/root/.config/colab-lab`、`test_env_report` 2 个键、
  `test_admin_app` 可选依赖文案 `missing (not installed)`）。
- 新增通过 5 个（1373→1378），与候选新增测试数一致。
- 判定：**PASS**

## M3：语义抽查 + 密钥扫描

在合入树（`9279b37`）grep：

**(1) 首次 RUNNING 不删 / 消费后删 / 未消费 2700s 宽限**

```
89:DEFAULT_NONCE_DATASET_DELETE_GRACE_S = 2700
1359:            self._maybe_delete_nonce_dataset(rec, now)   # 首次 RUNNING 分支
1366:            self._maybe_delete_nonce_dataset(rec, now)   # active RUNNING tick
1283:        if grace > 0 and started_at > 0 and now - started_at >= grace:
```

`_delete_nonce_dataset(` 的调用点仅 4 处：`_retire`（`:1231`，终态/退休无条件删，保持旧语义）、
`_maybe_delete_nonce_dataset` 内两处（消费后 `:1270`、宽限到期 `:1288`）、定义本身。
RUNNING 路径不再直接删。

**(2) ready 判定须 files 含 bridge-claim.json**

```
85:  DATASET_CLAIM_FILE = "bridge-claim.json"
192: def dataset_file_listed(text, filename) -> bool
974: files_fn = getattr(self.api, "datasets_files", None)
1007: file_visible = dataset_file_listed(files_fn(ref, env), claim_file)
1021/1026: dataset_ready_wait|timeout … file_missing=1
```

**(3) bootstrap 1800s / 15s**

```
107: ("BRIDGE_CLAIM_DATASET_RETRY_TIMEOUT_S", "BRIDGE_CLAIM_DATASET_WAIT_TIMEOUT_S"), 1800.0
110: ("BRIDGE_CLAIM_DATASET_RETRY_POLL_S", "BRIDGE_CLAIM_DATASET_WAIT_POLL_S"), 15.0
```

**无越界改动**：

```
$ git diff --name-status b5d9650 9279b37
M harness/claim.py  M harness/kaggle_lease.py  M kaggle/bootstrap.py
M tests/test_claim.py  M tests/test_kaggle_lease.py
A reports/kaggle-claim-dataset-mount-fix-20261207.md  A reports/kaggle-claim-dataset-merge-20261207.md
$ git diff --stat b5d9650 9279b37 -- '*probe*' '*sched*' '*floor*' '*spec*'
(空)
$ git diff --stat 62bb37d 9279b37 -- harness kaggle tests
(空)   # 合入代码与候选代码逐字节一致
```

**密钥扫描**（`git diff b5d9650 9279b37` 全部新增行 542 行，扫
`password|secret|token|api-key|PRIVATE KEY|eyJ|ghp_|sk-|AKIA`、40+ 位 base64/hex）：

| 命中 | 行 | 说明 |
|---|---|---|
| `62bb37d414f4…` | 候选报告 3 处 | git SHA，误报 |
| `b5d9650ef0da…` | 候选报告 3 处 | git SHA，误报 |
| `d57d42ba0245…` | 候选报告 1 处 | git SHA，误报 |
| `test_dataset_delete_failure_is_recorded_without_secret` | 候选报告 1 处 | 测试函数名（含 secret 单词），误报 |

代码新增行（305 行）中 0 命中（`nonce` 相关 66 行均为变量/日志字段名，无明文值）；
无 relay token、无 Kaggle 凭据、无私钥、无 nonce 明文。判定：**PASS**

## M4：推 main + 部署交接

```
$ git push origin merge/kaggle-claim-dataset-mount-20261207:main
   b5d9650..c3f5f81  merge/kaggle-claim-dataset-mount-20261207 -> main
$ GIT_TERMINAL_PROMPT=0 git ls-remote … refs/heads/main refs/heads/merge/…
c3f5f81655c41aa4ed3d298f779139e436d5b779	refs/heads/main
c3f5f81655c41aa4ed3d298f779139e436d5b779	refs/heads/merge/kaggle-claim-dataset-mount-20261207
rc=0
```

- main 快进 `b5d9650 → c3f5f81`（含合入 commit `9279b37`），`main == 合入头`，回读一致。
- 本报告终版随后提交并推 main；终版推送后二次回读 `refs/heads/main` 与
  `refs/heads/merge/kaggle-claim-dataset-mount-20261207` **完全相等、rc=0**
  （为避免自指循环，报告不内嵌自身提交 sha；终版 main 头以本次回读输出为准）。

### 部署交接（本刀不执行，由监督/部署车判定）

1. GHCR 车：构建并推新镜像（本刀未本地打包、未在控制面构建）。
2. 宿主 sync：宿主拉新镜像；核对新代码 md5（`harness/kaggle_lease.py`、`kaggle/bootstrap.py`、`harness/claim.py`）。
3. 控制器重启后冲烟：
   - 坏 nonce claim → **403**（现有语义保留，定向 103 passed 内含）；
   - 新代码 md5 与镜像内一致；
   - bootstrap 日志出现 `timeout_s=1800`、`poll_s=15`（`BRIDGE_CLAIM_DATASET_RETRY_*` 未覆盖时）。
4. REGISTER 链：接班台 215807 / 215949 首次 RUNNING 时 dataset 不再被立即删除；
   观察日志 `dataset_ready … file=bridge-claim.json`、`nonce_dataset_delete_fallback … grace_s=2700`。

## 总判定

**PASS** — Gate0/S0/M1/M2/M3/M4 全 PASS，无阻断项；main 已含修复，可交部署车。

| 段 | 判定 | 关键证据 |
|---|---|---|
| Gate0 | PASS | ls-remote rc=0；main `b5d9650`、候选 `62bb37d` 与任务一致（无漂移） |
| S0 | PASS | merge 分支从 `b5d9650` 建立，骨架 `529f012` 已推并回读 |
| M1 | PASS | `merge --no-ff 62bb37d` rc=0 零冲突；合入头 `9279b37`；定向 103 passed |
| M2 | PASS | 基线 25F/1373P/8S vs 合入 25F/1378P/8S；失败集 diff 空（对称差 0）；双侧隔离复跑 25 失败逐项一致 |
| M3 | PASS | 三项修复在位（首次 RUNNING 不删/2700s、files ready、bootstrap 1800/15）；无 probe/sched/floor/spec 变更；密钥扫描仅 git SHA 与测试名误报 |
| M4 | PASS | main 快进至 `c3f5f81`，回读 main == 合入头 |

备注（非阻断）：

1. `kaggle/bootstrap.py` `acquire_relay` docstring 仍写“600s”（代码 1800s），陈旧文档，本刀不改候选语义。
2. 25 个基线失败为环境问题（21 个缺 `mcp_server_colab_exec` + 4 个 HOME/env 报告/可选依赖文案），双侧一致。

KAGGLE-CLAIM-DATASET-MERGE-DONE

## 总判定

见文末（M4 后终版）。