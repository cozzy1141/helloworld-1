# 迭代 41 执行报告 — 渠道优先级重排 /api/channel/priority/*（v1.41.0）

- 日期：2026-11-19
- 仓库：github.com/stickland1101/newapi（newapi.stickland.top）
- 对标上游：QuantumNous/new-api `controller/channel_priority.go` /
  `model/channel_priority.go` / `router/channel-router.go`
- 功能分支：`improve/channel-priority-20261119`（基于最新 main f3c40c2）

## 1. 本轮选取的功能部分与对比结论

从上游 new-api 中选取**渠道优先级重排**能力做对比。CF 版已有 `channels.priority`
字段与 `selectChannel` 的最高优先级层选路，但缺少管理端重排 API。

| 对比维度 | 上游 new-api | CF 版（迭代前） | 不足 |
| --- | --- | --- | --- |
| 排序视图 | `GET /channel/priority/order` 返回带 revision 的快照 | 仅有 `GET /channel/` 列表 | **整条能力缺失**：无法取一致性排序快照 |
| 重排 | `POST /priority/reorder` 支持 before/after/same + preview + undo | 只能逐条 PUT priority | 无拖拽式排序、无预览、无撤销 |
| 并发保护 | revision 乐观锁 + 行锁（MySQL/PG） | 无 | 两人同时改会静默互相覆盖 |
| 等层处理 | 等优先级聚层，腾位按受影响较少一侧位移 | 无 | 无法无冲突地插入密集整数层 |
| 精度安全 | ±(2^53-1) 上限 | 无 | JSON number 精度可能丢失致快照不稳 |

结论：CF 版具备选路消费端却无排序生产端，是运营侧的整条能力缺失。本轮补齐。

## 2. 实现内容

- `src/channel_priority.js`（新，纯函数，逐行对标上游 Go）：
  - `channelPriorityRevision`：WebCrypto SHA-256 的 `{id,priority}` 快照摘要（64 hex）。
  - `planMove`：before/after/same + restore 撤销；等优先级聚层；密集整数层按
    「受影响渠道数较少」一侧整体位移腾位；±(2^53-1) 边界安全钳制。
  - `applyMove`：revision 乐观锁校验 → 规划 → 计算新 revision；preview 只算不写。
- `src/db.js`：`listChannelPriorities`（id 升序快照）+ `applyChannelPriorityChanges`
  （D1 `batch` 原子写，每条 UPDATE 带 `previous` 守卫）。
- `src/index.js`：`handleChannel` 内新增两个 admin 端点（requireAdmin 之后）：
  - `GET /api/channel/priority/order`
  - `POST /api/channel/priority/reorder`（commit 原子写 + 审计 `channel_priority_reorder`；
    冲突 409）。
- 版本 `1.41.0-cloudflare` / `cf-1.41.0`；DESIGN.md / README.md 更新。

## 3. 安全设计（CF 特有，严于上游）

- D1 无 `SELECT ... FOR UPDATE` 行锁：改用 revision 乐观锁（单 isolate 内
  读快照→校验→写）+ 每条 UPDATE 的 `previous` 值守卫；陈旧 revision 显式 409，
  绝不静默覆盖。
- 优先级上限 ±(2^53-1)（JS 安全整数）+ 数量上限 10000，防异常载荷拖垮 isolate。
- 所有 commit 写操作审计；仅 admin（role>=10）可达。
- preview 路径零写入，天然只读安全。

## 4. 验证（提交前必跑，均通过）

- Worker 构建校验：`wrangler deploy --dry-run` 成功。
- 纯逻辑单测：`npm run test:unit` 全绿，新增 `tests/test_channel_priority.mjs`
  **30/30**（含上游 11 条 TestChannelPriorityPlan 向量逐条对齐）。
- 本地全量回测：`tests/backtest.py --mode local` **992/992**，其中迭代 41 e2e
  13 项：鉴权 401/403、订单结构、建 3 渠道、preview 不落库、commit 持久化且
  相对顺序正确（c 升到 b 之上）、陈旧 revision 409、undo 还原优先级与 revision、
  finally 清理共享库。
- 服务版本确认：`/api/status` = `1.41.0-cloudflare`。

## 5. 向后兼容

纯新增两个端点 + 版本号提升；不改动 `selectChannel` 选路、计费或既有渠道 CRUD。
`priority` 语义与上游一致（数值越大越优先），现有渠道未重排则行为不变。
