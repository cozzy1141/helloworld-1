# OA beta 提升复验 2（OA-BETA-PROMOTE-VERIFY2）

- 时间：2026-12-19T09:41Z ~ 09:49Z（UTC）
- 仓库：`one-agent`（GitHub stickland1101/one-agent，经 broker `code.stickland.top` 通路）
- 隔离目录：`/tmp/oa-beta-promote-verify2-14cc1d2ae9b14d7e/repo-14cc1d2ae9b14d7e`（唯一后缀 `14cc1d2ae9b14d7e`，会话专属 /tmp 子目录；`df` 可用 107G > 20G）
- 环境：`hostname` 非 hcss-ecs-47d5，但 `/work` 存在；`/work/one-agent` 经 `git rev-parse --show-toplevel` 原文确认是 git 仓 => Gate0 通过。
- 结论：**GO，整提（fast-forward）**；不需要 cherry-pick，不需要作废。本 lane 只推报告支，未合并、未部署。

## 1. 核时头与祖先方向

核时：`2026-12-19T09:42Z` `git ls-remote`；`2026-12-19T09:48:34Z` 复 fetch 头未变。

| ref | head |
|---|---|
| `beta` | `dee66cccd0ab7e1e26964f111ab633118bcf8c0f` |
| `main` | `3a8c24422b27be5cdafda9020de4a05da7d85845` |

```
merge-base=3a8c24422b27be5cdafda9020de4a05da7d85845   # 即 main 头
main..beta ahead=26  behind=0
git merge-tree --write-tree --name-only origin/main origin/beta
  => rc=0, tree 871649534514861242764a34ddde599b07282b36, 无冲突输出
```

- 方向：beta 完全包含 main，`behind=0`，可 fast-forward。
- 冲突预判：merge-tree `rc=0` 且无冲突文件。
- 增量：`18 files changed, 2674 insertions(+)`，`git diff --name-status main..beta` 全部为 `A reports/...`，**0 个代码文件**。

## 2. 金库入口残留

- `src`/`public/index.html` 功能性残留 **0 处**：`/vault` 路由 0、`VaultUnlockPanel` 0、`secret-vault` 0、`vault-session` 0、`解锁金库` 0、`设置金库` 0。
- 已移除的 10 个文件（`src/ui/VaultUnlockPanel.tsx`、`src/execution/vault-session.ts`、`src/execution/secret-vault.ts`、`src/providers/credential.ts` 等）全部 `absent`。
- 唯一命中（如实报）：`src/app/error-plain.ts:5` 注释中的历史 `VAULT_LOCKED` 字样 1 处，非运行代码；`src/app/error-plain.ts:18` 另有 "no vault" 注释。
- 运行时冒烟：`GET /vault => http=404`（空 body），无金库入口。

## 3. build / typecheck / wrangler 真启动冒烟

| 步骤 | 命令 | 结果原文（rc） |
|---|---|---|
| 依赖 | `npm ci --no-audit --no-fund` | `added 271 packages in 21s`，`rc=0` |
| 构建 | `npm run build:wave3` | `✓ built in 20.01s`，`rc=0` |
| 类型 | `npm run typecheck:app` | `tsc -p tsconfig.app.json` 无错误，`rc=0` |
| 启动 | `npx --no-install wrangler dev --port 18787 --ip 127.0.0.1 --persist-to <sess>` | `wrangler 4.162.0`，`ready=1 after 1s`（首次运行 4s），真启动成功 |

关键页（本地真启动后 curl，原文脱敏）：

```
GET /                          => http=200 curl_rc=0 ct=text/html; charset=utf-8
GET /sandbox                   => http=200 curl_rc=0 ct=text/html;charset=utf-8
GET /preview                   => http=200 curl_rc=0 ct=text/html;charset=utf-8
GET /container                 => http=200 curl_rc=0 ct=text/html;charset=utf-8
GET /lab                       => http=200 curl_rc=0 ct=text/html;charset=utf-8
GET /vault                     => http=404 curl_rc=0 ct=
GET /api/__no_such_route__     => http=404 curl_rc=0 ct=application/json body={"error":{"message":"not found"}}
GET /assets/wave3-app-DqWKKpuX.js => http=200 curl_rc=0 ct=text/javascript; charset=utf-8
```

冒烟判定：**PASS**（页面/路由符合预期，无 5xx；wrangler 进程 kill rc=143 为主动终止）。

## 4. 6567 merge-oa-V（在飞）

- `6567 merge-oa-V` 仍在飞；本报告**以核时最新 beta 为准：`beta=dee66cc`（09:42Z，09:48Z 复 fetch 未变）**。
- 远端分支名中未发现 `6567` / `merge-oa-V` 匹配；若该 lane 之后合入 beta 改变头，需以新头重核祖先/merge-tree 后再整提。

## 5. 定版建议

- **整提（推荐）**：main 是 beta 的祖先，`behind=0`、merge-tree 无冲突，直接 FF 或 PR `beta -> main` 即可。
- **cherry-pick**：不需要（无 behind 提交、无冲突）。
- **作废**：不需要。
- 注意：本次增量仅 `reports/` 文档，**不改变生产代码**；若目标是发布代码，本次提升只是记录归档，线上代码不变。

## 6. 供 PR 清单

1. `fix/oa-beta-promote-verify2-20261219 -> beta`：本报告（仅新增 `reports/oa-beta-promote-verify2-20261219/report.md`）。
2. `beta -> main`：提升 PR，fast-forward，18 个 `reports/` 文件、0 代码文件。
3. （条件项）`6567 merge-oa-V` 合入 beta 后：重核 beta 头再执行 2。

## 7. 新问题

- 无阻塞性新问题。
- 环境注记：首次本地 wrangler 冒烟出现 `D1_ERROR: no such table: logs`，因本地持久目录未灌 `schema.sql`；执行 `wrangler d1 execute DB --local --persist-to ... --file schema.sql`（rc=0）后复跑，`d1 write failed` 计数 0。属本地环境初始化，非 beta 缺陷。
- broker 首试返回 HTTP 522，重试 2 次后 `ls-remote rc=0`（环境瞬态，非阻断）。

OA-BETA-PROMOTE-VERIFY2-DONE
