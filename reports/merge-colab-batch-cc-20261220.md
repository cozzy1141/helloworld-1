# Merge batch CC - colab-lab

- Marker: `MERGE-COLAB-CC-DONE`
- Repo: `colab-lab`
- 落点：租约宿主；`/work/colab-lab` 是 git 仓，remote 经 `url.insteadOf` 指向
  `code.stickland.top` capability broker（未匿名/直连 GitHub）；`df` 可用 107G（>20G）。
  hostname `0586ce26a374` 是 12 位 hex，**不单独**作为沙箱证据。
- 隔离目录：`/work/colab-merge-cc-1603`（唯一后缀 1603）
- 会话临时：`/tmp/colab-merge-cc-1603/`
- 凭据：capability broker，凭据不入日志/报告。

## 1. 源支核验（合前 beta=`2173b33`，`ls-remote` 现查）

| 源支 | 报告 | ls-remote 头 | 与 beta 关系 | 独有提交 | 变更文件 |
|---|---|---|---|---|---|
| `fix/merge-colab-batch-cb-20261220` | 7025 | `8561d78` | 非祖先；本路合入 | 1（`8561d78`） | `reports/merge-colab-batch-cb-20261220.md`（新增 83 行） |

- 冒烟节查收：CB 报告含 `MERGE-COLAB-CB-DONE`，冒烟节为受影响 executor units/evidence
  pytest 集 + `executor_telemetry` CLI 真调用 + `harness env-report`，判定 PASS。
- 冲突预判：CB 只新增 `reports/merge-colab-batch-cb-20261220.md`；beta 自 merge-base
  `7ecb8d9` 起只新增 `reports/merge-colab-batch-ca-20261220.md` → 文件不相交，无冲突。

## 2. 合并

- `git merge --no-ff --no-edit 8561d78` → `db1c972`（ort，1 file +83）
- 无冲突，未强解。

## 3. 合后冒烟（beta 头 `db1c972`，真执行）

模块/接口：executor units/evidence 测试集、`harness/executor_telemetry.py`、`harness env-report`。

```
$ python3 -m pytest -q tests/test_executor_units_backtest_20261215.py tests/test_executor_units_line_20261215.py tests/test_executor_evidence_line_warn_20261215.py tests/test_executor_evidence_line_warning_20261218.py tests/test_executor_evidence_persist_20261214.py tests/test_executor_units_phase5_20261212.py
55 passed in 6.46s
rc=0

$ python3 harness/executor_telemetry.py --store-path /tmp/colab-merge-cc-1603/telemetry/telemetry.jsonl emit --backend colab --now 1766000000
{"acp_sessions": null, "backend": "colab", ..., "source": "missing", "synthetic": false, "version": 1}
rc=0

$ python3 harness/executor_telemetry.py --store-path /tmp/colab-merge-cc-1603/telemetry/telemetry.jsonl show --validate
{"count": 1, "empty": false, "failures": [], "path": "/tmp/colab-merge-cc-1603/telemetry/telemetry.jsonl", "valid": true}
rc=0

$ python3 harness/executor_telemetry.py --store-path /tmp/colab-merge-cc-1603/telemetry/missing.jsonl validate
{"count": 0, "empty": true, "failures": [], "path": "/tmp/colab-merge-cc-1603/telemetry/missing.jsonl", "records": [], "valid": true}
rc=0

$ python3 -m harness env-report --skip-net --quiet --out /tmp/colab-merge-cc-1603/env.json
rc=3
# verdict.usable=False（无 GPU 判定，CLI 正常执行并写 schema JSON，非崩溃）
```

- 本次仅合入报告文件，未改生产代码；仍真跑了受影响测试模块与 CLI 关键路径。
- **判定：PASS**

## 4. 推送

- 推前自核：`git ls-remote origin refs/heads/beta` = `2173b33`，与本地合并基点一致。
- `git push origin beta:beta` → `2173b33..db1c972  beta -> beta`，rc=0（本路仅推一次）。
- 推后自核：`ls-remote` beta 头 = `db1c972f4a64a733fd5c5548fc20539100302dde`。

## 5. 源支删除结果

- `fix/merge-colab-batch-cb-20261220`：`git push origin --delete` → `- [deleted]`，rc=0；
  删后 `ls-remote` 该支 0 heads。
- **403 清单：无。**
- 保护支（main/beta/备份/live/在飞/供 PR）未删。

## 6. 新问题

无。

## 7. 结论

- 源支逐一核验：1 支非祖先、冒烟节齐全、无冲突，干净合入；beta 已推送一次至 `db1c972`。
- 本报告支 `fix/merge-colab-batch-cc-20261220` 已结算、待后续合入。
- `MERGE-COLAB-CC-DONE`
