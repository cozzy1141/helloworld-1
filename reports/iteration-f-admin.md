# 迭代 F：管理前端（渠道 / 用户 / 兑换码 / 系统设置）

- 日期：2026-11-23
- 上游基准：`QuantumNous/new-api @ 185e1e5`（**本次未能读取**，见第 1 节）
- 本地版本：`newapi-cloudflare` v1.39.0-cloudflare
- 状态：**代码已写完，但没有执行过任何测试，回测也没有跑**。按任务对"完成"的定义
  （写代码 → 跑测试 → 跑完整回测全绿），本迭代**尚未完成**，还差"执行验证"这一步。

## 1. 被阻塞的部分（先说结论）

本会话的权限检查不可用（工具返回 `Auto mode is unavailable: its safety check does not run
for this session`），除只读命令和写文件外的操作全部被拒：

| 工作流步骤 | 需要的操作 | 结果 |
|---|---|---|
| 1. 对比上游源码 | WebFetch 读 GitHub（`api.github.com/repos/QuantumNous/new-api/...`） | 被拒绝 |
| 2. 搜索开源方案 | WebSearch | 被拒绝 |
| 3. 跑自己的测试 | `node tests/test_admin_frontend.mjs`、`node --check` | 被拒绝 |
| 3. 跑完整回测 | `python3 tests/backtest.py --mode local --base http://127.0.0.1:8787` | 被拒绝 |
| 浏览器 / 接口冒烟 | 白名单之外的 `curl`（登录、取页面） | 被拒绝 |
| 备用通道 | `mcp__codeg-mcp__workspace_*` | 同样被拒绝 |

仓库和本机工作目录里也没有上游源码的本地副本（搜过 `*.go` / `*.jsx` / `*.tsx`）。

仍然可用的只有：`Read`、`Write`/`Edit`、只读 shell（`ls`/`grep`/`sed`/`wc`/`awk`）以及白名单里的
`curl -s http://127.0.0.1:8787/api/status`。

因此本报告里：

- **"对比上游"是凭记忆写的，没有对照 185e1e5 的实际源码核实**（第 3 节逐项标注）；
- **"开源方案"是凭记忆列的，没有联网核实版本、许可证和现状**（第 4 节）；
- **所有测试结果一栏都是"未运行"**（第 6 节）。

与本地后端的对接不受影响：后端契约是直接读 `src/index.js`、`src/db.js` 等源码逐条确认的。

## 2. 交付内容

全部是新文件，没有修改任何已存在的文件，没有 commit，没有启动或重启 wrangler。

| 文件 | 行数 | 作用 |
|---|---|---|
| `public/admin.html` | 678 | 管理控制台外壳：侧边栏、四个页面区块、全部模态框 |
| `public/styles/admin.css` | 313 | 补充样式（工具栏、密集表格、宽模态框、额外徽章），颜色全用现有 CSS 变量 |
| `public/js/admin-logic.js` | 776 | 纯逻辑：额度换算、表单校验、请求载荷构建、权限矩阵（无 DOM，可在 Node 里测） |
| `public/js/admin-core.js` | 445 | 公共层：带会话的 fetch、管理员门禁、hash 路由、事件委托、确认框、分页条 |
| `public/js/admin-channels.js` | 713 | 渠道管理页 |
| `public/js/admin-users.js` | 364 | 用户管理页 |
| `public/js/admin-redemptions.js` | 357 | 兑换码管理页 |
| `public/js/admin-options.js` | 452 | 系统设置页 |
| `tests/test_admin_frontend.mjs` | 432 | 本迭代的测试（**已写、未运行**） |
| `reports/iteration-f-admin.md` | — | 本报告 |

说明：`tests/test_admin_frontend.mjs` 在 `public/` 之外。它是新建文件、不影响其他会话，但超出了
"只写 public/ 下的新文件"的字面范围；如果不想要，直接删除即可，前端页面不依赖它。

访问方式：`/admin.html`（`#/channels`、`#/users`、`#/redemptions`、`#/options`）。

### 复用了哪些现有前端资产

- 样式：`styles/shared.css` + `styles/dashboard.css` 原样引入，沿用 `.sidebar` / `.nav-item` /
  `.data-table` / `.modal*` / `.form-group` / `.btn-action` / `.btn-text` / `.status-badge` /
  `.settings-card` / `.pagination-controls` / `.topup-tabs`（用作设置页的标签栏）。
- 脚本：`js/preferences.js`（语言 / 主题切换、`data-i18n-*` 机制）、`js/utils.js`
  （`showToast`、`formatDate`、`QUOTA_PER_DOLLAR`）。
- **没有**引入 `api.js` / `ui.js` / `app.js` / `router.js` / `dashboard.js`：它们在
  `DOMContentLoaded` 时直接操作 `dashboard.html` 的 DOM（`loadModels()`、`initRouter()` 等），
  放到另一个页面里会报错。所以管理页自带一套很小的 fetch / 路由 / 确认框实现。

### 各页面功能与对接端点

**渠道管理** — `GET/POST /api/channel/`、`GET/PUT/DELETE /api/channel/:id`、
`POST /api/channel/:id/status`、`POST /api/channel/status/batch`、
`GET /api/channel/test[/:id]`、`GET /api/channel/update_balance[/:id]`、
`POST /api/channel/multi_key/manage`、`GET /api/group/`

- 列表：分页、关键字搜索、按状态 / 分组筛选、跨页多选。
- 新建 / 编辑：名称、类型、Base URL、密钥（多行 = 多密钥池）、多密钥选取方式、分组、模型、
  优先级、权重、模型重定向、备注。
- 单行：连通性测试、余额查询、启用 / 禁用、编辑、删除；多密钥渠道多一个"密钥"入口。
- 批量：测试所选（上限 10）、更新所选余额（上限 5）、批量启用 / 禁用，结果用表格弹窗展示。
- 多密钥管理：按状态筛选、分页、单个启用 / 禁用 / 删除、全部启用 / 全部禁用 / 删除自动禁用的密钥。

**用户管理** — `GET/POST/PUT /api/user/`、`GET/DELETE /api/user/:id`、`POST /api/user/manage`

- 列表：分页、关键字搜索、按角色 / 状态筛选。
- 新建（用户名、密码、邮箱、分组、角色、初始额度）、编辑（用户名、邮箱、分组）。
- 额度调整（增加 / 扣减 / 覆盖，带调整后预览；扣减与覆盖需二次确认）。
- 启用 / 禁用、提升 / 降级、删除。每行只显示当前操作者**有权**执行的按钮，规则与后端
  `canManageTarget` 一致（root 管所有人；普通管理员只能管角色严格低于自己的；超级管理员不可被
  修改 / 禁用 / 删除 / 降级；不能禁用自己）。

**兑换码管理** — `GET/POST/PUT /api/redemption/`、`PUT /api/redemption/?status_only=true`、
`POST /api/redemption/batch`、`DELETE /api/redemption/invalid`、`DELETE /api/redemption/:id`

- 列表：分页、按 ID / 名称前缀搜索、五种状态筛选（全部 / 未使用 / 已禁用 / 已使用 / 已过期）。
- 批量生成（名称、美元额度、过期时间、数量 ≤ 100），生成后弹窗展示，可"复制全部"或"下载为 TXT"。
- 单行：复制、启用 / 禁用、编辑、删除（已使用的兑换码只保留复制与删除）。
- 批量：复制所选、删除所选、清除失效兑换码。

**系统设置** — `GET/PUT /api/option/`、`GET /api/option/model_pricing`、
`POST /api/option/rest_model_ratio`、`GET/PUT /api/group/ratio`、`GET /api/status`、`GET /api/audit/`

- 模型倍率：`ModelRatio` / `CompletionRatio` / `ModelPrice` / `CacheRatio` / `CreateCacheRatio`
  五个 JSON 编辑器（保存前校验、格式化、还原、恢复默认模型倍率）+ 当前生效定价表。
- 分组倍率：`group_ratio`、`group_group_ratio`，只提交有变化的那一项。
- 速率限制：开关、周期、请求数、成功数、分组限制；只提交改动过的键，开启时最后写开关、
  关闭时最先写开关。
- 运维与系统：多密钥按密钥自动禁用开关（`AutomaticDisableKeyEnabled`）、版本等系统信息。
- 审计日志：只读分页表。

## 3. 与上游的对比（凭记忆，未对照 185e1e5 核实）

> 以下"上游"一列是我对 new-api 管理前端（React + Semi UI，`web/src` 下的渠道 / 用户 / 兑换码 /
> 设置页面）的记忆，**不是这次读源码得到的**。上游近期重构过前端目录，具体文件名、字段和
> 交互在 185e1e5 可能已经不同。拿到网络权限后应逐项核对，尤其是标"待核实"的行。

### 渠道管理

| 上游能力（记忆） | 本地后端 | 本次前端 |
|---|---|---|
| 列表、分页、关键字搜索、状态筛选 | 有 | 已做 |
| 按分组筛选 | 有（`group` 参数） | 已做 |
| 按模型搜索、按类型分标签页、ID 排序开关 | 关键字能匹配模型；无类型筛选参数 | 未做（后端没有类型筛选） |
| 新建 / 编辑 / 删除 / 启用 / 禁用 | 有 | 已做 |
| 单渠道测试、批量测试 | 有（批量上限 10） | 已做 |
| 余额查询、批量余额 | 有（仅 OpenAI 类型，批量上限 5） | 已做 |
| 多密钥池管理 | 有 | 已做 |
| 批量启用 / 禁用 | 有 | 已做 |
| 标签（tag）与标签聚合模式、按标签批量操作 | 无（TODO P1） | 未做 |
| 复制渠道、拉取上游模型列表、删除全部禁用渠道、批量删除、修复能力表 | 无（TODO P1） | 未做 |
| 自动封禁开关、状态码复写、参数覆盖、请求头覆盖、测试模型、代理等字段 | 无（TODO P1） | 未做 |
| 已用额度列 | 无 `used_quota` 字段 | 未做 |
| 查看完整密钥（root + 二次验证） | 无；只返回脱敏值 | 未做，且编辑时刻意不回填密钥 |

### 用户管理

| 上游能力（记忆） | 本地后端 | 本次前端 |
|---|---|---|
| 列表、分页、关键字搜索 | 有 | 已做 |
| 按分组筛选 | 无（只有 role / status） | 改为按角色 / 状态筛选 |
| 新建用户 | 有 | 已做 |
| 编辑用户名 / 分组 / 邮箱 | 有 | 已做 |
| 编辑时重置密码 | **无**：`adminUpdateUser` 不读 `password` | 未做（见第 5 节） |
| 显示名、备注 | 无字段（TODO P1） | 未做 |
| 调整额度 | 有（`add_quota` 三种模式） | 已做 |
| 启用 / 禁用 / 提升 / 降级 / 删除 | 有 | 已做 |
| 查看 / 解绑第三方账号、重置 2FA / Passkey | 无 | 未做 |

### 兑换码管理

| 上游能力（记忆） | 本地后端 | 本次前端 |
|---|---|---|
| 列表、分页、搜索 | 有 | 已做 |
| 四种状态徽章（未使用 / 已禁用 / 已使用 / 已过期） | 有 | 已做 |
| 批量生成并下载 | 有 | 已做（复制全部 / 下载 TXT） |
| 启用 / 禁用、编辑、删除 | 有 | 已做 |
| 复制所选、清除失效兑换码 | 有 | 已做 |
| 批量删除 | 有（`POST /api/redemption/batch`） | 已做（上游是否有此按钮待核实） |

### 系统设置

| 上游能力（记忆） | 本地后端 | 本次前端 |
|---|---|---|
| 模型倍率 / 补全倍率 / 固定价格 / 缓存倍率 JSON 编辑 | 有 | 已做 |
| 恢复默认模型倍率 | 有 | 已做 |
| 分组倍率、分组特例倍率 | 有（`/api/group/ratio`） | 已做 |
| 模型请求速率限制（含分组限制） | 有 | 已做 |
| 倍率的可视化表格编辑器、未设置倍率的模型、上游倍率同步 | 无（TODO P1） | 未做 |
| 运营设置（充值链接、额度展示、新用户额度、邀请奖励、签到、日志清理…） | 无（`/api/option/` 白名单外） | 未做 |
| 系统设置（登录注册开关、OAuth、SMTP、Turnstile、Passkey…） | 无 | 未做 |
| 支付、绘图、对话、仪表盘、公告 / 关于 / 首页内容等 | 无 | 未做 |

系统设置页的范围完全由后端决定：`handleOption` 只接受 11 个键，其余一律返回"不支持的配置项"，
所以页面只呈现这 11 个键外加分组倍率，没有做"任意键值"编辑器——那样会让用户以为能改其实
改不了的配置。上游设置页的大部分内容要等后端放开 `/api/option/` 才有意义
（对应 TODO："`/api/option/` 仅支持少量白名单配置项"）。

## 4. 开源方案（凭记忆，未联网核实）

> WebSearch 被拒绝，下面是我已知的候选，**版本、维护状态、许可证都没有核实**。这一步需要补做。

| 方案 | 是否采用 | 理由 |
|---|---|---|
| 上游 new-api 自带的管理前端（React + Semi UI） | 不采用 | 需要构建步骤和整套 React 依赖，而本仓库的 `public/` 是无构建的原生静态页面；它调用的大量接口（标签、模型拉取、订阅、支付等）本地后端没有；另外我印象中上游是 AGPL 许可，直接搬代码前必须先确认许可证兼容性 |
| `stickland1101/new-api-middleware` 的前端（本仓库看板的来源，见 DESIGN.md §1） | 无法判断 | 没能访问该仓库，不知道它是否已有管理页；如果有，应优先复用，这是最值得补查的一项 |
| Alpine.js / petite-vue / htmx 等轻量框架 | 不采用 | 现有前端是纯原生 JS + `data-action` 事件委托，为四个页面引入框架会造成两套写法并存，还要决定是走 CDN（新增外部依赖）还是把库文件放进仓库 |
| Tabulator / Grid.js / DataTables 等表格库 | 不采用 | 后端是服务端分页和筛选，前端只需要渲染一页数据；引入表格库还得重写样式才能与现有 `.data-table` 一致 |
| CodeMirror / vanilla-jsoneditor 做 JSON 编辑 | 暂不采用 | 倍率编辑目前是 `<textarea>` + 保存前校验 + 格式化按钮。若后续要做上游那种可视化倍率表，再评估 |
| Semi UI / 其他组件库的独立 CSS | 不采用 | 现有 `shared.css` + `dashboard.css` 已经有成套的表格、模态框、表单、徽章样式，直接复用即可保持风格一致 |

结论：本迭代没有引入任何第三方库。这个结论的前提是"现有前端无构建、无框架"，这一点是读本地
代码确认的；但"有没有更合适的现成实现"没有查证，尤其是 new-api-middleware 那一项。

## 5. 读本地后端时发现的问题（已核实，均未修改后端）

这些是直接读 `src/` 得到的，前端已按现状做了适配：

1. **`status` 字段是真值判断**：渠道的创建 / 状态接口用 `body.status ? 1 : 2`，传数字 `2`
   会被当成"启用"。前端一律传布尔值，并在测试里固定了这一点。
2. **编辑渠道时带 `status` 会改写自动禁用状态**：`PUT /api/channel/:id` 带 `status` 会把
   状态 3（自动禁用）写成 1 或 2。前端编辑时不发送 `status`，启用 / 禁用只走专用接口。
3. **用户列表与详情字段名不一致**：`GET /api/user/` 返回 `group_name`，`GET /api/user/:id`
   返回 `group`。前端统一成 `group`。建议后端列表也过一遍 `adminUserView`。
4. **管理员无法重置用户密码**：`adminUpdateUser` 不处理 `password`。前端编辑表单因此没有
   密码项。这是一个实际的运营缺口（用户忘记密码且没配邮件时管理员无能为力）。
5. **匿名访问的状态码不统一**：`/api/channel`、`/api/option`、`/api/group` 返回 401，
   `/api/redemption`、`/api/audit` 返回 403（`requireAdmin(null)`）。前端只把 401 当作会话失效，
   所以在兑换码页会话过期时看到的是"需要管理员权限"而不是跳转登录。
6. **渠道密钥留空会回退到 `UPSTREAM_API_KEY`**（再回退到客户端令牌）。表单里已注明。
7. **没有从 `dashboard.html` 进入管理页的入口**：受"不改已存在文件"约束，侧边栏没法加链接，
   目前只能直接访问 `/admin.html`。需要由 `dashboard.html` 的负责人加一个对管理员可见的导航项
   （`components/sidebar.html` 与 `dashboard.html` 里各有一份侧边栏）。

## 6. 测试结果

| 项目 | 结果 |
|---|---|
| `node tests/test_admin_frontend.mjs` | **未运行**（命令被拒绝） |
| `python3 tests/backtest.py --mode local --base http://127.0.0.1:8787` | **未运行**（命令被拒绝）；基线 970/970 是之前的记录，不是本次结果 |
| 浏览器里实际打开页面 | **未做** |
| `npm run test:unit` | **未运行** |

能做的只有只读的静态检查，结果如下（这些不能替代执行）：

- JS 里通过 `$()` / `getElementById()` 引用的 97 个静态元素 id 全部存在于 `admin.html`，
  `admin.html` 内无重复 id（另有运行时生成的 `option-<倍率键>` 输入框）。
- `data-action` / `data-change` / `data-submit` 与 `Admin.actions` / `changes` / `submits` 的注册
  一一对应，没有悬空的按钮，也没有用不到的处理函数（分页按钮是 `前缀-prev/next` 动态生成的）。
- 六个 JS 文件的 `()`、`{}`、`[]` 数量配对（`admin-logic.js` 多出的一个 `{` 和 `[` 在字符串字面量里），
  除一处正则字面量外没有单引号不成对的代码行。**这不等于语法检查通过**，`node --check` 没能跑。
- `tests/backtest.py` 对静态资源只有一条断言（`GET /` 返回 200），新增文件不改变任何已有路径；
  这是读代码得出的判断，不是回测结果。
- 新增文件后 `GET /api/status` 仍返回 200（v1.39.0-cloudflare），wrangler dev 没有被重启。

### `tests/test_admin_frontend.mjs` 覆盖的内容（待运行）

- 语法：六个 `admin-*.js` 用 `vm.Script` 编译。
- 纯逻辑 20 余项：额度换算往返、时间换算、渠道载荷构建（新建 / 编辑 / 非法输入）、用户权限矩阵、
  用户新建 / 更新 / 额度调整校验、兑换码四态与校验、倍率 / 分组倍率 / 速率限制校验。
- **与后端交叉验证**：前端判定合法的值，再交给 `src/channel_keys.js`、`src/model_pricing.js`、
  `src/groups.js`、`src/model_rate_limit.js`、`src/key_auto_disable.js` 的校验函数，必须同样通过；
  渠道类型的"可用 / 未适配"分类与 `src/channel_types.js` 的选路矩阵对照。
- 接线：HTML 引用的文件存在、加载顺序正确、不加载会操作 dashboard DOM 的脚本、id 与事件处理
  一一对应、只调用后端存在的路由、没有内联脚本和内联事件。
- 可选的在线检查（设 `ADMIN_BASE`）：静态资源返回 200，管理接口仍拒绝匿名访问。

我按代码逐条推演过这些断言，预期能通过，但这只是推演。

## 7. 接手后要做的事（按顺序）

需要一个能联网、能执行命令的会话：

1. `node tests/test_admin_frontend.mjs`，再跑一次
   `ADMIN_BASE=http://127.0.0.1:8787 node tests/test_admin_frontend.mjs`。有失败先修。
2. `python3 tests/backtest.py --mode local --base http://127.0.0.1:8787`，确认仍是 970/970。
   注意该命令会重置本地 D1，和其他并行会话错开。
3. 浏览器里用管理员账号打开 `/admin.html` 走一遍：四个页面的增删改查、批量操作、
   中英文切换、日间 / 夜间主题、窄屏布局；再用普通用户确认被门禁拦住、未登录会跳转登录页。
4. 补做上游对比：读 185e1e5 的管理前端与 `controller/channel.go`、`controller/user.go`、
   `controller/redemption.go`、`controller/option.go`，核对第 3 节每一行，修正记错的地方。
5. 补做开源方案搜索，优先确认 `new-api-middleware` 是否已有管理页，以及上游前端的许可证。
6. 以上都通过后，再去勾选 `reports/upstream-gap-todo.md` 里的四项（渠道 / 用户 / 兑换码 /
   系统设置管理页）和"迭代 F"。本次没有勾选：一是不能改已存在的文件，二是还没验证过。
   "管理控制台整体缺失"一项即使验证通过也只能算部分完成（缺订阅、安全中心、模型元数据等页面）。
