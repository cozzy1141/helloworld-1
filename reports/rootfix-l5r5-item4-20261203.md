# ROOTFIX-L5R5 项4：qoder 冷启动 vs 60s Initialize deadline（分级预算修复）

- 分支：`fix/l5r5-item4-coldstart-20261203`（自 `origin/main` @ `514724f` 建立）
- 性质：**分支-only**。未推 main、未部署、未改 `sched.json` 线上值、未本地 docker build、
  未改 spec 分发；报告不含任何密钥。
- 结论：**实施中**（本文件为检查点草稿，末行 marker 在收尾时定稿）。
- 上游判定：L5R5 复验 r2（conv 2390，`rootfix-l5r5-report-20261203` @`309cd32`，marker
  `ROOTFIX-L5R5-PARTIAL`）项4 **FAIL**（窗口内 4× `Initialize TIMED OUT 60.0s` → conv
  2396–2399 cancelled + `external_id=NULL` 空壳；机制裁决为 (b) qoder 冷启动 > 60s 截止）。

## 1. 定位（代码实证，非猜测）

### 1.1 60s 截止在哪一侧

| 候选 | 位置 | 是否 60s 硬截止 | 结论 |
|---|---|---|---|
| codeg `/acp_connect` 握手等待 | 控制面 codeg-server（本仓外） | **是**，固定 60s | 报告 §4.1 日志原文 `Initialize TIMED OUT after 60.000904412s — the agent never answered the handshake` 出自 codeg-server，非本仓 |
| `internal/a2aacp` 的 ACP 客户端 | `internal/a2aacp/acp.go:195` `s.call(ctx, r.cfg.Timeout, "initialize", …)` | 否（默认 5m） | 与 60s 现象无关 |
| `sched.InflightTTL` | `internal/sched/colab_pool.go:38` | 60s，但只是**在途预留 TTL** | 不取消会话（L5R3 已裁决） |
| 延迟绑定的 `session/load` 预算 | `cmd/acp-remote/deferred.go:56` `deferBindLoadBudgetDefault = 60s` | 60s，但只在**绑定阶段** | 与 Initialize 无关 |

→ **60s 是 codeg 侧不可改的硬截止**。桥侧唯一能动的变量是「让握手在 60s 内被应答」，
而不是去改对方的截止值。

### 1.2 桥侧 Initialize 路径（现状：只在「无租约」时本地应答）

`cmd/acp-remote`（acp-remote 适配器，codeg 直接 spawn 的 agent 进程）：

- `main.go:2117` `dispatchPlan(targets, dispatchDeferEnabled(), …)` → 返回 `deferQueue`。
- `main.go:2133` 仅当 `deferQueue==true`（**预检后没有可准入租约**）才
  `r.enableDeferredHandshake()`（`deferred.go:308`）。
- `deferred.go:305` `deferHandshakeOn()` 为真时，`main.go:1904` 在 stdin 原始行上
  `observeDeferred(line)` 于本地应答 `initialize` / `session/new` / `session/load`
  （profile 取自缓存 `acp-initialize.json`，`deferred.go` `initializeProfile`）。
- 反之（**有租约**，即机制 (b) 冷启动场景），`deferQueue==false` → `deferHandshakeOn()==false`
  → `observeDeferred` 不被调用 → codeg 的 `initialize` 被原样转发给远端 adapter
  （`runTargets` → `runSession` → `sessionclient.Run` → ws → 执行端 spawn adapter），
  **codeg 只能等 qoder 冷启动完成并回 initialize，超过 60s 就空壳**。

→ 缺陷定位：**「本地应答握手」这套机制只挂在「无租约」分支上，冷启动（有租约但 adapter
慢）分支没有分级预算，直接把 codeg 的 60s 硬截止暴露给 qoder 冷启动时延。**

## 2. 冷启动耗时构成（推断口径，标注受限）

| 阶段 | 桥侧可观测点 | 说明 |
|---|---|---|
| 进程拉起 | 执行端 spawn adapter（`sessionclient.Run` dial→Welcome） | 报告 §4.2：同 agent 有 37.5s 成功的 `Initialize responded` |
| 模型载入 / 首帧 | adapter 收到 `initialize` 到回 `initialize` result | qoder CLI 冷启动载模型，正是跨 60s 的那段 |
| 稳态 | 首个 turn 之后 | 已有 defer 机制覆盖 |

受限：本轮无控制面注入权限（不部署、不动线上），无法直接测 qoder 冷启动各段耗时；
以上基于 2390 报告 §4.2 的 37.5s/60.0s 两档实证与代码路径。分级预算设计不依赖精确分解，
只依赖「握手应答可以先于 adapter 就绪」这一性质。

## 3. 分级 deadline 设计（待实施）

1. **冷启动预算与稳态 deadline 分离**：`initialize` 本地应答（缓存 profile）不等待 adapter；
   adapter 就绪改由独立的冷启动就绪预算（默认小于 60s 的安全分界，例如 45s）约束，
   超预算则快速失败，不把 codeg 的 60s 当唯一裁判。
2. **超时前心跳/进度帧**：冷启动窗口内周期性向 codeg 发进度帧（避免「无任何字节」的沉默），
   使 codeg 侧可见进度，且我们能在超时前主动收场。
3. **空壳快速回收不占槽**：冷启动预算耗尽时回显式 JSON-RPC 错误（带原因），立即交还
   池内在途预留，不产生 `external_id=NULL` 的 60s 空壳。

## 4. 证据（待补）

- 单测：冷启动慢帧不误杀 / 真死会话按限回收 / 空壳不产生。
- 全量 `go test ./...`（47 包口径与 main 对账，新增 FAIL=0）。
- 本地/租约探针：注入 adapter 冷启动延迟，证修复有效。
- 项7 infra-cancelled 与项4 的因果关系登记。

（检查点：定位完成，下一步实施与测试。）
