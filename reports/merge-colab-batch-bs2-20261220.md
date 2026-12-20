# MERGE-COLAB-BATCH-BS2-DONE（colab-lab）

- Marker：`MERGE-COLAB-BATCH-BS2-DONE`
- 仓库：colab-lab
- 隔离目录：`/work/colab-merge-bs2-1303`
- 任务：merge 批 BS2（6974 BS spawn cancelled 换形重派）

## 0. Gate0 正面条件

- 宿主：`dce7c6e86cb1`（12 位 hex 仅作记录，不单独作为沙箱证明）。
- workdir：`/work/colab-merge-bs2-1303` 为独立 clone 的 git 仓（非共享 checkout）。
- remote：`origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`。
- insteadOf（`git config --get-regexp 'url\..*\.insteadOf'` 原文）：
  - `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/`
  - `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof git@github.com:`
  - `url.https://code.stickland.top/v1/cred/v1/git/git/cnb/.insteadof https://cnb.cool/`
  - `url.https://code.stickland.top/v1/cred/v1/git/git/cnb/.insteadof git@cnb.cool:`
- 磁盘：overlay 108G，可用 103G（>= 20G）。

结论：Gate0 通过，继续。

## 1. beta 头与待合报告支核对

合前 `git ls-remote origin refs/heads/beta`：

```
63a9d220e17912239237837fcdbafa42262d506f	refs/heads/beta
```

### 1.1 `fix/merge-colab-batch-br-20261220`

- 远端头：`78923e7ca46da515c891dcb0698275d1df0f2286`（与报告一致）。
- 祖先：`merge-base(beta, 源支)=63a9d22`；beta 是源支祖先，源支不是 beta 祖先 → 非 no-op，不进 no-op 清理清单。
- 差异：仅新增 `reports/merge-colab-batch-br-20261220.md`（纯报告）。
- 冒烟节查收：报告含 pytest `22 passed`、`rc=0`，以及 CLI 轮转/show/validate 全 `rc=0` 的确切命令与结果。
- `git merge-tree --write-tree` 预检：`rc=0`，无冲突。

### 1.2 `fix/cleanup-colab30-20261220`

- 远端头：`76c0e609239e7dcdc357735aa677100f181b91ab`（与报告一致）。
- 祖先：非 beta 祖先；相对 beta 落后 83、领先 3，merge-base=`2f16d16886bf9765b53e27245c3e960fae5a104a`。
- 差异：仅新增根目录 `CLEANUP_REPORT.md`（纯报告）。
- 冒烟节查收：报告冒烟节只有 unit 测试并明确注明“无冒烟”，符合纯报告支要求。
- `git merge-tree --write-tree` 预检：`rc=0`，无冲突。

## 2. 合入 beta

```
$ git merge --no-ff origin/fix/merge-colab-batch-br-20261220 -m "Merge branch 'fix/merge-colab-batch-br-20261220' into beta"
Merge made by the 'ort' strategy.
 reports/merge-colab-batch-br-20261220.md | 176 +++++++++++++++++++++++++++++++
 1 file changed, 176 insertions(+)
 create mode 100644 reports/merge-colab-batch-br-20261220.md

$ git merge --no-ff origin/fix/cleanup-colab30-20261220 -m "Merge branch 'fix/cleanup-colab30-20261220' into beta"
Merge made by the 'ort' strategy.
 CLEANUP_REPORT.md | 84 ++++++++++++++++++++++++++++++++++++++++++++++++++++++++
 1 file changed, 84 insertions(+)
 create mode 100644 CLEANUP_REPORT.md
```

- 合后头：`8f2f158538000f432ca1747625e0a9fc13cfb03e`。
- 两条源支均已包含于合后头（`git merge-base --is-ancestor` 均返回 0）。
- 冲突跳过项：无。

## 3. 合后冒烟（推 beta 前，`8f2f158`）

修改模块：无代码改动（两笔均为纯报告）。仍真跑 pytest 与 CLI，不仅 unit/build。

### 3.1 pytest

```
$ TMPDIR=/tmp/lane-merge-colab-batch-bs2-1303 python3 -m pytest -q -p no:cacheprovider tests/test_config.py tests/test_claim.py tests/test_cred.py tests/test_bridge_executor.py
1 failed, 96 passed in 44.10s
PYTEST_RC=1
```

失败项：`tests/test_config.py::NamedAccessorsTest::test_defaults_with_clean_env`，断言 `PosixPath('/tmp/.config/colab-lab') != PosixPath('/root/.config/colab-lab')`。原因是本环境 `HOME=/tmp`，属既有环境问题，非本次合并引入。合前 `63a9d22` 的隔离 worktree 单测同一用例同样 `1 failed`、`rc=1`，已确认基线复现。

排除该环境相关用例后重跑其余三个关键包：

```
$ TMPDIR=/tmp/lane-merge-colab-batch-bs2-1303 python3 -m pytest -q -p no:cacheprovider tests/test_claim.py tests/test_cred.py tests/test_bridge_executor.py
87 passed in 42.51s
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
{"count": 4, "empty": false, "failures": [], "valid": true, ...}
validate_rc=0
$ python3 harness/executor_telemetry.py --store-path "$TMP/none.jsonl" validate
{"count": 0, "empty": true, "failures": [], "records": [], "valid": true, ...}
missing_validate_rc=0
```

见 `.1/.2/.3` 轮转文件，show/validate/缺失文件 validate 均 `rc=0`；非仅 unit/build。

## 4. 推送 beta（仅 1 次）

```
$ git push origin HEAD:refs/heads/beta
To https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git
   63a9d22..8f2f158  HEAD -> beta
PUSH_BETA_RC=0
```

`git ls-remote origin refs/heads/beta` 自核：

```
8f2f158538000f432ca1747625e0a9fc13cfb03e	refs/heads/beta
```

## 5. 源支删除

```
$ git push origin --delete fix/merge-colab-batch-br-20261220
 - [deleted]         fix/merge-colab-batch-br-20261220
DELETE_RC=0

$ git push origin --delete fix/cleanup-colab30-20261220
 - [deleted]         fix/cleanup-colab30-20261220
DELETE_RC=0
```

- 403/无权限清单：空（两条均删除成功）。
- 删后 `git ls-remote` 复核：两条源支均不存在，beta 仍为 `8f2f158`。

## 6. 新问题

无。`test_config` 的单测失败为本环境 `HOME=/tmp` 的既有问题，合前已复现；未发现本次合并引入的新问题。
