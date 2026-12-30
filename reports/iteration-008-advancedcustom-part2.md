# GAP-008 part 2 — AdvancedCustom 插件管理补齐（上传 / 图标 / 版本 / 市场 / 实例写入）

## 结论

part 1 的 28 条测试保持全绿；part 2 新增 24 条端到端测试全绿；`npm run test:unit` 在隔离的本地 Worker 上整体通过。
隔离回测为 **993/1003**，失败项与基线完全一致（9 条 pxr + 1 条 gemini-stream），本次改动没有引入新的回测失败。
代码、测试与 `package.json` 已先提交为 `5e051a4`；本报告补充完成后再提交。

## 一、本轮范围与文件

| 文件 | 作用 |
| --- | --- |
| `src/plugin_management_gap008.js` | 新增。声明式包解析与校验、D1 增量 schema、KV 资源、图标、版本、市场来源、实例写入与消费日志。 |
| `src/plugin_registry_gap008.js` | 行视图/详情视图补齐 `hasIcon`、`icon`、`source_hash`、`remark`，并从包内派生 `config_schema`、`task`、`transform`。 |
| `src/index.js` | 接入上传、图标、版本、回滚、市场/来源、实例 CRUD 与 dry_run 记录；保留 part 1 的 root-only 前置门禁。 |
| `src/auth/access_token.js` | 新路由规则全部 `session`；`routeShape` 归一化插件 key / 版本 / 实例 id，防止动态路径绕过规则。 |
| `tests/test_gap008_advancedcustom.mjs` | part 1 第 25 项由“待实现/501”改为校验 part 2 的真实 HTTP 面；其余断言不变。 |
| `tests/test_gap008_plugins_part2.mjs` | 新增 24 条测试，覆盖上传拒绝、图标、版本回滚、市场来源、实例写全链路、权限与 PAT 策略。 |
| `package.json` | `test:unit` 串接新测试文件。 |

本轮未改前端 React 代码，也没有从上游复制任何 UI；后端语义只作对照。

## 二、上游对照（QuantumNous/new-api @ `185e1e5`，只读）

| 上游位置 | 对照结论 |
| --- | --- |
| `router/api-router.go` | `/plugin/task` 组统一 `RootAuth()`；`GET/PUT /request_plugin/instances`、`POST /request_plugin/dry_run` 也在 root 管理面。本轮保留同一权限边界。 |
| `controller/task_plugin.go` | 官方/社区市场来源分为 `official`、`community`、`third_party`，禁用 factory key 以 option 存储；本轮来源表保留 `kind` 与 `enabled`，但**不预置任何远端地址**。 |
| `controller/request_plugin.go` | 实例列表按整体 PUT 保存，空 id 生成 `rp_` 前缀，未保存实例可作为 dry-run 的 `instance` 单独运行；本轮的 POST/PATCH/DELETE/enable/disable 补齐写路径，并保留整体 PUT 契约。 |
| `pkg/jsplugin/icon.go` | 图标限制 512 KiB、只收 `data:image/png`/`data:image/svg+xml`、PNG 需签名、SVG 需拒绝脚本/外部引用/DOCTYPE。本轮按同样的字节上限和格式约束实现。 |
| `setting/task_plugin.go` | 市场来源存为 option；本轮改用 D1 表，便于逐条注册/删除/导入并留审计。 |

明确不照搬的部分：上游是 Go + React + 真实 JS/WASM 插件执行；本轮 Worker 只接受**声明式** JSON/YAML/ZIP 包，不执行 JS/WASM，也不实现上游的插件运行时字节码生态。

## 三、功能语义

### 1. 上传与包校验

- `POST/PUT /api/plugin/task` 接受 JSON 对象、JSON 文本、受限 YAML 文本、ZIP（store/deflate）与 multipart 上传；ZIP 内的 `manifest.json` / `plugin.json` 或 YAML 清单会被解析，图标 sidecar 一并读取。
- 显式拒绝 `data:` 源码、`function`/`=>`/`eval`/`new Function` 等 JS 形态、WASM 幻数与模板表达式（`{{…}}`、`${…}`）；不能把代码伪装成声明式插件。
- 校验 `key`（小写字母/数字/连接符，保留字排除）、`version`（严格 semver）、`name`、`description`、`api_version`、`routes`、`template`。非法 manifest、route、template、sha256 不匹配、重复版本均返回 400/409。
- 首个上传自动激活；后续同 key 新版本为 inactive，需通过版本接口或 rollback 切换。

### 2. 图标

- `GET /api/plugin/task/:key/icon?version=…` 返回受控图片响应；未上传图标时返回内置 SVG 占位图（`&default=1` 语义相同，始终是 `image/svg+xml`，不是 HTML）。
- `POST/PUT /api/plugin/task/:key/icon` 可后补图标；PNG 校验签名，SVG 拒绝 `DOCTYPE`、处理指令、`script`、`foreignObject`、`javascript:`、`on*` 事件属性与远程 `href`，上限 512 KiB。

### 3. 版本

- `GET /api/plugin/task/:key/versions` 列出按 semver 倒序的版本及 `active` 标记；详情视图仍返回最新存储行（part 1 契约不变）。
- `POST /api/plugin/task/:key/rollback`（body.version 或 `?version=`）把指定版本设为唯一 active；`DELETE /api/plugin/task/:key/versions/:version` 删除版本并把 active 迁到其余版本的最新者；删除当前 active 时自动迁移。
- 所有变更都会 `refreshEnabledPluginRoutes()`，使 `/api/plugin/task/:key/dryrun` 与请求插件消费的路由视图立即更新。

### 4. 市场与来源

- `GET /api/plugin/marketplace`（别名 `/api/plugin/task/marketplace`）是**本地索引**：`upstream_data: false`，条目来自本库实际存储的插件；没有注册远端来源时绝不伪造上游数据。
- `GET/PUT /api/plugin/task/marketplace/sources` 与 `GET/POST /api/plugin/sources`、`POST /api/plugin/sources/:id/import`、`DELETE /api/plugin/sources/:id` 负责来源登记与导入。
- 官方/社区 URL 只用于分类（`official`/`community`），其它为 `third_party`；来源必须显式注册后才允许上传时引用其 `index_url`。
- URL 导入使用注入的 `fetch`；失败返回明确 4xx/5xx 错误与来源 id，不会把失败的抓取包装成空市场。默认不启用任何真实远端请求。

### 5. `request_plugin` 实例写路径

- `GET /api/request_plugin/instances` 返回 `{instances}`（与上游一致）；`PUT` 整体替换。
- `POST /api/request_plugin/instances` 创建（也兼容 body.instance），空 id 生成 `rp_` 前缀；`PUT/PATCH /api/request_plugin/instances/:id` 替换/局部更新，`POST …/:id/enable|disable` 切换启用，`DELETE …/:id` 删除。
- 校验名称长度、重复 id、模型数量/长度、scope、配置 shape；启用的实例必须引用已安装且 active 的插件，禁用实例允许保留已下线插件（与上游 normalize 语义一致）。
- `POST /api/request_plugin/dry_run` 兼容 body.key/plugin/plugin_key 与临时 instance；设置 `record: true` 才写一条**零计费**消费日志，默认静默（part 1 行为不变）。
- 消费日志复用 `db.addLog`，`type: 2`、`quota: 0`、`other.request_plugins`，可在 `/api/log` 中检索但不影响余额。

### 6. 权限与 PAT

- 所有新路由在 `handlePluginRegistryGap008` 之前由 root-only 门禁拦截，非 root 为 403。
- `src/auth/access_token.js` 为新路由补充 `session` 规则；PAT 一律要求浏览器 session（403 `ACCESS_TOKEN_SESSION_REQUIRED`），未登记路径继续 fail-closed。
- `routeShape` 对 `/plugin/task/:key`、`/plugin/task/:key/versions/:version`、`/plugin/sources/:id`、`/request_plugin/instances/:id` 做归一化，避免字符串 id 绕过规则；`runtime` 与 `marketplace` 仍保留字面路由规则。

## 四、存储设计

- **D1 增量 schema**：`ensurePluginManagementSchema()` 用 `PRAGMA table_info` 检查后逐列 `ALTER TABLE`，在 part 1 的 `task_plugins` 上追加 `icon_data`、`icon_media_type`、`source_sha256`、`package_key`、`origin`、`marketplace_index_url`、`remark`、`api_version`；新增 `plugin_marketplace_sources`（`index_url` 唯一，`kind`/`enabled`/时间戳），并插入唯一的本地来源 `Local`。
- **KV 资源**：`plugin:package:<key>:<version>` 与 `plugin:icon:<key>:<version>`，值为 base64，metadata 记录 sha256 / mediaType；D1 同时保存 data URI 作为无 KV 时的回退，保持 Workers 与本地 fake D1 行为一致。
- **选项**：实例列表仍存在 `options` 的 `request_plugin_setting.instances`，与上游 key 同名，整体替换时保留顺序。
- **审计**：上传、来源增删改导入、实例增删改启停都写 `admin_audit`；消费日志走独立 log 流。

## 五、验证

### 单元测试

```
node tests/test_gap008_advancedcustom.mjs   # 28 passed, 0 failed
BASE=http://127.0.0.1:8972 npm run test:unit # 全量通过（含 part 2 24 条）
npx esbuild src/index.js --bundle --format=esm --platform=browser --target=es2022  # 成功
```

新增 24 条按组列出：

1. 包校验（JSON/YAML/ZIP/multipart、JS/WASM/模板表达式拒绝、sha256 与重复版本）— 6 条
2. 图标（占位图、PNG/SVG 校验、后补图标）— 4 条
3. 版本（列表 active、回滚、删除迁移）— 3 条
4. 市场来源（本地索引、注册/删除、URL 导入成功与失败）— 4 条
5. 实例写入（创建校验、CRUD/启停、整表 PUT、零计费日志）— 4 条
6. 权限（root-only、part 1 回归、PAT session-only）— 3 条（合计 24）

### 隔离回测

严格使用独立 D1 与端口，未触碰其它并行会话的 `.wrangler` 状态：

```
# isolate worktree at 6207a36 + this round's commit; node_modules symlinked
npx wrangler d1 execute newapi-db --local --file schema.sql -y
python3 scripts/migrate.py --local
python3 scripts/seed.py --local --reset
# .dev.vars: GITHUB_OAUTH_MOCK=1 / EMAIL_VERIFY_ENABLED=true / EMAIL_MOCK=1 / JWT_SECRET=
npx wrangler dev --local --ip 127.0.0.1 --port 8972 --inspector-port 8973
python3 tests/backtest.py --mode local --base http://127.0.0.1:8972 --no-reseed
```

结果：`993/1003 passed`（`reports/backtest-local.json` 在工作树内，共享目录的报告未改动）。
10 条失败与基线逐一相同：

- `pxr: previous_response_id reaches a same-wire Responses channel`
- `pxr: Responses object echoes previous_response_id`
- `pxr: chained request is billed once (consume log written)`
- `pxr: stateless cross-wire conversion rejects previous_response_id (400)`
- `pxr: the same cross-wire call without the reference reaches the channel`
- `pxr: rejected stateful conversion writes no consume log`
- `pxr: soft error is rendered in the client protocol envelope`
- `pxr: unpriced model admitted when its channel names it (no offline echo)`
- `pxr: unpriced model request is billed`
- `gemini-stream: fragmented functionCall args reach chat as one call`

回测前执行了 `git pull --rebase origin migration/colab-20261126`，提示 `up to date`，无冲突。

## 六、边界与后续

- 无真实上游 marketplace 时，`/api/plugin/marketplace` 只反映本地已安装插件，`upstream_data` 恒为 `false`；不预置官方/社区远端数据，也不把失败的 URL 抓取伪装成空列表。
- 包内容是声明式配置，不执行 JS/WASM；因此不承诺与上游二进制插件的运行时行为等价。
- 市场来源的 URL 导入依赖注入的 `fetch`；未配置远端时保持离线，后续如需真实同步应单独实现缓存与失败重试策略。
- 未实现的 HTTP 方法仍由 `gap008Deferred` 返回明确的 501，不会静默当作成功。

## 七、迁移分支落地记录（2026-11-28）

- 合并方式：在独立 worktree `/work/gap008-landing-wt` 中基于远端 `migration/colab-20261126` 头 `3b7bbef` 执行
  `git merge --no-ff origin/gap008/plugins-part2`（头 `5e91bc4`，代码/测试/`package.json` 提交 `5e051a4`），
  保留原提交历史；未合并 main，未改动共享工作区里其它会话的未提交文件。
- 冲突处理：仅 `package.json` 的 `test:unit` 脚本冲突。按并集解决：保留迁移分支已有的
  `test_gap004_mj_poll.mjs`、`test_gap004_mj_admin.mjs`、`test_gap029_2fa_admin.mjs`，
  追加 part 2 的 `test_gap008_plugins_part2.mjs`。`src/index.js`、`src/auth/access_token.js` 等由 git 自动合并，
  已核对 part 2 路由与 PXRFIX / GAP-004 / GAP-029 的改动共存，全仓无遗留冲突标记。
- 测试：`node tests/test_gap008_advancedcustom.mjs` **28 passed, 0 failed**，其中第 25 项已是
  “icon / versions / uploads / marketplace / instances have HTTP surfaces”的实现断言（不再是 501 deferred）；
  `node tests/test_gap008_plugins_part2.mjs` **24 passed, 0 failed**，覆盖上传、图标、版本回滚、市场来源、
  实例写入与权限/PAT 策略。
- 隔离回测：全新本地 D1（`npx wrangler d1 execute newapi-db --local --file schema.sql` →
  `python3 scripts/migrate.py --local` → `python3 scripts/seed.py --local --reset`；`node_modules` 由控制面工作区 symlink），
  `.dev.vars` 为 `GITHUB_OAUTH_MOCK=1` / `EMAIL_VERIFY_ENABLED=true` / `EMAIL_MOCK=1` / `JWT_SECRET=`（留空走默认），
  `wrangler dev --local --ip 127.0.0.1 --port 8985 --inspector-port 8986`，
  `python3 tests/backtest.py --mode local --base http://127.0.0.1:8985 --no-reseed`：
  **1004/1004 passed，0 failed，0 skipped**，与 PXRFIX 后新基线一致，无新增回归。
  共享目录的 `reports/backtest-local.*` 未被改动，也不进入本次提交。

GAP-008-PART2-DONE
