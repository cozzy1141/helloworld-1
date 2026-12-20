# MERGE-COLAB-BATCH-BV-DONE（colab-lab）

- Marker：`MERGE-COLAB-BATCH-BV-DONE`
- Lane 支：`fix/merge-colab-batch-bv-20261220`
- 仓库：colab-lab
- 隔离目录：`/work/colab-merge-bv-1403`（唯一后缀 `bv-1403`）
- 会话专属 tmp：`/tmp/colab-merge-bv-1403-fcd7173a`
- 任务：merge 批 BV
  - 6991：`fix/merge-colab-batch-bu-20261220`（`22e9060`，`MERGE-COLAB-BATCH-BU-DONE`）报告支核祖先/冒烟后干净合入 beta，只 push beta 一次。
  - 已祖先则 no-op；冲突支跳过并报告。本轮实测源支非祖先、可快进。

## 0. Gate0 正面条件

- 宿主：会话迁移前 `30a159652d4f`，迁移后 `ee8bfec42f3f`（12 位 hex 仅作记录，不单独作为沙箱证明）。
- `/work` 存在；`/work/colab-lab` 是 git 仓（`ls -la /work/colab-lab/.git` 通过）。
- remote：`origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`（fetch/push 同）。
- insteadOf（`git config --get-regexp insteadOf` 原文）：
  - `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/`
  - `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof git@github.com:`
  - `url.https://code.stickland.top/v1/cred/v1/git/git/cnb/.insteadof https://cnb.cool/`
  - `url.https://code.stickland.top/v1/cred/v1/git/git/cnb/.insteadof git@cnb.cool:`
- 磁盘：overlay 108G，可用 106G（>= 20G）。
- 未匿名直连 github.com；凭据由 capability broker 提供，未写入日志/报告。

结论：Gate0 通过，继续。

## 1. 会话迁移与恢复（非代码问题）

- 上一 turn 网关错误（旧租约传输中断）。控制面快照时间 `2026-12-20T06:13:39Z`，未强 apply（目标无 `.git`）。
- recovery bundle `/work/colab-merge-bv-1403/.bridge-preserve/fcd7173a` 中 `work.patch`、`untracked.txt` 均为 0 字节，无内容丢失；bundle 已移至 `/tmp/bridge-preserve-bv-1403-fcd7173a/`。
- 迁移前 beta 未推送（只有本地 clone + 快进），迁移后远端头与迁移前一致：beta `eb5563a`、源支 `22e9060`。
- 处理：按原配方重新隔离 clone（`git clone --no-hardlinks /work/colab-lab /work/colab-merge-bv-1403`），`origin` 指向 broker，重新 fetch 后快进。未共享 checkout。

## 2. 合并前核验

### 2.1 远端头（ls-remote）

```
$ git ls-remote origin refs/heads/beta refs/heads/fix/merge-colab-batch-bu-20261220 refs/heads/fix/merge-colab-batch-bv-20261220
eb5563a86514e7747e422d23c7d3cf051c8c0fff	refs/heads/beta
22e9060990e00757d7578881ed1645060469809d	refs/heads/fix/merge-colab-batch-bu-20261220
```

（`fix/merge-colab-batch-bv-20261220` 推送前远端无 ref。）

### 2.2 源支报告与祖先核

- 源支仅 1 个提交：`22e9060 docs(reports): merge-colab-batch-bu-20261220 (MERGE-COLAB-BATCH-BU-DONE)`，仅新增 `reports/merge-colab-batch-bu-20261220.md`（148 行）。
- 报告 Marker `MERGE-COLAB-BATCH-BU-DONE` 一致；§4 冒烟节存在，记录 pytest（1 个既有 HOME 环境失败 + 96 passed，复跑 87 passed）与 CLI emit/show/validate 全 `rc=0`。
- 祖先核：

```
$ git merge-base --is-ancestor origin/fix/merge-colab-batch-bu-20261220 origin/beta
rc=1        # 非祖先，不是 no-op
$ git merge-base --is-ancestor origin/beta origin/fix/merge-colab-batch-bu-20261220
rc=0        # beta 是源支祖先，可快进
$ git rev-list --count origin/beta..origin/fix/merge-colab-batch-bu-20261220
1
$ git rev-list --count origin/fix/merge-colab-batch-bu-20261220..origin/beta
0
```

### 2.3 冲突预判

- 源支是 beta 的直接后继（1 个报告提交），快进合并无冲突可能。
- 冲突跳过项：无。

## 3. 合入 beta

```
$ git checkout -B beta origin/beta
$ git merge --ff-only origin/fix/merge-colab-batch-bu-20261220
Updating eb5563a..22e9060
Fast-forward
 reports/merge-colab-batch-bu-20261220.md | 148 ++++++++++++++++++++++++++++++++
 1 file changed, 148 insertions(+)
 create mode 100644 reports/merge-colab-batch-bu-20261220.md
MERGE_RC=0
```

- 合后头：`22e9060990e00757d7578881ed1645060469809d`。
- `git diff --stat origin/beta..HEAD`：仅 `reports/merge-colab-batch-bu-20261220.md | 148 +`，无代码改动。

## 4. 合后冒烟（推 beta 前，`22e9060`）

修改模块：无代码改动（仅纯报告）。仍真跑 pytest 与 CLI，不仅 unit/build。

### 4.1 pytest（关键包）

```
$ TMPDIR=/tmp/colab-merge-bv-1403-fcd7173a/pytest python3 -m pytest -q -p no:cacheprovider \
    tests/test_config.py tests/test_claim.py tests/test_cred.py tests/test_bridge_executor.py
.....F.................................................................. [ 74%]
.........................                                                [100%]
FAILED tests/test_config.py::NamedAccessorsTest::test_defaults_with_clean_env
1 failed, 96 passed in 45.70s
PYTEST_RC=1
```

失败原文（脱敏）：

```
AssertionError: PosixPath('/tmp/.config/colab-lab') != PosixPath('/root/.config/colab-lab')
tests/test_config.py:78: AssertionError
```

归属：环境 `HOME=/tmp` 下 `clear=True` 后 `Path.home()` 走 passwd → `/root`，属既有环境问题；本次合并仅新增报告，无代码改动，且源报告已记录合前基线同样失败。排除该环境用例后复跑：

```
$ TMPDIR=/tmp/colab-merge-bv-1403-fcd7173a/pytest python3 -m pytest -q -p no:cacheprovider \
    tests/test_claim.py tests/test_cred.py tests/test_bridge_executor.py
87 passed in 57.60s
PYTEST_RERUN_RC=0
```

### 4.2 CLI 冒烟（`harness/executor_telemetry.py` emit/轮转/消费端）

```
$ python3 harness/executor_telemetry.py --store-path "$STORE" --max-bytes 400 --max-backups 3 \
    emit --backend colab-smoke --health-file "$T/health.json"   (x5)
emit_rc=0   (x5)
$ ls -1 "$T"
executor-telemetry.jsonl
executor-telemetry.jsonl.1
executor-telemetry.jsonl.2
executor-telemetry.jsonl.3
$ python3 harness/executor_telemetry.py --store-path "$STORE" show
{"count": 4, "empty": false, "path": "/tmp/colab-merge-bv-1403-fcd7173a/cli/executor-telemetry.jsonl", ...}
show_rc=0
$ python3 harness/executor_telemetry.py --store-path "$STORE" show --validate
{"count": 4, "empty": false, "failures": [], "path": "/tmp/colab-merge-bv-1403-fcd7173a/cli/executor-telemetry.jsonl", "valid": true}
show_validate_rc=0
$ python3 harness/executor_telemetry.py --store-path "$STORE" validate
{"count": 4, "empty": false, "failures": [], "path": "/tmp/colab-merge-bv-1403-fcd7173a/cli/executor-telemetry.jsonl", "valid": true}
validate_rc=0
$ python3 harness/executor_telemetry.py --store-path "$T/none.jsonl" validate
{"count": 0, "empty": true, "failures": [], "path": "/tmp/colab-merge-bv-1403-fcd7173a/cli/none.jsonl", "records": [], "valid": true}
missing_validate_rc=0
```

见 `.1/.2/.3` 轮转文件；show/validate/缺失文件 validate 均 `rc=0`，非仅 unit/build。

### 4.3 冒烟判定

**冒烟判定：PASS**

- CLI 关键路径真跑，全部 `rc=0`。
- pytest 96 passed；唯一失败为既有 `HOME` 环境问题，非本次纯报告合并引入，复跑其余关键包 87 passed。
- 无 FAIL/UNKNOWN 项。

## 5. 推送 beta（仅 1 次）

```
$ git ls-remote origin refs/heads/beta      # 推前复核
eb5563a86514e7747e422d23c7d3cf051c8c0fff	refs/heads/beta
$ git push origin HEAD:refs/heads/beta
To https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git
   eb5563a..22e9060  HEAD -> beta
PUSH_BETA_RC=0
$ git ls-remote origin refs/heads/beta      # 推后自核
22e9060990e00757d7578881ed1645060469809d	refs/heads/beta
```

## 6. 源支删除尝试

```
$ git push origin --delete fix/merge-colab-batch-bu-20261220
To https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git
 - [deleted]         fix/merge-colab-batch-bu-20261220
DELETE_RC=0
```

- 403/无权限清单：空（删除成功）。
- 删后 `git ls-remote origin refs/heads/fix/merge-colab-batch-bu-20261220` 输出 0 行，源支已不存在。

## 7. 本报告支

- `fix/merge-colab-batch-bv-20261220` 基于已推送 beta `22e9060`，本文件为唯一新增。
- marker 提交：`docs(reports): merge-colab-batch-bv-20261220 (MERGE-COLAB-BATCH-BV-DONE)`。
- 推送后 `git ls-remote` 自核头与本地 HEAD 一致（见会话结算/收件箱）。

## 8. 新问题

无。`test_config` 的单测失败为本环境 `HOME=/tmp` 的既有问题，源报告已在合前基线记录；本次合并仅新增报告文件，未引入新问题。
