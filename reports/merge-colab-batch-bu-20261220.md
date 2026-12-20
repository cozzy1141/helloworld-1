# MERGE-COLAB-BATCH-BU-DONE（colab-lab）

- Marker：`MERGE-COLAB-BATCH-BU-DONE`
- 仓库：colab-lab
- 隔离目录：`/work/colab-merge-bu-2409`（唯一后缀 `bu-2409`）
- 任务：merge 批 BU
  - 6990：`fix/merge-colab-batch-bt2-20261220` 报告支合入 beta。
  - 6980：`cleanup-colab31` 若已结算推支核合；未结算跳过注明。

## 0. Gate0 正面条件

- 宿主：`30a159652d4f`（12 位 hex 仅作记录，不单独作为沙箱证明）。
- `/work` 存在且 workdir `/work/colab-merge-bu-2409` 为 `/work/colab-merge-bt2-1318` 已有 checkout 的隔离 git worktree（非共享 checkout）。
- remote：`origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`。
- insteadOf（`git config --get-regexp 'url\..*\.insteadOf'` 原文）：
  - `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/`
  - `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof git@github.com:`
  - `url.https://code.stickland.top/v1/cred/v1/git/git/cnb/.insteadof https://cnb.cool/`
  - `url.https://code.stickland.top/v1/cred/v1/git/git/cnb/.insteadof git@cnb.cool:`
- 磁盘：overlay 108G，可用 107G（>= 20G）。

结论：Gate0 通过，继续。

## 1. 6980 `cleanup-colab31` 结算状态

- `git branch -a`（全部 checkout）与 `git ls-remote origin 'refs/heads/*cleanup*' 'refs/heads/*31*'`：仅 `fix/cleanup-colab16-20261220`、`fix/cleanup-colab19-20261220`、`fix/cleanup-colab5-20261219-fresh`，**无 `cleanup-colab31` 分支**（本地/远端均无）。
- `reports/`、reflog、packed-refs 检索 `cleanup-colab31`/`6980`：无任何报告或引用（唯一命中为本会话 prompt 自身）。
- 判定：6980 未结算（无分支可推、无报告可核），按规则**跳过并注明**，未做任何合并。

## 2. beta 头与待合报告支核对（6990）

合前 `git ls-remote origin refs/heads/beta`：

```
df51b4b0f1fdbef6c486477b0f9d6ba62e85ce77	refs/heads/beta
```

### 2.1 `fix/merge-colab-batch-bt2-20261220`

- 远端头：`6844c6f8193a0b345e49cb97b592518d2e9a6604`（与报告头 `6844c6f` 一致）。
- 祖先核：`git merge-base --is-ancestor 源支 beta` 返回 1 → 非 no-op；反向 `git merge-base --is-ancestor beta 源支` 返回 0 → 可快进。
- 独有提交：`6844c6f docs(reports): merge-colab-batch-bt2-20261220 (MERGE-COLAB-BATCH-BT2-DONE)`。
- 差异：仅新增 `reports/merge-colab-batch-bt2-20261220.md`（135 insertions，纯报告，无代码改动）。
- 冒烟节查收：源报告含 pytest `1 failed, 96 passed`（HOME 环境既有失败，合前基线同复现）、重跑 `87 passed`，以及 CLI emit/show/validate 全 `rc=0` 的确切命令与结果；符合要求。
- 冲突预判：`git merge-tree --write-tree HEAD 源支` → `rc=0`，无冲突。

## 3. 合入 beta

```
$ git merge --no-ff origin/fix/merge-colab-batch-bt2-20261220 -m "Merge branch 'fix/merge-colab-batch-bt2-20261220' into beta"
Merge made by the 'ort' strategy.
 reports/merge-colab-batch-bt2-20261220.md | 135 ++++++++++++++++++++++++++++++
 1 file changed, 135 insertions(+)
 create mode 100644 reports/merge-colab-batch-bt2-20261220.md
MERGE_RC=0
```

- 合后头：`eb5563a86514e7747e422d23c7d3cf051c8c0fff`。
- 源支已包含于合后头（`git merge-base --is-ancestor` 返回 0）。
- 冲突跳过项：无。

## 4. 合后冒烟（推 beta 前，`eb5563a`）

修改模块：无代码改动（仅纯报告）。仍真跑 pytest 与 CLI，不仅 unit/build。

### 4.1 pytest（关键包）

```
$ TMPDIR=/tmp/merge-bu-2409 python3 -m pytest -q -p no:cacheprovider tests/test_config.py tests/test_claim.py tests/test_cred.py tests/test_bridge_executor.py
.....F.................................................................. [ 74%]
.........................                                                [100%]
FAILED tests/test_config.py::NamedAccessorsTest::test_defaults_with_clean_env
1 failed, 96 passed in 31.58s
PYTEST_RC=1
```

失败项：`tests/test_config.py::NamedAccessorsTest::test_defaults_with_clean_env`，断言 `PosixPath('/tmp/.config/colab-lab') != PosixPath('/root/.config/colab-lab')`。原因：环境 `HOME=/tmp`，测试 `clear=True` 后 `Path.home()` 走 passwd → `/root`，属既有环境问题。

归属证明：`git diff --stat df51b4b..eb5563a` 仅 `reports/merge-colab-batch-bt2-20261220.md | 135 +`（无代码改动），且源报告记录合前基线同样失败，非本次合并引入。

排除该环境相关用例后重跑其余三个关键包：

```
$ TMPDIR=/tmp/merge-bu-2409 python3 -m pytest -q -p no:cacheprovider tests/test_claim.py tests/test_cred.py tests/test_bridge_executor.py
87 passed in 47.08s
PYTEST_RERUN_RC=0
```

### 4.2 CLI 冒烟（`harness/executor_telemetry.py` emit/轮转/消费端）

```
$ python3 harness/executor_telemetry.py --store-path "$STORE" --max-bytes 400 --max-backups 3 \
    emit --backend colab-smoke --health-file "$TMP/health.json"   (x5)
emit_rc=0   (x5)
$ ls -1 "$TMP"
executor-telemetry.jsonl
executor-telemetry.jsonl.1
executor-telemetry.jsonl.2
executor-telemetry.jsonl.3
health.json
$ python3 harness/executor_telemetry.py --store-path "$STORE" show
{"count": 4, "empty": false, "path": "/tmp/merge-bu-2409/cli/executor-telemetry.jsonl", ...}
show_rc=0
$ python3 harness/executor_telemetry.py --store-path "$STORE" show --validate
{"count": 4, "empty": false, "failures": [], "path": "/tmp/merge-bu-2409/cli/executor-telemetry.jsonl", "valid": true}
show_validate_rc=0
$ python3 harness/executor_telemetry.py --store-path "$STORE" validate
{"count": 4, "empty": false, "failures": [], "path": "/tmp/merge-bu-2409/cli/executor-telemetry.jsonl", "valid": true}
validate_rc=0
$ python3 harness/executor_telemetry.py --store-path "$TMP/none.jsonl" validate
{"count": 0, "empty": true, "failures": [], "path": "/tmp/merge-bu-2409/cli/none.jsonl", "records": [], "valid": true}
missing_validate_rc=0
```

见 `.1/.2/.3` 轮转文件；show/validate/缺失文件 validate 均 `rc=0`，非仅 unit/build。

## 5. 推送 beta（仅 1 次）

推前复核远端头 `df51b4b`，与本地合入基线一致。

```
$ git push origin HEAD:refs/heads/beta
To https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git
   df51b4b..eb5563a  HEAD -> beta
PUSH_BETA_RC=0
```

`git ls-remote origin refs/heads/beta` 自核：

```
eb5563a86514e7747e422d23c7d3cf051c8c0fff	refs/heads/beta
```

## 6. 源支删除尝试

```
$ git push origin --delete fix/merge-colab-batch-bt2-20261220
To https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git
 - [deleted]         fix/merge-colab-batch-bt2-20261220
DELETE_RC=0
```

- 403/无权限清单：空（删除成功）。
- 删后 `git ls-remote origin refs/heads/fix/merge-colab-batch-bt2-20261220` 输出 0 行，源支已不存在。

## 7. 新问题

无。`test_config` 的单测失败为本环境 `HOME=/tmp` 的既有问题，源报告已在合前基线记录；本次合并仅新增报告文件，未引入新问题。
