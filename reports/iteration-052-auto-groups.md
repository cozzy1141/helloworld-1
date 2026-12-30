# 迭代 052：Token 自动分组（auto）、TokenAutoGroups 与跨组重试

## 范围与参照

本轮实现基于上游 `QuantumNous/new-api` @ `185e1e5`，只参考语义，不搬运 Go 代码：

- `setting/auto_group.go`：默认 `AutoGroups=["default"]`、`MaxTokenAutoGroups=5`、`DefaultUseAutoGroup=false`；
- `service/group.go`：`GetUserUsableGroups` / `FilterUserTokenAutoGroups` / `GetRequestAutoGroups`；
- `middleware/auth.go`：`ContextKeyTokenCrossGroupRetry` / `ContextKeyTokenCrossGroupRetry` 所携带的 token 意图；
- `service/channel_select.go`：group 内按 priority tier 穷尽后再进入下一个 group；
- `service/relay_error.go` + `model/request_policy.go`：有界重试与错误分类。

新增：

- `src/token_auto_groups.js`：配置校验/持久化/请求期解析/重试分类；
- `tests/test_gap052_auto_groups.mjs` + `package.json` 的 `test:unit`；
- `schema.sql` / `scripts/migrate.py`：`token_auto_groups` 表（新库 + 存量库升级）；
- `src/channel_failover.js`、`src/relay_retry.js`、`src/index.js`：接入解析、重试、计费与管理端点。

## 自动分组规则（可查询、可覆盖）

请求期 `resolveAutoPlan()` 产出的是纯数据结构：`enabled / groups / selected / reasons / scores / cross_group_retry / cross_retries / backoff_ms`，管理端 `GET /api/auto-groups/resolve?token_id=&model=` 可直接查看同一份结果，所以“为什么选这个组”是可审计的。

规则来源（按 `priority` 降序求值，再按发现顺序入队）：

1. `token`：令牌字段（`name`、`group_name`、`model_limits`、`priority`、`remain_quota`、`unlimited_quota`）与正则 `pattern` 匹配；
2. `model`：请求模型与正则匹配；
3. `channel`：以 GAP-050 的 `abilities(group, model, channel_id)` 为能力事实，按组内最高启用优先级排序，可用 `min_priority` 过滤。

之后追加全局/令牌白名单顺序与能力兜底；去重并裁剪到 `max_count`（默认 5，范围 1..50）。没有一条规则能引入用户不可用、或对该模型没有任何启用 ability 的组：能力过滤发生在规则之后，且在“至少有一个可路由组”时生效。`group:"auto"` 的令牌仍按 GAP-034 存为空组（继承用户组），不会污染显式 group 的令牌：显式 `tokens.group_name` 非空时直接返回 `pinned_group` 并完全保留旧行为。

GAP-051 亲和只改变排序：若 `affinityState.channelId` 在某个候选组的能力集合里，该组被提到最前；它不能让被禁用/低优先级的渠道重新变为可用——真正的选路仍由 `db.selectChannel` 按 ability → 亲和 → enabled/priority/weight 完成。

## 重试策略（跨组，有界）

- 顺序：每次失败后推进到 `groups[]` 的下一组；同一组内的 failover 继续复用旧逻辑（排除失败渠道、KV 冷却、多 key 池）。重试上限取 `max(RETRY_TIMES, cross_retries)`，硬上限 5。
- 可重试：网络异常/超时、408、429、500–599；`decideGroupRetry()` 同时检查剩余预算。
- 不可重试：其它 4xx（特别是 401/403 等鉴权类）立即失败，不做跨组“换账号”尝试；2xx 与 `noRetry` 软错误也立即停止。
- 退避：`backoff_ms * 2^(attempt-1)`，受 `backoff_cap_ms` 限制（默认 25ms / 500ms）。GAP-052 关闭时不休眠、不读额外 KV 冷却状态。
- 可观测：每次尝试输出结构化日志 `{gap:'gap052', event:'attempt', attempt, group, channel, status, ok}`；响应头 `x-newapi-auto-group`、`x-newapi-auto-groups`、`x-newapi-attempt-groups` 暴露计划与实际尝试顺序（关闭时不新增头）。

## TokenAutoGroups（开关 / 规则 / 白名单）

全局配置存 D1 `options` 并用 KV 短缓存镜像：`TokenAutoGroupsEnabled`、`AutoGroups`、`MaxTokenAutoGroups`、`TokenAutoGroupsRules`、`TokenAutoGroupsCrossRetry`、`TokenAutoGroupsCrossRetries`、`TokenAutoGroupsBackoffMs`、`TokenAutoGroupsBackoffCapMs`、`DefaultUseAutoGroup`。默认值全部对应“关闭/旧行为”。

令牌级配置存新表 `token_auto_groups(token_id, enabled, groups, rules, cross_group_retry, updated_at)`；`enabled=-1` 表示继承全局开关，`0` 是令牌级强关，`1` 是显式开启。管理端（仅管理员，`legacyAdminDenied`）：

- `GET/PUT /api/auto-groups/config`
- `GET/PUT /api/auto-groups/token/:id`
- `GET /api/auto-groups/resolve?token_id=&model=`

所有写操作走 `db.addAdminAudit`。旧 dashboard 的 `group:"auto" + cross_group_retry=true` 在令牌创建时转成一个真实 opt-in；没有该意图的令牌只随全局开关变化。全局关闭、且令牌配置不存在/继承时，`resolveAutoPlan()` 只返回 `disabled`，`groupCtx`、选路、计费头完全保持原样。

## 计费一致性

跨组重试只复用一次配额预扣：`billing.reserveForRelay()` 在第一次上游调用前调用一次，`relayWithFailover` 的各失败尝试不产生任何 `settleForRelay` / 日志写入。最终成功时 `bill()` 使用最后成功尝试的 `finalGroup` 重新计算 group ratio，结算 `settlementDelta(reserved, actual)` 一次，写一条消费日志；全部失败时只调用一次 `releaseForRelay()` 回滚。测试断言 `used_quota`、`request_count`、`quota` 均只变化一次，失败尝试不产生额外计费。

## 测试

`npm run test:unit` 追加 `node tests/test_gap052_auto_groups.mjs`。该套件覆盖：配置校验与持久化、关闭时的基线行为、token/model/channel 规则排序与白名单裁剪、能力过滤与亲和仅排序、令牌级开关与 pinned group、重试分类与退避上限、跨组顺序/上限/鉴权 4xx 立即停止、单次计费/失败回滚、以及管理端与 relay 接线检查。

## 回测

在独立副本 `/tmp/gap052-backtest`（独立 `.wrangler/state`、独立端口 `8976`）执行全新本地回测：

```
npx wrangler d1 execute newapi-db --local --file schema.sql
python3 scripts/migrate.py --local
python3 scripts/seed.py --local --reset
python3 tests/backtest.py --mode local --base http://127.0.0.1:8976 --no-reseed
```

`.dev.vars` 使用 `GITHUB_OAUTH_MOCK=1`、`EMAIL_VERIFY_ENABLED=true`、`EMAIL_MOCK=1`、空 `JWT_SECRET`。
首次运行 1003/1004，唯一失败是 `GET / serves dashboard :: 404`：工作区中并行任务删除了 `public/*`，与本轮无关；在隔离副本里从 HEAD 还原静态资源后重跑，结果为 **1004/1004 passed**，无新增回归。共享的 `reports/backtest-local.json/.md` 未被改动（回测产物只写入隔离副本）。

## 已知边界

- Auto 组只对当前支持 `runRelay` 的 `/v1/chat/completions` 做逐次跨组重试；其它协议使用首个 Auto 组做选路与计费，但沿用各自原有的单请求失败处理。
- 规则正则由管理员提供，解析失败即视为不匹配；规则条数与组数被 D1 存储长度和 `max_count` 限制。
- 亲和缓存最终一致；KV 不可用时退化为无亲和提示，不会退化成无能力过滤。
- 全局配置切换后 KV 镜像通过显式删除失效；跨实例传播受 KV 最终一致性影响，D1 始终是权威源。

## 落地记录（migration/colab-20261126）

- **提交恢复**：共享 `/work/newapi` 中的 `26bbc7f` 完整存在（`src/token_auto_groups.js`、`tests/test_gap052_auto_groups.mjs`、`schema.sql`/`scripts/migrate.py`、计费与 relay 接线、本报告），未从转录重建实现。全程在隔离 worktree `/tmp/gap052-land-wt` 操作；共享 worktree 中他人未提交的改动（包括 `public/*` 误删）未被触碰、未被带入提交。
- **rebase 冲突处理**：本地链分叉自 `3b7bbef`，比远端 `eff0e91` 多一份 GAP-050；本地副本 `adb48eb` 还把两处 `hotpath.invalidateOptionForDB` 插错位置，其中一处导致 `src/index.js` 语法错误。rebase 到 `origin/migration/colab-20261126` 时跳过这份重复的 GAP-050（保留远端正确版本），再依序重放 GAP-051（`22d4290`）、GAP-053（`166ad5a`）、GAP-052（追加本落地记录前的 `4856752`）。两轮 `package.json` 冲突均按“保留双方全部测试入口”解决（最终 64 项，含 GAP-052），其余文件自动合并；重放后 `node --check src/index.js` 通过，GAP-052 接线无缺失。
- **测试（重放后）**：GAP-052 `10 passed, 0 failed`；GAP-050 `17 passed, 0 failed`；GAP-008 part 1 `28 passed, 0 failed`。附带验证 GAP-051 `8/8`、GAP-053 `10/10`。
- **落地回测**：隔离 worktree 中全新本地 D1（`npx wrangler d1 execute newapi-db --local --file schema.sql` → `python3 scripts/migrate.py --local` → `python3 scripts/seed.py --local --reset`），独立 `.wrangler/state` 与端口 `8977`；`.dev.vars` 为 `GITHUB_OAUTH_MOCK=1` / `EMAIL_VERIFY_ENABLED=true` / `EMAIL_MOCK=1` / 空 `JWT_SECRET`。`python3 tests/backtest.py --mode local --base http://127.0.0.1:8977 --no-reseed` 结果 **1004/1004 passed**，无新增回归；`reports/backtest-local.*` 只在隔离副本生成，已还原，不带入推送。
- **推送**：从隔离 worktree 执行 `git push origin HEAD:migration/colab-20261126`；未合 main，未改 `reports/backtest-local.*`，未触碰共享 worktree 的他人改动。

GAP-052-DONE
