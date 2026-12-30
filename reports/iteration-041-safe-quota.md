# GAP-041 · 额度安全上限 safeQuota

## 范围与前置核对

- 分支：`migration/colab-20261126`；执行前 `git fetch origin`，本地 HEAD 与远端同为 `a7539828834888df4a093b126a7af1c991acc4ef`。
- 上游基线：`QuantumNous/new-api@185e1e51a0110b09098f466cebbdf4633cea2855`（独立检出 `/tmp/gap041-upstream`）。
- 本轮只处理 GAP-041；其它 lane/GAP 的代码与报告未修改（工作区中其它 lane 的未跟踪文件保持原样）。

执行前确认的现状：

- `src/billing/safe_quota.js` 已有 `MAX_WALLET_QUOTA = Number.MAX_SAFE_INTEGER`、`safeQuota`、`safeQuotaSub`、`safeQuotaAdd`、`adminQuotaChange`、`deductUserQuota`；`src/billing/index.js`、`src/billing/topup.js` 已部分复用。
- `src/index.js` 的 `POST /api/admin/users/:id/quota`（`add_quota`，原 1918–1933 行）仍用裸 `target.quota ± v` / `next = v`，仅以 `Math.abs(v) > Number.MAX_SAFE_INTEGER`、`Number.isSafeInteger(next)` 拦截，再调用 `src/db.js:799 setUserQuotaAbsolute`；溢出时是“拒绝写入”而非饱和。
- 其它风险点：`aff_transfer` 的 `quota = quota + ?`、兑换码/签到/注册的额度写入、`consumeTokenQuota` / `reserveTokenQuota` / `releaseTokenQuota` / `settleQuotaAtomically` 的裸 `+/-` SQL、订阅余额支付失败回滚的 `quota = quota + ?`、违规费未套用单请求 int32 上限。

## 上游语义对照与复用决策

| 语义点 | 上游 `185e1e5` | 本仓库改前 | 本轮落地 | 复用决策 |
| --- | --- | --- | --- | --- |
| 单次请求额度上限 | `common.MaxQuota = math.MaxInt32`、`MinQuota = math.MinInt32`，`saturateQuota` 饱和并产出 `QuotaClamp` | `src/billing_expr.js` 已有 `MAX_QUOTA`；违规费直接 `Math.round` | `src/violation_fee.js` 的 `calcViolationFeeQuota` 经 `safeQuota(quota, { max: MAX_QUOTA })` | 复用本地 `MAX_QUOTA`，不引入 Go int32 常量；只复用上游饱和语义 |
| 钱包上限 | `common.MaxWalletQuota = 1<<53 - 1`；`ValidateWalletQuota` 拒绝 `> MaxWalletQuota`；负数合法（可临时透支） | `MAX_WALLET_QUOTA = Number.MAX_SAFE_INTEGER`，但 admin 路径用 `Number.isSafeInteger` 拒绝越界 | 所有钱包增量统一在 `2^53-1` 饱和；本地钱包仍以 0 为下限 | 直接沿用已有 `MAX_WALLET_QUOTA`（数值与上游一致）；不引入上游负余额策略，避免改变既有测试/产品语义 |
| 管理员改额度 | `model.AdjustUserQuota` 校验 `mode ∈ {add,subtract,override}`、正值规则与角色层级，用 `WalletQuotaFromDecimalStrict` 严格校验结果，缓存只同步“已提交差值” | `add/subtract/override` 裸算术，超大值直接失败 | `add` → `safeQuotaAdd(..., { saturate: true })`；`subtract` → `adminQuotaChange(base, -v)`；`override` → `adminQuotaChange(base, v, { mode: 'override' })`；角色校验保留；审计记录实际 `applied` 差值 | 复用 `adminQuotaChange` 作为本地 `AdjustUserQuota` 等价物；不复制 GORM 事务/Redis 缓存层（本仓库为 D1 + KV 失效） |
| 充值额度 | `model/topup.go`：`topUpQuotaMaxCurrent = MaxWalletQuota - creditedQuota`，`creditTopUpQuota` 用 `WHERE id = ? AND quota <= maxCurrent` 条件 UPDATE | `src/billing/topup.js` 已有相同条件 UPDATE 与 `MAX_WALLET_QUOTA - quota` | 保持不变；充值仍是“拒绝超限”而非截断，避免收钱后少给额度 | 复用现有实现，与上游一致 |
| 预留额度 | `model/quota_reserve.go`：`WHERE quota >= ?` / `remain_quota >= ?` 条件扣减，负数与 0 有显式分支 | `src/db.js` 已条件扣减，但输入未统一归一 | `reserveUserQuota` / `reserveTokenQuota` 改经 `safeQuota`；条件 UPDATE 不变 | 复用上游条件更新语义；只补齐入口归一化 |
| 结算/返还 | `persistTokenQuotaDelta` 用 `remain_quota + delta`、`used_quota - delta`；批量模式按 delta 累加 | 裸 SQL 数值写入；`quota - ?` 返还语义被 GAP-002 测试锁定 | 用户侧返还保留 `quota = quota - ?`（返还的是本钱包先前预留的量，结合饱和写入不可能越过上限）；`used_quota`、`request_count`、token `remain_quota` 改经 `saturatingAddColumn` | 复用本地 GAP-002 不变量，避免改动其它 GAP 的行为；对真正有上溢风险的计数器做饱和 |
| 违规费 | `service/violation_fee.go`：`QuotaFromDecimal` 饱和到 `MaxQuota` | 未设单请求上限 | `safeQuota(..., { max: MAX_QUOTA })` | 复用已有 `safeQuota` 与 `MAX_QUOTA` |
| 饱和审计 | `QuotaClamp{Action,Kind,Original,Clamped}` 写入 `admin_info.quota_saturation` | 无统一结构 | 本地 helper 返回 `reason`（`overflow`/`insufficient`/`invalid_amount`），admin 审计记录实际写入值 | 不引入上游 Go 日志 JSON schema；保留本地 reason 字段即可满足审计需求 |

## 代码改动

- `src/billing/safe_quota.js`：新增 `safeQuotaSigned`（有符号增量保号、非有限值归零）、`saturatingAddColumn(column)`（生成 `MIN(<ceiling>, column + ?)`，列名白名单校验）、`safeQuotaAdd(..., { saturate: true })` 和 `adminQuotaChange(..., { mode: 'override' })`。
- `src/index.js:13,1789,1942`：`add_quota` 三种模式全部走 helper；`applied` 作为写入/审计的真实差值；`aff_transfer` 使用饱和 SQL + 同语义的纯函数回执；admin 创建/更新用户的 `quota` 用 `safeQuota` 归一。
- `src/db.js`：`updateUserQuota`、兑换码、注册/GitHub 用户、`consumeTokenQuota`、`reserveTokenQuota`、`reserveUserQuota`、`releaseTokenQuota`、`releaseQuotaReservation`、`settleQuotaAtomically`、`setUserQuotaAbsolute` 全部经 `safeQuota*` / `saturatingAddColumn`；结算返还保留 `quota - ?` 语义（见上表）。
- `src/billing/subscription.js`：余额支付所需额度经 `safeQuota`，失败回滚的补偿入账改为饱和 SQL。
- `src/violation_fee.js`：违规费额度套用 `MAX_QUOTA` 饱和。
- `tests/test_safe_quota.mjs` / `package.json`：新增 35–44 号断言（add/subtract/override、精确上限、饱和 `applied`、下溢拒绝、SQL 原子饱和），并加入 `test:unit` 链尾。

全仓复查：`setUserQuotaAbsolute` 仅剩 `src/index.js` 一处调用；未收敛的 `quota + ?` 为（a）充值条件 UPDATE（与上游一致）、（b）结算返还 `quota - ?`（GAP-002 不变量）、（c）非钱包表/数据聚合，均已在表中说明。

## 验证证据

- 专项单测：`node tests/test_safe_quota.mjs` → **44/44 passed**（含新增 10 项）。
- 全量单测链（同一干净头并行基线对照）：
  - 基线 `a753982`：`npm run test:unit` → rc=1，`1318` 个 `ok`，唯一失败 `gap029 2fa admin: after disable: issued v2 sessions are revoked and same-second v1 cookies are stale`（已知基线问题）。
  - 改动后 `e84f8ad`：rc=1，`1318` 个 `ok`，同一处唯一失败；无新增失败项。
  - `test:unit` 已包含 `tests/test_safe_quota.mjs`（单独执行 44/44）。
- 全量回测（独立 worktree、重建 D1、重新 seed、本地 Worker）：
  - 基线 `a753982`：**1004/1004 passed**，0 failing，报告留底 `/tmp/gap041-baseline-backtest.json`。
  - 改动后 `e84f8ad`：**1004/1004 passed**，0 failing，报告留底 `/tmp/gap041-v2-backtest.json`。
  - 两份报告的 1004 个 pass 名称与顺序完全一致，fail 列表均为空。
- 相关回归单测：`test_billing`、`test_gap014_topup`、`test_subscription_payment_unit`、`test_violation_fee_gap037`、`test_gap034_remediation`、`test_gap002_refund`、`test_gap050_hotpath_cache`、`test_gap056_data_ops` 全部通过。

## 提交与推送

- `07c8142 fix(gap-041): funnel quota arithmetic through saturating safeQuota helpers`
- `913323c test(gap-041): wire safeQuota suite into test:unit and cover admin quota modes`
- `5e1e4c6 fix(gap-041): keep settlement refund subtraction shape while bounding usage counters`
- `e84f8ad fix(gap-041): saturate subscription balance-pay compensating refund`

四批均已 `git push origin migration/colab-20261126`。

GAP-041-DONE
