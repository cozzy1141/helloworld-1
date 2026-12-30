# GAP-025 · 渠道模型字段补齐（newapi，Colab / pi-remote）

基准：QuantumNous/new-api @ `185e1e51a0110b09098f466cebbdf4633cea2855` 的 `model/channel.go`
（`Channel` / `ChannelInfo`），并交叉核对 `controller/channel_authz.go`、`service/error.go`
与 `model/channel.go` 的 `UpdateChannelUsedQuota`。

## 差距与实现

上游 `Channel` 的 13 个本地缺失列已按队列顺序补齐：

1. `tag`、`setting`、`settings`、`other`
2. `auto_ban`、`status_code_mapping`
3. `param_override`、`header_override`、`other_info`、`channel_info`、`used_quota`、
   `openai_organization`、`test_time`

- `schema.sql`：channels 表新增上述列，全部 `NOT NULL DEFAULT`，旧行无需回写；
  `tag` 建索引（上游 gorm `index`）。
- `scripts/migrate.py`：13 条 `ALTER TABLE` 与 1 条索引沿用现有 `pragma_table_info`
  判存在逻辑，重复执行不会加重列，也不会动旧行数据。
- `src/channel_gap025.js`（新模块）：声明列、校验/序列化、admin 视图、
  `channel_info` 投影和 `addChannelUsedQuota()`；纯 JS + 注入 D1，便于单测。
- `src/index.js::normalizeChannel()`：在既有校验之后委托上述模块；
  `channelView()` 返回解析后的 JSON 列与代理密码已掩码的 `setting`。
  读写字段的 create/update 路由仍由 `handleChannel` 的 `role>=10` + `admin_audit` 覆盖，
  审计只记录字段**名**，不记录值（尤其不记录 header/param override 中的凭据）。
- `src/db.js`：`CHANNEL_COLUMNS` / `createChannel()` 覆盖新列；`CHANNEL_UPDATABLE`
  只加入上游允许管理员写的 9 个字段。`used_quota` / `test_time` 对应上游
  `channelReadOnlyFields`，**不可**通过渠道 PUT/PATCH 改写；`recordChannelTest()`
  同时写 `test_time` 与旧别名 `tested_at`。
- `src/violation_fee.js`：内联的 `UPDATE channels SET used_quota ...` 改为调用公共
  `addChannelUsedQuota()`（上游 `gorm.Expr("used_quota + ?")` 语义），兼容迁移前只有
  `id/used_quota` 的旧表；钱包扣费与消费日志仍是权威记录。

字段语义按上游而非仅按名字：`status_code_mapping` 是 `{上游码: 返回码}` 的 JSON
（`service.ResetStatusCode`，varchar(1024)）；`auto_ban` 用 0/1 表达上游指针的
nil/1；`other` 保留裸字符串（Azure api-version / Vertex region）；`channel_info`
优先读已存 JSON，否则由现有 `multi_key_*` 列投影出上游 `ChannelInfo` 形状。

## 复用/不采用（开源方案检索）

- **采用**上游 `QuantumNous/new-api@185e1e5` 自身的字段分类与实现：
  `channel_authz.go` 的 sensitive/non-sensitive/read-only 分组、
  `service.ResetStatusCode` 的映射格式、`model.updateChannelUsedQuota` 的原子累加、
  `ChannelInfo` 的 JSON 形状。理由：这是队列指定的基准，直接对齐可避免自造语义。
- **采用**仓库现有 `scripts/migrate.py` 的“先查 pragma 再 ALTER”幂等迁移框架，
  没有新造迁移器。理由：旧库升级与可重入性已经由该框架保证。
- **不采用**上游完整 GORM/MySQL 迁移与 `dto.ChannelSettings` 全量校验器：
  D1 是 SQLite，没有 GORM 的 nullable 指针语义；本仓库另一个并行会话的
  `src/channel_setting.js` 仍是未提交文件，checkpoint 提交不能依赖它。
  新模块实现了其严格子集（proxy URL、http_protocol、bool 字段、JSON 对象），
  后续 GAP-005 合并时可直接替换为更完整的校验器而不改调用点。
- **不采用**一次性 `CREATE TABLE` 覆盖式迁移：会丢旧库数据，违反可重入要求。

## 测试

- `node tests/test_gap025_channel_fields.mjs`：17/17。覆盖 schema/迁移条目一致性、
  队列顺序、13 列新增/更新/回读、白名单过滤（`used_quota`/`test_time` 被丢弃）、
  `listChannels` 旧过滤不回归、迁移跑两遍不重列且旧行不丢、视图掩码、
  `channel_info` 投影、累加器幂等/容错、路由与审计源码断言。
- 既有渠道相关单测：`test_channel_health`、`test_channel_keys`、
  `test_channel_ops_gap026{,_p2,_p3}`、`test_channel_priority`、
  `test_gap005_registry`、`test_channel_common`、`test_channels_c` 全通过。
- `test_violation_fee_gap037`：18/18（公共累加器替换后重跑）。
- `npm run test:unit` 中段的 `test_gap023_pat_wiring.mjs` 需要 8787 上的 worker，
  在纯单测环境连接拒绝；与本改动无关，完整回测另行在隔离端口执行。

## HTTP 冒烟（隔离实例）

在归档出的 HEAD（含本 GAP 的提交）上启动独立 wrangler dev：
端口 `8789`（非 8787）、独立 `--persist-to` 目录、全新 `schema.sql` + `seed.py`
种子、本地 `.dev.vars`（gitignored，仅占位 OAuth/邮件配置与 oracle 默认
`JWT_SECRET`）。admin 登录后：

- `POST /api/channel` 写入 13 个新字段返回 200；`tag`、`auto_ban=1`、
  `status_code_mapping`、`setting` 解析对象均正确回读；`setting.proxy` 中的密码
  被掩码为 `***`；客户端伪造的 `used_quota=999999` / `test_time=999999` 被丢弃，
  返回 0。
- `PUT /api/channel/:id` 的 `tag` / `status_code_mapping` 补丁生效，旧字段不变。
- `/api/audit/` 中对应两条 `channel_create` / `channel_update` 记录只包含字段名，
  不含 `proxy` / `force_format` 等值。

## 完整回测

同一隔离实例，全新 seed，`--no-reseed`，
`python3 tests/backtest.py --mode local --base http://127.0.0.1:8789`：

- **993/1003 passed**，failed 10，skipped 0 — 与同步基线完全一致。
- 10 个失败与基线逐项同名：9 × `pxr: ...`（previous_response_id / Responses
  echo / chained billing / cross-wire / soft-error envelope / unpriced model），
  1 × `gemini-stream: fragmented functionCall args reach chat as one call`。
- 新增失败数 0，缺失基线失败数 0；未发现并行会话干扰，无需空窗复跑。

GAP-025-DONE
