# 迭代 39 执行报告 — 多密钥池按密钥自动禁用（v1.39.0）

- 日期：2026-11-19
- 仓库：github.com/stickland1101/newapi（newapi.stickland.top）
- 对标上游：QuantumNous/new-api `model/channel.go::handlerMultiKeyUpdate` / `UpdateChannelStatus`
- 功能分支：`improve/multi-key-auto-disable-2026111906`（PR #55，基于最新 main b4166d6）

## 1. 本轮选取的功能部分与对比结论

从上游 new-api 中选取**多密钥渠道的故障级密钥自动禁用**能力做对比：

| 对比维度 | 上游 new-api | CF 版（迭代前，迭代 28 已有多密钥池） | 不足 |
| --- | --- | --- | --- |
| 状态模型 | `MultiKeyStatusList[keyIndex] = ChannelStatusAutoDisabled` + `MultiKeyDisabledReason/Time[keyIndex]` | 已有 `multi_key_status` JSON（key→status/reason/time），字段模型对齐 | — |
| 故障跃迁 | relay 判定应禁用时，`UpdateChannelStatus(id, usingKey, ...)` 只把**失败的那把密钥**置 3 | relay 失败路径无密钥级跃迁：命中 `ShouldDisableByStatusCode`/关键词/传输错误时只能整渠道冷却或禁用 | **会连同同池健康密钥一起下线**，比上游更糟——违背"池"存在的意义 |
| 全量耗尽 | `hasEnabledMultiKey` 为假才把渠道置 `ChannelStatusAutoDisabled`，reason=`all_keys_disabled` | 无 | 渠道无法在密钥耗尽后自动进入禁用列表 |
| 人工禁用保护 | `status==AutoDisabled && 已 ManuallyDisabled` 直接跳过，人工决策优先 | 无对应流程 | 自动故障可能覆盖管理员决定 |
| 失败定位 | 用 `usingKey` 精确定位索引，找不到则不动 | 无 | — |

结论：这是**失败路径上的整条能力缺失**。CF 版此前对多密钥池的故障处理是"整渠道级"的，多密钥池的隔离价值在故障场景下失效。

## 2. 实现内容（PR #55）

- `src/key_auto_disable.js`（新，纯决策 + 受控落库）：
  - `loadKeyAutoDisableConfig`：开关 `AutomaticDisableKeyEnabled`，**D1 选项优先 / `AUTO_DISABLE_KEY` env 兜底 / 默认 false**（opt-in，现有部署行为逐字节不变）；`parseKeyAutoDisableOption` 严格校验，坏值绝不静默翻转开关。
  - `isKeyFault`：复用 `retry_policy.shouldDisableChannel`（与上游 `ShouldDisableChannel` 同源：401/关键词/传输错误）；本地源故障（如池耗尽 503）不参与——请求可能根本没到上游。
  - `keyDisableReason`：剥离控制字符、按 `MAX_KEY_STATUS_REASON` 截断。
  - `applyKeyAutoDisable`：写库前**重读渠道行**（避免陈旧写复活已被他人关闭的密钥），幂等、不覆盖人工禁用；末把密钥耗尽时 `setChannelStatus(3)`；D1 写失败被吞掉（记账失败绝不让请求失败）。
  - `recordKeyAutoDisable`：决策+落库一步到位的端到端助手。
- `src/channel_keys.js::autoDisableKey`（纯函数）：索引越界/非多密钥 fail-closed；人工禁用不覆盖（`manual_disabled`）、已自动禁用幂等（`already_auto_disabled`）；写入截断 reason 与时间，返回 `remaining/allDisabled`。
- `src/channel_failover.js::relayWithFailover`：新增 `onKeyDisable` 回调。**禁用 worthy 故障优先禁密钥**；仅当池里仍有可用密钥（禁密钥成功且非全耗尽）才跳过整渠道冷却。单密钥、池已耗尽、开关关闭 → 完全走旧逻辑。
- `src/relay_retry.js::runRelay`：`onKeyDisable` 惰性读取开关（失败路径才读 D1，成功请求零额外读），回报 `keyIndex`。
- `src/index.js`：chat `attempt` 上报 `keySel.index`（仅多密钥池），`/api/option/` GET 暴露 + PUT 写入开关（管理员审计 `channel_multi_key_auto_disable.update`）；版本 `1.39.0-cloudflare` / `cf-1.39.0`。
- `wrangler.toml` / `README.md`：新增 `AUTO_DISABLE_KEY` env 说明。

## 3. 回测（提交前必跑，全部实跑）

| 项目 | 结果 |
| --- | --- |
| `node --check`（5 个改动 JS） | 通过 |
| `node tests/test_key_auto_disable.mjs` | **20/20** |
| `npm run test:unit` 全链路（含新增 20 项） | 通过（各分套件 26/26、36/36 … 全绿） |
| 全量本地回测（含 7 项 autokey e2e） | **969/969，0 FAIL** |
| `wrangler deploy --dry-run` | 通过（`AUTO_DISABLE_KEY ("false")` 默认关闭已进 vars） |

新增 e2e 覆盖：开关经 `/api/option/` 暴露、管理员可开、**确定性 401**（自指 base_url + 无效 key）只禁用被用密钥、池继续用剩余密钥服务、末把密钥耗尽后渠道置 3、开关测后复位。夹具用"无人服务的目标模型 + 2e6 权重/优先级"保证在共享生产库上也确定性独占顶层路由。

## 4. 代码审查结论

独立审查确认对标准确性，未发现需修改项：

1. **人工禁用优先**：`autoDisableKey` 对 `KEY_STATUS_MANUAL_DISABLED` 直接返回 `changed:false`，与上游 `UpdateChannelStatus` 的 `manually disabled → skip auto` 一致——自动故障不会覆盖管理员决定。
2. **幂等**：已 auto-disabled 的密钥再次命中只更新 `remaining/allDisabled`，不重复写。
3. **全量耗尽才禁渠道**：`allDisabled = remaining === 0` 才 `setChannelStatus(3)`，健康密钥仍服务时渠道保持 status 1。
4. **重读防陈旧写**：`applyKeyAutoDisable` 在写前 `getChannelById` 重读，规避 read-modify-write 复活他人刚关的密钥。
5. **成功请求零开销**：开关读取与 `isKeyFault` 判定都在失败/禁用路径，成功 relay 不增加 D1 读。
6. **向后兼容**：默认 false，现有部署逐字节不变。

**覆盖面说明（非本 PR 缺陷，列为后续候选）**：当前仅 `/v1/chat/completions` 走 `runRelay`（failover+重试+禁用）；messages/responses/embeddings/completions/moderations/rerank/images/audio/gemini 均为独立单次 fetch handler，本版这些端点本就没有渠道级 auto-disable。把这 9 个端点统一接入 failover/禁用编排属跨端点重构，风险与回归面大，不在本 PR 单一职责内，建议后续单独迭代。

## 5. PR 处理与部署

- **PR #55**（`improve/multi-key-auto-disable-2026111906` → main）：作者 stickland1101，状态 mergeable/clean，基于最新 main。合并前门禁 = 本地 969/969 + dry-run（CI 设计为仅 push main/beta 触发，PR 不触发）。
- 已合并：merge commit `b38702f`。合并触发 CI run `44504809222`（push，head b38702f1），
  最终 **conclusion = success**：
  - `ci` job 全 success（安装 → dry-run → 单测 → 本地 D1/Worker → 本地回测 969/969）。
  - `deploy-production`：部署（迁移+secret+Worker）success、首次种子 success、
    线上回测 success。
  - 生产域名 `/api/status` 实测 `1.39.0-cloudflare`（部署前 `1.36.0`）；线上冒烟
    `GET /api/option/` 无鉴权 → 401、无效 key `POST /v1/chat/completions` → 401 且带
    request id（路由与原追踪号均正常）。
- 迭代文档与回测留痕随后由 commit `ab4f35c` 提交并推送到 main（触发一次幂等重部署）。
