# merge 批 BE 恢复结算（MERGE-OA-BE-DONE）

fix/merge-oa-batch-be-20261220 MERGE-OA-BE-DONE
repo=one-agent 目标=beta

## Gate0
- hostname=`fd934cdd00af`，非控制面 `hcss-ecs-47d5`。
- `/work` 存在；`df -h /work` 可用 104G（≥20G）。
- `git config --get-regexp insteadOf` 已注入 GitHub/CNB → `code.stickland.top` broker rewrite（4 条）。
- 隔离目录：`/work/merge-oa-be.bxOPkr/one-agent`（`mktemp -d` 唯一后缀）；会话专属 `TMPDIR=/tmp/merge-oa-be.L5JpX2`。
- clone 走 broker：`git clone https://github.com/stickland1101/one-agent.git`（insteadOf 生效，未匿名直连）。
- broker 瞬时 502：ls-remote 前 3 次失败，按 2/4/8s 退避后第 4 次成功（不判 blocked）。

## 远端支核查（ls-remote）
`git ls-remote origin` 共 35 行。全部 `refs/heads`（短名 + 头）：
- beta `21ae794`
- main `3a8c244`
- fix/one-agent-assets-stale-cleanup-20261219 `885c372`
- fix/one-agent-bundle-backfill-20261215 `798d616`
- fix/one-agent-bundle-stale-audit-20261218 `2bc22a5`
- fix/one-agent-eval-nowrite-20261215 `26d1039`
- fix/one-agent-integration-20261215 `08b57ac`
- fix/one-agent-integration2-20261215 `06e08ae`
- fix/one-agent-integration3-20261215 `f08231f`
- fix/one-agent-narrow-20261215 `cda0c4e`
- fix/one-agent-pi-ai-browser-20261215 `892878b`
- fix/one-agent-stale-bundle-cleanup-20261215 `c56592c`
- fix/one-agent-wave3-entry-20261215 `f568472`
- investigate/one-agent-beta-ready-20261215 `2c4f938`
- investigate/one-agent-beta-ready-22a7974-20261215 `2e71e54`
- report/oa-beta-ready-20261214 `fa51175`

批报告支精确核验：
`git ls-remote origin 'refs/heads/fix/merge-oa-batch-*' 'refs/heads/merge-oa-batch-*'` → **0 行**（重试成功后）。

| 候选 | refs/heads | 证据/判定 |
|---|---|---|
| merge-oa-batch-az(-20261220) | 不在远端 | 报告已在 beta：`ca4e210`，merge `01ad023`；已结算已合入，无需再合 |
| merge-oa-batch-ba(-20261220) | 不在远端 | 报告已在 beta：`32c4a31`，merge `21ae794`；已结算已合入，无需再合 |
| merge-oa-batch-bb(-20261220) | 不在远端 | beta 无 `MERGE-OA-BB-DONE`；BB 报告支缺失，跳过 |
| merge-oa-batch-bc(-20261220) | 不在远端 | beta 无 `MERGE-OA-BC`；BC 报告支缺失，跳过 |
| merge-oa-batch-bd(-20261220) | 不在远端 | 缺失，跳过 |
| merge-oa-batch-be(-20261220) | 核验时不在远端 | 本任务分支，本次创建并单次推送 |

说明：`21ae794` 是 BB 把 BA 报告合入 beta 的 merge commit，不等于 BB 自己的报告已落地；BB/BC 报告支从未推远端，任务所述 6928/6929 因此阻塞。逐条列证据后跳过，不堵整批。

## 合入判定
- 目标 beta 头：`21ae794c37cb92d26704d047a1911a3b09775f57`（ls-remote 与本地一致）。
- 干净可合源支：**无**（所有已结算批报告支要么已在 beta，要么远端缺失）。
- 未执行 merge，beta 未变、**未 push beta**；无冲突支需跳过（冲突预判不适用）。

## 冒烟
- 模块：one-agent Worker 首页 `/` 与日志健康接口 `/api/logs/health`。
- 构建：`npm ci --no-audit --no-fund` → `added 271 packages`；`npm run build:wave3` → `✓ built in 2m 13s`（rc=0）。
- 本地数据：`./node_modules/.bin/wrangler d1 execute one-agent-logs --local --file=schema.sql -y`（rc=0）。
- 真启动：`./node_modules/.bin/wrangler dev --local --port 8787` → `[wrangler:info] Ready on http://localhost:8787`。
- 首页：`curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8787/` → `200`；响应体含 `<title>one-agent</title>`；日志 `GET / 200 OK`。
- 健康：`curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8787/api/logs/health` → `200`；
  响应原文（节选）：`{"ok":true,"service":"one-agent-logs","schema":1,...,"d1":true,"kv":true,"query_key_required":true,...}`。
- 首次未建 schema 时日志有 `D1_ERROR: no such table: logs`；建本地 schema 后复测无该错误（本地环境缺表，非产品缺陷）。

## 源支删除
- 无合入源支，未执行删除。AZ/BA 等分支早已由前序批删除；BB/BC 远端本不存在。

## 推送
- 只推本任务分支 `fix/merge-oa-batch-be-20261220`（单次）。beta 未推。
- 推送后头以 `git ls-remote` 回读为准（不在本文件内自引）。

## 新问题
- 无新增。既有问题：BB/BC 报告支从未推远端，beta 停在 `21ae794`，后续 BC/BD/BE 链无法合入；需对应 lane 重推报告支后继续。
