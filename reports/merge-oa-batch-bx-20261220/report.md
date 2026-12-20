# OA merge batch BX — verify9–12 报告 + BW 报告合入 beta

- lane: `fix/merge-oa-batch-bx-20261220`
- repo: `one-agent`
- 隔离目录: `/work/oa-merge-bx`（会话专属 clone）
- 日期: 2026-12-20
- marker: `MERGE-OA-BX-DONE`

## Gate0

| 检查 | 结果 |
| --- | --- |
| hostname | `e05a5239f1e2`（非 `hcss-ecs-47d5`，但 `/work` 存在 → 继续） |
| pwd | `/work/one-agent`（会话起点） |
| df | `/work` 106G 可用（≥20G） → 通过 |

clone 走 broker `insteadOf` rewrite（已存在 `https://github.com/` → `https://code.stickland.top/...`），
未匿名克隆，未从控制面懒取回。

## 合并

beta 合并前: `8379b126b567b0919a10c862a9cd917fd0698b3b`。
所有源支与 beta 的 merge-base 均为 `8379b12`（直接后代，逐个顺序合并，无冲突）。

| 源支 | 源支头（合并前） | 祖先核 | 合并 commit |
| --- | --- | --- | --- |
| `fix/merge-oa-batch-bw-20261220` | `f93782e9dd494f7eb02db328cbf8bdcb1eb54b32` | 非祖先（ahead 1） | `88e6791` |
| `fix/oa-beta-verify9-20261220` | `3c9d8ccfb4f2073df3813fc78da5a4cbaa8b8640` | 非祖先（ahead 1） | `1057cf8` |
| `fix/oa-beta-verify10-20261220` | `b1fbe355b1b35953b245825f28bc4cb5e8fd97fe` | 非祖先（ahead 2） | `5552f57` |
| `fix/oa-beta-verify11-20261220` | `f9bdccdbc6b77274a8abbe3bfe054c34ba90faea` | 非祖先（ahead 7） | `824afe1` |
| `fix/oa-beta-verify12-20261220` | `be0a10ef84165dea1268970f9160578afeb3b7ae` | 非祖先（ahead 1） | `da81f48` |

- 合并顺序按时间从旧到新；5 次合并全部 `ort` 无冲突，未跳过任何一支。
- verify9/10/12、BW 为纯报告支；verify11 带代码与 release 资产（`src/app/wave3-app.tsx`、`public/index.html`、`public/assets/*`、测试）。
- 前端守则核对: verify11 的 diff 只是把禁用态 placeholder 改为中性 `输入任务`（去掉与下方 reason 行重复的说明），
  并相应更新测试；**未新增副标题/说明标签**。
- `fix/merge-oa-batch-bu-20261220`（ahead 1，时间早于上述 5 支）不在“近端已结算至多 5 支”范围内，本轮未合并。

beta 推送（**仅一次**）:

```
$ git push origin beta:beta
To https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git
   8379b12..da81f48  beta -> beta
PUSH_RC=0
```

推送后 `ls-remote` 自核（目标头）: `da81f4828b57a355aa165effae97a0c9ba5a4fe7  refs/heads/beta`。

## 冒烟

| 模块 | 确切命令 | 结果（原文，脱敏） |
| --- | --- | --- |
| 类型检查 | `npm run typecheck:app` | `tsc -p tsconfig.app.json`，无错误输出，rc=0 |
| 构建 + 快照新鲜度 | `npm run check:bundle-fresh` | `✓ built in 33.94s`；`wave3 bundle fresh: /assets/wave3-app-oImO4-4a.js`；`wave3 bundle sha256: a1740502ed0f4d75cba522d7153c6eb34c8c341b013ce248d7a8d94301c5a4d3`，rc=0 |
| dev server（真 Worker） | `./node_modules/.bin/wrangler d1 execute one-agent-logs --local --persist-to /tmp/oa-merge-bx/wrangler-state --file schema.sql` 后 `./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 8795 --persist-to /tmp/oa-merge-bx/wrangler-state` | `[wrangler:info] Ready on http://127.0.0.1:8795` |
| 关键页 `GET /` | `curl -sS -o /dev/null -w '%{http_code} %{size_download}' http://127.0.0.1:8795/` | `200 3249` |
| 关键页 `GET /lab` | 同上 | `200 31578` |
| 关键页 `GET /sandbox` | 同上 | `200 21137` |
| 关键页 `GET /preview` | 同上 | `200 1488` |
| 关键页 `GET /container` | 同上 | `200 19103` |
| 关键页 `GET /logs.html` | 同上 | `200 4550` |
| 主 bundle | `curl -sS -o /dev/null -w '%{http_code} %{size_download}' http://127.0.0.1:8795/assets/wave3-app-oImO4-4a.js` | `200 6728798` |

判定: **PASS**（构建通过 + 真启动 Worker + 关键页/主 bundle 全部 200）。
注: 未做浏览器级交互（本轮合并未改变交互逻辑，verify11/12 报告已含各自浏览器冒烟）。

## 源支删除尝试

合并完成后逐个尝试删除（按任务要求；`main`/`beta` 未尝试删除）:

| 源支 | 命令 | 结果 |
| --- | --- | --- |
| `fix/merge-oa-batch-bw-20261220` | `git push origin --delete …` | rc=0，`- [deleted]` |
| `fix/oa-beta-verify9-20261220` | 同上 | rc=0，`- [deleted]` |
| `fix/oa-beta-verify10-20261220` | 同上 | rc=0，`- [deleted]` |
| `fix/oa-beta-verify11-20261220` | 同上 | rc=0，`- [deleted]` |
| `fix/oa-beta-verify12-20261220` | 同上 | rc=0，`- [deleted]` |

**本轮 403 清单: 无**（未出现 403）。删除后 `ls-remote` 已不再列出上述 ref。

## 新问题

无新问题（broker 允许删除分支的现象此前已由 BW 报告记录，非本轮新增；本轮按任务要求执行删除尝试并全部成功）。

## 结算

| 项 | 结果 |
| --- | --- |
| marker | `MERGE-OA-BX-DONE` |
| 合并源支 | 5 支，全部无冲突 |
| beta 推送 | 1 次，`8379b12..da81f48`，回读一致 |
| 冒烟 | build + wrangler 真启动 HTTP **PASS** |
| 源支删除 | 5/5 成功；403 清单无 |
| 目标头 | `da81f4828b57a355aa165effae97a0c9ba5a4fe7` |
