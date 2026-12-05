# 迁移故障注入修复（FI-FIX）— 2026-12-06

分支 `feat/migration-takeover-retry-20261206`（branch-only，不合 main）。
基线 `f0f697a`。远端显式 `https://github.com/stickland1101/bridge.git`。

## seg0 · Gate0 与机制定位（本次落盘）

Gate0：`mkdir -p ~/.config/git` → `cp /work/credstage/.git-credentials ~/.config/git/credentials` →
`chmod 600`（397B）→ `git config --global credential.helper store` →
`git ls-remote … HEAD` = `f0f697a16d4da83d03f7e14d63e65c1c700774bb` rc=0。独占克隆
`/tmp/fi-fix/bridge`（`--filter=blob:none` + cone sparse），工作分支如上。

故障注入事实（2026-12-06 04:31–04:52，conv 3577，acp-remote 0.1.25）：基线 6 轮全在 colab-b，
`kill -9` 后 lease 转 lost；首轮 takeover 到 colab-c 失败，turn_end `stopReason=auth_required`
durationMs=251575，错误串 `budget_exhausted`；之后 resume 在僵尸连接上静默 711s；第二次迁移
（MARK-1..6 逐字复述、MARK-NEW:359b25a3661b、end_turn 6913ms）才恢复。

### 缺陷 1：尝试次数与墙钟被当成同一笔预算（migrate.go）

- 559 `for leases := 0; leases < cfg.maxLeases; leases++`，576 `tried.mark(target)` 在**选中即标**：
  一次瞬时 `session/load` i/o timeout 就吃掉一条租约名额。
- `takeoverLease` 内部只重试 1 次（`takeoverAttempts=2`，`loadRetryTimeout=15s`），整段加载被
  `loadBudget=60s` 封顶；三条「admit 但实际在冷却」的租约各烧一轮后，251s 就报预算耗尽。
- 683 `msg` 硬套 `cfg.total`（10m0s），实际墙钟只用了 251s：文案与事实不符，监督层无法判读。
- `migrate.go` 全文 `Cooldown` 出现 0 次：`migrationTargetWithReason` 只看 `migrationLeaseDead`
  （租约状态/degraded/draining/expired + relay `ExecutorDead`），**不查 sched 健康冷却**
  （`r.mgr.Colab.Health[name].CooldownUntil`，由 `NoteRemoteFailure` 写入）；冷却等待既没实现，
  也无法与「尝试失败」区分记账。

### 缺陷 2：耗尽后连接不拆（migrate.go + fatal.go）

684–689 耗尽路径只做 `surfaceFatal` + `endTask` + `stepFatal`：`surfaceFatal`（fatal.go:35）
只写 agent_message_chunk + JSON-RPC error，**不拆除会话泵/连接**，也不重驱在途 prompt。
于是 codeg 侧连接半开，后续 resume 落到已废弃的 sessionclient 上静默 no-op（transcript 冻结 711s），
必须人工 `acp_cancel`+`acp_disconnect` 才能重新发起迁移。

### 缺陷 3：耗尽不可恢复性被下游误读成鉴权失败

bridge 自身不发 turn_end/stopReason，只把失败当 JSON-RPC error 上抛；
实测 turn_end `stopReason=auth_required` 是下游对该错误的解释。修复须在 surfaced 帧与任务记录里
给出结构化 `recoverable=true` 与独立 code（区别于鉴权/永久失败）。

## 修复设计（seg1 实施）

1. **预算账本**：`migrationLedger{leases, retries, cooldownWaits, started}`；`leases` 只在
   「该租约确实被判定不可用（非瞬时）」时增加；瞬时 i/o timeout 走同租约退避重试（计 `retries`），
   冷却租约按 `CooldownUntil` 等待（计 `cooldownWaits`，不计 attempts），均受墙钟 `deadline` 硬约束。
2. **选路查冷却**：`migrationTargetWithReason` 增加 sched 冷却检查，冷却中的候选报
   `cooldown: <left>` 并在墙钟内等待，而不是选中即烧名额。
3. **耗尽后拆连接/重驱**：`migration_exhausted` 路径显式拆除会话泵与 client，并按
   `promptInFlight` 自动重驱一次；`surfaceFatal` 增加 `recoverable` 结构化字段。
4. **stopReason 区分**：耗尽 code 改为可恢复类（`migration_exhausted_recoverable`，保留
   `migration_exhausted` 供旧判读），任务记录写 `recoverable=true`。
5. **单测**：load 超时后重试成功、冷却租约等待、耗尽后拆连接/重驱、stopReason/code 区分；
   定向 + 双侧全量对账（失败集对称差 0）。

（后续段落填充故障注入全过程、证据、测试结果与终稿 marker。）
