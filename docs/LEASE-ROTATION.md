# 租约热轮转（lease hot rotation）

> 目标：多个 Colab 账号接力，始终有一个 **已验证可用** 的执行端在接流量；
> 当前租约临期时，提前拉起下一个账号，排空/迁移后切换，避免 bootstrap 空窗。
>
> 本文是设计 + 实施计划。决策层已经落地：`harness/rotation.py` +
> `tests/test_rotation.py`（27 项离线测试）。集成层（admin 线程、bridge
> draining、会话迁移）按下面的阶段推进。
>
> Phase 1 落地状态（2026-11-24）：colab-lab 侧集成层已实现并合入
> main——`harness/rotation_controller.py`（RotationController，每
> 30s 一轮 plan → 执行）、`LeaseManager` per-lease 改造（`create(name,
> role)`、`mark_draining/clear_draining/promote/release_runtime`，
> `_publish()` 按租约逐行发布 backend/role/draining）、`colab_proxy`
> 由控制器经控制文件驱动（warm 就绪切新连接、排空看旧后端连接数）。
> 默认参数按用户拍板：`lead_s=3600`（1 小时）、`drain_timeout_s=300`
>（先 300s，观察后再放宽）；`enabled` 默认 false（dry-run：只算 plan、
> 写状态，不动租约）。仍待做：bridge 侧 §7（多租约视图、draining 准入）、
> `backends.json` colab URL 改指代理 `:19000`、relay 挂 `colab-b/c`、
> 代理 cron 看护上线——这些是部署动作，不在本次代码改动里。

## 0. 范围与非目标

**做：**

- 1 active + 1 warm 的账号接力；可扩展到 C active + 1 warm。
- exec（一次性任务）的排空与切换。
- 账号 24h/7d 滚动软预算、失败退避、配额反馈。
- 每个账号独立的 backend 名/端口，relay 同时挂载。
- Phase 2：pi 会话的 checkpoint + 冷恢复（不是进程热迁移）。

**不做/做不到：**

- 进程级热迁移：Colab runtime 里的 `bridge serve` / pi 进程不能跨机器搬。
  resume token 是 serve 进程内状态（`internal/server/session.go:812`），
  跨 backend 必然失效。
- claude 会话：`codeg-server` 在控制面本地，不在 Colab 上，不参与轮转。
- 零中断：pi 会话在回合边界可以做到秒级暂停；未完成回合会丢。

## 1. 现状盘点

### 已有（本工作区）

| 能力 | 位置 |
|---|---|
| 多账号元数据 + 凭据 | `state.json` 的 `accounts`、vault 的 `colab/account/<slug>` |
| 一账号一 lease、TTL 监控、restore | `harness/executor_lease.py` |
| 账号选择语义（停用/冷却/30s 间隔/指数退避） | `harness/scheduler.py:eligibility/rank` |
| 公开租约状态发布 | `LeaseConfig.state_file` + `_publish()` |
| runtime 元数据自报 | bootstrap 的 `BRIDGE_RUNTIME_*` / `BRIDGE_LEASE_EXPIRES_AT` |
| relay 多 backend | `bridge relay -backend name=:port`（可重复） |
| 执行端断线重连 | `bridge serve` 指数退避，封顶 30s |
| Colab 租约感知调度 | `internal/sched/colab.go`：准入/排空/保留槽位/失败冷却 |
| 维护命令 | `bridge sched colab` / `drain` / `resume` |
| 稳定入口代理 | `harness/colab_proxy.py`（方案 A，本文 §2.1） |

### 缺口

| 缺口 | 影响 |
|---|---|
| `LeaseManager` 只有全局 `cfg.name` | 多账号会撞 backend 名 | ✅ 已解决（per-lease `name`，见 §6） |
| 没有 per-lease `role` / `draining` | 无法表达 active/warm/排空 | ✅ 已解决（`role/draining/draining_since` 落 state） |
| 没有 RotationController | 不会自动提前拉起/切换 | ✅ 已解决（`harness/rotation_controller.py`） |
| 公开租约文件只有一个 `backend` | warm 和 active 需要按角色映射 | ✅ 已解决（`_publish()` 每行取租约自己的 `name`） |
| 没有会话迁移 | 轮转只能覆盖 exec-only | ⏳ 仍缺（Phase 2，见 §8） |

## 2. 拓扑与命名

```text
admin (:8790, cron)
  ├─ RotationController ── plan() ──► LeaseManager.create/stop
  ├─ UsageLedger (24h/7d hour buckets)
  ├─ publish colab-lease.json
  └─ write colab-proxy.json (target / generation)

Colab A ─ bridge serve -name colab-a ─┐
Colab B ─ bridge serve -name colab-b ─┼─► relay :18881
                                      │    -backend colab-a=127.0.0.1:19002
                                      │    -backend colab-b=127.0.0.1:19003
                                      │    -backend colab-c=127.0.0.1:19004
│    -backend colab-d=127.0.0.1:19005
                                      ▼
                            colab_proxy 127.0.0.1:19000
                                      ▲
control plane shim ─ backends.json ───┘
  colab: url=http://127.0.0.1:19000, kind=colab,
         session=true, exec=true, agents=["pi"]
```

约定：

- 账号 slug → backend 名固定映射：`primary → colab-a`、`<second> → colab-b`。
- lease 的 `name` **必须等于** backend 名；notebook hash 用
  `bridge-lease:<account>:<name>`，天然隔离。
- relay 的 `-backend` 列表启动时固定。新增 backend 名需要重启 relay；现有
  agent 会自动重连（`bridge serve` 有重连循环）。
- 不要用同名热备：同名注册会顶掉旧隧道并 RST 所有流
  （`internal/relay/relay.go:176-185`）。

## 2.1 方案 A：稳定入口代理（已选）

保留 relay 的 per-account backend 名/端口，新增一个稳定的本地 TCP 入口
`127.0.0.1:19000`。`backends.json` 只指向这个入口：

```text
bridge shim ── backends.json colab=http://127.0.0.1:19000 ──┐
                                                              ▼
                                                    colab_proxy (:19000)
                                                      │ 新连接按 control.target
                                                      ├─► 127.0.0.1:19002 (colab-a)
                                                      ├─► 127.0.0.1:19003 (colab-b)
                                                      ├─► 127.0.0.1:19004 (colab-c)
                                                      └─► 127.0.0.1:19005 (colab-d)
```

- bridge 的 URL、健康检查、租约视图都不随账号变化；
- relay 仍然两个/三个名字同时在线，warm standby 成立；
- 代理只做原始 TCP 透传，**不解析 HTTP/WebSocket/HMAC，不持有 token**；
- 已有连接钉在切换时的上游，只有新连接走新 target。

### 控制接口

`~/.local/state/colab-lab/colab-proxy.json`（RotationController 原子写）：

```json
{"target":"colab-b","generation":7,"updated":1795300000.0}
```

`~/.local/state/colab-lab/colab-proxy-status.json`（代理写）：

```json
{
  "version": 1, "target": "colab-b", "generation": 7,
  "applied_at": 1795300000.1,
  "connections": {"colab-a": 1, "colab-b": 2},
  "updated": 1795300001.2
}
```

### 交接顺序（带代理）

1. warm READY；
2. controller 写 `control.target = 新 relay name`，`generation+1`；
3. 等 `status.generation == control.generation`（确认**新连接**已切到新上游）；
4. 把公开租约视图切到新 lease（bridge 的准入按新 lease 计算）；
5. 等 `status.connections[旧 relay] == 0` 或 `drain_timeout_s`；
6. `StopLease(旧)`。

第 4 步之后新连接已经在新后端，旧连接仍钉在旧上游；第 5 步就是真正的排空
窗口。代理直接知道还有多少条连接，比纯时间口径更准确。

注意：`connections` 里可能包含 bridge HTTP client 的 idle keep-alive 连接，
它不会立刻消失（client 的 IdleConnTimeout 约 90s）。所以连接数只作为“提前
结束排空”的信号，**仍以 `drain_timeout_s` 为硬兜底**。

### bridge 侧租约视图

`colab-lease.json` 的 `backend` 必须是 **bridge 可见的 backend 名**（`colab`），
不是 relay 名。publisher 规则建议：

- active lease → `backend="colab"`；
- warm lease → `backend="colab-b"`（bridge 没配置这个名字，会忽略），
  或干脆不发布 warm；
- 可选加 `relay="colab-a"` 只用于排障，bridge 会忽略未知字段。

这样 `internal/sched/colab.go` 的 `LeaseFor("colab", runtimeID)` 始终拿到
当前 active 的租约，不会因为 warm 更新而提前按新租约准入。

### 代理失效模式

| 场景 | 行为 |
|---|---|
| 代理进程挂了 | bridge 连 `:19000` 失败 → colab 不可用，回落 local/agent；keepalive 每分钟拉起 |
| control 缺失/损坏 | 保持上一个有效 target，写日志；不会发给未知上游 |
| control 指向不存在的 upstream | 同上，保持上一个 target |
| 上游端口拒绝 | 新连接失败；bridge 健康探测判不可用，不会自动切到临期账号 |

代理是新增的 SPOF；Phase 1 用 cron keepalive + 监控兜底，后续可把同样的逻辑
折进 relay/bridge 二进制，去掉独立进程。

## 3. 配置与状态

### 3.1 `~/.config/colab-lab/rotation.json`

```json
{
  "enabled": false,
  "proactive_reclaim": false,
  "lead_s": 3600,
  "window_s": 21600,
  "drain_timeout_s": 300,
  "unassign_after_s": 900,
  "min_interval_s": 30,
  "min_window_s": 1800,
  "min_serving": 0,
  "stagger_s": 1800,
  "accounts": {
    "primary": {
      "backend": "colab-a", "port": 19002,
      "budget": {"max_hours_24h": 24, "max_hours_7d": 168, "max_starts_24h": 8}
    },
    "second": {
      "backend": "colab-b", "port": 19003,
      "budget": {"max_hours_24h": 24, "max_hours_7d": 168, "max_starts_24h": 8}
    }
  }
}
```

`enabled` 默认 **false**：先 dry-run 观察 plan，再打开。
`proactive_reclaim` 默认 **false**：关闭时**不做主动回收**——即使 `enabled=true`
且健康 active 临期，也不会提前标 draining / 触发 pool scale-in，健康租约一直跑到
自然到期或上游回收（后继 warm 的创建/接班路径与真实丢失后的 Failover 不受影响）；
显式设为 `true`（控制台状态里的 `config.proactive_reclaim` 可核对）才恢复旧的
临期排空/交接与主动缩容语义。兼容别名 `reclaim_enabled` /
`allow_proactive_reclaim`；非布尔值告警并按 false 处理。

独立运行（未启用 RotationController）的 colab `LeaseManager` 使用
`LeaseConfig.proactive_reclaim`（环境变量 `COLAB_LEASE_PROACTIVE_RECLAIM=1` 可开启），
默认同样为 false：不提前 `maybe_rotate`，bootstrap 的 `REAP_ENFORCE` 也仅在
`proactive_reclaim` 与 `reap_enforce` 同时为真时生效。

Kaggle 侧对应开关为 `KaggleLeaseConfig.proactive_reclaim`（`kaggle-accounts.json`
顶层/`lease`/`config` 节的同名键，或环境变量 `KAGGLE_PROACTIVE_RECLAIM=1` /
`KAGGLE_RECLAIM_ENABLED=1`），默认 false：不在 `drain_at` 提前排空、不做
desync 提前 drain；`session_max` 自然到期/上游丢失仍会退休并由既有 successor
池上限逻辑接班。

两类租约记录都会落账激活时间 `activated_at`、回收时间 `reclaimed_at` 与原因
`reclaim_reason`（colab publish / kaggle public_row 均为整数秒，兼容 Go 解析）；
旧记录缺字段时控制台显示 `—`，不崩溃也不伪造时间。控制台租约表展示激活时间、
存活时长（`alive_s`）、到期时间与回收时间/原因。
`lead_s=3600`（1 小时）是用户 2026-11-24 的拍板（原设计默认 900s）；
注意 plan() 的语义：排空计时从 warm READY、active 进 draining 才开始，
`drain_timeout_s=300` 一到就 Promote + Stop——1 小时 lead 主要是给
warm 的 bootstrap / 失败重试留缓冲，不是让旧租约多活 1 小时；想让旧
会话真正排空 1 小时，要把 `drain_timeout_s` 往 3600 放（观察项）。

配置文件不存在时控制器用内置默认（`enabled=false`、`proactive_reclaim=false`、
`lead_s=3600`、`drain_timeout_s=300`，账号映射 primary→colab-a、cozzy1141→colab-b、
cozzy1147→colab-c、cozzy1149→colab-d）；`accounts` 段只写要覆盖的
映射即可，不用把账号再抄一遍。控制器每 tick 重读配置，改
`enabled` / `lead_s` 热生效，不用重启 admin。

预算默认模板是 **24h / 168h(7d) / 8 次启动**（2026-12-01 晚连续回收后
从 4h/20h/3 放宽）。写在 `budget` 子键下是推荐写法；老配置把三个键平铺在
账号对象顶层（旧文档示例）也照样解析，不会再静默回落默认值。

#### starts 预算按账号数动态调配（ROOTFIX-L2FIX4）

固定 8 次/账号/天 只够 **2.898** 条常驻（`8×6×1.4488h÷24h`），数学上撑不住
`min_serving=3`。2026-12-02 起每账号每日 starts 预算**按实际账号数推导**，
不再写死：

```
每账号每日 starts = clamp(ceil(floor × 24 ÷ 均值寿命h × 安全系数 ÷ N), 8, 20)
```

* `N` = 实际账号数（手动映射 + 自动映射）；`floor` = 生效的 `min_serving`
  （未配置时 N≤3 → 2，否则 `ceil(N/2)`，上限 N-1）；
* 均值寿命 = executor-events / 状态历史里 24h 内**异常死亡**样本的滚动均值，
  不足 3 条样本回退 L2FIX3 的 `5215.6s`（日志标 `source=fallback`）；
* 安全系数默认 `budget_safety_factor=1.45`（= L2FIX3 的「≥12 留 buffer」），
  N=6 时正好推导出 **12 次/账号/天**（合计 72，够 4.35 条常驻）；
* `8`/`20` 是 clamp 上下界（每账号至少还能拉后继；突发重置不无限放大）。

生效规则（预算优先级统一，调度设计 §4.1）：无分档配置的账号（含自动分配的）
直接用推导值；配了 `max_starts_24h`（分档/手写）的账号，**有效上限 =
min(推导值, 分档值)**——分档更小听分档（手动优先），推导更小听推导（按实测
寿命兜住可持续性）。小时预算（24h/7d）不走推导，始终取分档/配置值（手动配置
优先于推导，既有裁决 2026-12-02 14:24 不破坏）。
每次重算记一行日志：`rotation starts budget allocated N=… floor=…
mean_lifetime_s=… source=… starts_per_account=… reason=… effective={…}`，
并把同样的 `budget_allocation` / `effective_starts_budget` 写进状态文件。
`capacity` 块另记每账号有效上限（`per_account_limits`）与按“有效 starts ×
中位寿命 ÷ 24”估算的 `sustainable_floor`；估算 < `min_serving` 时产
`sustainable_floor_low` 告警（只告警，不自动改 floor）。

**口径标注（问题清单 #21）**：`starts_per_account` / `starts_total_24h` /
`effective_starts_total` 是**派生上限（cap）**，不是观测计数。状态文件同时
发布 canonical 名 `starts_cap_per_account` / `starts_cap_total_24h` /
`effective_starts_cap_total`，旧名保留为 deprecated 别名（同数值，
`capacity.field_semantics` / `budget_allocation.field_semantics` 里写明语义）。
实际计数看：`starts_used_total_24h`（UsageLedger，成功认领才计）、
`creates_last_hour`（近 1h 成功创建，排除被短命准入拒绝的认领）、
`rejected_claims_last_hour`（被拒认领，单独计数）。

**`last_plan` 发布口径**：`reason` 尾句在限流之后由当刻实际池状态派生
（`pool_state`：`serviceable` / `min_serving` / `gap` / `warm_present` /
`top_up` / `top_up_blocked`）。warm 不存在时不会出现 “resident warm” 类表述；
`serviceable < min_serving` 时明说缺口数值与未补位原因类别
（`no account` / `rate limited` / `backoff` / `其他`，复用既有判定）。

重算触发：账号数变化、`min_serving`/`floor` 变化、寿命来源变化（回退↔实测）、
寿命漂移超过 ±20%；其余情况下复用上次结果（额度不抖）。重算只影响**后续**
分配判定，不打断进行中的 bring-up。

### 3.1.2 动态账号分配与 primary 独立端口

账号数不再写死 4 个：`accounts_provider` 报几个启用账号，控制器就为每个
账号准备一对 backend/端口。

- **手写永远优先**：`rotation.json` 的 `accounts` 段（以及内置的历史映射）
  不会被自动分配覆盖；自动分配只填空缺。
- **自动映射落在状态侧**：`~/.local/state/colab-lab/account-backends.json`，
  `rotation.json` **一个字节都不改**。分配规则：backend 取下一个空闲的
  `colab-<字母>`（a…z、aa…），端口从 19002 起取第一个空闲。
- **稳定、不回收**：映射写进文件后一直保留（即使账号暂时停用），同一账号
  重启进程后拿到的还是同一对 backend/端口。
- **primary 端口迁移**：`primary` 历史上与通用 `colab` 共用 19002。第一次
  见到它时登记一条迁移（`migrations.primary`，目标是第一个空闲端口），
  但**只在 primary 当前没有 holding 租约时**生效——正在服务的租约绝不中途
  改端口，迁移发生在下一次换租约之前。迁移完成后 `colab-a` 的 upstream 端口
  跟着变，通用 `colab`/19002 继续兼容旧部署。
- **迁移必须探活通过才算 done**（2026-12-02，L5R2）：迁移状态机是
  `pending` → `verifying` → `done`。登记后先按目标端口重写 relay 后端策略
  （`~/.config/bridge/executors/<backend>.json` 的 `listen.backend`）——这是
  对端真正监听的前提；然后拨 `127.0.0.1:<to_port>/v1/health`，读不到就保持
  `verifying`、每 `MIGRATION_RETRY_S`(60s) 重试一次并记
  `primary_port_migration_unverified` 告警，**不切端口、不记 done**。只有探活
  通过才写 `activated_at` 并把 upstream 切到新端口。旧实现直接记 done，于是
  出现了“迁移完成、19006 却从未监听 17 分钟”的状态（church 里的租约仍按
  ACTIVE 被计数）。
- **`capacity.serviceable` 只计可达租约**：`active/warm/pool` 且 `status=active`
  还不够，还必须探活可达（与 `weight_inputs.unreachable` 同源：健康快照标了
  `unreachable`/`source=proxy`，或 `/v1/health` 拨不通）。不可达的租约仍保持
  `status=active`（不伪造状态），但不计入 `serviceable`，`min_serving` 按可达
  数判定并继续补位；`capacity.unreachable` 列出被排除的 backend，并记
  `lease_unreachable` 告警（同因 900s 限频）。
- **relay 策略端口以映射为准**：`harness/relay-backends/*.json` 只是模板，
  `harness/relay_policy.py` 每分钟（keepalive）把 `account-backends.json` +
  `rotation.json` + 迁移目标端口覆盖进去，内容相同不重写（不让 relay 反复
  重载）。自动分配的账号端口因此一定落到策略里。
- 分配/迁移都记在状态文件（`account_backends`、`account_migrations`），
  `capacity` 段给出当前账号数、`min_serving`、`max_serving`。

新增账号**不需要**改 `rotation.json`、也不需要重启：只要
`harness/relay-backends/` 里有对应的 `colab-<字母>.json`（目前到 `colab-f`）
且代理 `--upstream` 声明了同一端口，下一 tick 就会分配并参与服务。

### 3.1.1 `pool` 段：轮转之外的额外算力池

```json
"pool": {
  "enabled": false,
  "scale_out_load_per_cpu": 3.5,
  "scale_out_ticks": 3,
  "scale_in_load_per_cpu": 1.5,
  "scale_in_minutes": 10,
  "drain_timeout_s": 600,
  "min_serving": 0
}
```

`min_serving` 是**服务数量下限**（active + 常驻 warm + pool 三类租约的总和），
与 `pool.enabled` 无关——`pool.enabled` 只控制“按负载扩缩容”：

- 主动缩容（`_pool_scale_in`）受顶层 `proactive_reclaim` 门控：默认 false 时
  健康 pool 成员不会被提前回收。
- `0`（默认）= 按账号数自动推导：`N<=3` → 2，`N>=4` → `ceil(N/2)`，上限
  `N-1`（永远留一个账号做储备）。6 个账号 → 3；10 个账号 → 5。
- `>0` = 显式下限（仍会被截到 `N-1`）。
- 服务上限固定是 `N-1`；没有可用账号时只发 `min_serving_unmet` 告警，不空转。

下限不足时**当轮**就补一台：宁可建一台常驻 warm，也不让唯一在服务的租约
一死就断档。

#### 创建错峰：避免 active/warm 成对同生同死（COLAB-PAIR-DEATH-20261213）

2026-12-13 现场：成对创建的 active+warm 寿命 61.5–61.7min，几乎同一分钟
404 死亡；12h 内 13 条 `stopped`，每寿命只有 5–6 次 600s 心跳。根因是
**两条租约同刻创建 → 同刻被上游按同一寿命回收**，不是心跳没跑。

`stagger_s`（默认 `1800` 秒，`0` = 关闭）只约束 warm 补位：当 active 还年轻
（以**最年轻的可服务租约**为锚，含 pool）时，先不创建 warm，等锚满
`stagger_s` 再补。这样两条租约的死亡时间至少错开 30min；一条死亡时另一条
仍可接管，接管后新 warm 与接管者已经错开，不会重新同步。

兜底规则（实现见 `rotation._warm_stagger_remaining`）：

- 可服务租约归零（第一条 active 已死/冷启动）→ **立即**创建 active，绝不等待；
- active 不是 READY、`degraded`、或剩余寿命不足 `stagger_s + lead_s` →
  立即补 warm；
- 等待上限就是 `stagger_s`，不会无限期把 serviceable 压在 1；
- `rotation.json` 写 `stagger_s: 0` 可回滚到旧的“同 tick 补 warm”行为。

> 代价：冷启动/池归零后的第一对租约，serviceable 可能停在 1 约 30min
> （不是长期 <2）；换来的是后续不再成对死亡。

#### 心跳 A/B（默认值不盲改）

`COLAB_LEASE_EXECUTE_HEARTBEAT=1`、
`COLAB_LEASE_EXECUTE_HEARTBEAT_INTERVAL_S=600`（默认）已把 trivial
`execute_code` 心跳做成可配置开关。61min 寿命内 5–6 次心跳正好是 600s
间隔的数学结果；现有证据不足以证明“心跳越密越长寿”（上游可能是绝对寿命
而非 idle 回收），所以默认保持 600s。

A/B 方式：A 组设 `COLAB_LEASE_EXECUTE_HEARTBEAT_INTERVAL_S=180`，B 组保持
600；每组至少 3 条租约，按租约寿命比较。验收：某组连续 3 条 >3h 即视为
fixed；若两组都仍 ~61min，则心跳不是根因，保留默认并转查地区/上游策略。

`pool.enabled` 默认 **false**；打开后控制器额外管理 `role="pool"` 的租约
（不参与 active/warm 选择，也永远不会被缩容路径当成 active 停掉）。负载
口径是 `load1 / cpu`（每核 load），数据源优先为各后端 relay 端口上的执行端
`/v1/health`（`load1`/`cpu`/`sessions`/`max_sessions` 等字段），读不到时退回
`colab-proxy-status.json` 的 `connections`（此时只能用于排空判断，不触发扩缩容）。

- **扩容**：只要全部在池后端连续 `scale_out_ticks` 个 tick 每核 load 超过
  `scale_out_load_per_cpu`，或任一后端连续 2 个 tick 因 load 拒新会话，就开
  1 台（每 tick 最多 1 台）。前提：有 pool 成员处于 starting 时不扩容、有
  空闲账号且预算够、不在轮转 lead 窗口内。**池不设固定上限**，扩容上限就
  是服务上限 `N-1` 减去已有 pool 成员（4 个账号时最多 3 个 pool 成员，
  6 个账号时最多 5 个）；账号耗尽时静默不扩。缩容时如果会让服务数掉到
  `min_serving` 以下，**不缩**。
  新建租约 role=pool，后端加入代理 `targets`（control v2，
  `generation+1`），**不改** `target`。
- **缩容**：全部 pool 后端每核 load 低于 `scale_in_load_per_cpu` 持续
  `scale_in_minutes` 分钟，且各自会话数低于 `max_sessions` 一半时，挑最闲的
  成员 `MarkDraining`：先从代理 `targets` 摘掉，再等其连接数归 0 或
  `drain_timeout_s` 超时后 `StopLease`。同一时间只缩一个；active 永不因此被停。
- **让路**：控制器先算轮转。本轮只要有任何轮转动作（建 warm、drain、
  promote、stop、告警等），pool 扩缩容整轮跳过；`backend_load` 缺失时 pool
  分支整体跳过，轮转不受影响。

控制文件升级为 v2（旧代理仍只读 `target`/`generation`，向后兼容）：

```json
{"version": 2, "mode": "balance", "target": "colab-a",
 "targets": ["colab-a", "colab-b"], "weights": {"colab-a": 1.0, "colab-b": 1.0},
 "generation": 8, "updated": 1795300000.0}
```

### 3.1.3 拉起失败退避 / 死亡事件 / 预算预警

- **拉起失败退避**：租约在交接期（`lead_s`）内就 LOST/FAILED → 判为拉起
  失败，该账号退避 1m → 2m → 4m → 8m → 15m（封顶），退避中不选它启动；
  一台租约活到 READY 就清零。长命租约的回收（活过 `lead_s`）不算拉起失败。
  退避表持久化在状态文件 `bringup_backoff`。
- **死亡事件短路探活**：relay 的异常断开事件
  （`~/.local/state/bridge/executor-events.jsonl`，即 `$XDG_STATE_HOME/bridge/`；
  可用 `executor_events_path` / `COLAB_EXECUTOR_EVENTS_PATH` 覆盖）把该 backend
  的探活失败数直接抬到 `probe_fail_limit - 1`，并**立刻唤醒监控线程**探活，
  下一次探活失败即 lost——把“探活 4 分钟才发现”压到秒级。事件文件不跟
  `tick_interval_s`（默认 30s）等：两次 plan tick 之间还有 2s 一轮的轻量
  事件消费（`EXECUTOR_EVENTS_WATCH_INTERVAL_S`，不跑 plan、不动租约）。
  计划内断开（rotation/stop/graceful/normal shutdown 等）按 reason 过滤，
  关键字按整词匹配（`normal` 不会命中 1006 的 `abnormal closure`）；
  `dead_at` 支持 ISO-8601 与 `dead_at_unix`。
  历史行（超过 10 分钟）不重放，事件早于该 backend 当前租约创建时间也忽略；
  启动时没有游标就从文件尾续读；游标（offset/inode）随状态文件持久化。

  > **部署接线（L2FIX）**：relay 跑在 host 上，事件写在 host 的
  > `~/.local/state/bridge/`；容器只挂了 `~/.config/bridge`，所以必须再加一条
  > 只读挂载，否则控制器永远读到 0 行（症状：`executor_events.offset` 恒为 0、
  > lost_reason 全是 `probe_failed_4x`，死亡确认约 250s）：
  >
  > ```
  > -v ~/.local/state/bridge:/home/colab/.local/state/bridge:ro
  > ```
- **预算预警**：用量到 24h/7d 配额的 70%、或启动次数只差 1 次时发
  `budget_warning` 告警；同一阈值**只发一次**，回落后再次越过才会重发
  （已发过的键记在 `budget_alert_keys`）。
- **同因告警限频**（2026-12-02，L5R2）：`successor_failed` / `successor_stuck` /
  `min_serving_unmet` / `lease_unreachable` / `primary_port_migration_unverified`
  在 `ALERT_REPEAT_WINDOW_S`(900s) 窗口内只留第一条（游标记在状态文件
  `alert_repeat`）；窗口过后或交接成功（`Promote`，根因消失）清游标，允许
  立即再报。旧实现只跟“上一条”比 message，中间插入任何其它告警就会每 tick
  追一条（L5R2：同一根因 17 分钟 52 条）。

### 3.1.4 存活档位（T1–T4）、小样本与 T4 兜底

档位文件 `~/.local/state/colab-lab/survival-tiers.json` 由外部
`~/bin/survival-tiers.py` 每小时重算（脚本不在本仓库），`harness/survival_tiers.py`
只读加载：文件缺失 / 损坏 / 超过 2h 未更新 → 空档位，选号完全回落到既有逻辑。

- **排序**：`T1 > T2 > T3 > 未知 = T3`；有 T1/T2 可用时 T3 与未知让位。
- **门控**：T4 仅探针级，不接班、不扩容；被门控的账号在逐账号资格日志里写
  `blocked_by=tier`（不再只是“没有可用账号”）。
- **小样本不当真 T4**（TIER-SMALL-SAMPLE-FIX-20261212）：条目带样本数
  （`n`/`samples`/`sample_n`/`sample_size`/`observations`/`deaths`/`events`）
  且小于 `MIN_TIER_SAMPLE_N`（3），或显式写 `probe_eligible: true` 时，
  **T4 档位不被钉死**：账号按未知档位（T3 等效）处理、有资格运行，快照里
  记入 `small_sample`，控制器把 `tier_samples` / `probe_eligible` 透传到
  账号视图与资格日志。理由：观测不足时档位推断不成立，钉死 T4 会变成
  “没数据 → T4 → 永不运行 → 永无数据”的冷启动死循环。
- **样本数契约（TIER-CONTRACT-20261212）**：加载器同时认三种写法，任一即可：
  1. **现行生成器格式（必须支持）**：`stats.<slug>.n`（别名同上），可选
     `stats.<slug>.probe_eligible`；`tiers` 仍是扁平 `slug -> "T3"`。
     2026-12-12 14:17 现场文件就是这个结构（小样本带
     `note: "small-sample keep"`，`tier` 保持 prev），旧加载器只读条目内部
     字段 → `samples={}` → 小样本解除钉死从未触发。
  2. **条目内联**：`tiers.<slug>` 为对象时读 `tier` + `n` / `probe_eligible`；
     `tiers` 为列表时读每项。
  3. **显式新格式（可选）**：顶层 `samples: {"<slug>": <n>}` 与
     `probe_eligible: ["<slug>", ...]` 或 `{"<slug>": true}`。

  条目内联值优先，顶层值只补缺；只收录已出现在 `tiers` 里的账号（无档位
  账号本来就不受门控，避免噪声）。`stats` 里的汇总键（如 `total`）忽略。
- **T4 兜底**：可服务租约（`serviceable`）低于 `min_serving`（尤其 =0）时，
  若已无其它可用账号，T4 允许兜底认领/扩容把池拉起来（`tier_fallback_allowed`）；
  池达到下限后不再用 T4 扩容，档位偏好排序始终生效（先 T1/T2/T3/T4）。
- 生成器侧配套（控制面，当前**不改也能生效**）：现行 `stats.<slug>.n` 已被
  读取；建议再在每个 `stats.<slug>` 里加 `"probe_eligible": <bool>`（无样本/
  样本不足为 true），并在日志打印 `small-sample keep` 的账号名，便于核对。

运行时状态是另一个文件 `~/.local/state/colab-lab/rotation.json`
（与配置同名、不同目录）：active/warm 摘要、最近一轮 plan、告警、
每账号用量账本（`usage_detail`）、proxy 目标与 generation、账号表
（`account_backends`）、容量口径（`capacity`）、退避（`bringup_backoff`）
与死亡事件游标（`executor_events`）。admin
的 `/api/overview` 也返回同一份快照（`rotation` 字段），UI 不另起
状态源。

### 3.2 lease 记录新增字段

```json
{
  "name": "colab-b",
  "role": "warm",              // active | warm | pool
  "draining": false,
  "draining_since": null,
  "unassigned": false
}
```

### 3.3 轮转状态文件里的用量账本

用量账本不在 `state.json` 里（`state.json` 的账号失败/冷却状态仍由
`scheduler.py` 管），而在轮转状态文件
`~/.local/state/colab-lab/rotation.json` 的 `usage_detail` 段：

```json
"usage_detail": {
  "primary": {"buckets": {"495000": 3600.0}, "starts": [1795300000.0]}
}
```

用量账本按“runtime 实际存活时长”记账，**包括 warm-up 和 stop 后未 unassign
的时间**；Google 配额不透明，预算只是软约束。租约终态后控制器按
`created → finished` 一次性结算进账本（已结算的 id 记在
`settled_leases` 里，控制器重启后不重复记账）；新建租约时记一次
`record_start`（24h 启动次数的输入）。

## 4. 状态机

```text
HEALTHY ──remaining <= lead_s──► PROVISIONING (create warm)
PROVISIONING ──warm active──► DRAINING (MarkDraining)
DRAINING ──sessions==0 或 drain_timeout──► HANDOFF
HANDOFF ──Promote(warm) + Stop(old)──► HEALTHY (new active)
DRAINING ──warm failed──► HEALTHY + ClearDraining + 重试
ACTIVE lost ──warm ready──► HANDOFF；否则 EMERGENCY_PROVISION
没有可用账号 ──► DEGRADED（告警；继续用当前直到 TTL）
```

**硬不变量：warm 不是 active（READY）之前，绝不 MarkDraining / Stop 旧 lease。**

### 时间线（示例：A 06:28 到期，lead 15m）

| 时间 | 动作 |
|---|---|
| 06:13 | 计划 `CreateLease(second, colab-b, role=warm)`，bootstrap |
| 06:16 | warm active；bridge 把 `colab-a` 标 draining |
| 06:16–06:21 | 新会话/exec 不再进 A；等在跑任务排空（或 300s 超时） |
| 06:21 | `Promote(colab-b)` → `Stop(colab-a)` → B 成为 active |
| 06:21+15m | 按 `unassign_after_s` 释放 A 的 runtime（可配） |

## 5. 决策层（已实现）

`harness/rotation.py` 是纯函数：输入 `now + accounts + leases`，输出 Action 列表。

```python
plan = rotation.plan(now, cfg, accounts, leases,
                     active_sessions=None)  # None = 只按时间排空
```

Action：

| Action | 执行者 |
|---|---|
| `CreateLease(account, backend, ttl_s, role)` | `LeaseManager.create` |
| `MarkDraining(lease_id, backend)` | lease 记录 + publish |
| `ClearDraining(backend)` | lease 记录 + publish |
| `Promote(lease_id, backend)` | role 改写 + affinity（Phase 2） |
| `StopLease(lease_id)` | `LeaseManager.stop` |
| `UnassignLease(lease_id)` | `unassign_runtime` |
| `Alert(kind, msg)` | audit + 日志/告警 |

关键规则：

- 账号过滤：停用 / 冷却 / 最小间隔 / 24h 启动次数 / 24h-7d 预算；
- 预算换算：`granted = min(window, 24h 剩余, 7d 剩余) - lead`，
  `ttl = granted + lead`；`granted < min_window(30m)` 直接跳过该号；
- 排除当前 active 账号；失败少的优先，其次 LRU；
- 临期且没有 warm 才创建，避免长期占两个 runtime；
- 后继失败：取消 draining，继续用当前，下一 tick 换号重试。

## 6. LeaseManager 最小改动（✅ 已实现，2026-11-24）

1. `create(account, *, name=None, role=ROLE_ACTIVE, ttl_s=None)`：
   - `name = name or cfg.name`；
   - 同一 `name` 只允许一个 holding lease；
   - `rec["name"] / rec["role"] / rec["draining"]` 落 state；
   - `_nbh(account, name)`；bootstrap/kill/probe 用
     `dataclasses.replace(cfg, name=name)` 生成的 per-lease 配置。
2. `_publish()`：每行用 `rec["name"]` 作为 `backend`，并带
   `role/draining/draining_since`。**不能再用全局 `state_backend`。**
   （旧记录没有 `name` 时退回全局 `state_backend/cfg.name`。）
3. `_bootstrap/_recover/_stop_worker`：从记录里取 `name`，不要用 `cfg.name`。
   （`_probe_once/_restart_serve/_kill_remote` 也按 per-lease 配置取。）
4. `mark_draining(id)` / `clear_draining(id)` / `promote(id)`。
5. `release_runtime(id)`：与 `stop` 解耦，供 `UnassignLease` 调用；失败只记日志。
   注意名字不是 `unassign`——`LeaseManager.__init__` 里注入的远端
   unassign 可调用对象已经占了 `self.unassign` 这个属性名。
6. `rotation_managed` 标志：控制器接管后 `_monitor_loop` 不再跑旧的
   `maybe_rotate`；控制器停掉（`enabled=false`）后标志置回 False，
   `maybe_rotate` 立即恢复为唯一的轮换路径（回退不需要改代码）。

## 7. bridge 侧契约（待实现）

### 7.1 读取租约状态

- 文件：`~/.config/bridge/colab-lease.json`（admin `--lease-state-file`）。
- bridge 用 `BRIDGE_COLAB_LEASE` 覆盖路径。
- 读取失败/文件不存在 → 退回当前行为，**绝不能让会话起不来**。
- 按 mtime 缓存，每 5–10s 最多读一次。

Schema：

```json
{
  "version": 1,
  "updated": 1795300000,
  "gitcred_capability": {
    "window_s": 3600, "failures_1h": 0,
    "last_failure_at": 0, "last_failure_reason": "",
    "alert": false
  },
  "leases": [
    {"backend": "colab-a", "account": "primary", "id": "61bc...",
     "status": "active", "role": "active", "draining": false,
     "accelerator": "CPU", "endpoint": "...",
     "expires_at": 1795320000, "started": 1795290000, "updated": 1795300000}
  ]
}
```

顶层 `gitcred_capability` 是可选观测块（capability 模式 bootstrap 失败告警）：
所有时间戳均为 int64 秒；`alert=true` 表示近 1h 至少一次 capability 失败。
bridge 读取时可忽略未知顶层字段；没有租约时该块仍可能出现。

### 7.2 调度器

- `sched.Candidate` 增加 `Draining bool`、`LeaseExpiresAt int64`。
- `buildSchedCandidates` 按 backend 名匹配 lease；draining 或
  `expires_at - now <= drain_lead` 的后端只允许**继续已有会话**，不再接新
  会话/新 exec。
- `bridge status` / dash 展示 lease 到期时间与 draining。
- backends.json 只保留一个 `colab`，URL 指向代理 `:19000`。

### 7.3 Phase 1 的排空口径

- 控制器 `MarkDraining` 后，bridge 不再把新工作放到该后端；
- 控制器按 `drain_timeout_s` 等待，然后 `StopLease`；
- 在跑 exec 若超时未结束，bridge 侧按现有超时/失败语义处理；
- 不依赖控制面去查询 inflight 数（Phase 1 先用时间口径）。

## 8. Phase 2：pi 会话迁移

独立于轮转控制器，但必须在打开 `session:true` 的轮转前完成：

1. 周期 checkpoint（2–5 min）：pull pi transcript + workspace；
2. 回合边界：等 idle 或 `drain_timeout`，最多丢一个未完成回合；
3. 新后端 push transcript + `pi --resume <session-id>` / `session/load`；
4. 用 `BRIDGE_FORCE_BACKEND=colab-b` 重启 shim，或给 sessionclient 加
   migrate 控制命令；
5. 改 affinity `sid:<id> → colab-b`；
6. 已知坑：
   - 用 `session/load`（带历史回放），不要用不带 replay 的 `session/resume`
     （Codeg 0.47 会等 60s 超时）；
   - 所有同步子进程 `stdin=DEVNULL`，避免 transcript-sync 吃掉 ACP 帧。

### 8.1 Stop 前抢救（已落地的 Phase 1.5 兜底）

Phase 2 自动化完成前，`RotationController` 在 `StopLease` 前调用
`rotation_rescue.make_pre_stop_rescue`，把旧 runtime 上**不在控制面仓库清单**
里的工作也拉回 `<state>/rescue/<lease_id>/<UTC ts>/`：

1. `pi-sessions/`：`bridge sync pull` 拉 `/tmp/.pi/agent/sessions`（不走准入）；
2. `isolation/<root>/<dir>/`：隔离工作目录整棵拉回，**包含 `.git`**，因此未提交
   改动与未推送 commit 都在里面。来源可叠加：
   - 显式 `isolation_dirs`（调用方已知的 lane 目录）；
   - `bridge session ps` 的活会话 `/work`/`/tmp` CWD 顶层目录；
   - 旧 runtime 上的只读扫描：`/work` 非基础设施顶层目录全收；`/tmp` 只收名字
     像 lane/colab/okx 等、或带 git 仓库且最近改过的目录；
   - 扫描被 draining 拒绝时，从已拉回的 Pi JSONL 转录里找 `/work`、`/tmp`
     路径作兜底；
3. `workspaces/<dir>/`：活会话 CWD ∪ 控制面仓库清单，与旧行为一致；
4. `MANIFEST.json`：与 summary 同内容，含隔离目录候选、来源、git 元数据、
   成功/失败/跳过清单。

约束：总预算 `timeout_s`（默认 120s）、单项 `per_repo_timeout_s`（默认 60s），
隔离目录最多 8 个、工作区最多 20 个；任何失败只记日志并继续，绝不阻塞
Stop。生产接线在 `harness/admin_app.py`，扫描根可用
`COLAB_RESCUE_ISOLATION_ROOTS`（冒号分隔）覆盖，空串关闭。

## 9. 失败矩阵

| 场景 | 决策 |
|---|---|
| warm bootstrap 失败 | 不 drain 当前；失败号退避；下一 tick 换号 |
| warm 一直不 READY | 继续用当前直到 TTL；告警 |
| active 提前丢失 | 有 warm 立即 Promote；否则 emergency create（排除原账号） |
| draining 中 warm 失败 | ClearDraining，继续用当前，重新选号 |
| 无可用账号 | DEGRADED + 告警；不要重试到 412 |
| unassign 404 | 记日志，不重试；等 Google 回收 |
| Colab 回收 active | 决策层只能看到 `lost`；需补周期 probe（Phase 1.5） |

## 10. 账号接入（需要）

热轮转至少需要 **2 个账号**；建议 3 个（A/B 轮转 + C 灰度/回滚）。

1. 在 admin UI 用 OAuth 添加第二个账号；或导入：
   ```bash
   python3 harness/cred.py put colab/account/second --from-file authorized_user.json
   ```
   并确保 `state.json` 的 `accounts` 有 `second`。
2. 在 `rotation.json` 里映射：`second → colab-b`。
3. relay 后端来自 `harness/relay-backends/colab-a…d.json`，容器里的
   `bridge executor relay -all` 经 `-policy-dir` 热加载（2s 重扫），不用
   重启 relay，现有会话不受影响。端口表核对（静态命令，只用于核对）：
   ```bash
   bridge executor relay -all -print
   # 应含 -backend colab-a=127.0.0.1:19002 … -backend colab-d=127.0.0.1:19005
   ```
   注意：`colab-a` 与旧 `colab` 策略同占 19002，relay 会跳过它直到
   `colab.json` 退役（见 §2）；`colab-b/c/d` 应已挂上。
4. 启动稳定入口代理（先默认 `colab-a`）：
   ```bash
   python3 harness/colab_proxy.py --listen 127.0.0.1:19000 \
     --control ~/.local/state/colab-lab/colab-proxy.json \
     --status  ~/.local/state/colab-lab/colab-proxy-status.json \
     --upstream colab-a=127.0.0.1:19002 \
     --upstream colab-b=127.0.0.1:19003 \
     --upstream colab-c=127.0.0.1:19004 \
     --upstream colab-d=127.0.0.1:19005 \
     --default-target colab-a
   ```
   用 `harness/colab-proxy-keepalive.sh` 交给 cron 守护。
5. `backends.json` 的 `colab.url` 改为 `http://127.0.0.1:19000`
   （name/kind/token 不变）。若使用 bridge 的 `executor apply` 管理该文件，
   注意它可能把 URL 重写回 `127.0.0.1:19002`；改完先用
   `bridge status` 确认实际指向代理端口，再打开轮转。
6. 先关闭轮转，手动创建一个 `second` lease，验证：
   ```bash
   bridge exec -backend colab -cwd /content -- nproc   # 经代理到 colab-b
   bridge sched colab                                  # lease=active
   ```
7. 打开 `rotation.enabled=true`。

### 10.1 暂存接入 / 休整 / 回滚（`harness/account_prep.py`）

admin UI「添加账号」的 `oauth/finish` 会**同时**写 vault 和 `state.json`
（`enabled=true`），新号下一个 tick 就可能被轮转选中。验收基线期间要在
「凭据已就位、但不进轮转」的状态下等结论，用 CLI 的暂存链路：

```bash
# 1) 生成授权链接（PKCE 状态存 0600 状态文件；不写账号配置）
python3 harness/account_prep.py --stage-start --slug cozzy1181
# 2) 用**新账号**在浏览器里同意，回跳 localhost:8765 打不开是预期；
#    复制整条 URL 粘回来（只写 vault 的 colab/account/<slug>）
python3 harness/account_prep.py --stage-finish --slug cozzy1181 \
    --redirect-url 'http://localhost:8765/?state=...&code=...'
# 3) 核对：vault=是 / enabled=否
python3 harness/account_prep.py --list-stage
```

执行（默认 dry-run；真执行必须显式 `--yes`）：

```bash
python3 harness/account_prep.py --dry-run            # 前后对照，只读
python3 harness/account_prep.py --apply --yes        # 休整 + 入轮转
python3 harness/account_prep.py --rollback --yes     # 按 journal 精确恢复
python3 harness/account_prep.py --sample-serviceable --duration 600
```

若之前用 admin UI「添加账号」把预留号直接写进 `state.json` 并启用了，`--apply`
会按「冲突」拒绝；确认是自己加的之后显式接管（`rollback` 会停用它）：

```bash
python3 harness/account_prep.py --apply --yes --adopt cozzy1181
```

语义：

- **休整** = `state.json` 里 `enabled=false`（admin UI「停用」的同一语义），
  存量租约自然排空，**不删 vault 凭据**、不改映射；
- **入轮转** = 暂存账号 `enabled=true`，由 `resolve_account_configs` 自动拿
  `colab-<字母>` + 端口（复用 ROOTFIX-PORTFIX 的宿主试绑避让）；
- **回滚** 只动 `state.json`（enabled/冷却/失败计数），映射「永不回收」，
  新账号凭据保留；
- 新 backend 必须同时在 `colab-proxy-keepalive.sh` 的 `--upstream` 里，
  否则流量到不了；dry-run 会列出缺口；
- 视图/apply 全程只读 vault 的**条目名**，不打印任何凭据值。

## 11. 测试与上线

- 离线：`python3 -m unittest tests.test_rotation`（27 项，已通过）。
- 控制器 + per-lease：`python3 -m unittest tests.test_rotation_controller`
  （19 项，已通过：dry-run 不执行、lead 建 warm、warm 就绪切代理、
  排空超时 Promote + Stop、代理零连接提前交接、后继失败清 draining、
  无可用账号告警、租约列表读失败跳过执行、用量账本结算与恢复、
  per-lease 共存/冲突/发布/释放、控制器驱动真代理只切新连接）。
- 代理：`python3 -m unittest tests.test_colab_proxy`（10 项，已通过：
  切换只影响新连接、缺失/非法 control、启动应用 control、状态文件、stop 断连）。
- dry-run：`enabled=false`，每 tick 用 enabled=true 的语义算 plan 并
  写状态文件，不动 lease、不写 proxy 控制文件。
- Phase 1：2 账号、exec-only；手动 `rotate_now` 测空窗与排空。
- Phase 2：手动迁移一条 pi 会话，再自动化。
- 指标：`remaining`、`warm_ready_age`、`handoff_s`、`migrated/failed`、
  每账号 24h/7d 小时数、412/429 次数。

## 12. 回滚

1. `rotation.enabled=false`（热生效），保留现有 lease；
2. 若有 warm，手动 stop；
3. 恢复 relay/backends/crontab 备份；
4. 当前 production lease `7c2bc28a63b0`（或当时的 active lease）在 Phase 1
   验证前不要动。

## 13. 风险

- **Colab ToS / 公平使用**：多账号轮转规避配额很可能违反条款，账号可能被封；
  这不是长期方案。
- 配额不透明：预算/24h-7d 只是经验值，必须靠 412/429 反馈修正。
- 会话迁移复杂度远高于租约轮转；Phase 1 先做 exec-only。
- 并发编辑：`executor_lease.py` / `admin_app.py` 目前有其他改动在进行，
  集成前先对齐，避免覆盖。
