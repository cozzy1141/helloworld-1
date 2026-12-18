# one-agent 远端未合并分支盘点（2026-12-19）

- 任务：`fix/branch-audit-one-agent-20261219` / marker `BRANCH-AUDIT-ONEAGENT-DONE`
- 仓库：`one-agent`（workdir `/work/one-agent`，隔离 clone 于 `/tmp/lane-branch-audit-one-agent-20261219/repo`）
- 范围：全量远端 heads 盘点分类；**不合并、不删支、不部署、不改代码**
- 目标头：`main@666b198`、`beta@e158376`（`main` 是 `beta` 祖先，`beta` 领先 `main` 75 个提交）
- 远端 heads 总数：**37**

## Gate0 与隔离

- hostname：`4aa7a25eaa56`（12 位 hex，本身不能证明沙箱）；正面核验 `/work/one-agent` checkout 存在。
- insteadOf rewrite 已注入：键名 `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof`（另见 `.../cnb/.insteadof`）；仅记录键名与目标 host，未打印凭据值。
- 磁盘：`overlay 108G 2.7G 106G 3% /`，可用 106G ≥ 20G。
- clone 经现有 rewrite 从 `/work/one-agent` 的 origin URL 拉取；`/work` checkout 仅只读，所有写操作在隔离目录。`ls-remote` 首次遇 broker 522，重试 3 次内成功（非仓库问题）。

## 分类计数

| 分类 | 支数 |
|---|---|
| 保护 | 2 |
| 已合未删 | 17 |
| 未合有价值 | 1 |
| 未合冲突疑似 | 1 |
| 被取代废弃疑似 | 9 |
| 仅文档报告 | 7 |
| **合计** | **37** |

## 逐支表

“独有 vs main/β” = `git rev-list --count main..支` / `git rev-list --count beta..支`（能核时）。

| 支名@头7位 | 分类 | 独有 vs main/β | 依据 |
|---|---|---|---|
| beta@e158376 | 保护 | 75/0 | 集成目标；main 是其祖先，beta 领先 main 75 个提交 |
| main@666b198 | 保护 | 0/0 | 默认分支/发布基线，不动 |
| fix/canary-0fbf895-one-agent-20261218@666b198 | 已合未删 | 0/0 | 与 main 同点（0 独有）；疑似 canary lane 残留，删除前确认无在飞引用 |
| fix/canary-818c0e7-one-agent-20261218@666b198 | 已合未删 | 0/0 | 与 main 同点（0 独有）；疑似 canary lane 残留，删除前确认无在飞引用 |
| fix/canary-ade3cff-one-agent-20261218@666b198 | 已合未删 | 0/0 | 与 main 同点（0 独有）；疑似 canary lane 残留，删除前确认无在飞引用 |
| fix/canary-d61da98-one-agent-20261218@666b198 | 已合未删 | 0/0 | 与 main 同点（0 独有）；疑似 canary lane 残留，删除前确认无在飞引用 |
| fix/canary-f4a77cb-one-agent-20261218@666b198 | 已合未删 | 0/0 | 与 main 同点（0 独有）；疑似 canary lane 残留，删除前确认无在飞引用 |
| fix/ds-ctx-accounting-one-agent-20261218@c0e6c73 | 已合未删 | 1/0 | beta 祖先（相对 beta 独有 0），已并入 beta 未删 |
| fix/ds-ctx-accounting-v2-20261218@e1cb99a | 已合未删 | 68/0 | beta 祖先（相对 beta 独有 0），已并入 beta 未删 |
| fix/one-agent-assets-wave3-cleanup-20261218@f340a7f | 已合未删 | 2/0 | beta 祖先（相对 beta 独有 0），已并入 beta 未删 |
| fix/one-agent-beta-preflight-20261218@89f1615 | 已合未删 | 56/0 | beta 祖先（相对 beta 独有 0），已并入 beta 未删 |
| fix/one-agent-beta-preflight-recheck-20261218@bb2aadd | 已合未删 | 74/0 | beta 祖先（相对 beta 独有 0），已并入 beta 未删 |
| fix/one-agent-beta-promote-audit-20261218@84427c5 | 已合未删 | 40/0 | beta 祖先（相对 beta 独有 0），已并入 beta 未删 |
| fix/one-agent-bundle-fresh-20261218@31cdcf0 | 已合未删 | 66/0 | beta 祖先（相对 beta 独有 0），已并入 beta 未删 |
| fix/one-agent-delete-confirm-20261218@fa06f09 | 已合未删 | 40/0 | beta 祖先（相对 beta 独有 0），已并入 beta 未删 |
| fix/one-agent-eval-nowrite-20261218@9c2badd | 已合未删 | 54/0 | beta 祖先（相对 beta 独有 0），已并入 beta 未删 |
| fix/one-agent-release-entry-20261218@fbb914a | 已合未删 | 47/0 | beta 祖先（相对 beta 独有 0），已并入 beta 未删 |
| fix/one-agent-stale-bundle-cleanup-20261218@8c4d33a | 已合未删 | 50/0 | beta 祖先（相对 beta 独有 0），已并入 beta 未删 |
| fix/one-agent-wave3-assets-cleanup-20261218@645ab4a | 已合未删 | 62/0 | beta 祖先（相对 beta 独有 0），已并入 beta 未删 |
| fix/cred-beta-push-retest-20261216@950ff86 | 未合有价值 | 41/3 | 未合但 merge-tree 对 beta 干净；仅 2 个 cred 复测 md，价值低、合并成本低 |
| fix/one-agent-integration3-20261215@f08231f | 未合冲突疑似 | 47/9 | 最新 integration 演练，9 个独有提交但对 beta 冲突 4 文件（eval/runner.mjs 等），需人工解 |
| fix/one-agent-bundle-backfill-20261215@798d616 | 被取代废弃疑似 | 40/2 | 旧 bundle 回填；bundle-fresh-20261218 已在 beta，且对 beta 冲突 2 文件 |
| fix/one-agent-bundle-stale-audit-20261218@2bc22a5 | 被取代废弃疑似 | 2/2 | 删 16 个旧 wave3 bundle；同族 stale-bundle-cleanup-20261218 已在 beta，对 beta 冲突 9 文件 |
| fix/one-agent-eval-nowrite-20261215@26d1039 | 被取代废弃疑似 | 46/8 | eval no-write 旧支；eval-nowrite-20261218 已在 beta，对 beta 冲突 4 文件 |
| fix/one-agent-integration-20261215@08b57ac | 被取代废弃疑似 | 42/4 | 旧 integration 演练；integration2/3 更新，对 beta 冲突 2 文件 |
| fix/one-agent-integration2-20261215@06e08ae | 被取代废弃疑似 | 45/7 | 被 integration3 取代；对 beta 冲突 3 文件 |
| fix/one-agent-narrow-20261215@cda0c4e | 被取代废弃疑似 | 39/1 | 窄屏报告+构建脚本；内容已被 integration 链包含，对 beta 冲突 1 文件 |
| fix/one-agent-pi-ai-browser-20261215@892878b | 被取代废弃疑似 | 39/1 | piai 浏览器验证；已被 integration2 包含，对 beta 干净但无新增价值 |
| fix/one-agent-stale-bundle-cleanup-20261215@c56592c | 被取代废弃疑似 | 43/5 | 旧清理支；20261218 版已在 beta，对 beta 冲突 3 文件 |
| fix/one-agent-wave3-entry-20261215@f568472 | 被取代废弃疑似 | 39/1 | wave3 entry 选择；wave3-assets-cleanup-20261218 已在 beta，对 beta 冲突 2 文件 |
| fix/merge-oa-batch-20261218@31f6446 | 仅文档报告 | 59/1 | 仅新增 1 个 no-op merge 报告；merge-tree 对 beta 干净 |
| fix/merge-oa-delete-confirm-20261218@e7f4e6a | 仅文档报告 | 76/1 | 仅新增 1 个 no-op 报告（delete-confirm 已在 beta）；对 beta 干净 |
| fix/merge-oa-preflight-report-20261218@f910885 | 仅文档报告 | 76/1 | 仅新增 preflight 报告；对 beta 干净 |
| fix/one-agent-beta-preflight2-20261218@97e6cac | 仅文档报告 | 76/1 | 仅新增 preflight2 GO 报告；对 beta 干净 |
| investigate/one-agent-beta-ready-20261215@2c4f938 | 仅文档报告 | 34/1 | 仅 1 个 beta-ready 报告；同族已有 1206 更新版 |
| investigate/one-agent-beta-ready-22a7974-20261215@2e71e54 | 仅文档报告 | 39/1 | 仅 1 个 beta-ready 1206 报告 |
| report/oa-beta-ready-20261214@fa51175 | 仅文档报告 | 1/1 | 仅 1 个 beta 提升门禁复验报告 |

## 已合未删清单（17）

- fix/canary-0fbf895-one-agent-20261218@666b198（相对 beta 独有 0）
- fix/canary-818c0e7-one-agent-20261218@666b198（相对 beta 独有 0）
- fix/canary-ade3cff-one-agent-20261218@666b198（相对 beta 独有 0）
- fix/canary-d61da98-one-agent-20261218@666b198（相对 beta 独有 0）
- fix/canary-f4a77cb-one-agent-20261218@666b198（相对 beta 独有 0）
- fix/ds-ctx-accounting-one-agent-20261218@c0e6c73（相对 beta 独有 0）
- fix/ds-ctx-accounting-v2-20261218@e1cb99a（相对 beta 独有 0）
- fix/one-agent-assets-wave3-cleanup-20261218@f340a7f（相对 beta 独有 0）
- fix/one-agent-beta-preflight-20261218@89f1615（相对 beta 独有 0）
- fix/one-agent-beta-preflight-recheck-20261218@bb2aadd（相对 beta 独有 0）
- fix/one-agent-beta-promote-audit-20261218@84427c5（相对 beta 独有 0）
- fix/one-agent-bundle-fresh-20261218@31cdcf0（相对 beta 独有 0）
- fix/one-agent-delete-confirm-20261218@fa06f09（相对 beta 独有 0）
- fix/one-agent-eval-nowrite-20261218@9c2badd（相对 beta 独有 0）
- fix/one-agent-release-entry-20261218@fbb914a（相对 beta 独有 0）
- fix/one-agent-stale-bundle-cleanup-20261218@8c4d33a（相对 beta 独有 0）
- fix/one-agent-wave3-assets-cleanup-20261218@645ab4a（相对 beta 独有 0）

说明：canary ×5 与 main 同点，建议先确认 canary 无在飞引用再删除；其余 12 支均已是 beta 祖先，可列入清理候选。

## 未合有价值清单（按价值排序，1 支）

1. fix/cred-beta-push-retest-20261216@950ff86（相对 beta 独有 3，merge-tree 干净）——仅 2 个 cred 复测记录 md，价值低但合并零冲突。

代码型未合支中没有“直接可合且有明确新增价值”的：`integration3` 是唯一最新演练支但有冲突（见下），其余 9 支均被同族更新支取代。因此本清单只有 1 支低价值文档支。

## 未合冲突疑似（merge-tree 预判，对 beta）

仅列未合入 beta 的支；对 main 均为 fast-forward/干净，不重复列。

| 支 | 冲突文件数 | 冲突文件 |
|---|---|---|
| fix/one-agent-bundle-backfill-20261215 | 2 | public/index.html, scripts/build-wave3-release.sh |
| fix/one-agent-bundle-stale-audit-20261218 | 9 | public/assets/wave3-app-{github-copilot-headers,google-generative-ai,node.browser×2,openai-decisions,openai-prompt-cache,openai-responses,provider-retry,transform-messages}-*.js |
| fix/one-agent-eval-nowrite-20261215 | 4 | eval/runner.mjs, public/index.html, scripts/build-wave3-release.sh, scripts/wave3_entry.py |
| fix/one-agent-integration-20261215 | 2 | public/index.html, scripts/build-wave3-release.sh |
| fix/one-agent-integration2-20261215 | 3 | public/index.html, scripts/build-wave3-release.sh, scripts/wave3_entry.py |
| fix/one-agent-integration3-20261215 | 4 | eval/runner.mjs, public/index.html, scripts/build-wave3-release.sh, scripts/wave3_entry.py |
| fix/one-agent-narrow-20261215 | 1 | scripts/build-wave3-release.sh |
| fix/one-agent-stale-bundle-cleanup-20261215 | 3 | public/index.html, scripts/build-wave3-release.sh, scripts/wave3_entry.py |
| fix/one-agent-wave3-entry-20261215 | 2 | scripts/build-wave3-release.sh, tests/oa_wave3_build_entry_selection_20261215.test.ts |

对 beta merge-tree 干净的未合支：`fix/cred-beta-push-retest-20261216`、`fix/merge-oa-batch-20261218`、`fix/merge-oa-delete-confirm-20261218`、`fix/merge-oa-preflight-report-20261218`、`fix/one-agent-beta-preflight2-20261218`、`fix/one-agent-pi-ai-browser-20261215`、`investigate/one-agent-beta-ready-20261215`、`investigate/one-agent-beta-ready-22a7974-20261215`、`report/oa-beta-ready-20261214`。

## 被取代废弃疑似（9 支）

同族更新支已存在（多数已在 beta）：

| 旧支 | 取代/同族支 | 状态 |
|---|---|---|
| fix/one-agent-bundle-backfill-20261215@798d616 | fix/one-agent-bundle-fresh-20261218@31cdcf0 | 取代支在 beta |
| fix/one-agent-bundle-stale-audit-20261218@2bc22a5 | fix/one-agent-stale-bundle-cleanup-20261218@8c4d33a | 取代支在 beta |
| fix/one-agent-eval-nowrite-20261215@26d1039 | fix/one-agent-eval-nowrite-20261218@9c2badd | 取代支在 beta |
| fix/one-agent-integration-20261215@08b57ac | integration2 / integration3 | 链式取代 |
| fix/one-agent-integration2-20261215@06e08ae | fix/one-agent-integration3-20261215@f08231f | 链式取代 |
| fix/one-agent-narrow-20261215@cda0c4e | integration 链 | 内容已被包含 |
| fix/one-agent-pi-ai-browser-20261215@892878b | integration2 链 | 内容已被包含 |
| fix/one-agent-stale-bundle-cleanup-20261215@c56592c | fix/one-agent-stale-bundle-cleanup-20261218@8c4d33a | 取代支在 beta |
| fix/one-agent-wave3-entry-20261215@f568472 | fix/one-agent-wave3-assets-cleanup-20261218@645ab4a | 取代支在 beta |

## 仅文档报告（7 支）

`fix/merge-oa-batch-20261218`、`fix/merge-oa-delete-confirm-20261218`、`fix/merge-oa-preflight-report-20261218`、`fix/one-agent-beta-preflight2-20261218`、`investigate/one-agent-beta-ready-20261215`、`investigate/one-agent-beta-ready-22a7974-20261215`、`report/oa-beta-ready-20261214`。均为 docs/report 单文件级改动，对 beta 干净；是否入账由报告归属人确认。

## merge 批建议（每批 ≤5）

- **批 1（文档类，对 beta merge-tree 全干净，可低成本并入）**：`fix/cred-beta-push-retest-20261216`、`fix/merge-oa-batch-20261218`、`fix/merge-oa-delete-confirm-20261218`、`fix/merge-oa-preflight-report-20261218`、`fix/one-agent-beta-preflight2-20261218`。
- **批 2（解冲突后单支评估）**：`fix/one-agent-integration3-20261215`（4 文件冲突，需人工解；不建议与前批混批）。
- **不建议合并、先确认后删**：上节 9 支被取代支 + canary ×5（canary 需先确认不在飞）。

## 对账

命令与结果原文：

```text
$ git ls-remote --heads origin | wc -l
37

$ rg -c '^\| [^|]*@[0-9a-f]{7} \| [^|]*\| [0-9]+/[0-9]+ \|' reports/branch-audit-one-agent-20261219.md
37

$ rg '^\| [^|]*@[0-9a-f]{7} \| [^|]*\| [0-9]+/[0-9]+ \|' reports/branch-audit-one-agent-20261219.md | awk -F'|' '{gsub(/ /,"",$3); c[$3]++} END{for(k in c) print k, c[k]; print "total", NR}'
保护 2
未合冲突疑似 1
仅文档报告 7
已合未删 17
被取代废弃疑似 9
未合有价值 1
total 37
```

（第二条 rg 只匹配逐支表中带“独有 vs main/β”数字列的 37 行，避免把“被取代”表里同含 `@头7位` 的行算进来。）

分类计数 2+17+1+1+9+7 = 37，与 `ls-remote` 总数一致。

## 新问题

无。仅记录两条观察（非缺陷）：canary ×5 均为 `main` 同点，归属需确认；`beta` 领先 `main` 75 个提交，`main` 尚未快进到 beta（是否预期由发布流程确认）。

## 结算

纯报告，无冒烟；无代码改动，未合并、未删支、未部署。仅推送分支 `fix/branch-audit-one-agent-20261219`（本报告文件）。
