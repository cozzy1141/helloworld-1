# GAP-055 · 前端管理界面复刻（静态站）

- 上游基准：`QuantumNous/new-api@185e1e51a0110b09098f466cebbdf4633cea2855`
- 本地实现分支：`migration/colab-20261126`
- 审计表：`reports/iteration-055-audit.md`（已于 `36daabd` 单独提交）
- 实现提交：`b30b2c5`（`feat(gap-055): port upstream admin surfaces to static frontend`）
- 技术约束：保持 `public/*.html` + `public/pages/*.html` + `public/js/*.js` 静态站，不引入 React/Vite，不新增后端端点，不修改 `src/`。

## 1. 本轮交付范围

按审计表列出的优先级完成以下七类管理/用户界面；只绑定本地后端**真实存在**的端点：

| 界面 | 落点 | 关键能力 |
| --- | --- | --- |
| 渠道 | `public/admin.html` `#view-channels` + `#channel-ops-panel` | 原有 CRUD/测试/批量导入之外，补齐 ops 快照、上游更新检测/修复、默认 base URL、按标签批量打标/启停、优先级拖拽排序 |
| 用户 | `public/admin.html` `#view-users` | 沿用已接线 CRUD/配额/权限；无新增按钮 |
| 兑换码 | `public/admin.html` `#view-redemptions` | 沿用已接线 CRUD/状态/导出；无新增按钮 |
| 设置（系统） | `public/admin.html` `#view-options` | 沿用已接线配置；模型倍率入口移至模型页 |
| 个人设置 | `public/pages/settings.html` + `public/js/account.js` | 账户资料（username/display_name/remark）与通知/隐私偏好，写入 `PUT /api/user/self` 的 `setting` 白名单补丁 |
| 安全中心 | `public/pages/security.html` + `public/js/security.js` | 密码修改、2FA 状态/设置/启用/关闭/备用码、访问令牌 CRUD、账户注销 |
| 模型定价/元数据 | `public/admin.html` `#view-models` + `public/js/admin-models.js` | 模型元数据 CRUD/状态/搜索/厂商/缺失项/官方预览、倍率读写与乐观锁、pricing issues/convert、sync sources/fetch/apply、预填分组 |
| 管理员看板 | `public/admin.html` `#view-dashboard` + `public/js/admin-dashboard.js` | 汇总、按模型、按用户、消费明细，只读 `GET /api/data*` |

### 导航与加载

- `public/js/ui.js:switchTab()` 现在优先按 `data-nav` 设置侧栏 `.active`，保留旧 `onclick` 兼容；动态注入页面后派发 `page-loaded`。
- `initializeTabData('settings')` 调用 `loadSettings()` 与 `window.initAccountTab()`；`initializeTabData('security')` 调用 `window.loadSecurityPage()`。动态页不使用内联脚本。
- `public/js/router.js` 增加 `security` 路由；`public/dashboard.html` 增加侧栏项及 `js/account.js`、`js/security.js`。
- `public/js/admin-core.js` 路由表加入 `models`、`dashboard`；`public/js/admin-channels.js` 暴露 `Admin.channelSelectedIds` 给渠道运维面板读取跨页勾选。

## 2. 按钮 → 端点（新增部分）

- 渠道运维：`GET /api/channel/ops`、`GET /api/channel/default_base_urls`、`GET /api/channel/priority/order`、`POST /api/channel/priority/reorder`、`POST /api/channel/upstream_updates/detect_all`、`POST /api/channel/fix`、`POST /api/channel/batch/tag`、`PUT /api/channel/tag`、`POST /api/channel/tag/disabled`、`POST /api/channel/tag/enabled`
- 模型/定价：`GET|POST /api/models/`、`PUT /api/models/?status_only=true`、`GET /api/models/search`、`GET /api/models/missing`、`GET /api/models/sync_upstream/preview`、`GET|PUT /api/option/model_pricing`、`GET /api/option/model_pricing/issues`、`POST /api/option/model_pricing/convert`、`GET /api/vendors/`、`GET /api/prefill_group/`、`GET /api/pricing/sync/sources`、`POST /api/pricing/sync/fetch`、`POST /api/pricing/sync/apply`
- 看板：`GET /api/data`、`GET /api/data/users`、`GET /api/data/flow`（UI 将天数上限钳制为后端 `DATA_MAX_RANGE_DAYS = 31`）
- 安全：`GET /api/user/2fa/status`、`POST /api/user/2fa/setup|enable|disable|backup_codes`、`GET /api/user/access_tokens`、`GET /api/user/access_tokens/catalog`、`GET /api/user/access_tokens/scopes`、`POST /api/user/access_tokens`、`PATCH|PUT /api/user/access_tokens/:id`、`DELETE /api/user/access_tokens/:id`、`DELETE /api/user/self`
- 个人设置：`GET /api/user/self`、`PUT /api/user/self`（`setting` 对象补丁）

删除、禁用、关闭 2FA、重置备用码、删除令牌、账户注销均有确认；所有请求失败显示后端 `message`，分页/搜索/筛选均走真实查询参数。

## 3. 明确不做（缺少真实端点或超出范围）

- 实测 404 未接线、因此不放按钮：`/api/user/sessions*`、`/api/user/passkey*`、`/api/user/oauth/bindings`、`/api/authz/catalog`、`PUT /api/user/setting`。
- 后端不存在、因此不放按钮：`/api/channel/fetch_models/*`、`/api/channel/copy/:id`、`/api/deployments/*`、`/api/task_plugin_options`、`/api/request_plugin/instances`、`/api/custom-oauth-provider/*`。
- GAP-011 Playground/Chat、七语 i18n、主题切换、订阅支付第三方回调、Setup 向导、看板流式化不在本轮范围；中文完整，保留现有 zh/en 标注，不新增语种。

## 4. 单价显示核对

`api.js:DISPLAY_DIVISOR = QUOTA_PER_DOLLAR * 2` 初看与 `$1 = 500000 quota` 冲突。对照上游 `web/src/features/pricing/lib/price.ts` 的 `calculateTokenPrice()`（返回 `model_ratio * 2` 作为 USD/M）后确认：该 `*2` 除数正好抵消展示公式中的 `*2` 并完成 quota→USD/M 换算，**原实现正确，本轮未改动**。

## 5. 验证结果

### 静态/接线检查

- `node tests/test_admin_frontend.mjs`（无 `ADMIN_BASE`）：**36 passed, 0 failed**
- `ADMIN_BASE=http://127.0.0.1:8841 node tests/test_admin_frontend.mjs`：**48 passed, 0 failed**
- 覆盖：JS 语法、HTML id 唯一性与 JS 引用、data-action/data-change/data-submit 双向接线、侧栏视图注册、API 字面路由存在性、无内联脚本/事件、静态资源 200。
- `node --check` 覆盖全部新增/修改 JS；`git diff --check` 通过；`.dev.vars` 保持 gitignored，仓库内无密钥/令牌。

### 隔离实例接口契约（8841 + 新 seed）

逐项 curl 验证新增按钮端点均返回预期结构/错误码：渠道 ops/priority/tag/fix/detect（200），模型 CRUD/search/vendors/prefill/preview（200），pricing issues/sync sources（200），data 三端点在 31 天内返回 200、超范围按后端约束拒绝，2FA setup 与 PAT create/list/delete（200）。验证产生的临时令牌与 TOTP secret 仅存在于隔离实例，未写入任何提交。

### 完整回测（新 D1 seed / 独立端口 8842）

- 环境：新建 `/tmp/gap055-backtest-state`，依次执行 `schema.sql`、全量 `scripts/migrate.py` 迁移/索引/数据迁移、`seed.build_sql(reset=True)` 新种子；wrangler dev `--port 8842 --persist-to /tmp/gap055-backtest-state --local`。
- 命令：`python3 tests/backtest.py --mode local --base http://127.0.0.1:8842 --no-reseed`
- 结果：**993/1003**（退出码 1 为基线既有失败所致），与同步基线完全一致。
- 失败集合与基线逐字一致：9 条 `pxr: *` + 1 条 `gemini-stream: fragmented functionCall args reach chat as one call`。
- 回测报告落在 `reports/backtest-local.json` / `reports/backtest-local.md`（这两个文件属于既有 dirty 工作区内容，未纳入 GAP-055 提交）。

## 6. 提交与远端核对

- `git pull --rebase --autostash origin migration/colab-20261126` 成功；无 force push。
- push 后 `git ls-remote origin refs/heads/migration/colab-20261126` = `b30b2c54a6f157cb553c1a27e9676e5560b26a00`，与本地 HEAD 一致。
- 仅提交本任务前端/测试/审计文件；其他任务的 dirty/untracked `src/`、`tests/test_gap005_registry.mjs`、`tests/test_native_channel_adapters.mjs`、`reports/backtest-local.*` 等均未暂存。

## 7. 剩余工作

本轮范围内七类界面均已补齐并接线。后续若放开后端改动，可优先补：会话列表、Passkey、OAuth binding、authz catalog、渠道 fetch_models/copy、deployments、任务插件市场、自定义 OAuth provider、请求插件实例；Playground/Chat 仍由 GAP-011 单独处理。

GAP-055-DONE
