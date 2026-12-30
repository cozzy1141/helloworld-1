# GAP-055 审计（第一交付物，先于代码）

- 基准：`QuantumNous/new-api@185e1e5`（上游快照抽取到 `/tmp/up055/web/src`，只读参考），本地分支
  `migration/colab-20261126` @ `b870061`（`git pull --ff-only` 确认与远端 `git ls-remote` 头一致）。
- 开工前并发检查：远端头 = 本地头；工作区转录目录未发现其他 GAP-055 会话；无别的 agent 进程占用。
- 本地前端形态：`public/*.html` + `public/pages/*.html` + `public/js/*.js`，Worker 直接静态 serve；
  `public/js/router.js` 是 6 项 hash 路由，`public/admin.html` 是独立管理控制台（4 个 view）。
  **不移植 React/Vite**，只在现有静态结构上补齐页面与按钮→端点绑定。`src/` 只读，未改一行。

## 1. 上游页面清单 vs 本地落点（`web/src/routes/**`，185e1e5 共 66 个 route 文件）

| 上游页面 | 上游 section / 内容 | 本地落点 | 本地状态 |
|---|---|---|---|
| `/channels` | 渠道表、筛选、批量、密钥池、插件登录、优先级、上游更新检测 | `admin.html#view-channels` + `admin-channels.js` | 基本具备；缺 fetch_models / copy / 优先级拖拽 / 上游更新 / tag 运维入口 |
| `/users` | 用户表、搜索、额度/角色/分组、2FA/Passkey/OAuth 绑定管理 | `admin.html#view-users` + `admin-users.js` | 基本具备；缺 2FA/Passkey 重置、绑定查看、权限目录 |
| `/redemption-codes` | 批量生成、搜索、状态、删除失效 | `admin.html#view-redemptions` + `admin-redemptions.js` | 已覆盖（含分页、确认、错误提示） |
| `/system-settings/site/*` | basic / announcement / header-navigation / sidebar-modules / checkin / uptime-kuma / dashboard | `admin.html#view-options`（pricing/groups/ratelimit/ops/audit） | 部分；缺公告/站点/导航/签到/Uptime 页签 |
| `/system-settings/models/*` | model-pricing / model-deployment / claude / gemini / grok / common | `admin-options.js` 模型倍率 + 缺模型元数据页 | 部分；`model_admin_route.js` 后端已有，前端无入口 |
| `/system-settings/operations/*` | performance / logs / health / system-info / worker / update-checker | `view-options` ops/audit 两页签 | 部分；`performance/*`、`system-task/*`、`system-info/*` 无入口 |
| `/system-settings/security/*` | auth / passkey / ssrf / bot-protection / email / oauth / custom-oauth / api-info | 无 | 缺页面 |
| `/system-settings/request-policies/*` | global / behavior / rate-limit / token-limits / routing | `view-options` ratelimit | 部分；request_policy 读写无入口 |
| `/system-settings/billing/*` | payment / currency / quota / subscription | `balance.html` + `admin-options.js` 分组倍率 | 部分 |
| `/system-settings/auth/*`, `/content/*` | 注册登录、验证码、FAQ、隐私协议、公告 | `login.html` / `reset-*.html` / `/api/notice` 等后端 | 部分；无管理页 |
| `/security` | 改密、账号绑定、Passkey、2FA、会话、访问令牌、隐私 | `pages/settings.html`（仅改密 + 只读账户信息） | 主要缺失 |
| `/profile` | 账户资料、通知设置、签到日历、语言偏好、侧栏模块 | `pages/settings.html` + `dashboard.html` 签到卡 | 部分 |
| `/dashboard/$section` | overview / models / flow / users（管理员） | 无数据看板；`dashboard.html` 是用户控制台 | 缺页面；`/api/data*` 后端已有 |
| `/models/$section` | metadata / vendors / deployments（管理员） | `pages/models.html` 只是用户模型广场 | 缺管理页；后端 metadata/vendors 已有，deployments 后端无 |
| `/usage-logs/*`, `/audit` | 调用日志、明细、审计日志 | `pages/logs.html`（self）+ `admin-options.js` audit | 部分；管理员全量日志页无入口 |
| `/keys` | 令牌 CRUD、批量、key 揭示 | `view-tokens` + `ui.js` | 基本具备 |
| `/wallet` | 余额、充值、订单、邀请 | `pages/balance.html` + `pages/aff.html` | 基本具备（第三方支付受后端开关限制） |
| `/subscriptions`, `/task-plugins`, `/request-processing`, `/setup` | 订阅、任务插件、请求处理、向导 | 无 | 本轮不做（见§5） |
| `/playground`, `/chat/*`, `/chat2link` | 对话/Playground | 无 | GAP-011，另有任务 |
| `/pricing/*`, `/rankings`, `/about`, `/privacy-policy`, `/user-agreement` | 公开定价/排行/协议页 | 后端 `/api/pricing`、`/api/rankings`、公告类端点已有；无独立页面 | 缺页面（本轮低优先级） |
| `(auth)/*`, `oauth/*` | 登录/注册/找回/OAuth 回调 | `login.html`、`oauth-callback.html`、`reset-*.html` | 已覆盖主要路径 |

## 2. 按钮 → 端点对照（按优先级）

图例：✅ 已绑定且端点存在；⚠️ 有端点但无 UI 入口；❌ 本地无对应端点，不能做按钮。

### ① 渠道（`admin-channels.js`）
| 上游动作 | 端点 | 本地 |
|---|---|---|
| 列表 / 搜索 / 过滤 | `GET /api/channel`, `/api/channel/search` | ✅ |
| 新增 / 编辑 / 删除 | `POST/PUT /api/channel/`, `DELETE /api/channel/:id` | ✅ |
| 启停 / 批量启停 | `POST /api/channel/:id/status`, `/api/channel/status/batch` | ✅ |
| 测试 / 余额 / 批量测试 / 批量余额 | `GET /api/channel/test[/:id]`, `/api/channel/update_balance[/:id]` | ✅ |
| 多密钥池管理 | `POST /api/channel/multi_key/manage` | ✅ |
| 批量修正 / 批量删除 / 标签批量 | `POST /api/channel/fix`, `DELETE /api/channel/disabled`, `POST /api/channel/batch[/tag]`, `PUT /api/channel/tag` | ⚠️ 后端有，UI 无入口 |
| 优先级排序 / 运维状态 / 默认 Base URL | `GET/PUT /api/channel/priority/*`, `/api/channel/ops`, `/api/channel/default_base_urls` | ⚠️ |
| 上游变更检测 / 应用 | `POST /api/channel/upstream_updates/{detect,detect_all,apply,apply_all}` | ⚠️ |
| 拉取上游模型 / 复制渠道 | `GET /api/channel/fetch_models/:id`, `POST /api/channel/copy/:id` | ❌ 本地路由表无 |
| 插件登录 / Codex / Ollama / VLLM / SGLang | `/api/channel/{plugin_login,codex/*,ollama/*,...}` | ⚠️ 后端部分有，UI 无入口 |

### ② 用户（`admin-users.js`）
| 上游动作 | 端点 | 本地 |
|---|---|---|
| 列表 / 搜索 / 过滤 / 分页 | `GET /api/user/`, `/api/user/search` | ✅（列表内 keyword/status/role，未用 search 专用端点） |
| 新增 / 编辑 / 删除 | `POST/PUT /api/user/`, `DELETE /api/user/:id` | ✅ |
| 启停 / 升降级 / 调整额度 | `POST /api/user/manage` | ✅ |
| 重置 2FA / Passkey、OAuth 绑定管理 | `DELETE /api/user/:id/2fa`, `/api/user/:id/reset_passkey`, `GET|DELETE /api/user/:id/oauth/bindings[/:pid]` | ⚠️ |
| 权限目录 | `GET /api/authz/catalog` | ⛔ 实测 404（库函数未接线），不做按钮 |

### ③ 兑换码（`admin-redemptions.js`）
| 上游动作 | 端点 | 本地 |
|---|---|---|
| 列表 / 搜索 / 分页 | `GET /api/redemption/`, `/api/redemption/search` | ✅ |
| 新增 / 编辑 / 删除 / 批量删除 / 清失效 | `POST/PUT /api/redemption/`, `DELETE /api/redemption/:id`, `POST /api/redemption/batch`, `DELETE /api/redemption/invalid` | ✅ |

### ④ 设置 / 个人资料（`pages/settings.html`, `app.js`）
| 上游动作 | 端点 | 本地 |
|---|---|---|
| 读取资料 / 改密 | `GET /api/user/self`, `PUT /api/user/self` | ✅ |
| 资料字段编辑（display_name 等） | `PUT /api/user/self` | ❌ UI 只读展示 |
| 通知/隐私偏好（通知方式、额度阈值、IP 记录等） | `PUT /api/user/self` 的 `setting` 对象补丁（实测 200）；独立 `PUT /api/user/setting` 实测 404 未接线 | ❌ UI 无入口；本轮走前者 |
| 签到 | `GET /api/user/checkin` + `/api/user/checkin?month=` | ✅（dashboard 签到卡） |

### ⑤ 安全中心（`features/security/**`）
| 上游动作 | 端点 | 本地 |
|---|---|---|
| 会话列表 / 撤销单项 / 撤销其他 | `GET /api/user/sessions`, `DELETE /api/user/sessions/:sid`, `POST /api/user/sessions/revoke-others` | ⛔ 实测 404：`src/auth/session.js` 有库函数，但 `src/index.js` 未接线；禁止改 `src/`，本轮不做按钮 |
| 访问令牌目录 / CRUD | `GET /api/user/access_tokens[/catalog|/scopes]`, `POST/PATCH/DELETE /api/user/access_tokens[/:id]` | ✅ 实测 200；本轮建页 |
| 2FA 状态 / 设置 / 启停 / 备份码 | `GET|POST /api/user/2fa/{status,setup,enable,disable,backup_codes}` | ✅ 实测 200；本轮建页 |
| Passkey 注册 / 校验 / 删除 | `/api/user/passkey[/register/*|/verify/*]` | ⛔ 实测 404：仅 `src/auth/passkey_http.js` 库函数，主路由未接线；本轮不做按钮 |
| 账户绑定 / 注销 | `GET /api/user/oauth/bindings`（⛔ 404，未接线）, `DELETE /api/user/self`（✅ 200） | ⚠️ 只做已接线的注销入口 |

### ⑥ 模型定价与元数据（`features/models/**`, `features/model-pricing/**`）
| 上游动作 | 端点 | 本地 |
|---|---|---|
| 模型倍率读写、预览、转换、问题列表 | `GET /api/option/model_pricing[/issues]`, `POST /api/option/model_pricing/{convert,preview}` | ⚠️ 仅基础读写 |
| 定价源同步 | `GET /api/pricing/sync/sources`, `POST /api/pricing/sync/{fetch,apply}` | ❌ UI 无入口 |
| 模型元数据 CRUD / 状态 / 搜索 / 缺失 | `GET|POST|PUT|DELETE /api/models/`、`/api/models/search`、`/api/models/missing` | ⚠️ 后端有（列表须带尾斜杠，裸 `/api/models` 被用户看板路由接管），UI 无入口 |
| 厂商 CRUD / 操作预览 | `/api/vendors[/...]` | ⚠️ 后端有，UI 无入口 |
| 预填分组 CRUD | `/api/prefill_group[/:id]` | ⚠️ |
| 上游元数据同步预览 / 应用 | `GET /api/models/sync_upstream/preview`, `POST /api/models/sync_upstream` | ❌ UI 无入口 |
| 部署（容器） | `/api/deployments/*` | ❌ 本地后端无端点（不造按钮） |

### ⑦ 看板 / 日志
| 上游动作 | 端点 | 本地 |
|---|---|---|
| 配额数据 / 用户维度 / 流量 | `GET /api/data`, `/api/data/users`, `/api/data/flow`, `/api/data/self`, `/api/data/flow/self` | ❌ 无管理员看板 UI |
| 用户日志 / 导出 / 统计 | `GET /api/log/self`, `/api/log/self/export`, `/api/log/self/stat` | ✅ 基础列表和 NDJSON 导出；统计卡无 |
| 管理员日志 / 清理 / 预览 | `/api/log`, `/api/log/export`, `/api/log/stat`, `/api/log/cleanup[/preview]` | ⚠️ 仅审计页 |
| 运行时间 / 排行 / 性能 | `/api/uptime/status`, `/api/rankings`, `/api/perf-metrics` | ⚠️ 无 UI |

## 3. 审计结论

- 现有页面的 **所有** `data-action` / `data-submit` / `data-change` 均有 JS handler，且调用真实存在的端点；
  未发现“点了没反应”的死按钮。问题主要是 **页面/页签缺失与后端端点无入口**。
- 经隔离实例实测：可达 200 的包括 `2fa/*`、`access_tokens*`、模型 `/api/models/` 与 `/api/models/search`、
  `vendors/`、`prefill_group/`、`data*`、`option/request_policy`、`pricing/sync/*`。
- 实测 **404 未接线（仅在库中定义）**、因此本轮不做按钮：`/api/user/sessions*`、`/api/user/passkey*`、
  `/api/user/oauth/bindings`、`/api/authz/catalog`、`PUT /api/user/setting`。
- 本地后端**不存在**、因此本轮不做按钮的端点：`/api/channel/fetch_models/*`、`/api/channel/copy/:id`、
  `/api/deployments/*`、`/api/task_plugin_options`、`/api/request_plugin/instances`、`/api/custom-oauth-provider/*`。
- 静态站本身的已知 UI bug：`ui.js:switchTab()` 用 `onclick` 属性判断导航高亮，而 HTML 用的是 `data-nav`，
  导致侧栏 active 状态永远不更新（本轮已修）。
- `api.js:DISPLAY_DIVISOR = QUOTA_PER_DOLLAR * 2` 初看与 `$1 = 500000 quota` 约定不一致；
  对照上游 `web/src/features/pricing/lib/price.ts` 的 `calculateTokenPrice()`（返回 `model_ratio * 2` 作为 USD/M）
  后确认该 `*2` 除数正是抵消展示公式里的 `*2` 并将 quota 换算成每百万 token 的 USD，代码保持不变。

## 4. 实施顺序

1. 修导航高亮 / 单价显示等“现有看板数据正确”问题；
2. 个人设置补齐资料与偏好；
3. 安全中心页（会话/令牌/2FA/Passkey/隐私）；
4. 管理端模型元数据与倍率同步页；
5. 渠道 / 用户 / 设置页的“后端已有但无入口”按钮按端点逐项补；
6. 管理员数据看板（只读，先不做流式化）。

## 5. 本轮明确不做（后续清单）

- Playground / Chat（GAP-011，另有任务）。
- i18n 七种语言：本轮保证中文完整，保留现有 zh/en 标注，不新增语种。
- 主题切换：若时间有余再做，不作为验收项。
- 需要新增后端端点才能工作的 UI：渠道 fetch_models/copy、deployments 容器、任务插件市场、自定义 OAuth provider、
  请求插件实例、订阅支付第三方回调、Setup 向导。
- 看板流式化：本轮只保证 `/api/data*` 数据正确；SSE/流式留后续。
