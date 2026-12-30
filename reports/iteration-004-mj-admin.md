# GAP-004 part 3 — Midjourney 管理视图与静态前端

基线分支：`migration/colab-20261126 @ fafadc7`（part 2 已合入），回测前 rebase 到 `6207a36`，推送前再次 rebase 到并行会话推进后的 `bc4006d`。上游对照：`QuantumNous/new-api @ 185e1e5`（只读抓取 `router/api-router.go`、`controller/midjourney.go`、`model/midjourney.go`、`middleware/access_token_routes.go`）。

## 1. 结论

在不改 part 1 提交路径和 part 2 轮询/计费逻辑的前提下，补齐了上游 `mjRoute` 的两个只读管理接口，并在本地静态前端新增「Midjourney 任务」页：

- `GET /api/mj/self`：登录用户自己的任务（UserAuth）；
- `GET /api/mj/`：管理员的全部任务（AdminAuth）；
- 两者均分页、按创建时间倒序、按状态/渠道/任务 ID 等过滤，字段直接投影 part 2 写入的 `task` 行；
- 管理页用原生静态 JS 调用上述接口，展示进度、结果链接、失败原因和计费状态，不引入任何前端框架。

## 2. 改动文件

| 文件 | 作用 |
| --- | --- |
| `src/relay/mj_admin.js`（新增） | 只读列表实现：`mjTaskView()` 把 `task` 行投影为上游 Midjourney DTO + 本地列（channel、billing、时间戳）；`listMjTasks()` 构造全绑定参数的 WHERE；`handleMjAdmin()` 只认 GET 与两个固定路径，其余返回 `null`。 |
| `src/index.js` | 在现有鉴权/路由链中接入 `handleMjAdmin(request, env, url, { currentUser, isAdmin })`；不改 MJ 代理前缀和轮询路由。 |
| `src/auth/access_token.js` | PAT 路由表新增 `GET /api/mj/self -> usage:read`、`GET /api/mj(/`) -> log:read`，与上游 `access_token_routes.go` 一致。 |
| `public/pages/midjourney.html`（新增） | 静态管理页：范围（我的/全部）、状态、渠道 ID、用户 ID、任务 ID 筛选，表格与分页控件。 |
| `public/js/mj-tasks.js`（新增） | 页面数据绑定：`fetchWithAuth` 调 `/api/mj/self` 或 `/api/mj/`，渲染进度条、图片/视频链接、失败原因、计费状态；403 时自动回落 self。 |
| `public/dashboard.html` / `public/js/router.js` / `public/js/ui.js` / `public/js/dashboard.js` / `public/styles/dashboard.css` | 按现有静态前端结构接入导航项、页面脚本、tab 初始化、刷新/翻页按钮和样式（复用 data-table/pagination/is-hidden 类）。 |
| `tests/test_gap004_mj_admin.mjs`（新增） | 20 项单测：分页/过滤/排序、self 隔离、管理员权限、行字段契约、PAT scope、只读计费边界、静态前端接口/渲染数据绑定（不含 DOM 细节断言）。已加入 `package.json` 的 `test:unit`。 |
| `tests/test_gap004_mj.mjs` | 仅更新 1 条断言：part 3 上线后未登录 `GET /api/mj/` 应从「part 3 未实现 → 404」变成 401；用例数仍为 26。 |

未新增数据库表、未改 `schema.sql`、未改 part 1/2 的提交或结算代码。

## 3. 与上游 @185e1e5 的对照

上游 `router/api-router.go::mjRoute` 注册 `GET /self`（UserAuth → `GetUserMidjourney`）与 `GET /`（AdminAuth → `GetAllMidjourney`）；`model.TaskQueryParams` 只有 `channel_id / mj_id / start_timestamp / end_timestamp`，`GetAllTasks/GetAllUserTask` 按 `id desc` 排序、按 `submit_time` 做时间过滤；`middleware/access_token_routes.go` 给这两个路由分配 `usage:read` / `log:read`。

### 采用（含等价变形）

1. 完全相同的路径、方法和鉴权层级：self 用会话身份（或 `usage:read` PAT），admin 额外要求 `role >= 10`（或 `log:read` PAT + 管理员身份）。
2. 分页沿用本地统一的 `pageFromUrl`（支持 `page/p`、`page_size/ps/size`，`page>=1`、page_size 上限 100），响应含 `page/page_size/total/items`。
3. 过滤参数全部是绑定参数，列名来自固定 allow-list；`mj_id` 同时匹配本地 `task_id` 与 `upstream_task_id`。
4. 上游 `Midjourney` DTO 的 `status / progress / fail_reason / channel_id / image_url / video_url / submit_time / start_time / finish_time / quota / properties` 由 `taskToDto()` + 本地列一起提供，并保留 `failReason/imageUrl/videoUrl` 驼峰别名。
5. 上游 `MjForwardUrlEnabled` 的图片转发等价于本地既有的 `/mj/image/:id`；页面只渲染接口返回的 http(s) 或本地代理 URL，不自行拼上游地址。

### 不采用（及原因）

1. 上游按 GORM `id desc` 排序、按 `submit_time` 过滤；本轮按任务要求用 `created_at DESC, id DESC`（对本仓库 MJ 任务，`created_at` 即提交落库时间），并把时间戳过滤也落到 `created_at`，保证与列表顺序一致。
2. 上游没有 `status / action / billing_state / user_id` 过滤；本轮按契约新增，其中 `user_id` 仅 admin 可用，self 视图显式忽略 URL 里的 `user_id`。
3. 上游 `midjourneys` 独立表 + `taskCache`；本地权威状态是共享 `task` 表（part 1/2 写入），再建一张表只会造成双写/不一致，所以只做只读投影。
4. 上游 React 管理页不照搬；本项目前端是本地静态 HTML/JS，按既有的 `pages/*.html + view-section + nav-item` 结构新增页面。

## 4. 接口语义

| 项 | `GET /api/mj/self` | `GET /api/mj/` |
| --- | --- | --- |
| 鉴权 | 会话或 `usage:read` PAT，401 | 会话或 `log:read` PAT 且管理员，未登录 401、非管理员 403 |
| 数据范围 | `user_id = 会话用户.id` | 全部 `platform='midjourney'` 行 |
| 分页 | `page` / `p`、`page_size` / `ps` / `size`，上限 100 | 同左 |
| 过滤 | `status`（逗号分隔）、`channel_id`、`mj_id` / `upstream_task_id`、`action`、`billing_state`、`start_timestamp`、`end_timestamp`；忽略 `user_id` | 同上，另可用 `user_id` |
| 排序 | `created_at DESC, id DESC` | 同左 |
| 响应 | `{ success, data: { page, page_size, total, items } }` | 同左，items 额外带 `username` |

行字段：`row_id / task_id / upstream_task_id / mj_id / user_id / channel_id / username(admin) / group_name / group_ratio / model_name / platform / status / progress / progress_value / imageUrl / videoUrl / failReason / fail_reason / properties.action / billing_state / quota / refunded_quota / quota_consumed / request_id / submit_time / start_time / finish_time / created_at / updated_at`。

## 5. 前端改动点

`dashboard.html` 侧栏新增 `data-nav="midjourney"`，router 增加同名路由，`ui.js` 的 `initializeTabData()` 在切入该 tab 时调用 `resetMjPage()`；`dashboard.js` 的 action 分发绑定 `mj-refresh / mj-prev / mj-next`；`mj-tasks.js` 在 `DOMContentLoaded` 绑定筛选控件变更，列表渲染只使用接口返回的数据（不猜域名、不写死 mock 数据）。管理员范围被 403 拒绝时前端把范围选择回退到 self 并提示，不会把普通用户挡在错误页。

## 6. 测试与回测

单测（rebase 到 `6207a36` 后重跑）：

```text
node tests/test_gap004_mj.mjs         -> GAP-004 MJ suite: 26 passed, 0 failed
node tests/test_gap004_mj_poll.mjs    -> GAP-004 MJ poll/billing suite: 20 passed, 0 failed
node tests/test_gap004_mj_admin.mjs   -> GAP-004 MJ admin suite: 20 passed, 0 failed
BASE=http://127.0.0.1:8963 npm run test:unit -> exit 0（含以上套件与全部既有套件）
```

新增管理套件覆盖：未登录 401、普通用户/admin 403/200、role 100 可访问、跨用户与跨平台隔离、分页与 `p/ps` 别名、page_size 上限、状态（含逗号列表）/渠道/用户/mj_id/时间戳/action/billing_state 过滤、`created_at DESC, id DESC` 顺序、行字段契约（含 `properties.action`、进度、图片/视频、失败原因、`billing_state`）、PAT scope（普通用户不能铸造 `log:read`，管理员可）、只读不写 quota/logs/admin_audit、非 GET 不由本模块认领、前端脚本编译与接口/渲染数据绑定断言（不校验 DOM 结构）。

隔离完整回测：

- 独立 worktree `/work/gap004-admin-wt`，端口 **8963**（inspector 8964），未触碰并行会话使用的 8787/8917 等实例；
- 全新 D1 状态 `/tmp/gap004-admin-bt-8963/.wrangler`：先 `wrangler d1 execute newapi-db --local --file schema.sql`，再 `python3 scripts/migrate.py --local`，最后 `python3 scripts/seed.py --local --reset`；
- `.dev.vars`（gitignored）：`GITHUB_OAUTH_MOCK=1`、`EMAIL_VERIFY_ENABLED=true`、`EMAIL_MOCK=1`、`JWT_SECRET=`（空值走 oracle 默认）；未打印任何真实凭据；
- 命令：`python3 tests/backtest.py --mode local --base http://127.0.0.1:8963 --no-reseed`；
- 结果：**993/1003 passed**（failed=10，skipped=0），与同步基线数量一致。

10 项失败与 part 1/part 2 基线逐条相同、无新增回归：9 项 `pxr:`（`previous_response_id reaches a same-wire Responses channel`、`Responses object echoes previous_response_id`、`chained request is billed once (consume log written)`、`stateless cross-wire conversion rejects previous_response_id (400)`、`the same cross-wire call without the reference reaches the channel`、`rejected stateful conversion writes no consume log`、`soft error is rendered in the client protocol envelope`、`unpriced model admitted when its channel names it (no offline echo)`、`unpriced model request is billed`）和 1 项 `gemini-stream: fragmented functionCall args reach chat as one call`。

HTTP 冒烟：`GET /api/mj/` 未登录 401；登录 admin 后 `/api/mj/?page=1&page_size=5&status=SUCCESS` 与 `/api/mj/self` 均返回 200 且结构正确；`pages/midjourney.html`、`js/mj-tasks.js` 静态资源 200。回测结束后已停止本轮 Worker，确认 8963/8964 端口释放；共享的 `reports/backtest-local.{json,md}` 已按原样恢复，未提交。

回测后又按并行会话的推进执行了一次 `git pull --rebase`（合入 pxr 修复与 GAP-029 测试），唯一冲突在 `package.json` 的 `test:unit` 行，已保留双方用例（本轮 `test_gap004_mj_admin.mjs` 与并行 `test_gap029_2fa_admin.mjs` 均在）；最终分支上 MJ 三个套件 66 项再次全绿。本轮代码与回测时相同，未覆盖他人改动。

## 7. 已知边界

1. 上游 `GetAllTasks/GetAllUserTask` 按 `id desc` 排序并用 `submit_time` 过滤；本轮按任务契约使用 `created_at DESC, id DESC`，对本地 MJ 任务 `created_at` 就是提交落库时间，但两列不保证在历史脏数据上完全一致。
2. 本地是单租户 D1，没有上游的 owner/tenant 维度；「本租户可见」等价于「admin 全量、普通用户按会话 user_id 过滤」。`/self` 永远忽略 URL 中的 `user_id`。
3. `status` 逗号列表最多取 20 个值，`page_size` 上限 100（沿用本地统一分页解析器）；超出部分静默截断/收敛，不报错。
4. `log:read` 是不可授予普通用户的管理员 scope；普通用户连铸造该类 PAT 都会被拒绝（403），管理员 PAT 仍需同时满足 `role >= 10`。
5. 只读接口仅做幂等 schema 检查（`CREATE TABLE IF NOT EXISTS` 语义），不写 quota、不写消费/退款日志、不写 admin_audit；`test_gap004_mj_admin.mjs` 对此有断言。
6. 前端按契约只做接口与渲染数据绑定的静态断言，没有引入浏览器/DOM 测试框架；图片/视频链接只接受 http(s) 或本地 `/mj/image/` 代理地址。
7. 本轮只更新了 part 1 套件里一条「part 3 未实现时 404」的断言为「未登录 401」，没有改任何提交、轮询或计费实现；part 1/part 2 的 46 项用例数不变且全绿。

GAP-004-PART3-DONE
