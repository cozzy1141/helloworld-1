# plugin-market 写路径续跑验证（v2）· 2026-12-14

- 分支：`fix/newapi-plugin-market-write-20261214`
- 起始头：`326fc92`（原 lane 4767 已推），本 lane 续跑核验 + 补一处残留 501
- 合入目标：`beta`（本文件所在提交不含 beta/main 合入，也不部署生产）
- marker：`NEWAPI-PLUGIN-MARKET-WRITE-20261214-DONE`

## 1. 分支完整性

| 项 | 结果 |
|---|---|
| `origin/fix/newapi-plugin-market-write-20261214` | `326fc92`（`ls-remote` 与本地 HEAD 一致） |
| `origin/beta` | `d4c36af` |
| merge-base | `20479344`（分支 1 个提交，落在 beta 之后） |
| 与 beta 试合并（`git merge-tree --write-tree`） | 仅 `package.json` 的 `test:unit` 链冲突（两侧各追加一个测试，机械冲突）；`src/index.js` 自动合并通过 |

结论：分支基于 beta 可干净落地，唯一冲突点是测试链拼接行，由合入 lane 拼接即可。

## 2. 实现核验（写路径是否完整）

`326fc92` 的内容对照 beta 现状复核，三点都成立：

1. `uploadPlugin` 的「来源守卫」读 `marketplace_index_url`，而上游安装客户端（`web/.../marketplace-install.ts`）发 `marketplaceIndexUrl`；不映射时 `origin` 静默退化成 `local`、未注册来源被放行。分支的映射是必要的，不是装饰。
2. 市场写面显式化：`/api/plugin/marketplace`（及 `/api/plugin/task/marketplace`）POST/PUT 走同一套 `uploadPlugin`（sha256 复核 + 来源守卫 + 审计），GET 仍是本地派生索引；不支持的方法从 501 改为 405 + `allow`。
3. PAT 规则：新方法的规则保持 session-only（`test_gap008_marketplace_write` 09b 断言）。

对照 gap 报告条目 #36（`reports/newapi-gap-frontend-backend-20261214.md`）：「市场安装/更新按钮在 CF 侧必然失败」已由本分支闭合。

### 发现并补齐的残留缺口

市场来源别名 `/api/plugin/task/marketplace/sources` 只接 GET/PUT/POST，`DELETE` 仍落 `gap008Deferred` → 501；而孪生路径 `/api/plugin/sources/:id` 早已支持删除。上游「移除来源」是一个普通 DELETE，因此这是写面里最后一个 501 洞。本 lane 补齐：

- `src/index.js`：来源别名支持 `DELETE ?id=` 与 `DELETE .../sources/:id`（走同一 `removePluginSource`，`local://plugins` 仍不可删，写 `plugin.source.delete` 审计）；不支持的方法 405 + `allow: GET, POST, PUT, DELETE`。
- `src/auth/access_token.js`：`routeShape` 对 `.../marketplace/sources/:id` 按不透明 id 归一化（其余形状仍 fail-closed），并登记两条 session-only DELETE 规则。
- `tests/test_gap008_marketplace_write.mjs`：新增 09c（两种删除形态、local 不可删、无 id 400、PATCH 405、审计行），09b 增加两条 DELETE 规则断言 → 13 → 14 例。

## 3. 回测证据

### 进程内（真实 Worker fetch + D1 shim，node 22.23.5）

| 套件 | 结果 |
|---|---|
| test_gap008_marketplace_write | 14 passed, 0 failed |
| test_gap008_plugins_part2 | 24 passed |
| test_gap008_advancedcustom | 28 passed |
| test_gap003_plugins / test_gap003_reaudit | 7 / 5 passed |
| test_q6_plugin_routes | 14 passed |
| test_tasks_vendor_plugins | 33 passed |
| test_gap023_pat_wiring / test_gap023_access_tokens | 17 / 10 passed |
| test_authz_gap024 | 17 passed |
| test_gap032_route_matrix | 9 passed |
| test_gap040_public_surface | 22 passed |
| test_security | 297 passed |
| test_gap020_security | 27 passed |
| test_gap028_rate_limits | 7 passed |
| test_gap055_followups | 17 passed |
| tests/test_gap057_route_diff.py | Ran 6 tests, OK |

### wrangler dev 实机（本地 workerd，127.0.0.1:18997，全程 `--max-time 10`）

启动 ~5s 就绪，`GET /api/status` 200；`/api/setup` 建根、`POST /api/user/login` 200（本地 `.dev.vars` 提供 JWT_SECRET，文件 gitignored）。

| 请求 | 结果 |
|---|---|
| `GET /api/plugin/marketplace` | 200（`source: local://plugins`） |
| `PUT /api/plugin/task/marketplace/sources` | 200（注册 `https://plugins.lanev2.test/index.json`） |
| `POST /api/plugin/marketplace` + 未注册 `marketplaceIndexUrl` | **400** `marketplace_source_unregistered`（守卫生效，未落库） |
| `POST /api/plugin/marketplace` + camelCase 已注册来源 | **201**，`origin=marketplace`，`marketplace_index_url` 保留 |
| `PUT /api/plugin/marketplace`（1.1.0） | **201**，`active=false`（不静默替换在跑版本） |
| `POST /api/plugin/task/lanemkt/activate` | 200，1.1.0 active |
| `GET /api/plugin/marketplace` | 200，索引含两个版本（本地派生，无上游虚构数据） |
| `DELETE /api/plugin/marketplace` | **405** + `Allow: GET, POST, PUT` |
| `POST .../lanemkt/status`、`POST .../lanemkt/rollback` | 200 / 200（rollback→1.0.0 active） |
| `DELETE .../marketplace/sources?id=23`、`DELETE .../marketplace/sources/28` | 均 200 `deleted:true`（本次修复项） |
| `PATCH .../marketplace/sources` | 405 + `Allow: GET, POST, PUT, DELETE` |

本地 D1 审计行（实机查询）：`plugin.marketplace.install×2`、`plugin.source.update×3`、`plugin.source.delete×2`、`plugin.version.rollback×1`。
wrangler dev 进程已终止，端口已关闭（`curl` 000）。

## 4. 结论

- 写路径实现完整（安装/更新/激活/启停/回滚/卸载/来源登记与移除），无 501 残留；root-only + 审计 + PAT session-only 三条约束都在实机与进程内各验一遍。
- 与 beta 无代码级冲突（仅 `package.json` 测试链拼接行）。
- 本 lane 只推 `fix/newapi-plugin-market-write-20261214`；不合 beta/main，不部署生产。
