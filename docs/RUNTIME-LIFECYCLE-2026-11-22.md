# 运行时生命周期 / 容量 / 可观测性路线（2026-11-22）

本文把「运行时生命周期、工件缓存、容量放置、错误可观测性、密钥、工作区、清理、
codeg 适配层」收敛成一份可执行计划。每条都先写**现状**（已有能力与文件），
再写**缺口**与**落地方案**，避免重复实现已经存在的逻辑。

## 0. 本轮已落地（工作区改动，未提交）

### 0.1 提交前预检（exec / acp-remote）

- 新增 `bridge/internal/preflight`：统一评估健康、exec/会话槽位、内存/负载
  （`EstMB`）、Colab 租约状态/剩余时间/手动排空/失败冷却，返回
  `Plan.Ordered`（按优先级）与 `Plan.Rejected`（每个后端的人类可读原因）。
- `bridge exec` 不再直接按名字取配置：
  - 新增 `-why`（只打印决策）、`-agent`/`-est-mb`、`-remote`、`-fallback`、`-v`、
    `-trace`；
  - 显式 `-backend` 先做预检；不可用时给出 lease/drain/503 的具体原因，而不是
    等 relay 回 503；
  - 无显式后端时按优先级尝试；只有“尚未产生任何输出且错误可重试（503/连接类）”
    才换下一个后端，已产生输出不重试（避免重复副作用）；
  - 记录 `NoteRemoteSuccess/Failure`，错误信息带 `trace=<id>`。
- `acp-remote` 同样先预检（`RemoteOnly`），并新增 `-fallback`、`-est-mb`、
  `-trace`。codeg 侧不再只看到 `Internal error`。
- 新增 `sched.ColabExecAdmission`：一次性任务跳过会话 `reserve_slots`，但保留
  租约临期/排空/冷却/内存/负载约束（两槽 runtime 在 0 会话时也能接 exec）。

### 0.2 工件缓存 / 幂等 bootstrap

- 新增 `harness/artifacts-colab.json`：Bun/ACP adapter/pi-acpinator 的
  URL、sha256、安装目标、必需性；与 bridge 的
  `internal/artifact/colab.json` 使用同一个
  `/work/.cache/bridge/artifacts/sha256/<sha>` 内容和同一组 sha。
- `harness/executor_lease.py` bootstrap 新增：
  - 内容寻址缓存：先校验 `dest`，再复用缓存，最后才下载；
  - 下载 → 校验 sha256 → 原子落盘；tar 只按清单成员安装，**不 extractall**；
  - `/work/.colab-lab/manifest.json` 记录每个工件的状态/sha/URL/更新时间；
  - `pi` 已存在且版本等于 `PI_PACKAGE` 时跳过 `npm i -g`；
  - 单个可选工件失败不阻断 bridge/pi（`required: true` 才失败）；
  - `cleanup_stale()` 回收 `/tmp/.acp-env/*.env`（24h）与缓存 `.tmp`（1h）；
    缓存主体的 TTL/GC 交给 `bridge artifacts gc`，避免两套 KEEP 集合打架。
- bridge 侧并行落地（同一工作区）：
  - `internal/artifact` + `bridge artifacts list|ensure|gc`：声明式清单、
    内容寻址缓存、`links`（`/home/collin/bridge -> /work/bridge`）、GC；
  - `acp-remote -ensure`（默认开启）在建立会话前按 adapter 路径按需 ensure。

### 0.3 密钥不再进远端 argv

- `acp-remote` 默认 `-env-file=true`：敏感变量（`*TOKEN*/*KEY*/*SECRET*/*PASSWORD*/*AUTH*`）
  写成远端 `/tmp/.acp-env/acp-<trace>.env`（`PutFile`，0600），argv 只出现路径；
  shell wrapper 在 adapter 退出后删除文件。
- 写失败直接失败，**不退回到 argv**；`-env-file=false` 仅用于排障。
- 已有 `redactSecrets` 继续覆盖日志中的 `KEY=VALUE`。

### 0.4 自动确保执行端在线（opt-in）

- `LeaseManager.ensure(account)`：已有 `starting/active` 直接复用；终态才新建；
  并发 ensure 只有一个会真正分配（`LeaseConflict` 后复查 holding）。
- `POST /api/leases/ensure`：幂等入口，返回 `{lease, created}`。
- `admin_app.py --ensure-lease ACCOUNT --ensure-interval 300`：后台线程定期确保；
  默认不开启，避免升级即烧配额。每轮先读 `rotation.json` 的 `enabled`：
  显式 `false` 时只抑制新认领/补位（已有租约不动），只记一条带累计抑制计数的
  `lease_ensure_paused`，恢复时记 `lease_ensure_resumed`；字段缺失按启用处理，
  热更新下一轮生效。
- `keepalive.sh`：`COLAB_ENSURE_LEASES="primary second"` 时把账号传给后台。
- 仍然**不**在 bridge 里直接调 admin：控制面/执行端边界不变；bridge 预检只负责
  “当前不可用 + 原因”。

### 0.5 轻量排队与 trace（本轮继续）

- `bridge exec -wait <duration>` / `acp-remote -wait <duration>`：无可用目标时
  进入 `internal/taskqueue` 的跨进程 FIFO 票据队列（0600 + flock，PID+
  starttime 防复用）；只有队首跑预检，拿到槽位/超时即离队。执行端
  `max_jobs/max_sessions` 仍是最终闸门。默认 0（不改变原有立即返回语义）。
  `bridge queue list [-json]` 可看当前票据/位置；dash 的 Sched 卡片显示排队数。
- `internal/preflight.Wait()`：可复用的等待原语（含 `Plan.Waited/TimedOut` 与
  最后一次 `rejected` 原因），供其他入口使用。
- trace 贯穿：
  - `bridge exec`/`acp-remote` 生成 trace，`client.ExecReq.Trace` 以
    `X-Bridge-Trace` 发送；session 以 `trace=` query 发送；
  - 执行端 `exec` 的 `meta/exit` 事件回显 trace，并在 `serve` 日志写
    `exec start/exit trace=... pid=...`；session 的 start/end 日志带 trace；
  - shim 生成/继承 `BRIDGE_TRACE_ID`，写入 `sessionlog` 事件（`Event.Trace`），
    dash 的会话/失败视图可直接关联。
- dash 生命周期可见性：`/api/sched` 新增 `colab`（leases/control/health），
  Sched 卡片显示 `colab active 42m`，临期/排空/冷却标黄。
- **任务历史（本轮继续）**：
  - `internal/tasklog`：`bridge exec` / `acp-remote` 写 start/end，
    含 trace、backend、mode、exit_code、error_code、remote_pid、peak_rss_mb、
    queue_ms、fallback_from；只记 basename，不记完整 argv。
  - `bridge tasks list|show <trace> [-json]`；dash 新增「任务」页与
    `/api/tasks`（最近 50 条，start/end 合并）。
  - RSS 采样 `internal/procsample`：只在任务运行超过 10s 后开始采，避免旧版
    relay/执行端并发流兼容问题；短任务不采。
- **Colab 侧孤儿回收（本轮继续）**：bootstrap 的 `reap_orphans()` 默认
  **observe-only**，只认 `claude-agent-acp` / `pi-acpinator` /
  `/acp-bun/claude`，且要求 PPID=1、存活超过 `reap_min_age_s`（默认 900s）；
  `reap_enforce=True` 或 `BRIDGE_REAP=1` 且 `proactive_reclaim=True`
  （`COLAB_LEASE_PROACTIVE_RECLAIM=1`）才真杀，`BRIDGE_REAP=0` 完全关闭；
  `proactive_reclaim` 默认 false（不提前回收健康租约）。

### 0.6 测试

```bash
# bridge
cd /home/collin/bridge
PATH=/home/collin/.local/goroot/bin:$PATH go test ./internal/preflight ./internal/sched \
  ./internal/router ./cmd/acp-remote ./cmd/bridge
# colab-lab
python3 -m unittest tests.test_executor_lease
```

## 1. 现状与缺口对照

| 主题 | 已有 | 缺口 |
|---|---|---|
| 运行时生命周期 | `serve` 启动 preflight（`BRIDGE_PREFLIGHT_BINS`）；shim 的 `sched.Decide`；Colab `ColabAdmission`；`bridge sched drain/resume`；sessionclient 重连 | 自动**拉起** Colab lease（admin 侧）；exec/acp-remote 已接入预检，但 dash 没有 lease 剩余/冷却的主动告警 |
| 工件缓存 | bridge 二进制 sha256 去重；本轮 artifact manifest/cache | 缓存 TTL/GC 策略可配置；语义化“确保 adapter 存在”还没有独立命令 |
| 容量与放置 | shim `EstMB` + `adapterFits`；router 资源准入；`bridge sched why`；本轮 exec/acp-remote 复用 | 没有**全局任务队列**：exec 仍是“选一个就走”；本地 CLI/adapter/Colab lease 三本账没有统一排队与公平性 |
| 可观测性 | shim `SCHED-DECISION`/`PLACE`/`FALLBACK`；sessionlog/dash；本轮 trace id | 远端 PID/RSS/内存、ACP error 文本、lease 剩余没有统一回传；trace 未进服务端日志 |
| 密钥 | vault + 0600 文件；relay `-token-file` 热重读；日志脱敏 | 远端 OAuth/API key 轮换；codeg custom agent env 仍是长期明文；短期凭证未做 |
| 工作区 | `path_map`；`/home/collin/bridge -> /work/bridge` 手建 | ACP 消息里的绝对路径不映射；没有正式 workspace/session 文件同步 |
| 清理 | `session-idle`；`bridge sched reap`（codeg cgroup）；本轮远端临时物 TTL | Colab 侧 adapter/CLI 孤儿、npm/Go 缓存、自定义 agent 二进制缓存没有统一 TTL |
| codeg 适配 | `acp-remote` 试点；custom agent 可创建 | `custom:*` `is_acp_adapter=false` 影响 UI；远端 codeg-mcp 不可用；pi 错误不透传 |

## 2. 设计原则

1. **控制面决策，执行端执行**：租约/容量/密钥轮换都在控制面收敛；执行端只声明
   health 与能力。
2. **预检失败给出原因，不猜**：`reason` + `rejected` 是运维接口的一部分。
3. **可回退但不静默**：换后端/回退本地必须写日志；显式 `-backend` 默认不换端，
   需要 `-fallback` 才允许。
4. **有副作用就不重试**：一次性任务只在“零输出 + 连接级错误”时换端。
5. **清理必须 fail-closed**：只删自己命名空间、超过 TTL 的路径；绝不 `rm -rf /work`。

## 3. 运行时生命周期 / 自动拉起（Phase 2）

### 3.1 缺口

- `bridge exec` 预检已经会看 lease，但 lease 不存在/过期时**不会自动创建**；
  需要人打开 admin 后台或等 cron。
- dash 只有 `colab` 在线状态，没有“剩余 8 分钟 / 冷却到 xx / 已排空”的告警条。

### 3.2 方案

- **admin 侧 ensure 接口**（已落地，见 §0.4）：
  - `POST /api/leases/ensure`：按 `account`/`ttl_s` 幂等创建；
    `starting/active` 直接复用（202 或 200 由 `created` 区分）；`stopping`
    拒绝（避免和收尾抢同一台 runtime）；终态 `stopped/failed/lost` 才重建。
  - `LeaseManager.ensure(account, ttl_s)`：内部复用 `create()`，用账号级锁避免
    两个 ensure 同时分配；并发冲突后复查 holding 并复用。
- **自动拉起**：`admin_app.py --ensure-lease ACCOUNT --ensure-interval 300`
  的后台线程，或 `keepalive.sh` 的 `COLAB_ENSURE_LEASES`。默认关闭。
- **dash 告警（已落地）**：`/api/sched` 的 `colab` 段包含
  `leases/control/health`；Sched 卡片显示 `colab active 42m`，剩余
  `< drain_before_s` / 手动排空 / 冷却中会标黄。`bridge dash` 新增
  `-colab-lease/-colab-control/-colab-health` 覆盖默认路径。
- **验收**：删掉 lease 文件后 `bridge exec -backend colab -- true` 立即返回
  `colab lease unknown`（而不是 503）；cron ensure 后同一命令恢复；dash 显示剩余
  时间。

## 4. 工件缓存与“确保 adapter 存在”（Phase 2，已基本落地）

### 4.1 已有

见 §0.2。缓存已经能跨 Colab 重启复用（`/work` 在同一个 runtime 内持久；runtime
换代仍会丢，这是平台限制）。

### 4.2 缺口

- ~~`acp-remote` 启动前不检查远端 adapter 是否存在~~ → `-ensure` 已实现，
  清单未声明且文件不存在时明确失败。
- 清单只有版本号，没有“缓存上限/GC” → `bridge artifacts gc -ttl 168h` 已实现；
  仍可补 `max_bytes`/LRU。
- colab-lab 的 bootstrap 清单与 bridge 的内置清单是两份，需要人工保持同步
  （URL/sha 已对齐）。

### 4.3 方案

- **`bridge artifacts ensure -backend colab -v`**：已可用；`-ensure` 也集成到
  `acp-remote` 会话启动前。返回逐条 `ok/installed/warning`。
- **清单升级流程**：改 `internal/artifact/colab.json`（bridge）与
  `harness/artifacts-colab.json`（colab-lab bootstrap）的 URL+sha+members；
  两级缓存共用 `/work/.cache/bridge/artifacts/sha256/<sha>`，不会重复下载。
- **GC**：`bridge artifacts gc -backend colab -ttl 168h` 删除清单未引用的缓存、
  超过 1 小时的 `.tmp.*`/`.unpack.*`、过期 `/tmp/.acp-env/*.env`。
- **验收**：清空 `/work/acp-bun` 后 `bridge artifacts ensure` 能重建；第二次运行
  返回 `ok` 且不下载；sha 不符时拒绝安装并保留旧版本；`gc` 不碰 `dest`。

## 5. 统一任务队列与容量（Phase 3）

### 5.1 现状

- shim 会话：`sched.Manager.Decide` 已经把本地 headroom、adapter 数、
  `EstRemoteMB`、Colab 租约/槽位统一考虑，并写 `PLACE` 事件。
- exec：本轮有 `preflight.Choose`（顺序 + 原因），但没有**排队**；并发 exec
  仍可能同时压到同一个 Colab 后端，靠执行端 `max_jobs` 兜底。

### 5.2 方案

- **已落地（轻量队列 + 跨进程 FIFO/优先级）**：
  - `bridge exec -wait` / `acp-remote -wait` 在无目标时先入
    `internal/taskqueue` 的 0600 JSON 票据队列（flock；PID+starttime 防复用，
    死票据/过期 deadline 由下一次 Head/Snapshot 回收，24h 上限）；
  - 排序：`-queue-priority` 降序 → 先到先得；`-queue-deadline` 从提交起算，
    到期票据自动回收，避免挡住后面的人；
  - 只有队首能跑预检；票据带 `EstMB/Want/Agent`，拿到槽位/超时都会 `Leave`；
  - `bridge queue list [-json]` 显示位置/优先级/截止时间；dash 的 Sched 卡片
    显示执行排队数。
- **剩余**：无（当前队列已覆盖 FIFO、优先级、deadline；如需抢占式调度再单独设计）。
- 一次性任务与长驻会话共享同一套容量快照，但分开计数（exec 不占 session 槽）。
- **选择原因**写进任务记录（`reason`, `rejected`, `lease_id`, `trace`），
  dash 的队列页可直接展示“为什么在等”。
- **验收**：3 个并发 exec、Colab `max_jobs=2` 时第 3 个进入 queue 而不是 503；
  agent 有空位时第 3 个被路由到 agent；记录里能查到原因。

## 6. 错误传播与可观测性（Phase 3）

### 6.1 现状

- exec 已回传远端 stdout/stderr（流式）和退出码；`acp-remote` 已回传
  `NeverConnected`/`Reason`/`Code`。
- shim 有 `SCHED-DECISION`、`PLACE`、`COOLDOWN`、`FALLBACK` 日志与 sessionlog。
- 本轮 trace id 只在 CLI/错误文本里，尚未进服务端日志。

### 6.2 方案

- **已落地（trace）**：
  - `bridge exec`/`acp-remote` 生成 trace；exec 走 `X-Bridge-Trace`，session 走
    `trace=` query；
  - 执行端 `exec` 的 `meta/exit` 事件回显 trace，`serve` 日志写
    `exec start/exit trace=... pid=...`，session start/end 日志带 trace；
  - shim 把 trace 写进 `sessionlog`（`Event.Trace`），dash 会话/失败视图可直接
    关联到同一次调用。
- **已落地（ACP 错误分类）**：`sessionclient.Result.ErrorCode`
  （`adapter_start_failed` / `resume_expired` / `backend_busy` /
  `queue_timeout` / `connect_failed` / …），`acp-remote` 在日志和最终错误里输出
  `error_code=... trace=...`，不再只有 `Internal error`。
- **剩余**：
- **ACP error 映射到 UI**：codeg 侧把 `error_code` 渲染成可操作提示（仍需适配层）。
- **Colab 进程画像**：`/v1/health` 已有 cgroup 水位；增加 `/v1/procs?trace=` 或
  在 health 里带 `adapter_pids`/`rss_mb`/`lease_expires_at`；dash 每 30s 拉一次。
- **任务日志**：补 `trace` 字段与“远端失败定位到 adapter/CLI”（记录 argv 的
  basename，不含 env）。
- **验收**：一次故意失败的远端 exec，能在 dash/日志里看到
  `trace → backend → pid → exit_code → stderr 摘要`；不再只有一句话。

## 7. 密钥与轮换（Phase 3）

### 7.1 已有

- vault（AES-GCM）、0600 文件、relay `-token-file` 热重读、shim 日志脱敏；
- 本轮 acp-remote 敏感 env 已改为远端 0600 文件。

### 7.2 缺口与方案

- **codeg custom agent env 仍是长期明文**：`~/.local/state/bridge/custom-agent-*.json`
  里保存 `ANTHROPIC_AUTH_TOKEN`。现在 `acp-remote` 支持：
  - `-env-from PATH`（或 `ACP_REMOTE_ENV_FILE`）读取本地 **0600** KEY=VALUE
    文件补足环境；组/其他用户可读直接拒绝；
  - codeg spec 里只留 non-secret 的 `-set`，密钥放
    `~/.config/bridge/acp-remote.env`，轮换只改这一个文件，不用重建 custom agent；
  - 仍需人工把现有 spec 的 `env` 迁到该文件（并清掉 spec 里的明文）。
- **短期凭证/ vault（已落地渲染器 + 迁移器）**：
  - `harness/acp_env.py render --entry bridge/acp-remote` 从凭证库读取
    `{KEY: VALUE}`，原子写 `~/.config/bridge/acp-remote.env`（0600，只打印 key）；
  - `harness/acp_agent_env_migrate.py` 扫描 `custom-agent-*.json`，默认 dry-run；
    `--apply` 把 secret 写入 vault/env，并生成 `.migrated.json`（secret 移除 +
    `ACP_REMOTE_ENV_FILE`），原始 spec 默认不覆盖；
  - 已在本机执行：vault 条目 `bridge/acp-remote` + env 文件 + `.migrated.json`；
    线上 codeg agent 定义仍需通过其管理接口/UI 重新保存。
  - 轮换流程：`cred.py put/rotate` → 重跑 `acp_env.py render` → acp-remote 下次启动生效。
- **轮换**：`cred.py rotate` 已覆盖 vault；补 `acp-remote` 启动时校验 token
  指纹（不打印值），发现旧版本提示轮换。
- **远端 env 文件生命周期**：wrapper 退出即删；SIGKILL 残留由 bootstrap 的
  `cleanup_stale()` 24h 回收。
- **验收**：`ps aux` / `/proc/<pid>/cmdline` 在 Colab 上不再出现
  `ANTHROPIC_*`；custom agent JSON 里不再有明文 token。

## 8. 工作区与路径（Phase 4）

### 8.1 现状

- `path_map` 把本地 cwd 映射成远端路径；`/home/collin/bridge -> /work/bridge`
  是手建 symlink，只覆盖这一条路径。
- ACP 消息体里的绝对路径（工具调用参数、文件引用）不会自动映射。

### 8.2 方案

- **已落地（ACP 路径双向映射）**：`internal/pathrewrite` 在 acp-remote 的
  stdin/stdout 上按行改写 ACP JSON-RPC：
  - 只改已知路径字段（`cwd`/`path`/`uri`/`rootUri`/`additionalDirectories`/
    `workspaceFolders`/`locations`/`sessionDir` 等），以及“整个字符串以映射
    前缀开头”的 `command`/`args`；
  - **不动** `content`/`prompt`/`text`/`message`/`env`/`headers`，避免改坏
    用户内容或密钥；非 JSON/非 JSON-RPC 行原样透传；
  - 本地→远端与远端→本地各一份 mapper，按最长前缀匹配；
  - `-path-rewrite=false` 可关闭。已用本机 `claude-agent-acp 0.109.0`
    实测：ACP 是**按行 JSON**（NDJSON），不是 Content-Length 帧，因此改写
    不需要调整长度头。
- **已落地（链接自动创建）**：bootstrap 的 `ensure_links()` 按
  `harness/artifacts-colab.json` 的 `links` 幂等创建
  `/home/collin/bridge -> /work/bridge`；只改“不存在”或“已是软链”的路径，
  真实目录不覆盖。
- **已落地（opt-in workspace 同步）**：`acp-remote -sync push|pull|both`
  （默认 none）在会话前/后调用 `client.PushDir/PullDir`；排除
  `.git/node_modules/__pycache__/.venv/dist/build/target` 等；
  `-sync-max-mb`（默认 64）在 push 前拒绝过大目录，避免把控制面磁盘 IO 打满。
  这是显式同步，不是后台周期任务。
- **剩余**：会话级文件增量同步（pi session/transcript）仍由现有
  `sessionfile`/transcript 同步器负责；ACP adapter 的远端会话文件没有通用格式。
- **验收**：在 `/home/collin/colab-run` 起 pi，工具调用里的绝对路径在远端可解析；
  `bridge sync pull` 能把产物带回；日志里没有 `cwd not a directory`。

## 9. 清理与回收（Phase 4）

| 对象 | 现状 | 方案 |
|---|---|---|
| Colab adapter/CLI 进程 | `serve` 会话结束会杀进程组；SIGKILL/断线可能残留 | **已落地 observe-only**：bootstrap `reap_orphans()` 只报 PPID=1 且超龄的已知 adapter；`reap_enforce=True` 且 `proactive_reclaim=True` 才 TERM/KILL（默认均不主动回收） |
| Colab 临时文件 | 本轮 `/tmp/.acp-env`、artifact `.tmp` 有 TTL | 增加 `/work/.colab-lab/tmp`、npm `_cacache` 上限与 LRU |
| 自定义 agent 二进制 | `~/.local/share/codeg/acp-binaries` 无 TTL | **已落地**：`deploy/codeg-acp-binaries-gc.sh`（默认 dry-run，`--apply` 才删；每个 agent 保留最新 `--keep` 个，默认 2；拒绝根目录） |
| 任务历史 | `~/.local/state/bridge/tasks.jsonl` 8MiB 轮转一代 | 已实现；`-tasks off` 可关闭 |
| Go 测试缓存 | `GOCACHE`/`go test` 产物 | 已加 `make clean-testcache` / `make clean`；Colab 上不跑 Go 测试 |
| 本地 codeg cgroup | `bridge sched reap` 已覆盖 | 保持 observe→enable；补“Colab 侧同款”只读观测 |
| 租约槽位 | 2 个 session + `max_jobs` | 已有 TTL/detach grace；补 `idle` 回收指标到 dash |

原则：所有删除只作用于明确命名空间；先 observe 至少一个周期，再 enable。

## 10. codeg / pi 适配层（Phase 5）

- **`custom:*` 的 `is_acp_adapter=false`**：这是 codeg 侧的元数据。需要：
  - 在创建 custom agent 的 spec 里显式声明 ACP adapter（或补 codeg 的推断）；
  - 在 UI/日志里把 `custom:claude-remote` 当 ACP 会话展示；
  - 若 codeg 版本不支持，至少在 `admin_ui`/dash 里标注“远端 ACP 试点”。
- **远端 codeg-mcp 不可用**：当前 MCP 工具在控制面本地。两条路：
  - 只把“重计算/文件”工具转发到远端，MCP 控制面留在本地；
  - 或在 Colab 起一个 codeg-mcp 只读实例，通过 bridge 隧道暴露；优先前者。
- **pi 错误透传**：`acp-remote` 已回传远端 stderr；补 `sessionclient` 的
  `Welcome.reason` → ACP error 映射，以及 pi 的 `error` 事件（不是只发
  `status`）。需要与 `pi-acpinator` 的协议字段对齐。
- **验收**：codeg 里选 `custom:claude-remote` 能看到 ACP 会话视图；一次远端
  启动失败显示具体原因；MCP 工具不会因为远端不可用而整体失败（按工具降级）。

## 11. 推进顺序与风险

| 阶段 | 内容 | 风险 | 回滚 |
|---|---|---|---|
| 0（本轮） | exec/acp-remote 预检、artifact cache、env 文件、远端临时物 TTL | 预检变严格，`require_lease` 下缺 lease 会拒绝 | `-fallback` / 恢复旧二进制；`artifacts_enabled=false`；`-env-file=false` |
| 1 | admin ensure + dash lease 告警 | 自动分配可能烧配额 | ensure 默认由 cron 显式开启 |
| 2 | 队列 + trace 贯穿 + ACP 错误映射 | 队列语义改变 exec 延迟 | 队列开关默认 off；`deadline` 兜底 |
| 3 | 密钥引用/短期凭证 | 轮换窗口内旧 token 失效 | 保留双 token 读取一窗 |
| 4 | workspace 同步 + path rewrite | 路径改写误伤 | 只改已知 root；未命中透传并记日志 |
| 5 | Colab 侧 reaper + codeg 元数据 | 误杀 adapter | 默认 observe；命名空间白名单 |

## 12. 验收清单

- [x] `bridge exec -backend colab -- true` 在 lease 过期/排空/503 时给出具体原因，
      不依赖 relay 503。
- [x] `bridge exec -why` 输出 order/rejected/lease_remaining。
- [x] `acp-remote` 预检失败时错误含 backend/reason/trace。
- [x] bootstrap 第二次运行命中 artifact cache；`pi --version` 匹配时跳过 npm。
- [x] `bridge artifacts ensure/gc` + `acp-remote -ensure`；bootstrap 与 bridge
      共用同一个 `/work/.cache/bridge/artifacts/sha256` 缓存。
- [x] `path_map` 对应的 `/home/collin/bridge -> /work/bridge` 链接由 artifact
      清单的 `links` 幂等创建（不再手工 `ln -sfn`）。
- [x] `acp-remote` 远端 argv 不含 `ANTHROPIC_*`（敏感 env 走 0600 文件）。
- [x] 可选工件下载失败不阻断 bridge/pi。
- [x] admin ensure 接口 + `--ensure-lease` 自动轮询（默认关闭）。
- [x] dash 显示 Colab 租约剩余 / 排空 / 冷却（`/api/sched` 的 `colab`）。
- [x] `exec`/`acp-remote` 的 `-wait` 跨进程 FIFO 票据队列；超时带回最后 rejected 原因。
- [x] dash 显示执行排队数（Sched 卡片）。
- [x] 队列 priority/deadline（`-queue-priority` / `-queue-deadline`）。
- [x] trace 贯穿 exec/session 的服务端日志与 sessionlog 事件。
- [x] dash 每个任务的远端 PID/RSS/exit code（`/api/tasks` + 任务页）。
- [x] ACP error 结构化分类（`sessionclient.Result.ErrorCode`）。
- [x] codeg `custom:*` ACP 视图补丁脚本（web 副本 apply/revert 回归通过）。
- [ ] 线上应用 UI 补丁（阻塞：`/usr/local/share/codeg/web` 归 root，当前无免密 sudo）。
- [x] `acp-remote -env-from`：本地 0600 env 文件补足密钥，轮换不必重建 custom agent。
- [x] 现有 custom agent spec 的 env 已生成 `.migrated.json`（secret 移除 +
      `ACP_REMOTE_ENV_FILE`），原始 spec 未覆盖；vault/env 文件已写入。
- [ ] 用 codeg 管理接口/UI 重新保存 `.migrated.json`（阻塞：web 模式
      `acp_list_custom_agents` 返回空，custom_agent 表为空；不贸然重建以免重复 agent）。
- [x] vault → env 文件渲染器（`harness/acp_env.py render`，0600，不打印值）。
- [x] 迁移器 `harness/acp_agent_env_migrate.py`（dry-run 默认、冲突检测、备份）。
- [ ] 到期前自动重跑 `acp_env.py render`（可接 cron/轮换脚本）。
- [x] ACP 路径双向映射（`internal/pathrewrite`）+ `path_map` 链接自动创建。
- [x] 自动 workspace push/pull（`acp-remote -sync push|pull|both`，opt-in + 大小上限）。
- [x] Colab 侧 adapter 孤儿回收（observe-only + opt-in enforce）。
- [x] 自定义 agent 二进制缓存 GC（`deploy/codeg-acp-binaries-gc.sh`，dry-run 默认）。
- [x] Colab npm `_cacache/tmp`、`/tmp/npm-*` 24h 清理。

### 12.1 仅剩的两项外部/权限阻塞

1. **线上 codeg UI 补丁**：`/usr/local/share/codeg/web` 归 root，当前
   `sudo -n` 不可用；脚本已在副本上 apply/revert 回归通过。
2. **线上 custom agent 重新保存**：`.migrated.json` 已生成，但 codeg web 模式
   `acp_list_custom_agents` 返回 `[]`、`custom_agent` 表为空；live spec/env 的
   真实存储不在 `agent_setting.env_json` 里。贸然 `acp_save_custom_agent` 可能
   创建重复 agent，因此保留为人工确认后的一步。

代码侧与可离线回测的部分已全部完成；上面两项需要 root/UI 操作或 codeg
管理接口的明确语义。
