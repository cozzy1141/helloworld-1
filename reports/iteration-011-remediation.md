# GAP-011 · `/pg/chat/completions` Playground — P0 降级项修复报告

- 日期：2026-11-29
- 分支：`migration/colab-20261126`；隔离 worktree：`/tmp/gap011-remediation-wt`
- 实证基线（本次开始时的远端分支头）：`dd23116e079d3e53b61fd38e7989b3f93dc6bce9`
- 审计基线：`b7846d2bb47d2b142b8a062b142810bdadcac5ff`（`reports/queue-audit-20261129.md`）
- 上游基线：`QuantumNous/new-api@185e1e51a0110b09098f466cebbdf4633cea2855`
  （独立检出 `/tmp/upstream-new-api`，逐文件核对路由、controller、Distributor 与前端）
- 工作区步骤 0：主工作树 `/work/newapi` 有 `.git`、`wrangler.toml` 与仓库根目录
  `schema.sql`；本仓库不存在 `scripts/schema.sql`，`scripts/migrate.py` / `scripts/seed.py`
  都从仓库根目录读 `schema.sql`，因此无需 clone。未读取、打印或提交任何真实凭证。

## 1. 审计判定与实证结论

`reports/queue-audit-20261129.md` 将 GAP-011 判为 **PARTIAL**，理由为
“实现已接线，但 `tests/test_playground.mjs` 不在 `test:unit`；报告已有 GAP-011-DONE”。

逐项实证（不是只看报告声明）：

| 审计项 | 审计基线 | 当前分支头 `dd23116` 实证 | 结论 |
| --- | --- | --- | --- |
| 路由可达 | 已接 `src/index.js` | `src/index.js:308` 导入 `handlePlaygroundRequest, PLAYGROUND_PATH`；`:673-680` 在通用路由前按 `path === PLAYGROUND_PATH` 分派；运行时探针见 §6 | 可达 |
| 与前端共用协议 | 未实证 | `public/js/playground.js` 的 `ENDPOINT='/pg/chat/completions'`；后端 `src/playground.js` 校验同一 body（`model`/`group`/`messages`，其余透传 `handleV1`）；运行时流式/非流式均返回 OpenAI 形状 | 一致 |
| 测试入 `test:unit` | **缺失** | `git show b7846d2:package.json` 确无该命令；已由祖先提交 `6912ff3` 修复，当前 `package.json::test:unit` 第 65 条为 `node tests/test_playground.mjs` | 审计理由曾成立，现已修复 |
| 测试通过 | 未实证 | `node tests/test_playground.mjs` → **18 passed / 0 failed**，退出码 0 | 通过 |

因此审计判定在审计基线成立；在当前分支头，其唯一真实缺口已经落地。本次会话没有
重复添加已经存在的 `test:unit` 入口，也没有重写审计或改动其他 GAP 的文件。

## 2. 上游对照与复用取舍

上游 `router/relay-router.go:64-70`：`/pg` 组挂 `RouteTag("relay")`、
`SystemPerformanceCheck()`、`UserAuth()`、`Distribute()`，**不挂**
`ModelRequestRateLimit`；唯一路由 `POST /chat/completions` → `controller.Playground`。
`controller/playground.go` 拒绝 access token，用登录用户构造内存 token
（`playground-<group>`、group=所选分组），`SetupContextForToken` 后进入普通 `Relay`。
`middleware/distributor.go:81-95,570-577` 从同一 body 读 `model`/`group`，并校验
group 是否在用户可用分组内；`web/src/features/playground/{constants.ts,api.ts,
lib/streaming/payload-builder.ts}` 约定端点 `/pg/chat/completions`、
`/api/user/models`、`/api/user/self/groups`，`stream` 默认 true，只有勾选的参数才进 payload。

| 候选实现 | 结论 | 理由 |
| --- | --- | --- |
| 上游 `controller/playground.go` + `relaykit/dto/playground.go` + `middleware/distributor.go` | **采用（语义）** | 路由中间件组合、PAT 拒绝、虚拟 token、group 校验直接决定本地契约；只把 Go session 换成 Worker session。 |
| 上游 `web/src/features/playground/*`（constants/api/payload-builder/options） | **采用（纯逻辑与默认值）** | 参数开关、`stream` 默认、SSE 请求形态映射到静态 JS；React/Vite UI 不采用。 |
| 本仓 `src/index.js::handleV1` + `src/billing.js` + `src/sse.js` | **采用** | 渠道选择、重试、key 池、计费、日志、SSE 已存在；再写一套会产生双套语义，只注入 `authOverride`。 |
| `YizeHe/new-api-js-cloudflare-workers` 等第三方 Workers 移植 | **不采用** | 仓库中没有 playground 路由/页面，整体移植会改变本分支既有 D1 数据契约。 |
| 通用 model rate limiter | **不采用** | 上游 `/pg` 只走 `Distribute`，保持“不额外加严”的对齐语义。 |

## 3. 本分支逐项证据（当前分支头）

- **入口**：`src/index.js:308` import；`:673-680` 分派给
  `handlePlaygroundRequest(request, env, { currentUser, corsHeaders, relayChat: … })`，
  `relayChat` 回调以 `/v1/chat/completions` 重入 `handleV1`。
- **鉴权与虚拟 token**：`src/playground.js:97-120` 拒绝 PAT（403）、无有效会话 401；
  `buildPlaygroundToken()` 生成 `id=0`、`virtual=true`、`user_id=登录用户`、
  `group_name=所选分组` 的内存 token，不写 D1 token 行。
- **共享协议**：`src/playground.js:65-86` 只校验 `model`/`messages`/`group`；
  `src/index.js:6057` 用 `authOverride.body` 把原始 body 注入同一 relay 分支，
  temperature/top_p/seed/stream 等由 `handleV1` 按 `/v1` 语义处理。
- **分组与计费**：`groups.validateTokenGroup()` 对齐上游可用分组校验；
  `src/index.js:5795-5801` 注入 token/user，`:5913-5916` 跳过模型请求限流
  （与上游 `/pg` 无 `ModelRequestRateLimit` 一致），`:6091` 的
  `skipTokenQuota: !!authOverride` 只跳过 id=0 的 token 钱包 UPDATE，用户钱包仍原子预扣。
- **前端**：`public/js/playground.js:8-10` 三个端点；`buildPayload()` 与上游开关语义一致；
  `fetchWithAuth` 只带会话 Cookie，不读 API Key；`parseSseBuffer()`/`extractDelta()`
  处理 OpenAI chunk 与 `[DONE]`。`public/pages/playground.html` 与
  `public/js/router.js`/`public/dashboard.html` 已接线（单测含静态断言）。

## 4. 本次修了什么

审计指出的唯一代码缺口（`tests/test_playground.mjs` 不在 `test:unit`）已由祖先提交
`6912ff3de8172ea0f79ec10745fc2cf064df8480` 加入，且是当前分支头的祖先；本次复核
确认其在位并保留，**没有重复造轮子，也没有改动其他代码**。本会话仅新增本报告文件；
未删断言、未改无关文件、未合 `main`。

## 5. 单测结果

命令（隔离 worktree，无 D1/上游依赖）：

```bash
node tests/test_playground.mjs
```

结果：**18 passed / 0 failed**，退出码 0。覆盖虚拟 token 形状、body/分组/模型校验、
401/403/405、注入 relay 的参数、SSE 原样透传、错误 envelope/status/header 透传、
跳过 token 钱包但仍预扣用户钱包（含反向用例）、前端 payload/SSE 纯函数、
HTML/路由/脚本接线与 `public/js/*.js` 的 `node --check`。

## 6. 隔离 fresh-D1 全量回测与运行时探针

- 从远端头 `dd23116` 建独立 worktree `/tmp/gap011-remediation-wt`；
  `node_modules` symlink 到主工作树（新 clone 无依赖时的惯例）；删除 `.wrangler` 后使用
  全新本地 D1 状态，独立端口 **8861**，未触碰并行会话的 8787 等实例。
- 全新 D1 顺序：`wrangler d1 execute newapi-db --local --file schema.sql -y`
  → 迁移 → `python3 scripts/seed.py --local --reset`。
- **迁移合并执行（同语义）**：`scripts/migrate.py --local` 会对每条 TABLE/MIGRATION/
  INDEX/DATA_MIGRATION 单独启动 wrangler，冷启动极慢。按仓库惯例读取 `migrate.py`
  自身的常量、用 sqlite introspection 跳过 `schema.sql` 已含的列，一次性生成等价 SQL
  （46 条：建表/缺列/index/一次性数据迁移标记/abilities 导入），再用**一次**
  `wrangler d1 execute newapi-db --local --file /tmp/gap011-migrate.sql -y` 执行；
  生成文件保留在 `/tmp/gap011-migrate.sql`。
- `.dev.vars` 仅含本地 mock 开关与伪值：`GITHUB_OAUTH_MOCK=1`、
  `EMAIL_VERIFY_ENABLED=true`、`EMAIL_MOCK=1`、`JWT_SECRET=dev-only-insecure-secret-change-me`、
  伪 `GITHUB_CLIENT_SECRET`、`COOKIE_SECURE=false`、`SSRF_ALLOW_PRIVATE_IP=true`、
  `SSRF_ALLOWED_PORTS=`（空）；文件在隔离 worktree 内且被 gitignore。
- 回测命令：
  `JWT_SECRET=dev-only-insecure-secret-change-me python3 tests/backtest.py --mode local --base http://127.0.0.1:8861 --no-reseed`
- **结果：1004/1004 passed，退出码 0，FAIL 计数 0**，无新回归，也没有需要归因的失败。
  日志：`/tmp/gap011-backtest.log`。
- 运行时探针（同一实例，证明“不是只写了文件”）：
  - `OPTIONS /pg/chat/completions` → 204；无会话 `POST` → OpenAI 形状 401；
    带 `Bearer pat-…` 的 `POST` → 403 `ACCESS_DENIED`。
  - 管理员会话登录 200；`GET /api/user/models`、`GET /api/user/groups` 均 200，
    groups 返回 `default/vip/svip`；`GET /pages/playground`、`/js/playground.js` 均 200，
    dashboard 含 `data-nav="playground"`。
  - 会话 `POST /pg/chat/completions`（`stream:false`）→ 200
    `object=chat.completion`、`content="[newapi cloudflare] echo: hello"`，
    用户 quota `50000000 → 49999997`；`stream:true` → 200 `text/event-stream`
    连续 `chat.completion.chunk`（含 `[DONE]`），quota `49999997 → 49999993`。
    证明前端 payload 被后端接受、走同一 relay 与同一用户钱包。
- 回测产生的 tracked 报告文件已还原为原内容，日志留在 `/tmp`；隔离实例仅本次 8861
  已在回测后关闭，未覆盖并行会话文件。

## 7. 约束核对

- 只新增本报告；没有改其他 GAP 的代码/报告，没有删除断言，没有无关改动。
- 未新增依赖、未提交任何密钥、未触碰 `main`；最终仅推送本隔离 worktree 的自身改动。

GAP-011-DONE
