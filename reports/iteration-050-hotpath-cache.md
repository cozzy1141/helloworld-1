# GAP-050 · 热路径缓存与选路索引

分支：`migration/colab-20261126`。本轮只改动本轮代码、测试、`package.json`、迁移脚本与本报告；共享的 `reports/backtest-local.*` 不进入提交。

## 1. 能力表设计

上游 `QuantumNous/new-api@185e1e5` 的 `model/ability.go` 把「渠道 × 模型 × 分组」维护为一张物化能力表，并按
`(group, model, enabled, priority DESC, weight DESC)` 选路。本轮在 D1/SQLite 上实现相同形状：

```sql
CREATE TABLE abilities (
  "group"     TEXT NOT NULL DEFAULT 'default',
  model       TEXT NOT NULL,
  channel_id  INTEGER NOT NULL,
  enabled     INTEGER NOT NULL DEFAULT 1,
  priority    INTEGER NOT NULL DEFAULT 0,
  weight      INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("group", model, channel_id)
);
CREATE INDEX idx_abilities_lookup ON abilities("group", model, enabled, priority DESC, weight DESC);
CREATE INDEX idx_abilities_channel ON abilities(channel_id);
```

- `schema.sql` 建表；`scripts/migrate.py` 对存量库幂等建表、建索引，并用
  `options['migration:g050_abilities_import']` 标记一次性把现有 `channels` 拆分导入。
- `models` 为空的渠道写入保留模型 `*`；这与历史 `selectChannel` 的「空 models = 全部模型」语义一致。
- `src/ability_index.js` 提供 `syncChannelAbilities` / `deleteChannelAbilities` /
  `rebuildAllAbilities` / `ensureAbilitiesSeeded`；所有渠道写路径都会同步。
- 热路径查询：
  `WHERE enabled=1 AND "group" IN (?, 'default') AND model IN (?, '*') ORDER BY priority DESC, weight DESC, channel_id ASC`，
  测试用 `EXPLAIN QUERY PLAN` 证明命中 `idx_abilities_lookup`，不再全表扫 `channels`。

## 2. 缓存键与失效矩阵

`src/hotpath_cache.js` 统一前缀 `g050:`，所有缓存操作 best-effort：无 KV 或 KV 异常自动回落 D1。
TTL 600 秒仅作为兜底；下列写路径全部显式删键，**不依赖 TTL 生效**。

| 键 | 内容 | 读路径 | 写后失效 |
| --- | --- | --- | --- |
| `g050:token:<sha256(key)>` | 令牌整行（含状态/额度/分组） | `db.getTokenByKey` / `getTokenByKeyRaw` | `createToken`、`deleteToken`、`toggleToken`、`updateTokenAllowIps`、`updateTokenAllowUserQuotaQuery`、`updateTokenGroup`、`token_gap034` 全量更新/批量删除/034 列回填、所有 quota reserve/release/consume/settle |
| `g050:token-id:<id>` | token id → key hash 反查 | 失效辅助 | 同上（删键时先抓 hash，保证禁用/删除的令牌立即失效） |
| `g050:user:<id>` | 用户整行（含 status/group/quota） | `db.getUserById` / `getUserByIdAnyStatus` | `updateUserQuota`、`setUserPassword`、`setUserQuotaAbsolute`、`updateUserAdmin`、`deleteUserAdmin`、用户自助改密/资料/邮箱/邀请码/设置/删除/登录戳、`users/field_endpoints`、邀请注册/返利/auth_version、订阅升降级与余额购买、topup 入账、违规扣费、任务退款 |
| `g050:option:<key>` | 单个 option 原始值 | `getCachedOption` / `getPricingOptionMap` | `pricing.setPricingOption/deletePricingOption`、`groups.setRatioMap`、`option_registry.setOption`、`model_rate_limit`、`key_auto_disable`、`option_passkey_write`、`ExposeRatioEnabled`、`grok`、任务轮询租约 |
| `g050:pricing` | 一次批量查询编译出的完整定价配置 | `pricing.loadModelPricing(DB, KV)` | 任一 pricing/计费 option 写入（按 key 失效后整份重编译） |
| `g050:group-ratios` | `group_ratio` + `group_group_ratio` 两张表 | `groups.getRatioMaps` | `groups.setRatioMap` |
| `g050:channels` | `id → 渠道路由行` 映射（只hydrate命中的 id） | `db.selectChannel` | `createChannel`、`updateChannel`、`setChannelStatus`、`applyChannelPriorityChanges`、`deleteChannel`、`touchChannelPollingIndex`、批量删除/状态/分组/模型改写的 `channel_ops_gap026_p2`、Codex key 刷新、模型下线 |

封禁路径：`updateUserAdmin(status=2)` → `invalidateUserAndTokens` 先按 DB 中该用户的 token 行收集 hash，
再删除 token 缓存、token-id 反查与 user 缓存；下一次请求即使持有旧令牌缓存也拿不到启用行。
令牌禁用同理：写后删 `token` 与 `token-id` 键，`getTokenByKey` 立即返回 `null`。

为兼容大量历史签名（billing/quota 只拿 DB），`bindKV`/`kvFor` 把同一 Worker 调用中的 D1→KV 绑定登记在
WeakMap 上；鉴权读首次传入 `env.KV` 后，深层写Helper 无需改签名即可精确删键。

## 3. 选路语义对照

| 语义 | 旧实现 | GAP-050 实现 |
| --- | --- | --- |
| 分组 | `group_name === group || group_name === 'default'` | `abilities."group" IN (group, 'default')` |
| 模型 | `models` 空=全部，否则包含请求模型 | 显式模型行 + 空列表展开的 `*` 行同时查询 |
| 启用状态 | `channels.status = 1` | `abilities.enabled = 1` |
| 优先级 | 最高 tier 优先，低 tier 仅重试使用 | `ORDER BY priority DESC` 后取最高 tier，完全一致 |
| 权重 | tier 内加权随机；0=100；均值<10 ×100 | 同一算法与常量，`weight` 取自 ability 行 |
| 排除/类型 | `excludeIds`、types/excludeTypes、原生 Gemini 类型隔离 | 保留；仅对 ability 命中的渠道做过滤 |
| `requireExplicitModel` | 空 models 不得跨协议接管 | `model !== '*'` 判定，保留 |
| key 池耗尽 | 返回 `pool_exhausted` 标记，503 fail-closed | 保留 |
| 无能力表 | 全表扫描 | `legacySelectChannel` 原代码路径兜底，旧单测不回归 |

## 4. 测试结果

- 新增 `tests/test_gap050_hotpath_cache.mjs`，已加入 `package.json` 的 `test:unit`：**17/17 通过**。覆盖
  索引计划、能力展开与排序、分组/通配/排除/优先级语义、KV hit/miss、令牌与用户写后即读、封禁立即生效、
  渠道写后重算能力表、pricing/ratios 缓存失效、缓存/冷加载计费数值逐项相等、KV 缺失回落。
- `npm run test:unit`（`BASE=http://127.0.0.1:8791`）：除 `tests/test_gap008_advancedcustom.mjs` 第 18 项外全部通过。
  该失败项（期望 `disabled`，实际 `compile_failed`）来自共享工作区中他人未提交的 GAP-008 part-2 改动，
  本轮未修改 `src/plugin_registry_gap008.js` / `tests/test_gap008_advancedcustom.mjs`，非 GAP-050 回归。

## 5. 隔离回测

步骤：删除本地 D1 状态后 `schema.sql` → `python3 scripts/migrate.py --local` →
`python3 scripts/seed.py --local --reset`；`.dev.vars` 设
`GITHUB_OAUTH_MOCK=1`、`EMAIL_VERIFY_ENABLED=true`、`EMAIL_MOCK=1`、`JWT_SECRET=`（空=默认）；
独立端口 8791 启动 `wrangler dev --local`；`git -c rebase.autoStash=true pull --rebase` 显示
`Already up to date.`；执行 `python3 tests/backtest.py --mode local --base http://127.0.0.1:8791 --no-reseed`。

结果：**1004/1004 通过，失败项 0，跳过 0**。

说明：本轮 Step 0 确认的基底是 `6207a36`，其基线为 993/1003（9 项 pxr + 1 项 gemini-stream）。
回测前分支已被其它会话推进到 `8e601a9`（`1fe6813`、`8e601a9` 修复了全部 10 项），因此当前 HEAD 的基线本身就是
1004/1004（见 HEAD 中 `reports/backtest-local.json`）。本轮结果与当前基线逐项一致，没有新增失败；
未回退他人提交、未合并 main。回测期间 `public/` 在共享工作区被删除，为满足 wrangler assets 检查临时创建了
一个最小 `public/index.html`（未提交），与 GAP-050 无关。

## 6. 已知边界

- KV 是可选加速：未绑定 KV、KV 临时故障时全部回落 D1，语义不变但性能回退。
- 10 分钟 TTL 只防病态写路径漏删键；所有受控写路径均已显式删除，封禁/禁用无 TTL 窗口。
- `g050:channels` 缓存上限 500 个渠道 id；超出后最早的条目被淘汰。
- 每次计费结算会删 token/user 缓存，下一次请求重新读 D1 并回填；这是「写后立即读新值」的必要代价。
- 不走本轮 instrumented 写 Helper 的直接 SQL（如插件实例 option）不会主动删 `g050:option:*`；
  这类配置不在热路径读缓存中，最长继承 TTL。后续如纳入热读，需要补对应失效。
- 存量库若先建表后导入渠道，首个请求由 `ensureAbilitiesSeeded` 一次性重建能力表；之后由写路径增量维护。
- 共享报告 `reports/backtest-local.json` / `.md` 不随本轮提交，工作区其它会话的改动保持独立。

## 7. 落地记录（migration/colab-20261126）

- **提交恢复**：Step 0 在共享 `/work/newapi` 中确认 `709f455` 仍在 `git log`（26 文件、1160 行新增，含
  `src/ability_index.js` 与 `tests/test_gap050_hotpath_cache.mjs`），不需要从转录重建。共享工作区中
  GAP-051/052/053 的未提交改动保持原样；落地操作全部在独立 worktree `/work/gap050-landing-wt` 完成。
- **并行 rebase 竞态修复**：核对提交内容时发现 `src/index.js` 中有 7 条缓存失效调用被上一次并行 rebase
  放错了位置（注册/GitHub 邀请奖励、self 删除、收益划转、ExposeRatio/grok 配置写入），其中一条落在对象
  字面量里导致语法错误。已按写路径逐一移回对应 D1 写入之后，语义不变；其余 25 个文件保持原状。
  修复后全部 `*.js` 通过 `node --check`。
- **rebase 冲突**：`git pull --rebase origin migration/colab-20261126` 仅 `package.json` 的 `test:unit`
  一行冲突。保留了上游新增的 `test_gap004_mj_admin.mjs` / `test_gap029_2fa_admin.mjs`，追加
  `test_gap050_hotpath_cache.mjs`；删掉原提交里指向不存在文件的 `test_gap051_channel_affinity.mjs`
  条目。无其它冲突，未合并 main，未改 `reports/backtest-local.*`。首次 rebase 后提交为 `d3e827c`
  （基于 `3b7bbef`）；推送时远端又被 GAP-008 part 2 合入推进到 `6b86053`，`git push` 因非快进被拒绝，
  随即再次 rebase：同样只有 `package.json` 的 `test:unit` 冲突，保留上游的
  `test_gap008_plugins_part2.mjs`，仍未合并 main。
- **单测**：`node tests/test_gap050_hotpath_cache.mjs` 17/17 通过；
  `node tests/test_gap008_advancedcustom.mjs` 28/28 通过（part 1 未回归）；在最终基底上另跑
  `test_gap008_plugins_part2.mjs` 24/24、`test_gap029_2fa_admin.mjs` 19/19、`test_gap004_mj_admin.mjs`
  20/20，全部通过。`npm run test:unit` 中依赖常驻 Worker 的用例在没有本地服务时必然
  `ECONNREFUSED`，不属于代码回归。
- **隔离回测**：独立 worktree 中全新 `.wrangler` 本地 D1，`schema.sql` →
  `python3 scripts/migrate.py --local` → `python3 scripts/seed.py --local --reset`；
  `.dev.vars` 设 `GITHUB_OAUTH_MOCK=1`、`EMAIL_VERIFY_ENABLED=true`、`EMAIL_MOCK=1`、`JWT_SECRET=`（空）；
  `wrangler dev --local` 独立端口 8797；`python3 tests/backtest.py --mode local --base
  http://127.0.0.1:8797 --no-reseed` 结果 **1004/1004 通过，失败 0，跳过 0**，与 PXRFIX 后基线一致，
  无新增回归。再次 rebase 到最终基底后重启 Worker、重新 `seed.py --local --reset`，同一隔离端口复跑
  仍为 **1004/1004 通过，失败 0，跳过 0**。回测产生的 `reports/backtest-local.*` 未提交。

GAP-050-DONE
