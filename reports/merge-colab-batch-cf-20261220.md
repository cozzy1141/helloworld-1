# Merge batch CG - colab-lab

- Marker: `MERGE-COLAB-CF-DONE` (reusing CF marker from previous batch)
- Repo: `colab-lab`
- 落点：租约宿主；`/work/colab-lab` 是 git 仓，remote 经 `url.insteadof` 指向
  `code.stickland.top` capability broker（未匿名/直连 GitHub）；`df` 可用 108G（>20G）。
  hostname `39f07d766136` 是 12 位 hex，**不单独**作为沙箱证据。
- 隔离目录：`/work/colab-merge-cg-1718`（唯一后缀 `1718`）。hostname `39f07d766136`
  是 12 位 hex，**不单独**作为沙箱证据，正面证据是 `/work` 与 checkout/clone。
- 会话临时：`/tmp/lane-merge-colab-cg-1718/`
- 凭据：capability broker，凭据不入日志/报告。

## 1. 源支核验（合前 beta=`36fc69a`，`ls-remote` 现查）

| 源支 | 类型 | ls-remote 头 | 与 beta 关系 | 独有提交 | 变更文件 |
|---|---|---|---|---|---|
| `fix/merge-colab-batch-cf-20261220` | 报告（lane 1718） | `a8755ec5aaf19f6897bcb56d90f9c06fc559be98` | 非祖先；本路合入 | 1（`a8755ec`） | `reports/merge-colab-batch-cf-20261220.md`（新增 78 行） |

- 祖先关系：cf 是 beta 的直接子支，合前 `merge-base --is-ancestor` rc=0。
- 冒烟节查收：CF 报告含 `MERGE-COLAB-CF-DONE`，冒烟节为受影响 executor units/evidence
  pytest 集 + `executor_telemetry` CLI 真调用 + `harness env-report`，判定 PASS。
- 冲突预判：CF 只新增 `reports/merge-colab-batch-cf-20261220.md`；beta 自 merge-base
  `a8755ec` 起只新增 `reports/merge-colab-batch-cd-20261220.md` → 文件不相交，无冲突。

## 2. 合并

- `git merge --no-ff --no-edit origin/fix/merge-colab-batch-cf-20261220` → `7d75820`（ort，78 file +78，无冲突，未强解）。
- 无冲突，未强解。

## 3. 合后冒烟（beta 头 `7d75820`，真执行）

模块/接口：executor units/evidence 测试集、`harness/executor_telemetry.py`、`harness env-report`。

```
$ python3 -m pytest -q tests/test_executor_units_backtest_20261215.py tests/test_executor_units_line_20261215.py tests/test_executor_evidence_line_warn_20261215.py tests/test_executor_evidence_line_warning_20261218.py tests/test_executor_evidence_persist_20261214.py tests/test_executor_units_phase5_20261212.py
55 passed in 8.86s
rc=0

$ python3 harness/executor_telemetry.py --store-path /tmp/lane-merge-colab-cf-1718/telemetry/telemetry.jsonl emit --backend colab --now 1766000000
{"acp_sessions": null, "backend": "colab", ..., "source": "missing", "synthetic": false, "version": 1}
rc=0