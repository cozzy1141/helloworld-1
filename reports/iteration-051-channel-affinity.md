# GAP-051 — 渠道亲和（channel affinity）

分支：`migration/colab-20261126`。基底：PXRFIX `8e601a9`，共享工作区中 GAP-050 已在其上提交为
`709f455`（本轮选路实现依赖该提交的能力索引）。本轮只提交 GAP-051 代码、测试、`package.json` 与本报告；
shared `reports/backtest-local.*` 未改动、不进入提交。

拉取检查：回测前执行 `git -c rebase.autoStash=true pull --rebase origin migration/colab-20261126`
时，远端已被其它会话推进（`bc4006d`、`3b7bbef`），重放本地 `709f455` 与这些他人提交发生冲突；
按约束只处理自己的冲突，立即 `git rebase --abort`，autostash 完整恢复，未合并 main、未回退他人提交。
回测因此使用当前共享工作树的隔离副本（含 PXRFIX + GAP-050 + GAP-051），不改动共享工作区状态。

## 1. 与上游 QuantumNous/new-api @185e1e5 的对照

| 上游 | 本 Worker 实现 | 说明 |
| --- | --- | --- |
| `setting/operation_setting/channel_affinity_setting.go`：`ChannelAffinitySetting`、`ChannelAffinityRule` | `options` 表的 `channel_affinity_setting.*`（沿用 GAP-038 的键） | 不新增迁移；`option_request_policy.js` 校验 `name`/`rule_name`、`key_sources`、`channel_id`、`group`、`user_id(s)`、`include_*`、`ttl_seconds`、`session_mode` 等字段，旧 GAP-038 规则继续可读 |
| `KeySources`：`context_int`/`context_string`/`request_header`/`gjson` | `channel_affinity.js extractValue()` 支持全部四种类型 | 请求头统一小写；`gjson` 支持点分路径；值为空时回落到静态 `channel_id` 的作用域键 |
| `session_mode`：`off/prefer/strict/inherit` + 旧 `sticky/rotate` | `normalizeSessionMode()` | `off` 跳过；`strict` 在本实现中降级为“强偏好但永不硬绑定”，因为 GAP-051 要求不可用时必须回退、不死锁 |
| `cache key` = 规则名 + 可配置 include + 键指纹 | `affinity:cache:<rule>:<model?>:<group?>:<user?>:<fp>` | `include_model_name/include_using_group` 控制显式分段；用户维度进入键指纹或显式分段，因此同组同模型不同用户不共享 pin |
| 进程内混合 LRU | KV 中的 JSON 信封 `{__g051, channel_id, expires_at}` + `expirationTtl` | 跨 isolate 可见；读时校验信封/过期时间，坏值立即删除 |
| `SelectChannelForRequest`：pin 先于随机选择，失效时清理 | `db.selectChannel()` 在 GAP-050 ability 候选中把 pin 作为 **同优先级层内** 的偏好 | 仍由 abilities 负责 enabled/group/model/type/weight/key-pool；低优先级 pin 不可越级，pin 失效后回到原有权重轮盘 |
| `RecordAffinity` / `GetChannelAffinityUsageCacheStats` | `observeAffinity()` 写 `affinity:usage:<rule>:<group>:<fp>`；`GET /api/log/channel_affinity_usage_cache` | `hit/total/fallback/cache_hits/window_seconds/token` 计数，规则名/分组/指纹为必填查询条件 |
| `ClearChannelAffinityCache` | `DELETE /api/option/channel_affinity_cache?rule_name=…` 或 `?all=true` | 两种粒度均显式删除 KV，不等待 TTL；清空后下一次请求重新计算 pin |

## 2. 缓存设计与失效矩阵

- 规则配置缓存：`g050:affinity:policy`（编译后的 request policy 快照）。
- 亲和 pin：`affinity:cache:*`，信封带 `__g051` 标记，TTL 兜底；读取发现过期/损坏立即 `KV.delete`。
- 用量统计：`affinity:usage:*`（GAP-032 既有命名空间，新增 `fallback`/`cache_hits` 字段）。

| 触发写 | 删除的 KV | 时机 |
| --- | --- | --- |
| `PATCH /api/option/channel_affinity` 或 request_policy 亲和字段写入 | `g050:affinity:policy` + 全部 `affinity:cache:*` | D1 `setOption` 之后、返回配置之前 |
| `createChannel` / `updateChannel` / `setChannelStatus` / `applyChannelPriorityChanges` / `deleteChannel` | 对应 `channel_id` 的 pin | D1 写入 + ability 同步之后 |
| 同一请求内 pin 指向的渠道被排除/禁用/不在能力表 | 该请求的 pin key | `observeAffinity()` 判定未命中目标渠道后立即删除，回退正常选路 |
| `DELETE /api/option/channel_affinity_cache?rule_name=X` | 规则 X 的 pin | handler 内显式删除；下一次请求必重新计算 |
| `DELETE /api/option/channel_affinity_cache?all=true` | 全部 pin | 同上 |
| KV 不可用 / 写入失败 | 无需失效 | 全部亲和逻辑 best-effort，直接回落 D1/原选路 |

## 3. 测试与验证

- 新增 `tests/test_gap051_channel_affinity.mjs` 并加入 `npm run test:unit`：8/8 通过，覆盖
  配置持久化与非法规则拒绝、策略缓存显式失效、同优先级亲和命中、用户维度隔离、
  低优先级 pin 不越级、渠道禁用后的显式失效与回退、缓存查看/规则级与全量清理后重算、
  权限边界（配置 401/403/200、usage 读遵循 `log:read`）、无 KV 时优雅降级。
- 未破坏既有单测：GAP-050 hot-path 17/17、GAP-032 17/17、GAP-054 13/13、
  `retry` 35/35、`test_option_registry`、GAP-050 之后的 relay 相关套件均通过。
  GAP-008 为 27/28；唯一失败项 `18 status disable …` 期望 `disabled`、实际 `compile_failed`，
  来自共享工作区他人未提交的 GAP-008 part-2 改动（`plugin_registry_gap008.js` 与测试文件），
  本轮未修改这两个文件，非 GAP-051 回归；该现象亦记录在 GAP-050 迭代报告中。
- 隔离回测：`schema.sql` → `python3 scripts/migrate.py --local` → `python3 scripts/seed.py --local --reset`；
  `.dev.vars` 设 `GITHUB_OAUTH_MOCK=1`、`EMAIL_VERIFY_ENABLED=true`、`EMAIL_MOCK=1`、`JWT_SECRET=`（空=默认）；
  独立端口 `8792` 启动 `wrangler dev --local`，执行
  `python3 tests/backtest.py --mode local --base http://127.0.0.1:8792 --no-reseed`。
  结果：**1004/1004 通过，0 失败，0 跳过**，与 PXRFIX 基线一致。
- 新增 HTTP 冒烟（隔离实例）：配置/缓存 usage 三个端点的匿名 401、demo 403、管理员 200；
  管理员 PATCH 配置 200、demo PATCH 403、管理员 DELETE 全量清理 200。

## 4. 已知边界

- 亲和是偏好而非硬绑定：`strict` 与旧别名一样只提高优先级；渠道被禁用、冷却、分组/模型不匹配、
  密钥池耗尽或优先级更低时都会回退，不会造成重试死锁。
- 用户维度默认进入键指纹；只有配置 `user_id`/`user_ids` 时才额外产生显式 `u<id>` 分段。
- pin 只在同优先级顶层候选中生效；这是为满足“不旁路 GAP-050 优先级语义”的刻意约束。
- 缓存容量上限来自 `ChannelAffinityMaxEntries`，当前实现依赖 TTL + 显式删除，未做精确 LRU 淘汰；
  极端高基数的手工规则仍需运维侧清理。
- 用量统计写入是 best-effort；KV 故障时请求照常选路，只是缺失统计。
- 不经本轮写 Helper 的直接 SQL（如插件实例直接写 option）不会主动删亲和缓存；此类路径未纳入热读。
- 本轮无需新增数据库列或迁移脚本；`schema.sql` 不动。


## 5. 推送记录（GAP-051-land → migration/colab-20261126）

- Step 0：`git show f2884ed --stat` 确认提交仍在共享对象库（10 文件、849 行新增/30 行删除，含
  `src/channel_affinity.js` 与 `tests/test_gap051_channel_affinity.mjs`），无需从转录重建。
- rebase：直接在 `f2884ed`（父 `d3e827c`）上普通 rebase 会把已落地的 GAP-050 `d3e827c` 一并
  重放并在 `package.json` / GAP-050 报告处冲突，已立即 `--abort`；改用
  `git rebase --onto origin/migration/colab-20261126 d3e827c f2884ed`，只重放 GAP-051，
  在远端头 `eff0e91` 上干净生成 `751b332`（与 `f2884ed` patch-id 相同）。全程在隔离 worktree
  `/tmp/gap051-land-wt` 内操作，共享 worktree 他人未提交改动未触碰。
- 单测（`751b332`）：GAP-051 `8/8`、GAP-050 hot-path `17/17`、GAP-008 part 1 `28/28`，全绿。
- 隔离回测：全新 `.wrangler` 本地 D1（`schema.sql` → `python3 scripts/migrate.py --local` →
  `python3 scripts/seed.py --local --reset`），`.dev.vars` 设 `GITHUB_OAUTH_MOCK=1`、
  `EMAIL_VERIFY_ENABLED=true`、`EMAIL_MOCK=1`、`JWT_SECRET=`（空=默认）；独立端口 `8806` 启动
  `wrangler dev --local`，`python3 tests/backtest.py --mode local --base
  http://127.0.0.1:8806 --no-reseed` 结果 **1004/1004 通过，失败 0，跳过 0**，与 PXRFIX 后
  新基线一致，无新增回归；`reports/backtest-local.*` 未进入提交。
- 落地竞态：回测通过后 `git push origin HEAD:migration/colab-20261126` 被非快进拒绝。并行会话
  已把远端推进到 `ecd5f06`（`eff0e91` ← `22d4290`(GAP-051) ← `166ad5a`(GAP-053) ←
  `ecd5f06`(GAP-052)）。`22d4290` 与本提交的 patch-id 同为
  `c6cbe7b4b2ae1c2524b9166d37f402f74d6af3c7`，且远端 `ecd5f06` 中所有 GAP-051 文件
  （`src/channel_affinity.js`、`src/db.js`、`src/gap032.js`、`src/option_affinity_cache.js`、
  `src/option_request_policy.js`、GAP-051 测试与本报告原段落）与 `751b332` 逐字节一致。
  再次 rebase 会在 `src/channel_failover.js` / `src/index.js` / `src/relay_retry.js` 与 GAP-052 的
  新签名冲突（等于二次应用同一补丁），已 `--abort`；不推送重复提交、不回退他人提交、未合并 main。
- 远端现状复核：在 `ecd5f06` 的隔离 worktree 上重跑 GAP-051 `8/8`、GAP-050 `17/17`、
  GAP-008 part 1 `28/28`，全部通过。GAP-051 已在 migration 分支落地，无需重复推送。

GAP-051-DONE
