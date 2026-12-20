# merge-colab-batch-bw-20261220

- Marker: `MERGE-COLAB-BATCH-BW-DONE`
- repo: `colab-lab`
- 隔离目录：`/work/colab-merge-bw-1418`（唯一后缀 `1418`，未共用共享 checkout）
- 会话专属 tmp：`/tmp/lane-1418-merge-bw/`
- 任务：merge 批 BW。`ls-remote` 全清单后，合入已结算未合 beta 的支；优先 `fix/merge-colab-batch-bv-20261220` 报告支，其余已结算 cleanup/merge 报告支，代码支优先（本批代码支 3 个，未超 5）。逐支核祖先，冲突跳过不强解。

## 0. Gate0 / 环境正面核

- `hostname` → `93eb765a9e6e`（12 位 hex，**不单独**作为沙箱证据）。
- `/work` 存在（`drwxr-xr-x 11 root root`），且隔离 clone `git clone <broker-url> /work/colab-merge-bw-1418` 成功（rc=0）→ 沙箱正面核通过。
- `df -h /work` → `overlay 108G ... 107G avail 2%`，≥20G。
- `git config --get-regexp insteadOf` 已有 4 条 rewrite（GitHub/CNB，https/ssh）→ 直接走既有 broker 通路，未补 rewrite、未匿名克隆私仓。
- 凭据值未写入任何文件/本报告。

## 1. 远端全清单（开工时 `git ls-remote --heads origin`）

```
22e9060 beta
3b04c78 colab-lab-backup-20261207
e8c3c39 colab-lab-backup-20261207-local
4738c1f fix/cleanup-colab16-20261220
5a6421f fix/cleanup-colab19-20261220
30476b0 fix/cleanup-colab5-20261219-fresh
c458650 fix/colab-beta-main-audit-20261218
fe0f103 fix/colab-integration-20261215
174af7a fix/colab-integration2-20261215
48ab97f fix/colab-integration2-20261215-probe-b55e33c9
98bc142 fix/cred-beta-push-retest-20261216
c80f2ce fix/cred-lane-bridge-version-20261215
5d03e13 fix/executor-install-backtest-20261216
17a592e fix/executor-units-backtest-20261215
83904bc fix/merge-colab-batch-bi-20261220
9763b4f fix/merge-colab-batch-bl-20261220
83c77ea fix/merge-colab-batch-bv-20261220
35aed77 fix/provision-auth403-20261218
5d11eb1 investigate/colab-beta-ready-d29ca34-20261215
dd7169d investigate/colab-beta-ready-dab7ddf-20261215
59c3810 investigate/colab-deploy-backtest-a336453-20261215
a56194f investigate/executor-units-verify-20261215
3442365 main
```

- 保护支（排除）：`main`、`beta`、`colab-lab-backup-20261207`、`colab-lab-backup-20261207-local`；`live` 分支不存在。
- 在飞支（排除）：`fix/cleanup-colab31-20261220`（清单中不存在）。
- 非 cleanup/merge 报告支或旧 integration/investigate 支不纳入本批。

## 2. 候选与祖先核（合前 beta=`22e9060`）

逐支 `git merge-base --is-ancestor origin/<b> origin/beta` 均为 rc=1（未合入），无祖先 no-op：

| 支 | head | 合前祖先核 |
|---|---|---|
| fix/merge-colab-batch-bv-20261220 | 83c77ea | UNMERGED |
| fix/executor-units-backtest-20261215 | 17a592e | UNMERGED |
| fix/executor-install-backtest-20261216 | 5d03e13 | UNMERGED |
| fix/cred-lane-bridge-version-20261215 | c80f2ce | UNMERGED |
| fix/merge-colab-batch-bi-20261220 | 83904bc | UNMERGED |
| fix/merge-colab-batch-bl-20261220 | 9763b4f | UNMERGED |
| fix/cleanup-colab16-20261220 | 4738c1f | UNMERGED |
| fix/cleanup-colab19-20261220 | 5a6421f | UNMERGED |
| fix/cleanup-colab5-20261219-fresh | 30476b0 | UNMERGED |

**清理清单（已祖先 no-op）：无。**

## 3. 合入结果（本地 `merge-bw-work` ← `origin/beta`）

按序 `git merge --no-ff`，冲突即 `git merge --abort` 跳过：

- MERGED `fix/merge-colab-batch-bv-20261220` → `ebc45c1`
- MERGED `fix/executor-install-backtest-20261216` → `02b3283`
- CONFLICT `fix/cred-lane-bridge-version-20261215` → 跳过（`harness/colab_templates.py` content 冲突）
- MERGED `fix/merge-colab-batch-bi-20261220` → `c6fffd6`
- MERGED `fix/merge-colab-batch-bl-20261220` → `ab35b22`
- CONFLICT `fix/cleanup-colab16-20261220` → 跳过（`CLEANUP_REPORT.md` add/add）
- MERGED `fix/cleanup-colab19-20261220` → `2a84da1`
- CONFLICT `fix/cleanup-colab5-20261219-fresh` → 跳过（`reports/cleanup-colab5-20261219.md` add/add）

另：`fix/executor-units-backtest-20261215` 首次合入后冒烟 FAIL，未合入（见 §4/§6），不留入 beta。

合后 diff（`origin/beta..HEAD`）：仅报告/测试/文档，无产品代码改动：

```
CLEANUP-COLAB19-20261220.md                   |  24 ++
reports/executor-install-backtest-20261216.md  | 151 +++
reports/merge-colab-batch-bi-20261220.md       | 134 +++
reports/merge-colab-batch-bl-20261220.md       |  74 +++
reports/merge-colab-batch-bv-20261220.md       | 184 +++
tests/test_executor_units_line_20261215.py     |  44 ++
```

## 4. 合后冒烟（推 beta 前，HEAD=`2a84da1`）

受影响模块：`executor`（executor_loader / executor_telemetry）。

```
$ TMPDIR=/tmp/lane-1418-merge-bw/pytest2 python3 -m pytest -q -p no:cacheprovider \
    tests/test_executor_units_line_20261215.py \
    tests/test_executor_evidence_line_warn_20261215.py \
    tests/test_executor_telemetry_rotation_20261220.py
................                                                         [100%]
16 passed in 6.69s
```

真实接口调用（telemetry CLI，临时 store，非仓库内）：

```
$ python3 harness/executor_telemetry.py --store-path /tmp/lane-1418-merge-bw/telemetry-head.jsonl \
    emit --backend colab --health-file /tmp/lane-1418-merge-bw/health.json
{"acp_sessions": null, "backend": "colab", ..., "version": 1}
EMIT_RC=0
$ python3 harness/executor_telemetry.py --store-path ... show --validate
{"count": 1, "empty": false, "failures": [], "path": ".../telemetry-head.jsonl", "valid": true}
SHOW_RC=0
$ python3 harness/executor_telemetry.py --store-path ... validate
{"count": 1, "empty": false, "failures": [], "path": ".../telemetry-head.jsonl", "valid": true}
VALIDATE_RC=0
```

**冒烟判定：PASS**（pytest 16 passed；CLI emit/show/validate 全 rc=0）。

被排除支的冒烟 FAIL 证据（`fix/executor-units-backtest-20261215`）：

```
$ python3 -m pytest -q tests/test_executor_units_backtest_20261215.py tests/test_executor_units_line_20261215.py
FAILED tests/test_executor_units_backtest_20261215.py::test_persist_evidence_line_direct_success_and_failure
E       assert (True, '') is True
1 failed, 9 passed in 0.56s
```

## 5. 推送 beta（仅 1 次）

```
$ git ls-remote origin refs/heads/beta   # 推前复核
22e9060990e00757d7578881ed1645060469809d refs/heads/beta
$ git push origin HEAD:refs/heads/beta
   22e9060..2a84da1  HEAD -> beta
PUSH_BETA_RC=0
$ git ls-remote origin refs/heads/beta   # 推后自核
2a84da13562bbc2a2cc8e309df7a8632d0112936 refs/heads/beta
```

未直推 `main`。

## 6. 源支删除尝试

已合入支逐个 `git push origin --delete <b>`，全部 rc=0：

- `fix/merge-colab-batch-bv-20261220` → deleted
- `fix/executor-install-backtest-20261216` → deleted
- `fix/merge-colab-batch-bi-20261220` → deleted
- `fix/merge-colab-batch-bl-20261220` → deleted
- `fix/cleanup-colab19-20261220` → deleted

**403/无权限清单：空。**

未删除（未合入，保留）：`fix/executor-units-backtest-20261215`、`fix/cred-lane-bridge-version-20261215`、`fix/cleanup-colab16-20261220`、`fix/cleanup-colab5-20261219-fresh`。

## 7. 新问题

1. **`fix/executor-units-backtest-20261215` 与现 beta 测试 API 漂移（不阻塞本批）**
   - 现象：合入后 `test_persist_evidence_line_direct_success_and_failure` 断言 `_persist_evidence_line(...) is True`，实得 `(True, '')`。
   - 证据：`assert (True, '') is True`，1 failed / 9 passed。
   - 原因：beta `f12fb4b` 已将 `_persist_evidence_line` 返回值改为 `tuple[bool, str]`（并加 stdout 告警），该支基于旧 beta。
   - 影响：本批不合入，源支保留待 rebase；已 lane_notify milestone（`MERGE-COLAB-BATCH-BW-SKIP-EXECUTOR-UNITS`）。

2. 三个冲突支（cred-lane-bridge-version / cleanup16 / cleanup5）未强解，保留源支待后续 rebase。
3. 其余：无。

## 8. 本报告支

- `fix/merge-colab-batch-bw-20261220` 基于已推送 beta `2a84da1`，本文件为唯一新增。
- marker 提交：`docs(reports): merge-colab-batch-bw-20261220 (MERGE-COLAB-BATCH-BW-DONE)`。
