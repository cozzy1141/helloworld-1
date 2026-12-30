# GAP-011 · `/pg/chat/completions` Playground

## 1. 上游对照与范围

- 队列条目：`reports/upstream-gap-queue.md` GAP-011；对照上游
  `QuantumNous/new-api@185e1e51a0110b09098f466cebbdf4633cea2855`。
- 上游 `router/relay-router.go`：`/pg` 组挂 `RouteTag("relay")`、
  `SystemPerformanceCheck()`、`UserAuth()`、`Distribute()`，**不挂**
  `ModelRequestRateLimit`；`POST /chat/completions` → `controller.Playground`。
- 上游 `controller/playground.go`：拒绝 access token，由登录用户缓存解析
  `usingGroup`，临时构造 `{UserId, Name: playground-<group>, Group: usingGroup}`
  的**内存 token**，调用 `SetupContextForToken` 后进入普通 `Relay`。
- 上游前端 `playground/src/constants.ts` / `payload-builder.ts` / `index.tsx`：
  端点 `/pg/chat/completions`、`/api/user/models`、`/api/user/self/groups`；
  默认 `stream: true`、`temperature`/`top_p`/惩罚项受勾选开关控制，
  `max_tokens`/`seed` 默认关闭。本地 `/api/user/groups` 才是已接线的分组列表
  端点，因此页面使用本地真实路由，而不是照抄上游路径。
- 本分支为 Cloudflare Workers（D1 + Workers Assets + 静态 JS，GAP-055）实现，
  不移植 React/Vite，不新增依赖，不改 `main`。

## 2. 实现

后端（新增 `src/playground.js`，最小改动 `src/index.js`、`src/billing.js`）：

- `POST /pg/chat/completions` 走 `currentUser()` 会话/PAT 解析中的**会话身份**；
  `Authorization: Bearer pat-…` 明确 403（对齐上游 access-token 拒绝），
  无会话返回 OpenAI 形状 401；OPTIONS 预检 204。
- 校验 `model` 在定价目录中、`messages` 非空且角色/内容合法、`group` 属于
  用户可用分组；错误统一为 `{error:{message,type,code}}`，HTTP 400/403。
- 临时 token：`id=0`、`user_id=登录用户`、`group_name=所选分组`、
  `model_limits=''`、`virtual=true`，不写 D1 token 行、不生成 API Key。
- 复用 `index.js::handleV1` 的**全部后续链路**：渠道选择/故障转移、
  key 池、model_mapping、重试、SSE/心跳、consume 日志、请求 ID。
  新增可选 `authOverride` 仅跳过 API Key 查找/token IP 校验，并跳过
  model request rate limit（与上游 `/pg` 不带该中间件一致）。
- `billing.reserveForRelay(..., {skipTokenQuota:true})` 跳过 id=0 的 token
  钱包 UPDATE；**用户额度仍原子预扣并按实际 usage 结算**，因此 Playground
  与令牌调用共用同一账户钱包。参数默认 false，`/v1` 行为不变。

前端（新增 `public/pages/playground.html` + `public/js/playground.js`，最小改动
`public/js/router.js`、`public/dashboard.html`）：

- 沿用 GAP-055 的 `switchTab()` → `pages/<tab>.html` → `initializeTabData` +
  `page-loaded` 动态装载；侧栏新增 `playground` 导航项，路由表新增同名条目。
- 模型/分组下拉分别读取 `/api/user/models`、`/api/user/groups`；参数控件含
  temperature、top_p、max_tokens、presence/frequency penalty、seed 与 stream，
  按上游开关语义只提交勾选的参数。
- 消息可增删（user/assistant/system），`fetchWithAuth` 只带会话 Cookie；
  非流式读 `choices[0].message.content`，流式用 `ReadableStream` + SSE 增量解析，
  `textContent` 追加避免 XSS；支持停止、清空、错误状态显示。

## 3. 开源复用调研（采用 / 不采用及理由）

| 候选 | 结论 | 理由 |
| --- | --- | --- |
| 上游 `controller/playground.go` + `relaykit/dto/playground.go` | **采用** | 端点语义、access-token 拒绝、虚拟 token 字段与分组选择直接决定本地契约；只替换会话/auth 实现。 |
| 上游前端 `playground/src/*`（constants / payload-builder / parameters / use-playground-options） | **采用（纯逻辑/默认值）** | 参数开关、`stream` 默认、SSE 请求形态可直接映射到静态 JS；UI 框架不采用。 |
| 本仓 `index.js::handleV1` + `relay/pipeline.js` + `billing.js` + `sse.js` | **采用** | 已具备渠道选择、计费、日志、流式终止；再实现一遍会产生双套计费/错误语义，故只注入虚拟 token。 |
| `YizeHe/new-api-js-cloudflare-workers`（GitHub, JS/Workers 移植） | **不采用** | 仓库树中无 playground 页面/路由；整体移植会改变本分支既有数据契约。 |
| `leeguooooo/cloudflare-llm-gateway`（GitHub, `src/sse.ts`） | **不采用** | 独立网关的 TS SSE 实现与本仓 D1 计费/会话模型无关；本仓 `sse.js` 已覆盖心跳与终止事件。 |
| React/Vite + 上游完整前端目录 | **不采用** | GAP-055 明确要求静态页面，无构建步骤；不需要引入新工具链。 |
| 通用 model rate limiter | **不采用** | 上游 `/pg` 只有 `Distribute`，无 `ModelRequestRateLimit`；保持行为对齐而非“顺手加严”。 |

## 4. 测试

- 新增 `tests/test_playground.mjs`：**18/18 通过**；D1 与上游全用替身，不调用真实模型。
  覆盖：虚拟 token 形状、body/分组/模型校验、无会话 401、PAT 403、非 POST 405、
  注入 relay 的参数、流式 chunk 原样透传、上游错误 envelope/status/header 透传、
  token 钱包跳过但用户钱包预扣（含反向用例）、前端 payload/SSE 纯函数、
  HTML/路由/脚本接线、`node --check` 覆盖全部 `public/js/*.js`。
- 运行时冒烟（隔离实例）：OPTIONS→204；无会话 POST→401；PAT POST→403；
  登录会话 POST→200 且返回 `chat.completion` echo；未知模型→400；
  用户额度请求前后 `50521227 → 50521163`（扣费 64，证明走普通计费）。
  静态页 `/pages/playground`→200、`/js/playground.js`→200、`dashboard` 含导航项。

## 5. 完整回测

- **检查点**：主体 `197f997`（会话鉴权 + 虚拟 token + 静态页面）、修复
  `1ab84c7`（补回被并行编辑干扰而未进入第一个提交的 `PLAYGROUND_PATH` import；
  该缺失会让所有 `routeRequest` 抛错，由运行时冒烟先于回测发现）。
  两次均提交并推送；`git ls-remote` 分别核对远端头 `197f997…`、`1ab84c7…`。
- 主工作树同时存在其他会话的未提交文件，`git pull --rebase` 因此拒绝执行；
  远端未前进，先 `git fetch` + `git pull --ff-only`（Already up to date），
  再普通 fast-forward push，无 force push、无 stash、未改他人文件；
  提交时只暂存本任务 hunk（用 `git apply --cached` 精准挑拣）。
- **隔离环境**：从已推送的 `1ab84c7` 建 detached worktree
  `/tmp/gap011-wt`；全新 `/tmp/gap011-wrf-state`，先导入 `schema.sql`，
  再用 `scripts/seed.py::build_sql(reset=True)` 生成新种子导入（schema 已包含
  `migrate.py` 的全部列，无需逐条 ALTER）。`.dev.vars` 位于该临时 worktree
  且被 gitignore，含伪 `GITHUB_CLIENT_SECRET`、`GITHUB_OAUTH_MOCK=1`、
  `EMAIL_VERIFY_ENABLED=true`、`EMAIL_MOCK=1`、
  `JWT_SECRET=dev-only-insecure-secret-change-me`。
  `wrangler dev --local --port 8843 --ip 127.0.0.1`（**非 8787**，未触碰并行实例）。
- **命令**：`JWT_SECRET=dev-only-insecure-secret-change-me python3 tests/backtest.py --mode local --no-reseed --base http://127.0.0.1:8843`
- **结果**：**993/1003 passed**（退出码 1 来自基线既有失败），与同步基线完全一致。
  失败集合逐条一致：9 条 `pxr: *` + 1 条
  `gemini-stream: fragmented functionCall args reach chat as one call`；无新增回归。
- 回测报告写入临时 worktree 的 `reports/backtest-local.*`，未覆盖主工作树既有
  dirty 报告；回测后只关闭本次 8843 实例并移除该 worktree/持久化目录。

## 6. 约束核对

- 仅改动 `/work/newapi` 仓库；新增模块/测试，未在别人文件里夹带无关改动；未碰 `main`。
- 未新增依赖、未提交任何密钥；`.dev.vars` 仅位于临时隔离 worktree 且已删除。
- 未重做 GAP-055 页面体系，未引入 React/Vite；前端 JS 全部通过 `node --check`。

GAP-011-DONE
