# Colab 临时执行端调度（`internal/sched/colab.go`）

把 bridge 执行端常驻在 Google Colab 的 **CPU runtime** 上以后，`colab` 不再是一台
普通执行端：它挂在一个有 TTL、会被回收、每账号只有一个槽位的 runtime 上。
通用调度规则（内存/负载/槽位）看不到这些约束，容易出现三种真实事故：

1. 租约还有 2 分钟到期，调度器仍把新会话送上去，几分钟后进程直接消失；
2. runtime 已经被回收/换代，affinity 仍按 backend 名把 `--resume` 送回去，
   agent 拿到空上下文或直接失败；
3. 两个会话槽位被占满，正在跑的会话断线后无法接续，只能回退本地。

Colab 调度模块只做一件事：**在通用准入之上增加租约生命周期约束**。
它不迁移正在运行的进程，也不杀会话；只决定"现在能不能把**新**会话放上去"。

## 1. 数据流

```
colab-lab admin ──(state_file, 0600)──► ~/.config/bridge/colab-lease.json
       │                                        │
       └── lease bootstrap ──► Colab /v1/health ─┤
              BRIDGE_RUNTIME_KIND=colab          │
              BRIDGE_RUNTIME_ID=<lease id>       ▼
              BRIDGE_LEASE_EXPIRES_AT=<unix>   internal/sched
              BRIDGE_ACCELERATOR=CPU             │
                                                 ├─ colab-control.json  （运维排空）
shim ── 连不上 ──► NoteRemoteFailure ──────────── ├─ colab-health.json   （失败冷却）
shim ── 连上 ────► NoteRemoteSuccess ────────────┘
```

两个来源：

- **admin 发布的租约文件**是权威视图：`status`、`expires_at`、租约 id 以它为准；
- **执行端自报的 health** 是兜底：没有文件（或文件丢失）时仍能识别 colab
  runtime 和到期时间。

执行端环境变量由 colab-lab 的 `harness/executor_lease.py` bootstrap 注入，只有
元数据，**没有 token**。

## 2. 准入规则

`Manager.ColabAdmission()` 依次检查：

| 检查 | 默认 | 拒绝原因示例 | 是否 fatal |
|---|---|---|---|
| `enabled` | true | `colab disabled` | 否 |
| 租约状态 | `active` | `colab lease starting` | 是（未知也 fatal） |
| 剩余时间 | `min_remaining_s=900` | `colab lease expiring: 12m0s left < 15m0s` | 否 |
| 排空窗口 | `drain_before_s=600` | `colab draining: 8m0s left < 10m0s` | 否 |
| 手动排空 | 无 | `colab drain: maintenance（25m0s left）` | 否 |
| 连续失败冷却 | 2 次 / 300s 起 | `colab cooldown: 4m0s left` | 否 |
| 保留槽位 | `reserve_slots=1` | `colab reserve: 1/2 sessions, 1 reserved` | 否 |
| 内存/负载 | 85% / 1.0×CPU | `colab memory 91% > 85%` | 否 |

**fatal** 表示连接续也没有意义（租约过期/停止/丢失/未知），调度器会同时作废
该会话的持久 affinity。非 fatal 只阻止新会话，已有会话仍可继续跑或接续。

排序上还有一层 `prefer_stable=true`：只要还有常驻执行端（如 `agent`）能接，
Colab 就排在它后面。Colab 只有 2 vCPU 且随时可能被回收，不应仅因为
`MemAvailable` 数字更大就压过稳定后端；它的定位是溢出/保底。

## 3. 配置

`~/.config/bridge/sched.json` 增加 `colab` 段（缺省值如下，全部可省略）：

```json
{
  "colab": {
    "enabled": true,
    "require_lease": true,
    "drain_before_s": 600,
    "min_remaining_s": 900,
    "reserve_slots": 1,
    "max_load_per_cpu": 1.0,
    "max_mem_used_pct": 85,
    "failure_threshold": 2,
    "failure_cooldown_s": 300,
    "affinity_scope": "lease",
    "prefer_stable": true
  }
}
```

- `reserve_slots`: `0` 表示用默认 1；**负值**表示不保留。
- `affinity_scope`: `lease`（默认）表示 Colab runtime 换代即忘掉 affinity；
  `backend` 退回旧的"只看后端名"语义。
- `prefer_stable`: 默认 true。常驻执行端（如 `agent`）能接时优先用它，Colab
  只作为溢出/保底层；关掉后按内存/负载得分与常驻执行端一起排序。
- `require_lease`: 默认 true。没有 admin 文件且执行端没自报时宁可不接新活，
  避免把会话送到身份不明的临时机器上。

`backends.json` 里给 Colab 后端加 `"kind": "colab"`：

```json
{
  "name": "colab",
  "url": "http://127.0.0.1:19002",
  "kind": "colab",
  "priority": 50,
  "session": true,
  "exec": true,
  "max_concurrent": 2,
  "agents": []
}
```

`kind` 是显式声明；即使漏配，执行端 health 里的 `runtime_kind=colab` 也会被识别。

## 4. 命令

```bash
bridge sched colab                  # 租约 / 准入 / 排空 / 冷却的总览
bridge sched why <sid|cwd>          # 解释单条会话；含每个后端的 rejected 原因
bridge sched status                 # 策略与状态文件路径
bridge sched drain colab -for 30m -reason maintenance
bridge sched resume colab
```

`drain` 只影响**新**会话：正在跑的会话继续跑完，affinity 接续也不受影响；
适合在租约到期前、维护 relay/runtime、或准备升级 bridge 二进制时使用。

## 5. 失败冷却

shim 在真实连接结果上记录：

- 会话**从未连上**（`NeverConnected`）→ `NoteRemoteFailure`；
- 至少成功建立过会话 → `NoteRemoteSuccess`，清零连续失败。

第 `n` 次连续失败（`n >= failure_threshold`）冷却
`failure_cooldown_s × 2^(n-threshold)`，上限 1 小时。冷却期内 `bridge sched why`
会显示 `colab cooldown: …`，不会再把新会话送上去白等。

## 6. 状态文件

| 文件 | 写入方 | 内容 |
|---|---|---|
| `~/.config/bridge/colab-lease.json` | colab-lab admin | 租约 id/status/expires_at/endpoint；`backend` 与 backends.json 的 name 对齐 |
| `~/.local/state/bridge/colab-control.json` | `bridge sched drain/resume` | 手动排空截止时间与原因 |
| `~/.local/state/bridge/colab-health.json` | shim | 连续失败次数、冷却截止、最后错误 |

全部 0600，flock + 原子替换；路径可用 `BRIDGE_COLAB_LEASE` /
`BRIDGE_COLAB_CONTROL` / `BRIDGE_COLAB_HEALTH` 覆盖。缺失或损坏按空状态处理，
不会阻塞会话启动。

## 7. 部署步骤

1. 安装包含本模块的 bridge 二进制到控制面 `/usr/local/bin/bridge`；
2. colab-lab admin 用 `--lease-state-file ~/.config/bridge/colab-lease.json`
   启动（默认值就是它），并确保 `--bridge-bin` 指向新二进制；
3. 重建租约（stop + create）。bootstrap 会：创建 `/work` 等 roots、注入
   `BRIDGE_RUNTIME_*` / `BRIDGE_LEASE_*` 环境变量；
4. `backends.json` 加 `kind: colab`，`sched.json` 加 `colab` 段；
5. 验证：

```bash
bridge exec -backend colab -cwd /work -- nproc          # 期望 2
bridge sched colab                                      # lease=active, admit=true
bridge sched why /work -agent pi                        # remote order 第一是 colab
```

## 8. 边界与回滚

- **只影响新会话**：不迁移、不驱逐、不杀进程；租约到期时在跑的会话仍会被
  Colab 回收，这是平台限制，调度器只能避免"明知要到期还往上送"。
- **不处理多账号**：一个 backend 名对应一条租约；多账号需要多个 backend/relay
  和不同的 `lease.name`（admin 的 `state_backend`），并让 backends.json 的
  `name` 与之一致。
- 回滚：删掉 `sched.json` 的 `colab` 段并把 `kind` 去掉即可退回通用调度；状态
  文件可以保留，不会影响普通执行端。
