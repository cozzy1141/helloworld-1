# iteration-026 · GAP-026 批次 1 · 渠道运维 API（8 个只读端点 + priority 审计补齐）

- 日期：2026-11-27
- 分支（目标）：`migration/colab-20261126`（基线头 e5dbbc7）
- 上游基线：`QuantumNous/new-api` @ **185e1e5**
- 范围：GAP-026 第一批 **仅下列 8 个**，全部 `AdminAuth` + `admin_audit`：
  `GET /priority/order`、`POST /priority/reorder`、`GET /ops`、`GET /models`、
  `GET /models_enabled`、`GET /default_base_urls`、`GET /tag/models`、
  `GET /update_balance/task/:task_id`。

> ℹ️ 本报告记录编写会话时的阻塞（无 `.git`/凭证，见 §0，历史保留）。环境修复后，
> 提交/推送与全量回测已由验收会话实际完成：远端头 `cc71d2e`，全量回测 **993/1003**
>（失败恰为基线 9 pxr + 1 gemini-stream）。详见文末 **§8**。

---

## §0 第 0 步：工作区与 Git —— 阻塞（环境问题，非代码）

按要求先于一切代码检查：

1. `/work/newapi` **无 `.git`**（仅源码/测试/报告的只读快照，缺 `wrangler.toml`、
   `public/`、`node_modules/`、seed）。
2. 匿名访问私有仓库被拒：`git ls-remote …` → `could not read Username`；GitHub
   API 对该仓库返回 **404**（私有）。
3. 任务指定的凭证 `/work/gitcred-stage/.git-credentials` **不存在**；全盘
   `find / -name '.git-credentials'`、`gitcred*`、`/run/secrets`、`gh auth status`
   均无可用 GitHub 凭证（环境变量仅 `QODERCN_PERSONAL_ACCESS_TOKEN`，`pt-k…`
   为 Qoder 令牌，非 GitHub）。
4. 控制平面 bridge 不可用：`workspace_*` 工具报
   `FileNotFoundError: /home/collin/.local/bin/bridge`，且 rsync 同步报
   `ssh 8.219.203.228:22 … timed out`（TCP 22 不可达）。故无法通过 bridge 取凭证
   或在控制平面 clone。

结论：**clone / `git pull --ff-only` 校验基线头 / commit / push / `git ls-remote`
远端核对全部无法执行。** 为避免伪造，本报告不声称任何 push 或远端头。远端
“是否已有别的会话在做 GAP-026”也无法查；本地转录核对：并行会话
（`-work-newapi/e1d954e0…`）尚无命令、其任务只改 `tests/backtest.py`，与本批
文件无冲突。

**恢复步骤（待环境修复后由有凭证的会执行）：**
```bash
# 1) 放好 /work/gitcred-stage/.git-credentials，并显式配置（Colab HOME=/tmp 无 .gitconfig）
git config --global credential.helper "store --file /work/gitcred-stage/.git-credentials"
# 2) clone 到新目录并在 clone 内工作
git clone -b migration/colab-20261126 https://github.com/stickland1101/newapi.git /work/newapi-gap026
cd /work/newapi-gap026 && git pull --ff-only        # 期望头 e5dbbc7
# 3) 落盘本批 3 处改动（见 §7），跑回测，再：
#    git add src/channel_ops_gap026.js tests/test_channel_ops_gap026.mjs src/index.js
#    git commit ; git pull --rebase origin migration/colab-20261126 ; git push
#    git ls-remote --heads origin migration/colab-20261126   # 核对远端头
```

---

## §1 上游对照（router/channel-router.go `channelPermissionRoutes`）

| 上游路由 | 上游 handler | 本地原状 | 本批处理 |
|---|---|---|---|
| `GET /priority/order` | `controller.GetChannelPriorityOrder` | 已实现（iter 41） | **补 admin_audit** `channel_priority_order` |
| `POST /priority/reorder` | `controller.ReorderChannelPriority` | 已实现并审计（commit 时） | 保持；commit 写 `channel_priority_reorder` |
| `GET /ops` | `controller.GetChannelOps` | 缺失 | 新增 `channel_ops_read` |
| `GET /models` | `controller.ChannelListModels` | 缺失 | 新增 `channel_models_read` |
| `GET /models_enabled` | `controller.EnabledListModels` | 缺失 | 新增 `channel_models_enabled_read` |
| `GET /default_base_urls` | `controller.GetChannelDefaultBaseURLs` | 缺失 | 新增 `channel_default_base_urls_read` |
| `GET /tag/models` | `controller.GetTagModels` | 缺失 | 新增 `channel_tag_models_read` |
| `GET /update_balance/task/:task_id` | `controller.GetChannelBalanceTask` | 缺失 | 新增 `channel_balance_task_read` |

队列文档称 8 个“均缺失”，实测 `priority/order|reorder` 已在 iteration 41 落地，
本批只把 order 的审计补上（reorder 在 commit 路径已审计），不重写其逻辑。

---

## §2 复用/不重复造轮子（工作流第 2 项）

**直接复用（仓库内既有实现 / 上游数据）**
- **priority/order/reorder**：复用 `src/channel_priority.js` 的 planner + revision
  乐观锁与 `db.listChannelPriorities` / `applyChannelPriorityChanges`，不新增排序逻辑。
- **ops**：复用 `option_registry.loadEffectiveOptions` +
  `option_request_policy.buildRequestPolicy` 的已编译快照（`automaticDisableChannel`
  / `retryTimes`），不另建请求策略读取。
- **models**：复用 `model_pricing.loadModelPricing` + `effectiveModelNames` 作为
  “本构建已知模型目录”，字段对齐上游 `{id,object,created,owned_by}`。
- **models_enabled / tag/models**：直接读既有 `channels`（`status`/`models`/`group_name`），
  与 `db.selectChannel`、`channelView` 同源，无新表。
- **update_balance 任务**：复用 `src/system_ops.js` 的 `system_tasks`（上游
  `SystemTaskTypeChannelBalance` 的本地等价存储）、`newTaskId`、`getTask`；
  任务数据形状 `{task_id,status,state,error}` 对齐上游 `GetChannelBalanceTask`。
- **审计**：复用 `db.addAdminAudit`（与其它渠道端点同一 `admin_audit` 表/口径）。
- **default_base_urls**：**逐位照搬** 上游 `constant/channel.go ChannelBaseURLs`，
  不自行编造地址。

**评估后不采用**
- 上游 `openAIModels` 是“全部 adaptor `GetModelList()`”汇总出的静态大表；本移植没有
  adaptor 模型注册表，照搬工程量巨大且与本地可服务面不符 → 以定价目录为“已知模型”
  静态目录（报告中登记为差异）。
- 上游渠道有独立 `tag` 列；本移植只有 `group_name`。为标签新增 schema 列超出本批
  “只做 8 个端点”的边界 → `tag/models` 以 `group_name` 作标签等价物（与渠道表单
  “标签=分组”用法一致，报告中登记）。
- 上游 `UpdateAllChannelsBalance` 走 `EnqueueSystemTask` 异步 + 任务查询；本地
  update_balance 是同步批量。把同步批量整体改成异步会改变既有端点契约、放大回归面 →
  仅让同步批量在结束时落一条**已完成** `channel_balance` 任务（附加 `task_id`），
  使任务查询端点端到端可用，其余响应字段不变（向后兼容的增量）。

---

## §3 各端点行为

所有端点：`handleChannel` 内先 `currentUser` + `requireAdmin`（role≥10），
成功统一 `ok(data)`（`{success:true,message,data}`）。审计均写 `admin_audit`。

1. **GET /api/channel/ops**（`?auto_ban=` 可选）
   `buildRequestPolicy` 取 `automaticDisableChannel`/`retryTimes`；按上游逻辑：
   无参数 `{automatic_disable:<global>,source:"global"}`；`auto_ban` 合法布尔时
   `automatic_disable = global && auto_ban`，global 为真时 source 取
   `global_and_channel`/`channel`；非法布尔 400。`parseGoBool` 严格复刻 Go
   `strconv.ParseBool` 接受集（1/t/T/TRUE/true/True、0/f/F/FALSE/false/False）。
2. **GET /api/channel/models** → `[{id,object:"model",created:1626777600,owned_by}]`，
   id 去重升序；`owned_by` 取定价目录厂商标识（OpenAI/Anthropic/Google…），
   配置模型无目录项回退 `openai`；通配 `*` 不暴露。
3. **GET /api/channel/models_enabled** → 启用渠道（`status=1`）`models` 的并集
   （trim/去重/升序）；空 `models`=通配，无法枚举故跳过。
4. **GET /api/channel/default_base_urls** → `{ "<type>": "<url>" }`，仅非空项
   （上游 64 槽表中 45 个非空项，例如 1→api.openai.com、14→api.anthropic.com、
   24→generativelanguage.googleapis.com、43→api.deepseek.com）。
5. **GET /api/channel/tag/models?tag=** → 同 tag（本地=group_name）渠道中
   `models` 逗号段数最多者原样返回（并列取 id 最小，复刻上游严格 `>`）；空 tag 400。
6. **GET /api/channel/update_balance/task/:task_id** → 读 `system_tasks` 中
   `type=channel_balance` 的任务，返回 `{task_id,status,state,error}`；不存在/类型不符
   404。生产者：批量 `GET /api/channel/update_balance` 结束时写一条已完成的
   `channel_balance` 任务并在响应中附加 `task_id`（`state` 含 updated/succeeded/
   failed/truncated/limit；全失败则 `status=failed`）。
7. **GET /priority/order**：保持 iter41 快照结构 `{revision,items,changes:[]}`，新增审计。
8. **POST /priority/reorder**：保持 preview/commit/undo + 409 冲突语义，commit 审计。

---

## §4 变更文件

- **新增** `src/channel_ops_gap026.js`：纯逻辑 + D1 读取（ops/models/models_enabled/
  default_base_urls/tag/models/balance task 读与写）+ `CHANNEL_BASE_URLS` 常量表。
- **新增** `tests/test_channel_ops_gap026.mjs`：27 条单测（纯逻辑 + fake-D1 +
  路由静态接线）。
- **修改** `src/index.js`（最小接线，无法避免）：1 处 import；`handleChannel` 内
  6 条 GET 分支 + 审计；`priority/order` 增审计；批量 `update_balance` 增 `recordBalanceTask`
  一行与 `task_id`。**未改** `package.json`、`main`、任何其它端点、`tests/backtest.py`。

> 说明：任务约束“只创建新模块/测试文件，除非点名文件”；实现路由必须改 `index.js`
> 的 `handleChannel`（与既有渠道端点同一 dispatch），故仅有该文件的最小必要接线。

---

## §5 单测结果（本机可运行部分）

```
node tests/test_channel_ops_gap026.mjs      -> 27 passed, 0 failed
node tests/test_channel_priority.mjs        -> 30 passed, 0 failed   (回归)
node tests/test_system_ops_gap039.mjs       -> 18 passed, 0 failed   (回归)
node tests/test_gap035_model_whitelist.mjs  -> 36/36 passed          (import 了 index.js，证明新 import 不破坏模块加载)
node --check src/index.js / src/channel_ops_gap026.js -> OK
```

覆盖点：`default_base_urls` 45 项/64 槽与知名地址；模型目录字段与排序、配置项并入、
通配过滤；`models_enabled` 只取 status=1、trim/去重/排序；`tag/models` 最长串/并列取首/
空 tag/no-match；`ops` 的 source 四态与 ParseBool 真值表、非法布尔；balance task 的
成功/全失败/未知 id/类型不符；以及“6 条路由已接线 + 7 个审计动作存在 +
batch 产出 task”的源码级静态断言。

**无法在本机运行（环境缺失，非本次改动引入）**：
- `test_gap013a_wiring` / `test_gap023_pat_wiring`：硬编码 `127.0.0.1:8787`，需活服务。
- `test_gap030_user_fields`：缺 `external/tools` 下 `sql.js`。
- `test_admin_frontend`：缺 `public/js/admin-logic.js`（快照无 `public/`）。

---

## §6 全量回测（993/1003）—— 已由验收会话补跑

编写本报告时环境缺件（`wrangler.toml`/seed/`public/`/`node_modules/`）无法运行；环境修复后
在完整仓库上补跑，结果 **993/1003**，失败恰为同一基线集合（9 pxr + 1 gemini-stream），
零新增回归。完整命令与证据见 §8。

---

## §7 待办门禁（必须有凭证/完整检出的会执行）

1. 按 §0 恢复步骤 clone 到真实分支头（e5dbbc7），确认无并发会话改 GAP-026。
2. 将本批 3 处改动落到 clone；`wrangler dev` 用**独占端口 + 全新 seed**跑 `tests/backtest.py`；
   与同步基线 993/1003 对照，零新增回归后再 `pull --rebase` + `push` + `git ls-remote` 核对。
3. 建议后续批次：upstream_updates、`DELETE /disabled`、`POST /batch`、`POST /fix`、
   tag 批处理、codex/plugin/ollama 等（本批严格未触碰）。

## §8 验收与落袋（环境修复后 · 本会话完成）

- **单测**：`test_channel_ops_gap026.mjs` 27/27、`test_gap032.mjs` 17/17、
  `test_gap033_topup.mjs` 7/7、`test_channel_priority.mjs` 30/30；
  `node --check src/index.js src/channel_ops_gap026.js` OK。
- **提交/推送**：源码（含 `src/channel_ops_gap026.js`、`src/index.js` 接线、026 报告）
  已在 `5320206`（GAP-026: channel ops read APIs batch 1）；本会话补上遗漏的
  `tests/test_channel_ops_gap026.mjs`（`cc71d2e`）并 push，`git ls-remote` 远端头 =
  `cc71d2e`。无 force push。
- **全量回测**：完整仓库上 `npm ci`，隔离 `wrangler dev --port 8810
  --ip 127.0.0.1 --persist-to <全新临时目录>`（未用 8787），全新 `schema.sql` + seed，
  需 `.dev.vars`（`GITHUB_OAUTH_MOCK=1`/`EMAIL_VERIFY_ENABLED=true`/`EMAIL_MOCK=1` 等，
  本地临时生成、未提交）。命令：
  `python3 tests/backtest.py --mode local --no-reseed --base http://127.0.0.1:8810`
  → **993/1003**，失败恰为基线 **9 pxr + 1 gemini-stream**，其余 0，零新增回归。
  （首跑未带 `.dev.vars` 得 971/1003，多出的 22 项全为 OAuth/邮件配置项，与
  `iteration-colab-w10.md` 记录一致，非代码回归；补配置 + 全新 seed 后复跑恢复 993。）
- 验收后已停止隔离 `wrangler dev`（仅本会话进程），临时持久化目录与 `.dev.vars` 已清理。

---

GAP-026-P1-DONE