# MERGE-COLAB-BATCH-BT2-DONE（colab-lab）

- Marker：`MERGE-COLAB-BATCH-BT2-DONE`
- 仓库：colab-lab
- 隔离目录：`/work/colab-merge-bt2-1318`
- 任务：merge 批 BT2（6989 BT spawn cancelled 换形重派）

## 0. Gate0 正面条件

- 宿主：`30a159652d4f`（12 位 hex 仅作记录，不单独作为沙箱证明）。
- workdir：`/work/colab-merge-bt2-1318` 为独立 clone 的 git 仓（唯一后缀 1318，非共享 checkout）。
- remote：`origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`。
- insteadOf（`git config --get-regexp 'url\..*\.insteadOf'` 原文）：
  - `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/`
  - `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof git@github.com:`
  - `url.https://code.stickland.top/v1/cred/v1/git/git/cnb/.insteadof https://cnb.cool/`
  - `url.https://code.stickland.top/v1/cred/v1/git/git/cnb/.insteadof git@cnb.cool:`
- 磁盘：overlay 108G，可用 107G（>= 20G）。

结论：Gate0 通过，继续。

## 1. beta 头与待合报告支核对

合前 `git ls-remote origin refs/heads/beta`：

```
8f2f158538000f432ca1747625e0a9fc13cfb03e	refs/heads/beta
```

### 1.1 `fix/merge-colab-batch-bs2-20261220`

- 远端头：`ce42f1d5c1bf3d8b810d1c42c571b715185dbaf8`（与报告头 `ce42f1d` 一致）。
- 祖先：`git merge-base --is-ancestor 源支 beta` 返回 1 → 不是 beta 祖先，非 no-op，不进 no-op 清理清单。源支父提交即 `8f2f158`（当前 beta 头），仅领先 1 个报告提交。
- 差异：仅新增 `reports/merge-colab-batch-bs2-20261220.md`（147 insertions，纯报告）。
- 冒烟节查收：报告含 pytest `1 failed, 96 passed`、`rc=1`（`HOME=/tmp` 环境既有失败，合前基线同复现），重跑 `87 passed`、`rc=0`，以及 CLI emit/show/validate 全 `rc=0` 的确切命令与结果；符合要求。
- `git merge-tree --write-tree origin/beta 源支`：`rc=0`，无冲突。

## 2. 合入 beta

```
$ git merge --no-ff origin/fix/merge-colab-batch-bs2-20261220 -m "Merge branch 'fix/merge-colab-batch-bs2-20261220' into beta"
Merge made by the 'ort' strategy.
 reports/merge-colab-batch-bs2-20261220.md | 147 ++++++++++++++++++++++++++++++
 1 file changed, 147 insertions(+)
 create mode 100644 reports/merge-colab-batch-bs2-20261220.md
```

- 合后头：`df51b4b0f1fdbef6c486477b0f9d6ba62e85ce77`。
- 源支已包含于合后头（`git merge-base --is-ancestor` 返回 0）。
- 冲突跳过项：无。

## 3. 合后冒烟（推 beta 前，`df51b4b`）

修改模块：无代码改动（仅纯报告）。仍真跑 pytest 与 CLI，不仅 unit/build。

### 3.1 pytest

```
$ TMPDIR=/tmp/merge-bt2-1318 python3 -m pytest -q -p no:cacheprovider tests/test_config.py tests/test_claim.py tests/test_cred.py tests/test_bridge_executor.py
.....F.................................................................. [ 74%]
.........................                                                [100%]
FAILED tests/test_config.py::NamedAccessorsTest::test_defaults_with_clean_env
1 failed, 96 passed in 20.53s
PYTEST_RC=1
```

失败项：`tests/test_config.py::NamedAccessorsTest::test_defaults_with_clean_env`，断言 `PosixPath('/tmp/.config/colab-lab') != PosixPath('/root/.config/colab-lab')`。原因是本环境 `HOME=/tmp`，属既有环境问题，非本次合并引入（本次仅新增 md 报告，无代码改动；源支报告亦记录合前基线同样失败）。

排除该环境相关用例后重跑其余三个关键包：

```
$ TMPDIR=/tmp/merge-bt2-1318 python3 -m pytest -q -p no:cacheprovider tests/test_claim.py tests/test_cred.py tests/test_bridge_executor.py
87 passed in 19.70s
PYTEST_RERUN_RC=0
```

### 3.2 CLI 冒烟（`harness/executor_telemetry.py` emit/轮转/消费端）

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
{"count": 4, "empty": false, ...}
show_rc=0
$ python3 harness/executor_telemetry.py --store-path "$STORE" show --validate
show_validate_rc=0
$ python3 harness/executor_telemetry.py --store-path "$STORE" validate
{"count": 4, "empty": false, "failures": [], "path": "/tmp/merge-bt2-1318/cli/executor-telemetry.jsonl", "valid": true}
validate_rc=0
$ python3 harness/executor_telemetry.py --store-path "$TMP/none.jsonl" validate
{"count": 0, "empty": true, "failures": [], "path": "/tmp/merge-bt2-1318/cli/none.jsonl", "records": [], "valid": true}
missing_validate_rc=0
```

见 `.1/.2/.3` 轮转文件，show/validate/缺失文件 validate 均 `rc=0`；非仅 unit/build。

## 4. 推送 beta（仅 1 次）

推前复核远端头 `8f2f158`，与本地合入基线一致。

```
$ git push origin HEAD:refs/heads/beta
To https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git
   8f2f158..df51b4b  HEAD -> beta
PUSH_BETA_RC=0
```

`git ls-remote origin refs/heads/beta` 自核：

```
df51b4b0f1fdbef6c486477b0f9d6ba62e85ce77	refs/heads/beta
```

## 5. 源支删除

```
$ git push origin --delete fix/merge-colab-batch-bs2-20261220
To https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git
 - [deleted]         fix/merge-colab-batch-bs2-20261220
DELETE_RC=0
```

- 403/无权限清单：空（删除成功）。
- 删后 `git ls-remote origin refs/heads/fix/merge-colab-batch-bs2-20261220` 输出 0 行，源支已不存在。

## 6. 新问题

无。`test_config` 的单测失败为本环境 `HOME=/tmp` 的既有问题，合前基线已复现；本次合并仅新增报告文件，未引入新问题。
