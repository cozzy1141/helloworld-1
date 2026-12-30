# Iteration 012 · 036 — 旧版计费面板 + 模型/厂商/预填分组管理

基线：上游 `QuantumNous/new-api` @ `185e1e5`；本地分支 `migration/colab-20261126`。
本迭代交付两个独立里程碑：

- **GAP-012** 旧版 OpenAI 计费面板兼容端点（已先行提交并推送）。
- **GAP-036** 模型元数据 / 厂商 / 预填分组管理 API（本提交）。

## 0. 环境核对

- `/work/newapi` 已确认为 git 仓库，分支 `migration/colab-20261126`。
- 起点 HEAD `710826d`（与远端一致，`git pull --ff-only` 校验）。
- 凭证仅通过 `git config credential.helper` 的 store 文件使用，未在任何输出/提交中出现。

## 1. GAP-012 — 旧版计费兼容端点

上游参考：`router/dashboard.go`。实现端点（TokenAuth + CORS）：

| 方法 | 路径 |
| --- | --- |
| GET | `/dashboard/billing/subscription`、`/v1/dashboard/billing/subscription` |
| GET | `/dashboard/billing/usage`、`/v1/dashboard/billing/usage` |

- 订阅对象：`object=subscription`、`has_payment_method`、`soft_limit_usd`、`hard_limit_usd`、`system_hard_limit_usd`、`access_until`。
- 用量对象：`object=list`、`total_usage`（美分），按 `start_date`/`end_date` 区间聚合。
- 限额语义：`DisplayTokenStatEnabled` 默认 true → token 范围；额度展示类型 USD/CNY/TOKENS；无限额度 token 上限 `1e8`。
- 鉴权失败统一为 OpenAI 错误信封 `{error:{message,type,code}}`（401 → `invalid_api_key`），而非仓库统一信封。
- 接线：`src/index.js` 在 `/api/*` 与 `/v1/*` 之间调用 `routeDashboardBilling`，未命中返回 null 继续原路由。
- 测试：`tests/test_dashboard_billing.mjs` 22 单元 + 24 e2e（`BILLING_E2E_BASE` 门控）全绿。
- 回测：993/1003，失败恰为基线 9 pxr + 1 gemini-stream，零新增回归。
- 提交：`a0c72e0 GAP-012: legacy dashboard billing compatibility endpoints`。

## 2. GAP-036 — 上游路由逐项对照

上游 `router/api-router.go`（models/vendors/prefill_group 组，均 `AdminAuth`）：

| 上游 | 本地实现 | 说明 |
| --- | --- | --- |
| `GET /api/models/` | ✅ | 分页列表 + `vendor_counts` + 派生字段 |
| `GET /api/models/search` | ✅ | `keyword`/`vendor`/`status`/`sync_official`/`square_state` |
| `GET /api/models/:id` | ✅ | 单条 + 派生 |
| `POST /api/models/`、`PUT /api/models/` | ✅ | 含 `status_only=true` 分支 |
| `DELETE /api/models/:id` | ✅ | `remove_from_channels`、root-only `remove_pricing` |
| `POST /api/models/delete` | ✅ | 批量删除 |
| `GET /api/models/sync_upstream/preview` | ✅ | 拉 basellm llm-metadata 三方对比 |
| `POST /api/models/sync_upstream` | ✅ | 源版本 + 逐条 `record_version` 冲突校验 |
| `GET /api/models/missing` | 保持 GAP-037 | **核实未重做**，路由置于本模块之前 |
| `GET /api/vendors/`、`/search`、`/:id` | ✅ | 分页 + `association=linked/unlinked` |
| `POST/PUT /api/vendors/`、`DELETE /:id` | ✅ | 大小写不敏感去重；被引用拒绝删除 |
| `POST /api/vendors/operations/preview`、`/operations` | ✅ | assign/merge/delete 两阶段 + 版本冲突 |
| `GET/POST/PUT /api/prefill_group/`、`DELETE /:id` | ✅ | `type` 过滤，`items` JSON |
| `/api/deployments/*`（19 条上游路由） | ✅ | AdminAuth；settings / test-connection / 列表 / 硬件 / 位置 / 副本 / 估价 / 集群名 / CRUD / 日志 / 容器全部落地 |

`/api/models/missing` 已由 GAP-037 的 `handleMissingModels` 提供；本迭代仅将其保留在原位置，未改动其实现。

## 3. 架构与 Workers 等价映射

新增模块（纯逻辑 + D1 CRUD，HTTP 层独立）：

- `src/model_meta.js` — 名称规则、endpoints/元数据校验、渠道派生、CRUD、软删除。
- `src/vendor_meta.js` — 厂商视图/版本哈希、搜索、CRUD、operations 预览/应用。
- `src/prefill_group.js` — 预填分组 CRUD。
- `src/model_sync_gap036.js` — 上游目录抓取、规范化、版本哈希、预览 diff、版本校验应用。
- `src/model_admin_schema.js` — 惰性建表（`CREATE ... IF NOT EXISTS`，按 DB 缓存一次）。
- `src/model_admin_route.js` — 鉴权/参数/响应封装，`claimsModelAdminPath` 认领四类前缀（含 `/api/deployments`）。
- `src/ionet_deployments.js` — io.net 企业版/公共版 HTTP client（可注入 `fetchImpl`）、`data` 信封解码、时间/价格/部署/容器映射与请求校验，逐项复刻上游 `pkg/ionet/*`。
- `src/option_registry.js` — 将两个 `model_deployment.ionet.*` 上游选项纳入 inventory/privacy/defaults，使管理端可通过既有 `/api/option` 配置开关与 API key。

上游能力 → 本地等价：

| 上游 | 本地 | 理由 |
| --- | --- | --- |
| `abilities` 表（路由连接） | `channels.models` 逗号串派生 | 本地无 abilities；与 `db.selectChannel` 口径一致 |
| GORM `UniqueIndex(... where deleted_at IS NULL)` | SQLite 部分唯一索引 | 软删除活动行唯一 |
| `metadataTransactional` 行锁/事务 | 顺序写入 + 版本冲突校验 | D1 无跨语句行锁；以版本哈希保证并发安全 |
| `RefreshPricing()` / `BumpSyncTopic()` | 不实现 | 本地无运行期定价缓存/多节点广播，每次请求读 D1 |
| `GetModelSupportEndpointTypes` / 适配器注册表 | `supported_endpoints` 取自身声明；`quota_types=[]` | 本地无对应注册表 |
| `strconv.ParseBool` | `parseBool`（1/t/true/yes…） | 行为兼容常见取值 |
| 分页 `p/page_size` + `ps/size` 兼容 + 上限 100 | `parsePageInfo` 逐条复刻 | 默认页大小 10 |

## 4. 复用调研（采纳/拒绝及理由）

- **采纳：上游 new-api 自身**（`185e1e5`）作为契约与逻辑的权威来源（路由、校验、版本哈希、operations 状态机）。这是最忠实的“复用”。
- **采纳：basellm/llm-metadata** 作为同步数据源（上游默认 `https://basellm.github.io/llm-metadata`，按 `zh/en/ja` 取 `api/i18n/<locale>/newapi/*.json`），不改其 schema，直接在本地规范化。
- **拒绝：引入 ORM/校验库**（如 Prisma/Ajv）。Workers 包体积与冷启动敏感；现有代码风格为手写 D1 语句，且同步/操作均需自定义版本语义，通用库反增复杂度。
- **拒绝：GORM 式事务/行锁**。D1 不支持交互式事务与 `SELECT ... FOR UPDATE`；用“先全量读 → 全量校验 → 再写”的两阶段 + 稳定哈希版本替代，等价满足并发冲突检测。
- **采纳（本次补做）：上游 `controller/deployment.go` + `pkg/ionet/*` 的纯 HTTP 契约**。不引入第三方 SDK：上游本身只用 `fetch`/`X-API-KEY`，本地以可注入 client 等价实现，避免新依赖与不可回测的轮询后台。
- 测试复用仓库现有 `tests/fake_d1_node_sqlite.mjs`（node:sqlite 模拟 D1），不新增依赖。

## 5. `/api/deployments/*`（本次补做，已实现）

上一版报告因“外部服务集成、无法离线回测”而推迟；本次按用户要求补齐，且**完全复用上游 185e1e5 的设计**而非自行发明：路由逐条对照 `router/api-router.go:428-450`，响应/映射逐条对照 `controller/deployment.go`，HTTP 细节对照 `pkg/ionet/{client,container,deployment,hardware,jsonutil,types}.go`。

已实现的上游路由（全部 `AdminAuth`，由 `handleModelAdmin` 的 `deployments` scope 认领）：

| 方法 | 路径 | 上游 controller |
| --- | --- | --- |
| GET | `/api/deployments/settings` | `GetModelDeploymentSettings` |
| POST | `/api/deployments/settings/test-connection`、`/api/deployments/test-connection` | `TestIoNetConnection`（显式 `api_key` 优先，否则用存储值） |
| GET/POST | `/api/deployments/`、`/api/deployments/search` | `GetAllDeployments` / `SearchDeployments` / `CreateDeployment` |
| GET | `/api/deployments/hardware-types`、`/locations`、`/available-replicas`、`/check-name` | `GetHardwareTypes` / `GetLocations` / `GetAvailableReplicas` / `CheckClusterNameAvailability` |
| POST | `/api/deployments/price-estimation` | `GetPriceEstimation`（请求字段归一化 / 金额换算与上游一致） |
| GET/PUT/DELETE | `/api/deployments/:id` | `GetDeployment` / `UpdateDeployment` / `DeleteDeployment` |
| PUT | `/api/deployments/:id/name` | `UpdateDeploymentName`（改名先查集群名可用性，冲突 409） |
| POST | `/api/deployments/:id/extend` | `ExtendDeployment` |
| GET | `/api/deployments/:id/logs`、`/containers`、`/containers/:container_id` | `GetDeploymentLogs` / `ListDeploymentContainers` / `GetContainerDetails` |

等价实现要点：

- 企业版/公共版 base URL、默认 `https://api.io.solutions/enterprise/v1/io-cloud/caas` 与 `https://api.io.solutions/v1/io-cloud/caas`，可用 `IONET_ENTERPRISE_BASE_URL` / `IONET_PUBLIC_BASE_URL` 覆盖；`X-API-KEY` 头、`data` 信封与原始文本日志分别处理（与上游各 handler 选用的 client 一致）。
- `settings`/两条 `test-connection` 在开关打开前即可用（上游同样不受 enable gate 限制）；其余路由要求 `model_deployment.ionet.enabled=true` 且 key 非空，否则上游同款 `NOT_ENABLED_MESSAGE`。
- 列表 `status_counts`、部署明细的时间/状态/用量字段、容器状态/事件/价格映射、可注入时间戳均复刻上游映射；`fetchImpl` 可在测试中替换，避免真实外部依赖。
- 配置面复用 `options` 表的上游键名，并将它们登记进 `option_registry`（`api_key` 为私有键），因此 `GET/PUT /api/option` 可配置，未配置时默认关闭。

仍**有意延期/不实现**的部分及理由：

- **管理前端部署页面与轮询刷新**：队列项只要求管理 API；上游 UI 属于另一仓库构建产物，本地静态面板未包含该页面，避免超出本 lane。
- **外部凭证托管/加密与第三方 SDK**：沿用上游明文 option + `X-API-KEY` 语义；引入 SDK/密钥库会改变配置契约并扩大攻击面，且与现有 `option_registry` 冲突。
- **后台任务补偿/异步状态对账**：上游同样是同步透传 io.net 状态，没有本地任务表；不凭空新增调度器。
- **日志 `follow` 长连接**：上游 `GetRawContainerLogs` 也是一次性返回文本；我们接受并透传 `follow` 参数但保持单次响应，不擅自引入 SSE 语义。

## 6. 验证

单元（离线，node:sqlite）：

- `tests/test_gap036_model_admin.mjs` 15/15：模型 CRUD/规则/派生/删渠道、厂商 CRUD/版本冲突/operations、预填 CRUD、同步预览/应用/冲突/unchanged、路由鉴权与 root-only 定价删除；新增 5 例覆盖部署选项登记、settings/enable gate/auth/connection test、列表/搜索/明细/状态聚合/上游错误透传、硬件/位置/副本/估价/重名校验、创建/更新/改名/续期/删除/容器/日志。`test:unit` 全链执行到本套件为 15/15。
- 同批其余离线套件全绿（gap034 等两款为需 8787 的既有 e2e，本环境不启动 8787，非回归）。

HTTP e2e（隔离 `wrangler dev`，端口 8837，全新 seed）：16/16
登录 → 建模型/查询/列表/搜索 → 建厂商/搜索 → assign 预览+应用 → 预填 CRUD → 删模型 → 删（已解绑）厂商 → 匿名 401。

全量回测（隔离端口 + 全新 D1 + `schema.sql` + 等价 migrate + seed，`--no-reseed`）：

| 代码快照 | 端口 | 结果 | 失败项 |
| --- | --- | --- | --- |
| 开工远端 head `cd20140280c1525d374c897c956bd59944aab0bc`（改动前） | `:8921` | **1004/1004** | 无 |
| 同快照未改动基线 worktree | `:8923` | **1004/1004** | 无 |
| 第一次 rebase 后的中间快照（父提交 `33eb23281d8f657c6df8b316e9cef8625065e252`） | `:8925` / 基线 `:8927`、完整 migrate `:8931` | 1002/1004 | 两项 `data/self` 失败，本 lane 与未改动基线逐字一致 |
| **最终实现（父提交 `34e9d5e88748393c5069926f47a9d60f2d48c04d`）** | `:8933` | **1004/1004** | 无 |
| **同一 `34e9d5e` 的同步未改动基线** | `:8935` | **1004/1004** | 无 |

rebase 期间其他 lane 先推送了 GAP-035/056（`33eb232`），该快照的 `data/self` 两项失败在未改动基线上逐字复现（属 `/api/data/*` 导出 lane，非本 lane 触及的文件，完整 `scripts/migrate.py --local` 复测亦一致）。随后远端合入 `fix(gap056): resolve dashboard usernames from users table on read`（`34e9d5e`），再次 `git pull --rebase` 并在最终父提交上重跑：**实现与同步基线均 1004/1004、失败项均为空**。全程未跨 lane 修改数据导出逻辑。

`npm run test:unit`（`BASE=http://127.0.0.1:8971` 独立全新状态）：执行到既有 `tests/test_gap029_2fa_admin.mjs` 出现 1 个失败（“same-second v1 cookies are stale”），在**未改动的基线 worktree**上单跑同一套件出现完全相同的 1 个失败，属先于本 lane 的时序敏感用例，非本次回归；其后的离线套件逐段补跑无新失败（subscription payment HTTP 段的失败来自 `PAYMENT_API_BASE` / `BILLING_MAINTENANCE_*` 等 dev vars 未注入的测试环境，非本 lane 改动）。

## 7. 已知偏差（有意简化）

1. 更新模型时保留 `sync_official`（上游 `UpdateModelMeta` 会把未传的 `sync_official` 覆盖为 0）；避免误封锁自动同步。
2. 不产生 `admin_audit` 管理审计行（上游 `recordManageAudit`）；本迭代聚焦 API 契约。
3. 建表采用惰性 `ensureModelMetaSchema`，未改 `schema.sql`（与 billing/auth 惰性 schema 一致，兼容旧库）。
4. `remove_pricing` 仅删除已持久化的 ratio 映射项（与上游 `mutateModelPricingOptions` 一致）；目录默认值不受影响。
5. `supported_endpoints` 仅来自自身声明；`quota_types` 恒为空（无适配器注册表）。
6. 部署 API 不落本地部署表：与上游一样每次请求透传 io.net 并映射响应；不生成 `admin_audit`（上游 deployments handler 同样不写审计）。
7. 部署时间戳兼容秒/毫秒/字符串并按需补 `Z`（上游 `parseFlexibleTime` 等价）；无法解析时回退当前时间。

## 8. 变更与提交

- `a0c72e0` GAP-012：旧版计费兼容端点。
- `78823e3` GAP-036：模型/厂商/预填分组管理 API。
- 本次补做提交批次：① 实现与测试（`src/ionet_deployments.js`、`src/model_admin_route.js`、`src/index.js`、`src/option_registry.js`、`tests/test_gap036_model_admin.mjs`）；② 证据与报告（本报告、两份 `reports/backtest-local.*` 回测留痕）。均 `git pull --rebase` 后推送到 `migration/colab-20261126`，未推送 main、未 force push。
- 主要文件：`src/model_meta.js`、`src/vendor_meta.js`、`src/prefill_group.js`、`src/model_sync_gap036.js`、`src/model_admin_schema.js`、`src/model_admin_route.js`、`src/ionet_deployments.js`、`src/option_registry.js`、`tests/test_gap036_model_admin.mjs`、`src/index.js`、`package.json`。

起点远端 head：`cd20140280c1525d374c897c956bd59944aab0bc`（开工前 `git ls-remote` 实测）。

GAP-012-036-DONE
GAP-036-DONE
