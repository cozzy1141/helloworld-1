# iteration-026 · GAP-026 批次 2 · 渠道运维写 API（11 个端点）

- 日期：2026-11-27
- 分支（目标）：`migration/colab-20261126`
- 上游基线：`QuantumNous/new-api` @ **185e1e5**（`router/channel-router.go` `channelPermissionRoutes`）
- 范围：GAP-026 第二批 **仅下列 11 个**，全部 `AdminAuth`（role≥10）+ `admin_audit`：
  `POST /upstream_updates/{detect,detect_all,apply,apply_all}`、`DELETE /disabled`、
  `POST /batch`、`POST /fix`、`POST /tag/disabled`、`POST /tag/enabled`、`PUT /tag`、
  `POST /batch/tag`。
- 上游头/本地头对照：动手前远端头 = 本地头 = `12a0cd5`（无并发会话已推 GAP-026-P2）。
- 代码落袋提交：`cd21562`（远端头已核对）。
- 全量回测：**993/1003**，失败恰为基线 **9 pxr + 1 gemini-stream**，零新增回归。

---

## §0 第 0 步：工作区 / Git / 并发

1. `/work/newapi` 是**完整 git 仓库**：`.git/`、`wrangler.toml`、`schema.sql`、`scripts/`、
   `public/`、`node_modules/` 均在。
2. 分支 `migration/colab-20261126`，头 `12a0cd5`，与任务给定一致；`git pull --ff-only`
   与远端同步（远端头 `12a0cd5`）。
3. 凭证：`/work/gitcred-stage/.git-credentials` 存在（未打印），全局
   `credential.helper = store --file /work/gitcred-stage/.git-credentials` 已配置。
4. 并发核对：`git ls-remote` 远端头 = `12a0cd5`，无别的会话已推本批（否则头会前进）。
   本地其它未跟踪文件（`src/auth/*`、`src/channel_setting.js`、`src/tasks/*` 等）属其它
   GAP/会话的工作，**本批一律未触碰、未提交**。

> 说明：本次 `workspace_*` MCP 通道不可用（rsync/ssh 超时），会话直接在执行器本地
> `/work/newapi` 上操作 git 与回测，`push` 走 HTTPS，已用 `git ls-remote` 核对远端头。

---

## §1 上游对照（`router/channel-router.go` channelPermissionRoutes）

| 上游路由 / handler | 上游权限 | 本地处理 | 审计 action |
|---|---|---|---|
| `POST /upstream_updates/detect` · `DetectChannelUpstreamModelUpdates` | ChannelOperate | 新增 | `channel_upstream_detect` |
| `POST /upstream_updates/detect_all` · `DetectAllChannelUpstreamModelUpdates` | ChannelOperate | 新增（同步任务） | `channel_upstream_detect_all` |
| `POST /upstream_updates/apply` · `ApplyChannelUpstreamModelUpdates` | ChannelWrite | 新增 | `channel_upstream_apply` |
| `POST /upstream_updates/apply_all` · `ApplyAllChannelUpstreamModelUpdates` | ChannelWrite | 新增 | `channel_upstream_apply_all` |
| `DELETE /disabled` · `DeleteDisabledChannel` | ChannelSensitiveWrite | 新增 | `channel_delete_disabled` |
| `POST /batch` · `DeleteChannelBatch` | ChannelSensitiveWrite | 新增 | `channel_delete_batch` |
| `POST /fix` · `FixChannelsAbilities` | ChannelOperate | 新增 | `channel_fix_abilities` |
| `POST /tag/disabled` · `DisableTagChannels` | ChannelOperate | 新增 | `channel_tag_disable` |
| `POST /tag/enabled` · `EnableTagChannels` | ChannelOperate | 新增 | `channel_tag_enable` |
| `PUT /tag` · `EditTagChannels` | ChannelWrite | 新增 | `channel_tag_edit` |
| `POST /batch/tag` · `BatchSetChannelTag` | ChannelWrite | 新增 | `channel_tag_batch_set` |

本移植统一用 `AdminAuth`（role≥10）而非上游 Casbin 细粒度权限，与已落地的渠道端点
同一口径（详见 §3 差异）。

---

## §2 复用 / 不重复造轮子（工作流第 2 项）

**直接复用**
- **D1 读写**：复用 `db.getChannelById` / `listChannels` / `updateChannel`(whitelist) /
  `deleteChannel` / `addAdminAudit` 的既有口径；批量删除/标签/状态在模块内经**参数化
  SQL** 完成（`id IN (?,…)`、`group_name = ?`），不引入 ORM/新依赖。
- **惰性建表**：待确认的上游模型变更状态用**一张惰性创建的小表** `channel_upstream_updates`
  承载，照搬 `src/system_ops.js` 的 `ensureSystemSchema`（`CREATE TABLE IF NOT EXISTS`
  一次）。因此**不改 `schema.sql`、不碰其它会话文件**。
- **系统任务**：`detect_all` 复用 `system_ops` 的 `system_tasks` / `newTaskId` /
  `TASK_STATUS_*` 落一条 `model_update` 任务，`task_id` 可回读（与批次 1
  `update_balance` 记录 `channel_balance` 任务同一做法）。
- **模型名集合运算**：逐位移植上游 `normalize/merge/subtract/intersect/applySelectedModelChanges`
  与 `collectPendingUpstreamModelChangesFromModels`（含 `model_mapping` 重定向与
  `regex:` 忽略项语义）。

**评估后不采用 / 必要差异**
- 上游把待确认状态存 `channels.settings`(JSON)；本移植无 `settings` 列 → 用惰性小表
  （见上），语义等价。
- 上游 `detect_all` 入队异步任务后立即返回；Workers 单请求内无后台执行器 → **同步跑完**
  再落一条已完成 `model_update` 任务，响应仍含 `task_id`/`status`（幂等的可回读增量）。
- 上游按 adaptor 类型分派拉取上游模型（OpenAI/Gemini/Ollama/插件…）；本移植渠道以
  OpenAI 兼容为主 → 实现 OpenAI 兼容的 `GET <base>/v1/models`（兼容 `{data:[{id}]}` /
  `{models:[…]}` / 数组），其余类型统一走同一 HTTP 约定，差异登记于此。
- 上游 `FixAbility` 重建物化 `abilities` 表；本移植 `abilities` 从 `channels.models`
  **实时派生**（见 `model_meta.js`），无漂移表可修 → `POST /fix` 等价为“对全部渠道做一次
  派生校验并报告 `{success,fails}`”，幂等、无副作用。
- 上游渠道有独立 `tag` 列且 `group` 与 `tag` 分离；本移植只有 `group_name`（批次 1 已
  登记“标签=分组”）→ `Tag`/`NewTag`/`Groups` 均映射到 `group_name`。
- 上游 `ChannelTag.ParamOverride/HeaderOverride` 本地无对应列 → **显式拒绝**
  （`OVERRIDE_UNSUPPORTED`），不静默忽略。

---

## §3 各端点行为

所有端点：`handleChannel` 内先 `currentUser` + `requireAdmin`，成功统一 `ok(data)`，
均写 `admin_audit`。

1. **POST /upstream_updates/detect** `{id}`：拉取上游 `models` → 计算 `add_models`
   （上游有、本地无，排除 ignored / 重定向目标）与 `remove_models`（本地有、上游无，
   排除重定向源）→ 持久化 pending 状态 → 返回
   `{channel_id,channel_name,add_models,remove_models,last_check_time,auto_added_models:0}`。
   拉取失败仅刷新 `last_check_time` 并返回错误（`NO_BASE_URL`/`UPSTREAM_HTTP_*`/
   `UPSTREAM_TIMEOUT`/`UPSTREAM_FETCH_FAILED`）。
2. **POST /upstream_updates/detect_all**：对全部**启用**渠道逐个 detect，汇总
   `processed/changed/added/removed/failed`；落 `model_update` 任务，返回
   `{task_id,status,...summary}`。
3. **POST /upstream_updates/apply** `{id,add_models,remove_models,ignore_models}`：只接受与
   pending 交集内的 add/remove；ignore 并入 `ignored` 并从 pending 剔除；add 对同名校验
   “新增优先”；写回 `channels.models` → 返回 `{added,removed,ignored,remaining_models,
   remaining_remove_models,models,settings}`。
4. **POST /upstream_updates/apply_all**：对启用且有 pending 的渠道应用全部待办，返回
   `{processed_channels,added_models,removed_models,failed_channel_ids,results}`。
5. **DELETE /disabled**：删除 `status in (2,3)` 渠道，返回被删数量。
6. **POST /batch** `{ids}`：按 id 批量删除，返回删除数（空/非法 ids → 400）。
7. **POST /fix**：派生校验全部渠道，返回 `{success,fails}`。
8. **POST /tag/disabled|enabled** `{tag}`：把 `group_name=tag` 的渠道置 2 / 1，返回
   `{updated}`（空 tag → 400）。
9. **PUT /tag** `{tag,new_tag?,groups?,models?,model_mapping?,priority?,weight?}`：按
   `group_name=tag` 批量改白名单列；`new_tag`/`groups` 改 `group_name`；空 `models` 忽略
   （上游同）；`param_override/header_override` 拒绝。返回 `{updated}`（空 tag → 400）。
10. **POST /batch/tag** `{ids,tag}`：按 id 设 `group_name`（`tag=null`→清空），返回
    `ids.length`（对齐上游）。

---

## §4 变更文件

- **新增** `src/channel_ops_gap026_p2.js`：纯逻辑（模型名集合运算、pending diff、
  OpenAI 兼容拉取）+ D1 读写（批量删除/标签/状态、upstream 状态表、任务记录）+ `fix`
  摘要。
- **新增** `tests/test_channel_ops_gap026_p2.mjs`：39 条单测（纯逻辑、fake-D1、fetch
  stub、路由/审计静态接线）。
- **修改** `src/index.js`（最小接线）：1 处 import + `handleChannel` 内 11 条路由分支 +
  各自 `admin_audit`。**未改** `schema.sql`、`package.json`、`main`、其它端点、
  `tests/backtest.py`。

---

## §5 单测

```
node tests/test_channel_ops_gap026_p2.mjs   -> 39 passed, 0 failed
node tests/test_channel_ops_gap026.mjs      -> 27 passed, 0 failed   (批次 1 回归)
node tests/test_channel_priority.mjs        -> 30 passed, 0 failed   (回归)
node tests/test_gap035_model_whitelist.mjs  -> 36/36 passed           (import 了 index.js，证明新 import 不破坏加载)
node tests/test_system_ops_gap039.mjs       -> 18 passed, 0 failed   (回归)
node --check src/index.js src/channel_ops_gap026_p2.js -> OK
```

覆盖点：集合运算去重/保序/交并差；pending diff 的 add/remove、`model_mapping` 重定向
（目标视为已覆盖、源不被移除）、`regex:`/精确 ignore；OpenAI/Ollama/数组三种上游响应
解析与 `NO_BASE_URL`/HTTP 非 2xx/异常；状态表 upsert 往返；detect 成功与拉取失败落
`last_check_time`；apply 的交集裁剪、ignore 迁移、add 优先、models 写回；detect_all
聚合与失败隔离、apply_all 仅启用渠道；`model_update` 任务成功/全失败状态；批量删除、
禁用品清除（含 status 2/3）、标签状态切换/编辑/批设（含 400 校验）；fix 摘要。

**全量单测循环（84 个文件 ok / 15 个失败，均环境/既有问题，非本批引入）**：
`sql.js` 缺失（`external/tools`：access_token/auth_session/authz/gap030/passkey_flow）、
需活服务的 e2e `fetch failed`（gap013a/gap023/gap028a/gap032/gap033/gap034/gap038/
subscription_payment）、以及与本批无关的 `gap003_e2e`（视频任务断言）与
`native_channel_adapters`（bedrock key 断言）。本批新增/相关测试全绿。

---

## §6 全量回测（993/1003，与基线完全一致）

隔离运行（**独占 8812 端口**，未用 8787；未触碰他人 wrangler；全新持久化目录）：

```bash
# 全新 persist 目录 + 全新 schema + 全新 seed
wrangler d1 execute newapi-db --local --persist-to "$PERSIST" --file schema.sql -y
wrangler d1 execute newapi-db --local --persist-to "$PERSIST" --file /tmp/newapi-p2-seed.sql -y
wrangler dev --port 8812 --ip 127.0.0.1 --persist-to "$PERSIST" --local   # 带本地 .dev.vars
JWT_SECRET=dev-only-insecure-secret-change-me \
  python3 tests/backtest.py --mode local --no-reseed --base http://127.0.0.1:8812
# ==> 993/1003
```

失败集合 **恰为基线 9 pxr + 1 gemini-stream**：
`pxr: previous_response_id reaches a same-wire Responses channel`、
`pxr: Responses object echoes previous_response_id`、
`pxr: chained request is billed once (consume log written)`、
`pxr: stateless cross-wire conversion rejects previous_response_id (400)`、
`pxr: the same cross-wire call without the reference reaches the channel`、
`pxr: rejected stateful conversion writes no consume log`、
`pxr: soft error is rendered in the client protocol envelope`、
`pxr: unpriced model admitted when its channel names it (no offline echo)`、
`pxr: unpriced model request is billed`、
`gemini-stream: fragmented functionCall args reach chat as one call`。

> 方法学备注：首跑得 **986/1003**，多出 7 项 session/OAuth oracle 校验失败——原因是本地
> `.dev.vars` 的 `JWT_SECRET` 与回测 oracle 默认值不一致（`tests/backtest.py:328` 默认
> `dev-only-insecure-secret-change-me`）。将 `JWT_SECRET` 对齐到该默认值并用**全新 seed
> 重跑**后恢复 **993/1003**、失败集合与基线逐条一致。该 7 项为配置不一致，非代码回归。
> 回测用的 `.dev.vars` 为本地临时文件（gitignored，已清理，未提交）；全新 seed 避免
> “兑换码已消费”类脏库假失败。

---

## §7 HTTP 端到端烟测（真实 Worker，真实 D1）

在同一隔离实例上以 `admin/AdminPass123!` 登录后逐个调用（均写库并留痕）：

```
UNAUTH POST /fix                         -> 401 success=false         (AdminAuth 生效)
POST /fix                                -> {success:1, fails:0}
PUT  /tag {priority:7,models:m1,m2,m3}   -> {updated:1}
POST /tag/disabled {tag}                 -> {updated:1}
POST /tag/enabled {tag}                  -> {updated:1}
POST /batch/tag {ids:[30],tag}           -> data=1
POST /upstream_updates/detect {id}       -> success=false "上游模型拉取失败: NO_BASE_URL"  (无 base_url 时诚实报错)
POST /upstream_updates/detect_all        -> success=true status=failed, task_id 存在
POST /upstream_updates/apply {id}        -> success=true models=m1,m2,m3 (无 pending → 无变更)
POST /upstream_updates/apply_all         -> success=true processed_channels=0 (无 pending)
POST /batch {ids:[30]}                   -> data=1
DELETE /disabled                         -> data=0 (当时无禁用渠道)
```

直查 `admin_audit`，11 个 action 各 1 行：
`channel_upstream_detect`、`channel_upstream_detect_all`、`channel_upstream_apply`、
`channel_upstream_apply_all`、`channel_delete_disabled`、`channel_delete_batch`、
`channel_fix_abilities`、`channel_tag_disable`、`channel_tag_enable`、
`channel_tag_edit`、`channel_tag_batch_set`。

回测完成后已停止隔离 `wrangler dev`（仅本会话进程，8812 已释放），临时持久化目录、
临时 seed、`.dev.vars` 已清理。

---

## §8 落袋与推送

- 代码提交 `cd21562`：`src/channel_ops_gap026_p2.js`（新增）、
  `tests/test_channel_ops_gap026_p2.mjs`（新增）、`src/index.js`（接线）。
- `git pull --rebase origin migration/colab-20261126` 后 push（无 force），
  `git ls-remote` 远端头核对通过。
- 本报告提交后再 `pull --rebase` + push 并核对远端头。
- 未触碰第三批端点（codex/plugin/ollama/vllm/sglang），未动 `main`。

GAP-026-P2-DONE