# MERGE-COLAB-BQ-DONE（colab-lab）

- Marker：`MERGE-COLAB-BQ-DONE`
- 仓库：`stickland1101/colab-lab`
- 目标：`beta@f99803a458504c1df1ed434c860b7f0592a49916`
- 本报告支：`fix/merge-colab-batch-bq-20261220`
- 隔离 clone：`/work/colab-lab-lane-merge-colab-batch-bq-20261220-4200640a/repo`
- 会话临时目录：`/tmp/lane-merge-colab-batch-bq-20261220`
- 性质：merge 批 BQ。任务指定三支（6943 executor-telemetry-rotation / 6945 merge-BO / 6947 cleanup-colab29 报告支）合入 `beta`；核验时三支均已为 `beta` 祖先且远端源支已删，按 no-op 跳过重复合入。

## 0. Gate0

| 检查 | 证据 | 结果 |
|---|---|---|
| `/work` 正面证实 | `ls -ld /work` → `drwxr-xr-x 21 root root ... /work`；`pwd` → `/work/colab-lab` | PASS |
| 主机 | hostname `4200640a3a51`（12 位 hex，**不能单独证明沙箱**）；以 `/work` 存在作正面证明 | PASS（辅助） |
| 磁盘 | `df -h /work` → overlay 108G，可用 107G（≥ 20G） | PASS |
| remote 走 broker | `insteadOf` 4 条（github HTTPS / `git@github.com:` / cnb HTTPS / `git@cnb.cool:`）；`credential.helper=!cred-git-helper`；`origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git` | PASS |
| 隔离 | broker URL 独立 clone，未在共享 checkout 合入/改动 | PASS |

## 1. 合并前核验

### 1.1 ls-remote 核头

```text
$ git ls-remote origin beta refs/heads/fix/executor-telemetry-rotation-20261220 \
    refs/heads/fix/merge-colab-batch-bo-20261220 refs/heads/fix/cleanup-colab29-20261220 \
    refs/heads/fix/merge-colab-batch-bq-20261220
f99803a458504c1df1ed434c860b7f0592a49916	refs/heads/beta
```

三条源支均无输出（已删除），BQ 报告支此前不存在。

### 1.2 祖先 / 独有 / 内容一致

| 项 | 源 tip | 已入 beta 的 merge commit | 祖先核验 | 独有 |
|---|---|---|---|---|
| 6943 executor-telemetry-rotation | `785addd` | `fdeb7e2 Merge branch 'fix/executor-telemetry-rotation-20261220' into beta` | `git merge-base --is-ancestor 785addd origin/beta` → `rc=0` | 无 |
| 6945 merge-BO | `2b65379` | `1498675 Merge branch 'fix/merge-colab-batch-bo-20261220' into beta` | `rc=0` | 无 |
| 6947 cleanup-colab29 | `a199c93` | `f99803a Merge branch 'fix/cleanup-colab29-20261220' into beta` | `rc=0` | 无 |

内容一致性（merge 结果未丢改动，diff 为空）：

```text
$ git diff --stat 785addd fdeb7e2 -- harness/executor_telemetry.py \
    tests/test_executor_telemetry_rotation_20261220.py reports/executor-telemetry-rotation-20261220.md
(empty) rc=0
$ git diff --stat 2b65379 1498675 -- reports/merge-colab-batch-bo-20261220.md
(empty) rc=0
$ git diff --stat a199c93 f99803a -- reports/branch-cleanup-colab29-20261220.md
(empty) rc=0
```

### 1.3 冒烟节查收

- `reports/executor-telemetry-rotation-20261220.md`：有「## 真实 smoke（生产端 + 消费端模块小样本轮转）」，含命令与 `SMOKE_RC=0`。
- `reports/merge-colab-batch-bo-20261220.md`：有合后 pytest 冒烟节（`124 passed in 36.06s`，rc=0）。
- `reports/branch-cleanup-colab29-20261220.md`：有「## 3. 删除执行、复核与冒烟」，含 dry-run/真调用与 rc。

### 1.4 冲突预判

三支 tip 均为祖先，无可合内容，无冲突面；无需强解。

## 2. 合入与推送

- 合入动作：no-op（三支已祖先），`beta` 未产生新提交，**未重复 push beta**。
- 本批只 push 一次：推送本报告支 `fix/merge-colab-batch-bq-20261220`。
- 未合 `main`，未直推任何目标头。

## 3. 合后冒烟

### 3.1 pytest（模块：harness/executor_telemetry.py 及其生产端/消费端）

```text
$ TMPDIR=/tmp/lane-merge-colab-batch-bq-20261220 python3 -m pytest -q -p no:cacheprovider \
    tests/test_executor_telemetry_rotation_20261220.py \
    tests/test_executor_telemetry_colab_20261218.py \
    tests/test_executor_telemetry_colab_producer_20261218.py
......................                                                   [100%]
22 passed in 22.21s
rc=0
```

全量 `pytest -q` 在 900s 内未完成（超时），如实记录为 UNKNOWN，未用于判定；本次改动模块的定向子集已通过。

### 3.2 CLI 冒烟（模块：`harness/executor_telemetry.py` 轮转 + show/validate 消费端）

```text
$ STORE=$TMPDIR/telemetry-smoke/executor-telemetry.jsonl
$ for i in 1..5: python3 harness/executor_telemetry.py --store-path "$STORE" \
    --max-bytes 400 --max-backups 2 --max-age-s 3600 emit --backend colab --now $((1800000000+i))
emit=0   (x5)
$ ls -1 $TMPDIR/telemetry-smoke
executor-telemetry.jsonl
executor-telemetry.jsonl.1
executor-telemetry.jsonl.2
$ python3 harness/executor_telemetry.py --store-path "$STORE" show --validate
{"count": 3, "empty": false, "failures": [], "valid": true, ...}
show_rc=0
$ python3 harness/executor_telemetry.py --store-path "$STORE" validate
{"count": 3, "empty": false, "failures": [], "valid": true, ...}
validate_rc=0
$ python3 harness/executor_telemetry.py --store-path "$TMPDIR/telemetry-smoke/none.jsonl" validate
{"count": 0, "empty": true, "failures": [], "valid": true, ...}
missing_rc=0
```

轮转文件 `.1/.2` 实际生成，消费端校验 rc=0；非仅 unit/build。

### 3.3 判定

**PASS**：三支均已合并且内容一致，定向 pytest 与 CLI 冒烟均 rc=0；全量 pytest 超时另记为 UNKNOWN。

## 4. 源支删除尝试与结果

`ls-remote` 三条源支均无输出（已被前序 lane 删除）：

| 分支 | 结果 |
|---|---|
| `fix/executor-telemetry-rotation-20261220` | 不存在，无需删除（未遇 403） |
| `fix/merge-colab-batch-bo-20261220` | 不存在，无需删除（未遇 403） |
| `fix/cleanup-colab29-20261220` | 不存在，无需删除（未遇 403） |

## 5. 新问题（new issues）

无。
