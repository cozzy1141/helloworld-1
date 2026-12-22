# OA merge batch BY — verify12(7160) + merge-oa-BX(7170) 报告附带

- lane: `fix/merge-oa-batch-by-20261220`
- marker: `MERGE-OA-BY-DONE`
- repo: `one-agent`（目标 `beta`，未直推 `main`）
- 隔离目录: `/work/one-agent-merge-oa-batch-by-20261220`（唯一日期后缀）
- 会话临时目录: `/tmp/lane-merge-oa-batch-by-20261220/`
- 日期: 2026-12-20

## Gate0

| 检查 | 观察 | 判定 |
| --- | --- | --- |
| hostname | `e05a5239f1e2`（12 位 hex 本身**不作为**沙箱证明；正面核 `/work` 与 broker remote） | N/A |
| 控制面主机 | 非 `hcss-ecs-47d5` | PASS |
| `/work` | 存在且可写 | PASS |
| `df` | `overlay 108G 2.5G 106G 3% /`（≥20G） | PASS |
| url rewrite | 已含 GitHub/CNB → `https://code.stickland.top/...` broker `insteadOf` | PASS |
| clone | 走 broker rewrite，未匿名克隆私仓，未回显凭据 | PASS |

Gate0 通过，未触发零写 BLOCKED。

## 合前远端复核（`git ls-remote` 为准）

beta 合前头: `da81f4828b57a355aa165effae97a0c9ba5a4fe7`（任务期间复读同值，无并发推进）。

| # | 源支 | ls-remote 实际 | 祖先核 | 处理 |
| --- | --- | --- | --- | --- |
| 7160 | `fix/oa-beta-verify12-20261220` | **不存在**（上一批 BX 已删） | 记录头 `be0a10ef84165dea1268970f9160578afeb3b7ae` 是 beta 祖先（`merge-base --is-ancestor` rc=0） | no-op（已合入，无新内容可合） |
| 7170 | `fix/merge-oa-batch-bx-20261220` | `d9e75b9b824174ac3ba1ebd53ff4ef1d8f05565b` | 非祖先：beta 是其祖先，ahead 1（纯报告提交） | 合入 |

- `≤5 支`限制: 本批具名源支 2 支，有效合入 1 支，未超限。
- 冲突: 无（`ort` 无冲突，未跳过任何一支）。

## 合并

- 基线: `origin/beta` = `da81f48`（未移动）。
- 批支: `fix/merge-oa-batch-by-20261220`。
- 合并命令: `git merge --no-ff --no-edit origin/fix/merge-oa-batch-bx-20261220`。
- 合并 commit: `0ccaf41`（`Merge remote-tracking branch 'origin/fix/merge-oa-batch-bx-20261220' ...`）。
- 相对 beta 的 diff（唯一改动）:

```text
 reports/merge-oa-batch-bx-20261220/report.md | 95 ++++++++++++++++++++++++++++
 1 file changed, 95 insertions(+)
```

- 7170 的 BX 报告已随合入附带在批支中（`reports/merge-oa-batch-bx-20261220/report.md`）。

## 冒烟（三态判定）

**判定: N/A（纯报告，无冒烟）。** 本批相对 beta 只新增一个 `.md`，代码/运行时零变更；按规则注明无冒烟，**不把 unit/build 冒充冒烟**。

继承证据（BX 已在同代码树 `da81f48` 实跑，原文脱敏）：

| 模块 | 确切命令 | 结果原文（节选） |
| --- | --- | --- |
| 类型检查 | `npm run typecheck:app` | `tsc -p tsconfig.app.json`，无错误，rc=0 |
| 构建+快照新鲜度 | `npm run check:bundle-fresh` | `✓ built in 33.94s`；`wave3 bundle fresh: /assets/wave3-app-oImO4-4a.js`；rc=0 |
| 真 Worker 启动 | `./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 8795 --persist-to /tmp/oa-merge-bx/wrangler-state` | `[wrangler:info] Ready on http://127.0.0.1:8795` |
| 关键页 | `curl -sS -o /dev/null -w '%{http_code} %{size_download}' http://127.0.0.1:8795/`（及 `/lab` `/sandbox` `/preview` `/container` `/logs.html`） | `200 3249` / `200 31578` / `200 21137` / `200 1488` / `200 19103` / `200 4550` |
| 主 bundle | `curl ... /assets/wave3-app-oImO4-4a.js` | `200 6728798` |

结论: 无新冒烟可跑；运行时行为与已 PASS 的 `da81f48` 相同（仅多一个 markdown）。

## 源支删除尝试

| 源支 | 命令 | 结果 |
| --- | --- | --- |
| `fix/oa-beta-verify12-20261220` | `git push origin --delete …` | 失败: `error: unable to delete …: remote ref does not exist`（此前已删） |
| `fix/merge-oa-batch-bx-20261220` | `git push origin --delete …` | 失败: `error: RPC failed; HTTP 403`；`send-pack: unexpected disconnect …`；删后 `ls-remote` 仍为 `d9e75b9` |

- **403 清单**: `fix/merge-oa-batch-bx-20261220`（broker/凭据不允许删除；内容已安全保存在批支 `0ccaf41`）。
- 保护名单 `main`/`beta` 未尝试删除。

## 推送

- **只推本分支** `fix/merge-oa-batch-by-20261220`；未推 `beta`、未推 `main`，未 force。
- 合批推送一次: `* [new branch] fix/merge-oa-batch-by-20261220 -> fix/merge-oa-batch-by-20261220`，PUSH_RC=0；回读 `0ccaf412229dd5bf80f44e777007e2108cc61c09`。
- `beta` 仍为 `da81f48`，由 keeper/控制面身份后续合入（本环境 beta 推送有 403 历史，按任务“只推本分支”未尝试）。

## 新问题

1. **BX 源支删除 403**: `fix/merge-oa-batch-bx-20261220` 无法删除（HTTP 403），仍留在远端 `d9e75b9`；不阻塞本批合并，其报告已在批支中。
2. **fetch 瞬态 522**: `git fetch origin beta fix/merge-oa-batch-bx-20261220` 曾返回 HTTP 522；clone 已含所需 refs 且 `ls-remote` 正常，未阻塞。
3. **beta 未更新**: 按“只推本分支”策略，`beta` 保持 `da81f48`，需 keeper 合入批支。

## 结算

| 项 | 结果 |
| --- | --- |
| marker | `MERGE-OA-BY-DONE` |
| 源支 | 7160 no-op（已合入且已删）；7170 合入 |
| 批支头 | `0ccaf41`（报告提交后另有文档提交） |
| 合并推送 | 批支 1 次（合批），未推 beta/main |
| 冒烟 | N/A（纯报告，无冒烟）；继承 da81f48 PASS 证据 |
| 源支删除 | verify12 已不存在；BX 403 未删 |
| beta 头 | `da81f4828b57a355aa165effae97a0c9ba5a4fe7`（未变） |
