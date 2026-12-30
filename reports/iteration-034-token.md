# 迭代 034 · 令牌补充（GAP-034）

- 日期：2026-11-25
- 分支：`migration/exec-20261124`
- 上游基准：`QuantumNous/new-api` @ `185e1e5`
- 结论：**完成**。5 条缺失路由全部补齐并通过 8787 实测；`PUT /api/token/` 全量更新与 `POST /api/token/batch` 批量删除契约对齐上游；完整回测 973/980，失败项与基线 974/981 的 7 条已知失败逐条一致（差 1 条为本轮未跑 `backtest_retry_e2e` 的 harness 自检），**无新增回归**。

---

## 1. 上游对照表

上游源码（`/tmp/upstream-new-api`，SHA `185e1e5`）：

| 能力 | 上游实现 | 改前本地 | 本次结果 |
| --- | --- | --- | --- |
| `GET /api/token/` | `controller/token.go:GetAllTokens`，分页 + total | 已有，但 total=返回条数、忽略分页 | 改为 D1 `COUNT` + `LIMIT/OFFSET` |
| `GET /api/token/search` | `SearchTokens` + `model/token.go:SearchUserTokens`（keyword 搜 name、token 搜 key；`!` 转义；最多 2 个 `%`；模糊词≥2 字符；硬上限 100） | **缺** | 已补，语义照搬 |
| `GET /api/token/auto-groups` | `GetTokenAutoGroups` → `{groups, max_count}`；默认 `max_count=5`，全局 `AutoGroups` 默认 `["default"]` | **缺** | 已补，复用 `groups.usableGroups` 过滤 |
| `GET /api/token/:id` | `GetToken` → masked token | **缺** | 已补 |
| `POST /api/token/:id/key` | `GetTokenKey` → `{key}` | **缺** | 已补（见 §2 key 存储取舍） |
| `POST /api/token/batch/keys` | `GetTokenKeysBatch` → `{keys:{id:key}}`，最多 100 条 | **缺** | 已补 |
| `POST /api/token/batch` | `DeleteTokenBatch`，body `{ids}`，返回删除条数 | 路由不存在（旧描述“已有”与磁盘不符） | 已补为**批量删除**，与 `batch/keys` 区分 |
| `PUT /api/token/` | `UpdateToken`，body 含 `id`，**全量更新**；`?status_only=` 仅改状态；返回 masked token | 只有 `PUT/PATCH /:id` 局部更新 | 根路径已补全量更新；旧 `/:id` 保留为局部兼容 |
| 审计 | `middleware/audit.go:TokenOperationAudit` + `controller/audit.go:tokenAuditParams` | 无令牌审计 | 已补 7 类动作（见 §4） |
| 字段 | `accessed_time`、`cross_group_retry`、`model_limits_enabled` | 无 | 已迁移 + 读写/回显 |

上游关键字段/默认值：`DefaultMaxTokenAutoGroups=5`（`setting/auto_group.go`）、批量 key 上限 100、`maxTokenQuota=1e9*QuotaPerUnit`、更新时 `changed_fields` 仅含白名单字段。

---

## 2. 复用取舍（开源方案）

| 需求 | 选择 | 理由 |
| --- | --- | --- |
| LIKE 搜索防扫描 | **移植上游 `sanitizeLikePattern` 语义**，未引入第三方 | 规则短小且必须与上游一致；引入 ORM/查询库会与 D1 轻量风格冲突 |
| 分组校验 / 可选组 | **复用本地 `src/groups.js`**（`validateTokenGroup` / `usableGroups` / `getRatioMaps`） | GAP-021 已实现，行为与上游 `service/group.go` 对齐，不重复造轮子 |
| 审计落库 | **复用本地 `admin_audit` 表 + `db.addAdminAudit`** | `/api/audit` 已在该表上提供管理端查询；再建 `token_audit` 表会形成第二套审计面。上游字段（category/content/params/status/success/ip）折叠进 `detail` JSON，动作名保持上游 `token.*` |
| 令牌 Key 找回 | **新增 `tokens.key_full`** | 上游明文存 key，本地一直只存 sha256，无法反推。为满足两个 Key 路由，只能保存可恢复副本；旧令牌保持 `''` 并明确报“不可找回” |
| 批量删除/批量 key | 原生 D1 分块 `IN (...)`（90/批） | 避开 D1 100 绑定参数上限，无需库 |

**不引入**：无 Redis、无 ORM、无限流/审计第三方包；本任务只涉及 D1 与现有模块。

---

## 3. 改动文件清单

| 文件 | 类型 | 内容 |
| --- | --- | --- |
| `src/token_gap034.js` | 新增 | GAP-034 的纯函数 + D1 helper + 审计写入 |
| `src/index.js` | 修改（仅令牌路由段） | import；`handleTokenFullUpdate`；`handleToken` 路由分支；`tokenView` |
| `schema.sql` | 修改 | `tokens` 新增 4 列（3 个上游字段 + `key_full`） |
| `scripts/migrate.py` | 修改 | `TOLERANT_MIGRATIONS` 新增 4 条幂等 `ALTER TABLE` |
| `tests/test_gap034_token.mjs` | 新增 | 8787 实机验收（19 条断言） |
| `reports/iteration-034-token.md` | 新增 | 本报告 |

未改：`tests/backtest.py`、`src/billing/*`、`src/auth/*`、`src/tasks/*`、`src/responses.js`、`src/protocol_convert.js`、`src/db.js`、`src/groups.js`。

---

## 4. 实现要点

### 034a 路由与方法契约

- 路由顺序：`/api/token/search`、`/auto-groups`、`/batch`、`/batch/keys` 全部在 `/:id` 正则之前；`/:id/key` 在 `/:id` 之前，避免被数字正则吞掉。
- `PUT /api/token/`：`body.id` 必填；全量写入 `name / expired_time / remain_quota / unlimited_quota / model_limits_enabled / model_limits / allow_ips / allow_user_quota_query / group / cross_group_retry`，返回 masked token。`?status_only=1` 时仅改状态，并执行上游的“过期/额度耗尽不得启用”检查。
- `PUT/PATCH /api/token/:id`：保留局部更新语义（仅写出现字段），修复点保持不变（例如只改 group 不会把禁用令牌重新启用）。
- `POST /api/token/batch`：`{ids}` 批量删除，返回 `data=<删除数>`；只删当前用户行，分块 90 条。
- `POST /api/token/batch/keys`：`{ids}`，>100 返回失败；返回 `{keys:{id:fullKey}}`，历史仅哈希行跳过。
- `GET /api/token/` 改为真实分页（`page/page_size/total`，`page_size` 上限 100）。

### 034b 三字段迁移

`schema.sql` + `migrate.py`（`TOLERANT_MIGRATIONS`）：

| 列 | 默认 | 说明 |
| --- | --- | --- |
| `accessed_time` | `0` | 创建时写当前秒；历史令牌 0=从未使用 |
| `cross_group_retry` | `0` | 持久化/回显；实际跨组调度属 GAP-052 |
| `model_limits_enabled` | `0` | 历史令牌保持关闭；新建时按“limits 非空”推导（与前端 `api-key-form.ts` 一致） |
| `key_full` | `''` | 034a key 找回所需；历史行为空 |

本地已执行 `python3 scripts/migrate.py --local`，四列均为 `applied`；另外用内存 SQLite 执行 `schema.sql` 验证全新库结构正确。

### 034c TokenOperationAudit

写入现有 `admin_audit`，`action` 与上游一致：

`token.create` / `token.update` / `token.status_update` / `token.delete` / `token.delete_batch` / `token.key_view` / `token.key_view_batch`

`detail` JSON：`{category:"security", content, name, params:{id,name,changed_fields|from/to|requested_ids...}, success, status, ip}`。审计失败只 `console.warn`，不影响令牌操作。

### 兼容与降级

- 上游 `group:"auto"`：本地 `groups.normalizeTokenGroup` 仍降级为“继承用户组”，避免令牌在 relay 中 403；同时保留 `cross_group_retry` 意图字段，供 GAP-052 接线。
- 完整自动分组调度（GAP-052）不在本任务；`GET /auto-groups` 已提供候选组与上限。
- `model_limits_enabled` 已持久化/回显，但 relay 白名单判定仍只看 `model_limits`（GAP-035 的模型校验段不归本会话改）；属于明确的后续接线点。
- `accessed_time` 目前只在创建时写入；relay 热路径的“每次使用更新”位于 `src/db.js` 的预扣/结算函数，本任务文件授权不包含 `db.js`，留作后续。

---

## 5. 测试与回测

### 5.1 5 条新路由实机验收（8787）

`node tests/test_gap034_token.mjs` → **19/19 PASS**，其中 5 条新路由各一条：

- `GET /api/token/:id`
- `GET /api/token/search`（含按完整 `sk-` key 搜索）
- `GET /api/token/auto-groups`（`groups` 含 `default`，`max_count=5`）
- `POST /api/token/:id/key`
- `POST /api/token/batch/keys`

另验证：`PUT /api/token/` 全量更新（body id）、旧 `PUT /:id` 兼容、`POST /api/token/batch` 批量删除、`DELETE /:id`、7 类审计动作。

### 5.2 相关单测 / E2E

| 命令 | 结果 |
| --- | --- |
| `node tests/test_token_group.mjs` | 16/16 |
| `node tests/test_usage.mjs` | 29/29 |
| `node tests/test_model_limit.mjs` | 33/33 |
| `python3 tests/backtest_model_limit_e2e.py` | 18/18 |
| 内存 SQLite 执行 `schema.sql` | 4 列齐全，OK |

### 5.3 完整回测

```bash
python3 tests/backtest.py --mode local --base http://127.0.0.1:8787 --skip-retry-e2e
```

结果：**973/980 passed，7 failed**。

7 条失败与基线完全一致：

1. `oracle verifies session signature`（已知：oracle 硬编码旧 cookie 格式）
2. `self uid == oracle uid`
3. `oauth callback: oracle verifies session`
4. `pxr: previous_response_id reaches a same-wire Responses channel`
5. `pxr: chained request is billed once (consume log written)`
6. `pxr: the same cross-wire call without the reference reaches the channel`
7. `gemini-stream: fragmented functionCall args reach chat as one call`

基线 974/981 中的 981 = 980 + `backtest_retry_e2e` 子进程自检 1 条；本轮用 `--skip-retry-e2e` 避免该 E2E 重置共享 D1、影响并行会话，因此 973+1=974、980+1=981，**无新增失败**。

（先以 `--no-reseed` 跑过一次：970/980，失败恰为上述 7 条 + 3 条 `redeem seeded codes`——后者是未重置种子导致，重置后消失，进一步佐证无回归。）

---

## 6. 残留风险与后续

1. **`key_full` 明文**：与上游一致，但相较“仅哈希”是安全性下降。访问受登录用户 + 所有权过滤保护，且每次取 key 都写审计；若要更强，可改为服务端密钥加密存储（需要引入 Worker secret 管理，未在本任务授权范围）。
2. **自动分组/跨组重试**：字段与 API 已就绪，调度仍属 GAP-052。
3. **`model_limits_enabled` 生效位置**：relay 白名单判定仍是 GAP-035 范围；当前该开关只影响存储/回显，不影响实际拦截。
4. **`accessed_time` 更新**：需在 `db.js` 的 token 预扣/结算路径补写；本任务未授权修改 `db.js`。
5. **硬删除**：本地沿用既有硬删除；上游 GORM 为软删除（`deleted_at`）。批量删除的返回计数与可见行为一致，未新增 `deleted_at` 列。
