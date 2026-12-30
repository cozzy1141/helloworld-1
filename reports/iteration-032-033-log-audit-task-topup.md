# iteration-032-033 · GAP-032 日志/审计/任务查询 + GAP-033 充值订单管理

- 分支：`migration/colab-20261126`
- 上游基准：`QuantumNous/new-api@185e1e51a0110b09098f466cebbdf4633cea2855`
- 本地：`/work/newapi`
- 回测基线：**993/1003**（固定失败：9 个 `pxr` + 1 个 `gemini-stream`）
- 提交：GAP-032 `1d43f51`；GAP-033 与本报文同提交

---

## GAP-032 · 日志 / 审计 / 任务查询补充

### 1. 上游对照与本地差距

| 上游路由（api-router.go） | 上游鉴权 | 本地改动 |
| --- | --- | --- |
| `GET /api/log/self/search` | UserAuth + SearchRateLimit | 复用现有 `handleLog` 的 self 分支，与 `/api/log/self` 同实现 |
| `GET /api/log/search` | AdminAuth | 本地原本已由 `/api/log/` 承接，未改 |
| `GET /api/audit` | AdminAuth + `AuditRead` | 新增精确路径分发；此前只有 `startsWith('/api/audit/')`，精确 `/api/audit` 会 404 |
| `GET /api/audit/self` | UserAuth | 新增；按 `operator_id = 当前用户` 查询 `admin_audit` |
| `GET /api/log/channel_affinity_usage_cache` | AdminAuth | 新增；读 KV，命中缺失时返回上游全零统计结构 |
| `GET /api/task/self` | UserAuth | 新增；读本地 `task` 表，按 `user_id` 限定 |
| `GET /api/task` | AdminAuth | 新增；管理员分页/筛选/用户名回填 |
| `GET /api/task/:task_id/artifacts` | UserAuth | 新增；管理员可看任意任务，普通用户只能看自己的 |

新增模块 `src/gap032.js`，并在 `src/index.js` 的分发链中放在 `/api/log/`、`/api/audit/` 前缀之前。没有改动任何既有查询模块的 SQL。

### 2. 审计权限的折中（GAP-024 未完成）

上游 `service/authz/resources_audit.go` 中 `AuditRead` **没有 DefaultRoles**，因此默认只有 root 能读。本地 `src/auth/authz.js` 已收录 `audit:read`（`defaultRoles: []`），但 `can()` 尚未接入路由，RBAC 属 GAP-024。

本次采用现有 admin 鉴权模式：`GET /api/audit` 与其它管理接口一样使用 `requireAdmin`（role ≥ 10）。差异是 **本地 admin 也能读，上游默认仅 root**。没有新建权限表，没有伪造 `AuditRead` 位；等 GAP-024 接线时把该路由切到 `can(env, user, 'audit:read')` 即恢复上游默认。

`/api/audit/self` 只读本地唯一的审计表 `admin_audit`，等价于上游 `audit_logs` 的 actor 过滤；普通用户通常为空。上游独立的 `audit_logs` 表和登录/令牌审计写入尚未实现，不在本任务范围。

### 3. 频道亲和缓存

- 参数：`rule_name`（必填）、`key_fp`（必填）、`using_group`（可选）。缺失时返回 400 `missing param: ...`。
- KV key：`affinity:usage:<rule>:<group>:<fp>`（URL 编码）。
- 命中时对齐上游 `ChannelAffinityUsageCacheStats` 的字段并钳制负数；未命中/无 KV 返回全零结构，不伪造数据。
- 本地尚无写入方（GAP-051），所以当前实际总是零值；管理员可借此先验证面板契约。
- token 指纹长度、rule 存在性等上游强校验依赖亲和规则存储（GAP-051），未在此硬编码。

### 4. 任务查询与产物

- 数据源为 iteration D 的 `task` / `task_artifact` 表（`src/tasks/store.js`），按需 `ensureTaskSchema`。
- DTO 对齐上游 `relay.TaskModel2Dto` 消费的键：`task_id/platform/user_id/group/channel_id/quota/action/status/fail_reason/*_time/progress`（字符串）/`properties`/`data:null`。
- self 视图把 `channel_id` 置 0（上游隐私行为）；管理员列表回填 `username`。
- 筛选：`platform/task_id/action/status/start_timestamp/end_timestamp`；管理员额外 `channel_id/user_id`。
- 产物接口只在 `SUCCESS` 时返回 `{key,type,mime_type,content_url}`；`content_url` 指向本地已存在的 `/v1/tasks/{id}/artifacts/{aid}/content`。非本人任务返回 404 `Task not found`（管理员例外）。
- `progress` 为字符串、`data` 为 null 均是上游列表 DTO 的行为，避免 dashboard 解析差异。

### 5. 测试与回测

- `tests/test_gap032.mjs`：17/17（分页、DTO、用户/管理员筛选、审计、亲和 key/命中/零值、产物、所有权）。
- `tests/test_gap032_e2e.mjs`：17/17（隔离 `wrangler dev :8793` + 全新 D1 seed）。
- 全量回测：**993/1003**，失败集合与同步基线完全一致（9 pxr + 1 gemini-stream），零新增回归。

### 6. 回测工具自身的已知问题

`tests/backtest.py:4108` 引用了从未定义的局部变量 `hdd`（`fb5aa19c` 引入检查，`b5664cb` 快照把定义块替换成 gemini 分组用例时丢失），全量运行到 channel-health 会抛 `NameError`。这是快照遗留问题，与本次代码无关。为完成验收，使用了一份**未提交**的临时副本（仅在原位置补回 `GET /api/channel/{h_good}` 取 `hdd` 的三行），在全新 seed 上跑完并得到 993/1003；仓库内 `tests/backtest.py` 未修改。

---

## GAP-033 · 用户充值订单管理

### 1. 已完成并验证的部分

| 上游路由 | 本地状态 | 验证 |
| --- | --- | --- |
| `GET /api/user/topup`（AdminAuth，分页 + keyword） | GAP-014 已实现 | 管理员 200、普通用户 403、未登录 401；`keyword/status/payment_provider/user_id` 过滤与 `stats` 聚合 |
| `POST /api/user/topup/complete`（AdminAuth，`trade_no`） | GAP-014 已实现 | 未登录 401、普通用户 403、未知订单 200+`success:false`（不 500）；单元测试覆盖幂等、渠道校验、钱包上限回滚 |

### 2. 本次修复

1. **分页默认值错误（真实 parity bug）**
   `src/billing/util.js::parsePagination` 原实现使用 `qp.get('page_size') ?? ...`；`URLSearchParams.get` 对缺失键返回 `null` 而非 `undefined`，`toInt(null)` 得 0，再被 clamp 成 1。结果 `GET /api/user/topup` 与 `/api/user/topup/self` 缺省只返回 1 条，而上游 `common.ItemsPerPage` 是 10。已改为显式丢弃 `null/undefined/''`，默认 10、上限 100，并保留 `p/page`、`page_size/ps/size` 别名。

2. **凭据泄露清理（安全）**
   `src/billing/index.js` 的 `GET /api/user/topup` 分支曾写入：
   `globalThis.__lastAdminTopup = JSON.stringify({ ..., envAdmin: env.ADMIN_PASSWORD, ... })`，
   且 `/api/__runtime_info` 把它原样返回。即使主 router 未挂载该调试路由，验证 worker 会挂载，属于可触达的凭据泄露。已删除赋值与返回字段；同时不再把 `lastWebhook`（含 webhook 签名头/报文片段）放入运行时信息响应。主 router 上 `/api/__runtime_info` 仍为 404。

3. 新增 `tests/test_gap033_topup.mjs`：7/7，覆盖计费额度、重复订单号、幂等补单、渠道不匹配、30 天 self 窗口、管理员过滤/统计、默认分页、运行时信息不含凭据。
4. 新增 `tests/test_gap033_e2e.mjs`：9/9（同一隔离 worker，全新 seed）。
5. 既有账单单元套件 `tests/test_subscription_payment_unit.mjs`：35/35，确认分页修复未破坏发票等路径。

### 3. OAuth 绑定管理（依赖 GAP-027，未实现）

上游相关路由全部建立在自定义 OAuth provider / user binding 表之上：

- `GET /api/user/oauth/bindings`
- `DELETE /api/user/oauth/bindings/:provider_id`
- `GET /api/user/:id/oauth/bindings`
- `DELETE /api/user/:id/oauth/bindings/:provider_id`
- `DELETE /api/user/:id/bindings/:binding_type`

`controller/custom_oauth.go::buildUserOAuthBindingsResponse` 只遍历 `GetUserOAuthBindingsByUserId` + `GetCustomOAuthProviderById`，没有自定义 OAuth 配置就没有可返回的绑定。本地 GAP-027 尚未做（provider 注册、binding 表、登录/绑定回调都不存在），因此本任务**没有硬造**空接口或假表；等 GAP-027 落地后按上表直接接线即可。

---

## 可复用方案与取舍

| 候选 | 采用 | 理由 |
| --- | --- | --- |
| 上游 Go controller/model/DTO | ✅ 行为基准 | 路由、分页、DTO 字段、审计 actor 过滤逐项对照 |
| 本地 `handleLog` / `normalizePaging` / `admin_audit` | ✅ 复用 | 避免重复实现日志分页与审计存储 |
| 本地 `src/tasks/store.js` + `/v1/tasks/.../content` | ✅ 复用 | 任务与产物已有 D1 模型和下载路由 |
| 本地 KV `affinity:usage:*` | ✅ 复用 | GAP-051 写入方的自然读取端 |
| Cloudflare Workers Logs / 外部日志 SaaS | ❌ 不采用 | 本任务是 D1 内已有日志/审计的查询 parity；引入外部 sink 会改变数据源与权限模型 |
| 通用分页/审计 npm 库 | ❌ 不采用 | 偏移分页与固定表结构已由本地工具覆盖，新增依赖只会扩大 Worker bundle |
| 自建权限位/新审计表 | ❌ 不采用 | 明确要求不凭空发明权限表；RBAC 属 GAP-024，独立审计表属后续接线 |

参考（选型时检索）：
- [Cloudflare D1 文档索引](https://developers.cloudflare.com/llms.txt?ref=ppc.land)
- [Cloudflare Workers 可观测性](https://workers.cloudflare.com/zh-cn/developer-platform/products/workers/)
- [Cloudflare D1 查询优化实践](https://blog.rxliuli.com/p/8b37a7e055664884b0c83014edb89e78/)

---

## 验收结论

- GAP-032：8 条路由全部可用；审计权限按现有 admin 模式折中并记录；亲和缓存读取端完成；任务/产物 DTO 对齐。
- GAP-033：充值订单管理两条路由确认可用，修复默认分页 1→10 与凭据泄露；OAuth 绑定明确阻塞于 GAP-027。
- 全量回测两次均为 **993/1003**，失败与同步基线完全一致，零新增回归。
- 隔离 `wrangler dev` 使用独立端口 8793 与全新 seed，运行后已停止并清理；未触碰 8787 或他人进程。

GAP-032-033-DONE（含 GAP-033 OAuth 绑定子集：随 GAP-027 落地，`src/auth/oauth_supplement.js` 的 `user_oauth_bindings`/`bindingsFor` 与 `/api/user/oauth/bindings` 路由，`tests/test_gap033_oauth_subset.mjs` 在 `test:unit` 链内并通过；本文 §3「阻塞于 GAP-027」为当时状态的历史记录）