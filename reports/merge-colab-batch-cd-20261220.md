MERGE-COLAB-CD-DONE

# Merge batch CD - colab-lab

- Marker: `MERGE-COLAB-CD-DONE`
- Repo: `colab-lab`
- 落点：`/work` 存在且可写，`/work/colab-lab` 为有效 git checkout；隔离 clone
  `/work/colab-merge-cd-20261220-2e2f`（唯一后缀 `2e2f`）。hostname `0586ce26a374`
  是 12 位 hex，**不单独**作为沙箱证据，正面证据是 `/work` 与 checkout/clone。
- 会话临时：`/tmp/lane-fix-merge-colab-batch-cd-20261220/`
- `df -h /work`：105G 可用（>= 20G，通过）。
- 远端：`url.*.insteadOf` 的 4 条正向 GitHub/CNB → `code.stickland.top` broker
  重写已注入；隔离 clone 走 broker 完成，未匿名克隆、未直连 GitHub，凭据未入日志/报告。

## 1. 源支核验（合前 beta=`db1c972`，`ls-remote` 现查）

| 源支 | 类型 | ls-remote 头 | 合前与 beta | 独有提交 | merge-tree 预判 |
|---|---|---|---|---|---|
| `fix/colab-integration2-20261215-probe-b55e33c9` | 代码（含 int2/int） | `48ab97f736cd` | 非祖先 | 4 | rc=0，结果 tree 与 beta 相同 |
| `fix/colab-integration2-20261215` | 代码 | `174af7ac688a` | 非祖先 | 3 | rc=0，no-op |
| `fix/colab-integration-20261215` | 代码 | `fe0f1034f42a` | 非祖先 | 2 | rc=0，no-op |
| `fix/merge-colab-batch-cc-20261220` | 报告（lane 7032） | `8073b51565f8` | 非祖先 | 1 | rc=0，仅新增报告 +78 |

- 祖先关系：`int` 是 `int2` 的祖先，`int2` 是 `probe` 的祖先（合前 `merge-base --is-ancestor` rc=0）。
- 冒烟节查收：CC 报告 §3 有显式冒烟节并判定 PASS；probe 线报告含 Go 工具链
  bootstrap/verify 的实跑验收证据。本批净代码变更经 merge-tree 核实为 **0**（probe 合入
  后的 tree `e931641` 与 beta 基线 tree 相同），故不引入新的生产代码路径。
- 冲突预判：上述 4 支均 rc=0，无冲突。

## 2. 合并

- `git merge --no-ff --no-edit origin/fix/colab-integration2-20261215-probe-b55e33c9`
  → `f383aec`（ort；空 merge，tree `e931641` 与合前 beta 相同，0 文件变更）。
- 合后核实：`int2`、`int` 均为 `f383aec` 祖先（rc=0）。
- `git merge --no-ff --no-edit origin/fix/merge-colab-batch-cc-20261220`
  → `be46510`（ort；1 file，+78，无冲突，未强解）。

## 3. 合后冒烟（beta 头 `be46510`，真执行）

无生产代码净变更（仅报告新增 + 空 merge），仍对关键 CLI 接口做真调用：

```
$ python3 harness/executor_telemetry.py --store-path /tmp/lane-fix-merge-colab-batch-cd-20261220/telemetry/telemetry.jsonl emit --backend colab --now 1766000000
{"acp_sessions": null, "backend": "colab", ..., "source": "missing", "synthetic": false, "version": 1}
rc=0

$ python3 harness/executor_telemetry.py --store-path /tmp/lane-fix-merge-colab-batch-cd-20261220/telemetry/telemetry.jsonl show --validate
{"count": 1, "empty": false, "failures": [], "path": "/tmp/lane-fix-merge-colab-batch-cd-20261220/telemetry/telemetry.jsonl", "valid": true}
rc=0

$ python3 -m harness env-report --skip-net --quiet --out /tmp/lane-fix-merge-colab-batch-cd-20261220/env.json
rc=3
# verdict.usable=False（无 GPU 判定）；CLI 正常执行并写出 1468-byte schema JSON，非崩溃
```

- **判定：PASS**（接口真调用成功；`env-report` rc=3 为预期的不可用判定，非异常）。

## 4. 推送

- 推前自核：`git ls-remote origin refs/heads/beta` = `db1c972`，与本地合并基点一致。
- `git push origin beta:beta` → `db1c972..be46510  beta -> beta`，rc=0（本批 beta 只推一次）。
- 推后自核：`ls-remote` beta 头 = `be46510571e2ecd6526e009449fa3b778afdc93f`。

## 5. 源支删除结果

- `fix/merge-colab-batch-cc-20261220`：`git push origin --delete` → `- [deleted]`，rc=0。
- `fix/colab-integration2-20261215-probe-b55e33c9`：`- [deleted]`，rc=0。
- `fix/colab-integration2-20261215`：`- [deleted]`，rc=0（合后已证 beta 祖先）。
- `fix/colab-integration-20261215`：`- [deleted]`，rc=0（合后已证 beta 祖先）。
- **403 清单：无。** 保护支（main/beta/备份/investigate/供 PR）未删。

## 6. 未合候选与原因（≤5 批次外）

| 分支 | 原因 |
|---|---|
| `fix/cred-lane-bridge-version-20261215` | merge-tree 冲突 `harness/colab_templates.py`；报告仅 pytest 单测，无启动/接口冒烟 → 跳过 |
| `fix/executor-units-backtest-20261215` | add/add 冲突 `tests/test_executor_units_backtest_20261215.py`；仅单测 → 跳过 |
| `fix/cleanup-colab5-20261219-fresh` | add/add 冲突 `reports/cleanup-colab5-20261219.md` → 跳过（虽有冒烟节） |
| `fix/cleanup-colab16-20261220` | add/add 冲突 `CLEANUP_REPORT.md`；纯报告无冒烟 → 跳过 |
| `fix/colab-beta-main-audit-20261218`、`fix/cred-beta-push-retest-20261216`、`investigate/*` | 干净但为报告/文档支（investigate 属保护）；本批已满代码优先额度，留待后续批次/owner |

## 7. 新问题

无。

## 8. 结论

- 代码优先处理 3 支（probe 为累积支，一次空 merge 使 int2/int 成为 beta 祖先），并合入 lane 7032
  的 CC 报告支；beta 已推一次至 `be46510`，4 个源支均已删除，无 403。
- 本报告支 `fix/merge-colab-batch-cd-20261220` 已结算并推送。
- `MERGE-COLAB-CD-DONE`
