# Merge batch CB - colab-lab

- Marker: `MERGE-COLAB-CB-DONE`
- Repo: `colab-lab`
- 落点：租约宿主；`/work/colab-lab` 是 git 仓，remote 经 `url.insteadOf` 指向
  `code.stickland.top` capability broker（未匿名/直连 GitHub）；`df` 可用 104G（>20G）。
  hostname `f712afba7f15` 是 12 位 hex，**不单独**作为沙箱证据。
- 隔离目录：`/work/colab-merge-cb-1548`（唯一后缀 1548）
- 会话临时：`/tmp/colab-merge-cb-1548/`
- 凭据：capability broker，凭据不入日志/报告。

## 1. 源支核验（合前 beta=`7ecb8d9`，`ls-remote` 现查）

| 源支 | 报告 | ls-remote 头 | 与 beta 关系 | 独有提交 | 变更文件 |
|---|---|---|---|---|---|
| `fix/merge-colab-batch-ca-20261220` | 7021 | `cd6717f` | 非祖先；本路合入 | 1（`cd6717f`） | `reports/merge-colab-batch-ca-20261220.md`（新增 55 行） |
| `fix/cleanup-colab32-20261220` | 7014 | `98666a1` | 祖先（已由 `7ecb8d9` 合入） | 0 | no-op |
| `fix/executor-units-backtest-fix-20261220` | 7004 | `556537c` | 祖先（已由 `86130d3` 合入） | 0 | no-op |

- 冒烟节查收：CA 报告含 `MERGE-COLAB-CA-DONE`（pytest 受影响模块 + CLI 真执行）；
  cleanup32 报告含 `CLEANUP-COLAB32-DONE`，注明纯报告、无模块可冒烟（N/A）；
  executor-units 报告含定向 pytest + `executor_telemetry` CLI 真调用。
- 冲突预判：CA 只新增一个报告文件，与 beta 无交集 → 无冲突。

## 2. 合并

- `git merge --no-ff --no-edit origin/fix/merge-colab-batch-ca-20261220` → `2173b33`（ort，1 file +55）
- `fix/cleanup-colab32-20261220`、`fix/executor-units-backtest-fix-20261220` 已是祖先 → 跳过，不重复合并。
- 无冲突，未强解。

## 3. 合后冒烟（beta 头 `2173b33`，真执行）

模块/接口：executor units/evidence 测试集、`harness/executor_telemetry.py`、`harness env-report`。

```
$ python3 -m pytest -q tests/test_executor_units_backtest_20261215.py tests/test_executor_units_line_20261215.py tests/test_executor_evidence_line_warn_20261215.py tests/test_executor_evidence_line_warning_20261218.py tests/test_executor_evidence_persist_20261214.py tests/test_executor_units_phase5_20261212.py
55 passed in 20.87s
rc=0

$ python3 harness/executor_telemetry.py --store-path /tmp/colab-merge-cb-1548/telemetry/telemetry.jsonl emit --backend colab --now 1766000000
{"acp_sessions": null, "backend": "colab", ..., "source": "missing", "synthetic": false, "version": 1}
rc=0

$ python3 harness/executor_telemetry.py --store-path /tmp/colab-merge-cb-1548/telemetry/telemetry.jsonl show --validate
{"count": 1, "empty": false, "failures": [], "path": "/tmp/colab-merge-cb-1548/telemetry/telemetry.jsonl", "valid": true}
rc=0

$ python3 harness/executor_telemetry.py --store-path /tmp/colab-merge-cb-1548/telemetry/missing.jsonl validate
{"count": 0, "empty": true, "failures": [], "path": "/tmp/colab-merge-cb-1548/telemetry/missing.jsonl", "records": [], "valid": true}
rc=0

$ python3 -m harness env-report --skip-net --quiet --out /tmp/colab-merge-cb-1548/env.json
rc=3
# verdict.usable=False（无 GPU 判定，CLI 正常执行并写 schema JSON，非崩溃）
```

- 本次仅合入报告文件，未改生产代码；仍真跑了受影响测试模块与 CLI 关键路径。
- **判定：PASS**

## 4. 推送

- 推前自核：`git ls-remote origin refs/heads/beta` = `7ecb8d9`，与本地合并基点一致。
- `git push origin beta:beta` → `7ecb8d9..2173b33  beta -> beta`，rc=0（本路仅推一次）。
- 推后自核：`ls-remote` beta 头 = `2173b333d51bbe1a1efccf04584194e4375f981c`。

## 5. 源支删除结果

- `fix/merge-colab-batch-ca-20261220`：首次删除 HTTP 502（rc=1，非 403），隔 3s 重试 →
  `- [deleted]`，rc=0。
- `fix/cleanup-colab32-20261220`：已不存在（0 heads），前序 lane 已清理，未再操作。
- `fix/executor-units-backtest-fix-20261220`：已不存在（0 heads），前序 lane 已清理，未再操作。
- **403 清单：无**（仅记录一次瞬时 502，重试成功）。
- 保护支（main/beta/备份/live/在飞/供 PR）未删。

## 6. 新问题

无。

## 7. 结论

- 三支逐一核验：2 支已祖先 no-op，1 支干净合入；beta 已推送一次至 `2173b33`。
- 本报告支 `fix/merge-colab-batch-cb-20261220` 已结算、待后续合入。
- `MERGE-COLAB-CB-DONE`
