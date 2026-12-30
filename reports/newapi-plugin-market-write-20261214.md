# 插件市场写路径解 501 — 最终结算（2026-12-14）

- 分支：`fix/newapi-plugin-market-write-20261214`（基于 `origin/beta` `2047934`，**只推分支，未合 beta/main，未部署**）
- 隔离目录：`/work/newapi-plugin-market-v2`（续跑宿主）；临时目录：`/tmp/lane-newapi-marketwrite/`
- marker：`NEWAPI-PLUGIN-MARKET-WRITE-20261214-DONE`

## 1. Gate0

| 项 | 结果 | 证据 |
|---|---|---|
| 落在租约宿主 | 通过 | `hostname` = `068670cc0f6b`（非控制面 `hcss-ecs-47d5`） |
| `/work` 存在可写 | 通过 | 隔离目录可读写 |
| staged 凭据 | 存在，未读取内容 | `/work/gitcred-stage/.git-credentials`，128B，mode `600` |
| 磁盘预检 | 通过 | `df -h /work` 可用 102G（≥20G） |
| clone 方式 | 合规 | staged credential + `--filter=blob:none`；未用 `--no-filter/--unshallow`、未批量 blob 比对、未 force push |

## 2. 范围（gap 报告条目）

`reports/newapi-gap-frontend-backend-20261214.md` 条目 #36 与 P1 #7「插件市场安装/更新写路径解除 501（M）」：
市场安装/更新/激活/启停/回滚/卸载/来源登记移除。上游基准 `QuantumNous/new-api@eb34206`，
`POST|PUT /api/plugin/task`、`.../:key/activate|status`、`DELETE .../:key/versions/:version`、
`.../marketplace/sources`。上游安装客户端发送 camelCase `marketplaceIndexUrl` / `sourceSha256`。

## 3. 结论与改动

beta 上 part-2 已接线多数写端点，但市场写面仍有两处真实缺口，本分支修复（2 个提交）：

1. **`326fc92`**
   - `src/index.js` `uploadPayload()` 补 `marketplaceIndexUrl → marketplace_index_url` 映射。
     缺此映射时 `origin` 退化为 `local`，且**注册来源守卫被绕过**（未登记 URL 也会被接受）。
   - `/api/plugin/marketplace` 与 `/api/plugin/task/marketplace` 增加 `POST/PUT` 安装/更新写入口
     （复用 `uploadPlugin`：sha256 复核 + 来源守卫 + `plugin.marketplace.install` 审计）；其余方法 405，不再 501。
   - `src/auth/access_token.js`：新方法登记为 session-only（PAT fail-closed）。
   - `tests/test_gap008_marketplace_write.mjs`：安装/更新/激活/启停/回滚/卸载/索引/守卫/root-only/审计。
2. **`0637858`**
   - 补齐来源别名 `DELETE /api/plugin/task/marketplace/sources?id=` 与 `.../sources/:id`
     （走 `removePluginSource`，本地来源不可删，写 `plugin.source.delete` 审计）；其余方法 405。
   - `routeShape` 将别名的不透明 id 归一为 `:id`，并登记 session-only DELETE 规则；其他形状仍 fail-closed。
   - 回归扩到 14 例（两种删除形态、local 不可删、无 id 400、PATCH 405、审计）。

鉴权沿用 `requireRoot`（非 root 403）；PAT 全部 session-only；无真实外部凭据，测试离线
（fake D1 + memory KV，不请求真实市场）。

## 4. 验证证据（本宿主重跑）

| 项 | 结果 |
|---|---|
| `tests/test_gap008_marketplace_write.mjs` | **14 passed, 0 failed** |
| `tests/test_gap008_plugins_part2.mjs` | **24 passed, 0 failed** |
| `tests/test_gap008_advancedcustom.mjs` | **28 passed, 0 failed** |
| `tests/test_q6_plugin_routes.mjs` | **14 passed, 0 failed** |
| `tests/test_gap023_access_tokens.mjs` | **10/10 passed** |
| `tests/test_gap057_route_diff.py` | **6 tests OK** |
| 全量单测 `npm run test:unit` | **EXIT=0**，5065 行，含新测试 14 passed，无失败汇总 |
| 构建 `npx wrangler@4 deploy --dry-run` | **EXIT=0** |

日志：`/tmp/lane-newapi-marketwrite/full-test-unit-v2.log`、`wrangler-dryrun-v2.log`。
另有 v2 的 wrangler dev 实机矩阵（127.0.0.1:18997）记录在
`reports/newapi-plugin-market-write-20261214-v2.md`：未注册来源 400、camelCase 已注册来源 201
（`origin=marketplace`）、更新 201（不静默替换在跑版本）、activate/status/rollback 200、
`DELETE /api/plugin/marketplace` 405、两种来源删除 200、PATCH 405，审计行齐全。
通用 `tests/backtest.py` 依赖本地 mock 上游端口的 SSRF 逃生门（仅本地 dev），不作为本次窄改动的门禁。

## 5. 合入与远端

- 未合 beta/main，未部署；`origin/beta` 当前 `d4c36af`（起点之后前移，代码无冲突）。
- 与 beta 试合并仅 `package.json` 的 `test:unit` 拼接行机械冲突，由合入 lane 拼接即可。
- 远端分支头：`0637858`（`git ls-remote` 一致）；本结算报告提交后为新的报告头（见远端）。
- 远端：`origin/fix/newapi-plugin-market-write-20261214`

NEWAPI-PLUGIN-MARKET-WRITE-20261214-DONE
