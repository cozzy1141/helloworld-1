# MERGE-COLAB-BR-DONE（colab-lab）

- Marker：`MERGE-COLAB-BR-DONE`
- 仓库：`stickland1101/colab-lab`
- 目标：`beta`（合前 `f99803a458504c1df1ed434c860b7f0592a49916` → 合后 `63a9d220e17912239237837fcdbafa42262d506f`）
- 源支：`fix/merge-colab-batch-bq-20261220@fc2f5e99d47bff45aabfa35da244edcd691c9c9d`
- 合并提交：`63a9d22`（`--no-ff`，父：`f99803a`、`fc2f5e9`）
- 隔离 clone：`/work/colab-lab-lane-merge-colab-batch-br-20261220-4200640a/repo`
- 会话临时目录：`/tmp/lane-merge-colab-batch-br-20261220/`
- 性质：merge 批 BR。任务指定合入 `6961 merge-BQ` 报告支 `fix/merge-colab-batch-bq-20261220`；该支非 `beta` 祖先（领先 1 个纯报告提交），故执行真实 `--no-ff` 合入，不是 no-op。

## 0. Gate0

| 检查 | 证据 | 结果 |
|---|---|---|
| `/work` 正面证实 | `ls -ld /work` → `drwxr-xr-x 31 root root 4096 ... /work` | PASS |
| 主机 | `hostname` → `4200640a3a51`（12 位 hex，**不能单独证明沙箱**）；以 `/work` 存在作正面证明 | PASS（辅助） |
| 磁盘 | `df -h /work` → `overlay 108G ... 98G ... 10% /`（可用 98G ≥ 20G） | PASS |
| remote 走 broker | `insteadOf` 4 条（github HTTPS / `git@github.com:` / cnb HTTPS / `git@cnb.cool:`）；`credential.helper=!cred-git-helper`；`origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git` | PASS |
| 隔离 | broker URL 独立 clone，未在共享 checkout 合入/改动 | PASS |

判定：**PASS**（非 BLOCKED）。

## 1. 合并前核验

### 1.1 ls-remote 核头

```text
$ git ls-remote origin refs/heads/beta refs/heads/fix/merge-colab-batch-bq-20261220
f99803a458504c1df1ed434c860b7f0592a49916	refs/heads/beta
fc2f5e99d47bff45aabfa35da244edcd691c9c9d	refs/heads/fix/merge-colab-batch-bq-20261220
```

两支均存在；源支头与任务报告一致。

### 1.2 祖先 / 独有

```text
$ git merge-base beta fc2f5e9
f99803a458504c1df1ed434c860b7f0592a49916
$ git log --oneline beta..fc2f5e9
fc2f5e9 docs(reports): merge-colab-batch-bq-20261220 (MERGE-COLAB-BQ-DONE)
$ git log --oneline fc2f5e9..beta
（空）
$ git merge-base --is-ancestor beta fc2f5e9; echo $?
0
$ git merge-base --is-ancestor fc2f5e9 f99803a; echo $?
1
```

- 独有：源支仅 1 个提交（`fc2f5e9`，报告 docs）；`beta` 无源支之外缺失。
- `beta` 是源支祖先，源支**不是**合前 `beta` 的祖先 → 非 no-op，不进入 no-op 清理清单。

### 1.3 冒烟节查收

`reports/merge-colab-batch-bq-20261220.md`（源支头内）：

- 第 3.1 节 pytest：`22 passed in 22.21s`，`rc=0`。
- 第 3.2 节 CLI：轮转 `.1/.2` 实际生成，`show --validate` / `validate` / 缺失文件 `validate` 全 `rc=0`。
- 第 3.3 节判定：`PASS`。

冒烟节存在且含确切命令与 rc，可合。

### 1.4 冲突预判

```text
$ git merge-tree --write-tree beta fc2f5e9
cd91bbb0835014d2ae41cd26091e7ea26dd8407f
rc=0
```

无冲突（源支仅新增 1 个报告文件）。

## 2. 合入

```text
$ git merge --no-ff fc2f5e99d47bff45aabfa35da244edcd691c9c9d \
    -m "Merge branch 'fix/merge-colab-batch-bq-20261220' into beta"
Merge made by the 'ort' strategy.
 reports/merge-colab-batch-bq-20261220.md | 126 +++++++++++++++++++++++++++++++
 1 file changed, 126 insertions(+)
 create mode 100644 reports/merge-colab-batch-bq-20261220.md
rc=0
```

合并提交 `63a9d22`，父 `f99803a` + `fc2f5e9`；无冲突、无强解。

## 3. 合后冒烟（推 beta 前，`63a9d22`）

修改模块：无代码改动（仅报告 docs）。仍真跑 pytest 与 CLI，不仅 unit/build。

### 3.1 pytest

```text
$ TMPDIR=/tmp/lane-merge-colab-batch-br-20261220 python3 -m pytest -q -p no:cacheprovider \
    tests/test_executor_telemetry_rotation_20261220.py \
    tests/test_executor_telemetry_colab_20261218.py \
    tests/test_executor_telemetry_colab_producer_20261218.py
......................                                                   [100%]
22 passed in 16.24s
PYTEST_RC=0
```

### 3.2 CLI 冒烟（`harness/executor_telemetry.py` 轮转 + show/validate 消费端）

```text
$ STORE=$TMPDIR/telemetry-smoke/executor-telemetry.jsonl
$ for i in 1..5: python3 harness/executor_telemetry.py --store-path "$STORE" \
    --max-bytes 400 --max-backups 2 --max-age-s 3600 emit --backend colab --now $((1800000000+i))
emit_rc=0   (x5)

$ ls -1 $TMPDIR/telemetry-smoke
executor-telemetry.jsonl
executor-telemetry.jsonl.1
executor-telemetry.jsonl.2

$ python3 harness/executor_telemetry.py --store-path "$STORE" show --validate
{"count": 3, "empty": false, "failures": [], "path": ".../executor-telemetry.jsonl", "valid": true}
show_rc=0

$ python3 harness/executor_telemetry.py --store-path "$STORE" validate
{"count": 3, "empty": false, "failures": [], "path": ".../executor-telemetry.jsonl", "valid": true}
validate_rc=0

$ python3 harness/executor_telemetry.py --store-path "$TMPDIR/telemetry-smoke/none.jsonl" validate
{"count": 0, "empty": true, "failures": [], "path": ".../none.jsonl", "records": [], "valid": true}
missing_rc=0
```

### 3.3 判定

**PASS**：pytest `22 passed` rc=0；CLI 轮转与 show/validate rc=0；非仅 unit/build。

## 4. 推送 beta（仅 1 次）

```text
$ git push origin HEAD:refs/heads/beta
   f99803a..63a9d22  HEAD -> beta
PUSH_BETA_RC=0

$ git ls-remote origin refs/heads/beta
63a9d220e17912239237837fcdbafa42262d506f	refs/heads/beta
```

一次推送成功，无重试；未推 `main`。

## 5. 源支删除尝试与结果

```text
$ git push origin --delete fix/merge-colab-batch-bq-20261220
 - [deleted]         fix/merge-colab-batch-bq-20261220
DELETE_RC=0

$ git ls-remote origin refs/heads/fix/merge-colab-batch-bq-20261220
（空）
LSREMOTE_SRC_RC=0
```

未遇 403；源支已删除并复核不存在。

## 6. 新问题（new issues）

无。

## 7. 结算

| 项 | 值 |
|---|---|
| beta 合前 | `f99803a458504c1df1ed434c860b7f0592a49916` |
| beta 合后 | `63a9d220e17912239237837fcdbafa42262d506f` |
| 合并 | PASS（`--no-ff`，无冲突） |
| 合后 pytest | PASS（22 passed，rc=0） |
| 合后 CLI 冒烟 | PASS（emit/show/validate 全 rc=0） |
| beta 推送 | PASS（仅 1 次） |
| 源支删除 | PASS（rc=0） |
| 总判定 | **PASS** |
