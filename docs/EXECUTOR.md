# Colab 执行端（executor lease）

把控制面的 bridge 执行端（`bridge serve -connect`）常驻在 Google Colab 的 **CPU**
runtime 里，让 Colab 成为 bridge 的一个后端（默认名字 `colab`），从而让 pi 会话和
一次性 `bridge exec` 真正在 Colab 中执行。

> 这不是 colab-lab 原来的 GPU job 模型。GPU job 的 `run_code` 在 `finally` 里必定
> `unassign_runtime`，后台进程活不过 job；执行端必须建模成独立持久化的 **lease**。

## 1. 目标架构

```
控制面 127.0.0.1
  codeg / shim ── backends.json
                    ├─ agent  → relay :19001 → 现有执行端（不动）
                    └─ colab  → relay :19002 → Colab CPU runtime（本功能）
  bridge relay 主      :18880  ← code.stickland.top（不动）
  bridge relay colab   :18881  -backend colab=127.0.0.1:19002（独立 token，
                        由 `bridge executor relay -name colab` 拉起）
        ← wss://colab.uglycat.cc（复用现有 Cloudflare tunnel path 路由）

Colab CPU runtime（colab-lab admin 持有 lease）
  /usr/local/bin/bridge serve -connect wss://colab.uglycat.cc/v1/tunnel/register
      -name colab -roots /work,/tmp,/content ...
  ├─ /v1/exec     → bridge exec -backend colab -- nproc
  └─ /v1/session  → pi 1.8.0
```

第二条 relay 的目的：**不改动主 relay / agent 后端**。Colab 侧 token 泄漏也只影响
这个专用 relay 和 `colab` 后端。

控制面侧的接入不再手工改配置：本仓库只出一份策略
（`harness/executor-colab.json`），`bridge executor apply` 把它推导成
`backends.json` / `sched.json`，`bridge executor relay` 按同一份策略起 relay。
详见 §5 与 bridge 仓库 `docs/runtime-policy.md`。

## 2. 已实测的 CPU runtime 事实

| 项 | 结果 |
|---|---|
| 分配调用 | `allocate_runtime(token, "")`；**必须传空字符串** |
| 传 `"CPU"` | 会变成 `variant=GPU` + `accelerator=CPU`，错误 |
| 规格 | 2 vCPU / 约 12.9 GB RAM / 115 GB 可用磁盘 / root / Python 3.13 |
| GPU | 无 `nvidia-smi`，确认是 CPU runtime |
| Node | 预装 `/tools/node/bin/node` v22.23.4（pi 要求 ≥22.19） |
| npm/npx | 预装 10.8.2 |
| bridge 的 PATH | 硬编码 `/usr/local/bin:/usr/bin:/bin:...`，**不含** `/tools/node/bin` |

因此 bootstrap 做三件事：

1. 把 `/tools/node/bin/{node,npm,npx}` symlink 到 `/usr/local/bin`；
2. `npm i -g --prefix /usr/local @earendil-works/pi-coding-agent@1.8.0`，并用执行端
   实际 PATH（`env -i PATH=/usr/local/bin:...`）验证 `pi --version`；
   **已装且版本一致时跳过 npm**；
3. `ensure_roots()` 创建 `-roots` 里的目录。Colab 只有 `/content`，没有 `/work`；
   控制面 `path_map` 默认把 `/home/collin` 映射到 `/work`，缺目录时
   `bridge exec -cwd /home/collin` 会直接 400（cwd not a directory）。

此外 bootstrap 会按 `harness/artifacts-colab.json` 幂等安装 ACP adapter/CLI
（claude-agent-acp、pi-acpinator）：内容寻址缓存
`/work/.cache/bridge/artifacts/sha256/<sha>`（与 `bridge artifacts` 共用），
sha256 校验后才落盘，单个可选工件失败不阻断 bridge/pi。清单/manifest/GC 的
完整说明见 [RUNTIME-LIFECYCLE-2026-11-22.md](RUNTIME-LIFECYCLE-2026-11-22.md)。

bootstrap 还会调用 `reap_orphans()`：只观察“父进程已退出（PPID=1）且存活超过
`reap_min_age_s`（默认 900s）”的已知 adapter/CLI，结果写进
`__BRIDGE_REAP__`；默认不杀，`reap_enforce=True`（或 `BRIDGE_REAP=1`）且
租约主动回收总开关 `proactive_reclaim=True`（`COLAB_LEASE_PROACTIVE_RECLAIM=1`）
同时开启时才 TERM/KILL，`BRIDGE_REAP=0` 完全关闭。`proactive_reclaim` 默认
false：不提前轮换/主动回收，健康租约跑到 TTL 自然到期或上游回收。

同时 bootstrap 给 `bridge serve` 注入运行时租约环境变量（只有元数据，没有 token）：

```
BRIDGE_RUNTIME_KIND=colab
BRIDGE_RUNTIME_ID=<lease id>
BRIDGE_LEASE_STATUS=active
BRIDGE_LEASE_EXPIRES_AT=<unix>
BRIDGE_ACCELERATOR=CPU
```

执行端在 `/v1/health` 里自报这些字段，控制面的 Colab 调度模块据此做临期排空、
保留槽位和 runtime 级 affinity。详见 bridge 仓库 `docs/colab-scheduling.md`。

**断线冻结保活（Phase 2）**：bootstrap 给 `bridge serve` 显式注入
`-session-suspend-ttl`，默认 **2h**（`COLAB_LEASE_SUSPEND_TTL` /
控制面 `--lease-suspend-ttl` 可覆盖）。client 断开 → 90s 宽限 → 仍存活的会话
`SIGSTOP` 冻结、归还会话槽位；2h 内重连 `SIGCONT` 原地续传，超时才销毁。
这样过夜停放少走冷恢复。冻结进程的 RSS 仍常驻 Colab 内存，执行端的动态容量
按 `MemAvailable` 把它计入预算；`/v1/health` 的 `suspended_mem_mb` 可直接观测
这部分常驻占用。**该参数在租约重建（执行端重启）时生效**，改 env 后需
`--ensure-lease`/重建租约或重启 `bridge serve`。

CPU runtime 仍然占用该 Colab 账号**唯一的 runtime 槽位**：lease 期间普通 GPU job
如果复用同一 runtime，`run_code` 的 `finally` 会把它拔掉。所以 `sch.rank` 必须把
lease 占用的账号视为 holding（`overview` 与 `_execute_gpu` 两个调用点都已接入）。

## 3. 租约状态机

`harness/executor_lease.py`

```
starting ──bootstrap ok──► active ──stop/TTL──► stopping ──► stopped
   │                         │
   └──失败──► failed         └──恢复失败──► lost
```

- **holding**：`starting / active / stopping`。这三个状态都占用账号 runtime 槽位。
- 创建异步执行：`allocate_runtime` 和 `create_session` 可能耗时几十秒到 180s，
  HTTP 接口不会同步阻塞。
- notebook hash 按 `bridge-lease:<account>:<name>` 稳定生成；admin 重启恢复时
  才能复用同一个 runtime，而不是每次新开一份。该命名空间与 GPU provider 的
  `bridge-executor:` 不同，避免误复用 GPU runtime；bootstrap 也会拒绝带
  `nvidia-smi` 的 runtime。
- **一个账号同一时间只能有一个消费者**：CPU lease 和 `bridge_executor.py` 的
  GPU provider 不能同时在跑，否则会争抢账号唯一的 runtime 槽位。切换前先停掉
  对方（包括它的 cron）。
- `token` / `proxy_token` **只存在内存**，不写 `state.json`、不写日志、不进异常信息。
- 停止默认只杀远端 `bridge serve` + 停 keepalive，**不 `unassign`**（强制 unassign
  更容易把账号推进 412/惩罚态）；需要时显式 `force_unassign=true`。
- admin 重启后：`active` 租约重新 allocate（大概率复用同一 runtime）→ keepalive →
  probe；endpoint 变了或进程不在则标记 `lost`。`starting` 直接 `lost`，`stopping`
  继续完成停止流程。
- TTL 到期由监控线程按 `reason=ttl` 停止。
- **周期探活**：`active` 租约每 60s 用原 kernel 跑一次 `pgrep`；失败 2 次标记
  `degraded`（bridge 停接新会话，已有会话接续不受影响），失败 4 次后做一次
  完整恢复（重新 allocate + 新 kernel + probe），仍探不到才标记 `lost` 并发布。
  这避免 admin 在 runtime 被回收后继续对外宣称 active。参数可配，见
  `docs/CONFIG.md`（`COLAB_LEASE_PROBE_*`）；一行健康摘要见
  `harness/lease_health.py`。
- **capability 失败告警**：capability-only 模式下，create 预检或 bootstrap
  因 `GitCredCapabilityMissing` 失败时（每次失败尝试计一次，不重复计数），
  admin 在公开 state 顶层写 `gitcred_capability`：
  `window_s=3600` / `failures_1h` / `last_failure_at`（int 秒）/
  `last_failure_reason` / `alert`（`failures_1h >= 1`）。即使没有任何租约
  （create 预检即失败）该块也会发布，`lease_health.summarize` 原样带出
  `gitcred_capability` 块，外部可直接判 `alert`。内部窗口事件同时持久化在
  `state.json` 的 `gitcred_capability_failures`，重启不丢；只含错误码/键名/
  路径/通用消息，绝不含凭据值。fail-closed 语义与 PAT 回退禁令不变。

## 4. Admin 接口

所有写接口要求登录 + `X-Colab-Lab: 1`。

```bash
# 列表（含 config）
curl -s -b cookie -H 'X-Colab-Lab: 1' https://colab.stickland.top/api/leases
# 同时会发布公开只读视图到 --lease-state-file（默认
# ~/.config/bridge/colab-lease.json，0600，不含 token），供 bridge 调度器读取。

# 创建（account 必须已存在；ttl_s 可选）
curl -s -b cookie -H 'X-Colab-Lab: 1' -H 'Content-Type: application/json' \
  -d '{"account":"primary"}' https://colab.stickland.top/api/leases
# 202 {"id":"...","status":"starting","accelerator":"CPU",...}

# 查询 / 停止
curl -s -b cookie -H 'X-Colab-Lab: 1' https://colab.stickland.top/api/leases/<id>
curl -s -b cookie -H 'X-Colab-Lab: 1' -X DELETE \
  'https://colab.stickland.top/api/leases/<id>?force_unassign=0'
```

错误码：`unknown_account`(404)、`lease_not_found`(404)、`lease_conflict`(409)、
`lease_bad_state`(409)、`csrf_missing`(403)、`rate_limited`(429)。

### 二进制分发

Colab 侧无法登录后台，因此提供公开只读端点：

```
GET /dl/bridge/<sha256>
```

- 只接受当前 `--bridge-bin` 的精确 sha256；不匹配一律 404，避免任意文件读取。
- 按 IP 限速（默认 60s 内 10 次），返回 `X-Bridge-Sha256`。
- 文件是 bridge 二进制本身，不含任何秘密。

启动 admin 时通过 `--bridge-bin` 指定本地二进制，`--bridge-public-url` 推导下载
地址，或直接给完整 `--bridge-url`。`--relay-token-file` 是 bridge relay 的共享密钥
（必须与 relay 的 `RELAY_TOKEN` 一致），**不是** Colab 账号的 OAuth token：

```bash
python3 harness/admin_app.py --port 8790 --trust-proxy --secure-cookie \
  --bridge-bin /usr/local/bin/bridge \
  --bridge-public-url https://colab.stickland.top \
  --relay-token-file ~/.config/bridge/colab.token \
  --lease-state-file ~/.config/bridge/colab-lease.json \
  --lease-accelerator '' --lease-ttl 39600
```

#### 升级执行端二进制（bridge-bin 暂存 → 新租约生效）

执行端的 `bridge serve` 二进制只由控制面 admin 的 `--bridge-bin`（线上
`/opt/bridge-bin/bridge`，docker volume `bridge-bin`）经 `GET /dl/bridge/<sha256>`
分发；租约 bootstrap 校验 sha 后才写 `/usr/local/bin/bridge`。所以升级 =
换暂存字节，**不需要重启 admin 容器**（`_refresh_bridge_sha` 按 mtime+size 自动
刷新 sha 与 URL）：

```bash
# 1) 暂存（字节来自 GHCR 已构建镜像，不在控制面本地编译）
harness/stage_bridge_bin.sh --from-image f0f697a          # 需要 docker
#    或无 docker 时用控制面正在运行的同一构建产物：
harness/stage_bridge_bin.sh --from-file /usr/local/bin/bridge
# 2) 校验公开下载端点（旧 sha 应变 404，新 sha 200 + X-Bridge-Sha256）
harness/stage_bridge_bin.sh --check
# 3) 回滚（脚本在覆盖前打印 backup 路径）
harness/stage_bridge_bin.sh --rollback --backup /tmp/bridge-bin.bak-<旧sha前12位>
```

生效边界：**已在运行的 serve 不会被替换**（进程持有旧 inode）；新租约/轮换重建时
bootstrap 才重新下载。验证新租约（无需登录 admin）：

```bash
curl -s http://127.0.0.1:<该租约 relay backend 端口>/v1/health | python3 -m json.tool
bridge exec -backend <租约名> -cwd /tmp -- /usr/local/bin/bridge version   # 期望 bridge f0f697a
```

backend 端口来自 `~/.local/state/bridge/relay-status.json` 的 `backend_states`。

`colab-relay.stickland.top` 自 2026-12-08 实证无 DNS（DoH NXDOMAIN），已停用；
统一复用已经存在的存活路径路由：

```bash
--lease-relay-url wss://colab.uglycat.cc/v1/tunnel/register
```

`--lease-accelerator ''` 是默认值（CPU）。不要传 `CPU`。

> 账号 OAuth token 只用于 `allocate_runtime` / `execute_code`；bootstrap 里的
> `BRIDGE_TOKEN` 使用 `--relay-token-file`。两者不能混用。

## 5. 控制面部署（bridge 侧：一份策略）

边界：**本仓库只声明 Colab 这个执行端有什么**（隧道地址、密钥文件、租约文件、
roots、会话上限），`backends.json` / `sched.json` / relay 参数全部由 bridge 推导。
契约与字段说明见 bridge 仓库 `docs/runtime-policy.md`。

### 5.1 唯一要维护的文件：`harness/executor-colab.json`

就是本仓库里的这份策略，`keepalive.sh` 每次运行会把它安装到
`~/.config/bridge/executors/colab.json`（0600），然后调用 bridge：

```
keepalive.sh
  ├─ install harness/executor-colab.json → ~/.config/bridge/executors/colab.json
  ├─ relay_policy.py：按状态侧映射覆盖 relay-backends/*.json 的 listen.backend
  ├─ bridge executor apply -name colab        # 幂等写 backends.json + sched.json
  └─ bridge executor relay -name colab -if-idle
```

> **relay 后端策略端口以映射为准**（2026-12-02，L5R2）：`harness/relay-backends/*.json`
> 只是模板，`harness/relay_policy.py` 每分钟把
> `~/.local/state/colab-lab/account-backends.json`、`~/.config/colab-lab/rotation.json`
> 以及 `account_migrations` 的目标端口覆盖进去（内容相同不重写，避免 relay 反复
> 重载）。不接这一层时，自动分配的账号与 primary 端口迁移都只改映射，relay 仍
> 绑模板里的旧端口——L5R2 现场：迁移记了 `done`，19006 从未监听。
> 对不齐时脚本退回静态安装并记一行 `relay policy reconcile failed` 到 keepalive.log。

本脚本里**不再出现 18881 / 19002**，也不再自己拼 relay 命令行——端口是控制面
领地，撞车由 `apply` 检查。

首次接入（手动，之后由 cron 保持）：

```bash
umask 077
head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > ~/.config/bridge/colab.token
test "$(wc -c < ~/.config/bridge/colab.token)" -ge 24

mkdir -p ~/.config/bridge/executors && chmod 700 ~/.config/bridge/executors
install -m 600 harness/executor-colab.json ~/.config/bridge/executors/colab.json

bridge executor show colab          # 看推导结果（后端地址 / relay / 密钥 / 调度）
bridge executor apply -dry-run      # 看会改什么
bridge executor apply               # 落地
bridge executor check               # 期望「配置与策略一致」
```

调整执行端（改优先级、会话上限、调度阈值）只改策略文件再 `apply`，不要手改
`backends.json`：手改会在下一分钟被 `apply` 覆盖，且 `check` 会报漂移。

### 5.2 relay 的密钥：`-token-file`，不是 `-token-env`

`bridge executor relay` 生成的命令是：

```bash
bridge relay -listen 127.0.0.1:18881 -backend colab=127.0.0.1:19002 \
             -token-file /home/collin/.config/bridge/colab.token
```

relay 每轮验签前重读密钥文件，所以**租约重建轮换 token 不需要重启 relay**。
这消掉了 2026-11-22 踩过的死锁：`-token-env` 把启动瞬间的旧 token 冻在进程里，
端口被占着、执行端注册永远 401，keepalive 看到进程在就不再拉起。因此历史版本
keepalive 里那段 `/proc/<pid>/environ` 比对守卫已删除。

### 5.3 `backends.json` 会被写成什么（供核对，不要手改）

```json
{ "name": "colab", "url": "http://127.0.0.1:19002",
  "token_file": "~/.config/bridge/colab.token",
  "priority": 50, "session": true, "exec": true,
  "max_concurrent": 2, "agents": ["pi"], "kind": "colab" }
```

`apply` 只 upsert 这一条，其它后端（`agent`、`local`）与 `path_map`、
`sched.json` 的其它段原样保留；全局 `path_map` 里已被别的值占用的键只报告不覆盖。

### 5.4 放置规则（只给专用目录 pin）

```json
{"pins": {"cwd:/home/collin/colab-run": {
  "backend": "colab", "updated_at": 0,
  "note": "Colab CPU executor; use bridge sync pull to bring changes back"}}}
```

不要改现有的 `cwd:/home/collin/colab-lab → local` 规则。

### 5.5 Cloudflare

```bash
python3 harness/deploy_cf.py apply \
  --hostname colab.uglycat.cc --hostname colab.stickland.top \
  --route colab-relay.stickland.top=http://127.0.0.1:18881 \
  --bridge-origin http://127.0.0.1:18881
python3 harness/deploy_cf.py status \
  --route colab-relay.stickland.top=http://127.0.0.1:18881
```

> `--bridge-origin` 必须指向 **colab 专用 relay :18881**，不是主 relay :18880；
> 否则 Colab 执行端会注册到主 relay 的 `agent` 后端上。
> 2026-12-08 起 `colab-relay.stickland.top` 无 DNS，不再作为 `--lease-relay-url`；
> 存活值为 `--lease-relay-url wss://colab.uglycat.cc/v1/tunnel/register`
> （或通用 `wss://code.stickland.top/v1/tunnel/register`）。

`apply` 默认**合并** ingress（读取现有配置，只覆盖本次给出的 host），不会把主后台
域名或主 relay 的路由删掉；需要整体替换时加 `--replace`。

## 6. 验证

```bash
# 1) 创租约（管理员后台或 curl）
# 2) 等 lease active
curl -s .../api/leases/<id>

# 3) 在控制面直接打 Colab 后端
bridge exec -backend colab -cwd /work -- nproc
# 期望输出 2

# 4) 通过 relay 执行
bridge exec -backend colab -cwd /work -- 'node --version && pi --version'
# 期望 v22.23.x / 1.8.0

# 5) pi 会话（只在 shim/backends 已配置时）
#    放置规则 cwd:/home/collin/colab-run → colab，然后在那个目录起 pi
```

停止后确认远端进程消失、keepalive 停止；默认 runtime 仍保留，下一次 lease 会复用。

## 7. 安全与限制

- Colab 的 ToS 禁止远程控制/隧道类用途；CPU 只避开 GPU 配额和 412，不改变条款风险。
- lease 期间该账号不能跑普通 GPU job（唯一 runtime 槽位）；要并行需要再加一个专用账号。
- `claude_code` 由 codeg-server 在控制面本地启动，不能直接跑到 Colab；M2 的目标是 pi。
- 公开下载端点只暴露 bridge 二进制；不要把它改成任意路径下载。
- 停止默认不 unassign 是刻意的安全选择；`force_unassign` 仅用于确认要释放 runtime 时。

## 8. 回滚

1. `DELETE /api/leases/<id>` 停止租约（或等 TTL）；
2. 移除执行端：删掉 `~/.config/bridge/executors/colab.json` 后
   `bridge executor apply` **不会**自动删除条目（apply 只增改），需手工从
   `backends.json` 移除 `colab` 一条；
3. 停掉 :18881 的 relay（`pkill -f "executor relay -name colab"`），并注释掉
   `keepalive.sh` 末尾的 relay 段，否则下一分钟会被拉回来；
4. 需要时从 Cloudflare 移除 `colab-relay.stickland.top` 的 ingress（`--replace` 或面板）。
5. 主 relay、主后台和现有 `agent` 执行端不需要任何操作。

## 9. 执行端装载器（Phase 1）

`harness/executor_loader.py` 是**框架层**：只读清单、跑 installer、记结果，
不认识任何具体 agent/mcp/skill 名字。默认配置在仓库根 `executor.yaml`，
单元清单在 `harness/executor/manifests/`，都随 bootstrap 嵌入下发；
租约侧不需要仓库 checkout。运行时也可用挂载目录里的配置/manifest overlay
免发版覆盖，见 §11。

- `default` profile 只装载 `pi` + 必需工件 `pi-acp-pkg`；`claude` / `qoder` /
  `codex` / MCP / skill 都是**可选单元**（`enabled: false` + `enabled_when: explicit`），
  Phase 5 起各自有真实 installer，但只在 profile 显式引用它们时才安装。
- 多 profile：`COLAB_LEASE_EXECUTOR_PROFILE=pi-plus` 或构造
  `LeaseConfig(executor_profile="pi-plus")`；空值走配置里的 `default_profile`。
  切换 profile 不改默认模型；默认模型来自 profile 的 `default_model`，
  输出 `__EXECUTOR_MODEL__`，控制器仍用当前运行模型。
- 幂等：npm installer 先比版本，工件走 sha256 内容寻址；每个成功单元写
  `/work/.executor/units/<name>.sha256` marker，聚合状态在
  `/work/.executor/state.json`。bootstrap stdout 每轮输出一次
  `__EXECUTOR_UNITS__={...}` 证据行（含 profile、来源 image/runtime/fallback 与
  单元名/状态/版本/摘要，不含凭据），同源 payload 写入 `evidence.json`，原始行
  旁路落盘到同目录 `evidence.line`。`evidence.json` 与 `evidence.line` 写失败
  都不阻断 bootstrap，但都上 stdout 告警：`__EXECUTOR_EVIDENCE__ {"ok": false,
  "path": ..., "file": "evidence.line", "error": ...}`（只报路径/截断原因，
  不回显原始行内容），`state.json` 同步留 `evidence_line_ok`/`evidence_line_error`。
- 失败语义：普通单元失败只 `degraded`；只有 `bootstrap_fatal: true` 的
  `pi` / `pi-acp-pkg` 失败会让 bootstrap 退出。原有 `install_pi()` 探活自愈
  入口已降格为通用 `npm_installer()` 的薄 wrapper。
- 配置/manifest 禁止放 token、密码、cookie、环境变量全量内容；loader 会在
  加载时拒绝这些字段。凭据仍只由 `BRIDGE_TOKEN` / staged git helper 传递。
- 回滚：去掉 `executor.yaml` 引用（`LeaseConfig.executor_config` 指向空/旧模板）
  即回到旧 bootstrap；loader 是加法，不改已有 lease/调度/heartbeat 协议。

离线复核：`python3 tests/manual/executor_phase1_probe.py`。

## 10. 执行端装载器（Phase 5：可选单元 + 分层缓存）

Phase 1 只有 pi 一条真链路；Phase 5 把 agent / MCP / skill 三类单元补成
“**有清单、有 installer、默认不装**”，并给所有单元装上跨租约的 npm 缓存。

### 10.1 三类单元

| 类 | 清单形态 | installer | 默认 |
|---|---|---|---|
| agent | `harness/executor/manifests/agents/*.json` | `npm` / `npm-prefix` / `artifact` | 关（`enabled_when: explicit`） |
| mcp | `manifests/mcp/<name>/server.json`（官方 Registry 形态） | `mcp` | 关 |
| skill | `manifests/skills/<name>/SKILL.md`（Agent Skills 形态） | `skill` | 关 |

- **agent**：`claude`（artifact，claude-agent-acp 包）、`qoder`（artifact，自带
  node_modules 的 tar）、`codex`（`npm-prefix`，`codex-acp@2.12.0` 装到
  `<state>/mcp/...` 之外的独立 prefix）。全部 `bootstrap_fatal: false`：装失败
  只把该单元标 failed，pi/bridge 照常起。
- **mcp**：清单就是 MCP Registry 的 `server.json`——反向域名 `name`、`version`、
  `packages[]`（npm 包 + `environmentVariables` 只写名字）/`remotes[]`。
  校验在 loader：名字必须反向域名、必须 ≥1 个 packages 或 remotes、transport
  必须已知、环境变量条目**只允许 `name`/元数据**（出现 `value`/`default` 直接
  拒绝），远端 URL 必须 https。installer 只写一份
  `<state>/mcp/<slug>.json` 注册文件（命令 + 环境变量名 + `credentials:
  staged+piauth`），**不启动进程、不写任何取值**；纯 remotes 的 server 不装包，
  状态记 `configured`。
- **skill**：`SKILL.md` **原样**落盘到 `<state>/skills/<name>/`（不解析、不改
  frontmatter），同时写 `<state>/skills/index.json` 做三级渐进披露：
  启动只读索引（name + ~100 token 描述 + 路径 + `estimated_tokens`），
  需要时再 `load_skill_body()` 读全文。实测索引 35 token vs 全文 220 token。

### 10.2 分层缓存

- **共享 npm store**：`<state>/cache/npm`（可用 `EXECUTOR_NPM_CACHE` 覆盖），
  所有租约共用；`npm_env()` 用 `env -i` 收敛 PATH/HOME 并只带
  `npm_config_cache` / `prefer_offline` 等开关，不继承任何可能带凭据的环境。
- **配置哈希键**：`unit_cache_key()` 对 profile + 每个单元的
  `(name, kind, version, source, installer, sha)` 取 sha256。改任何清单 → 换键
  （`<state>/cache/keys/<key>/`），但 store 跨键共享：换键后仍可能命中旧包。
- **命中可观测**：installer 用前缀区分来源——`cache-hit:`（复用共享 store）、
  `cached:` / `configured`（本地已装）、`installed:` / 下载（真做活）。
  loader 折算成每单元 `cache: store_hit|local_hit|miss|na`，写
  `state.json` 的 `cache` 段（`key`/`npm_cache`/`hit_rate`/计数/`runs`）并累加到
  `<state>/cache/cache-stats.json`（按 key 分桶，跨租约累计），同时输出
  `__EXECUTOR_CACHE__ {...}` 证据行。
- **warm-up**：`executor.yaml` 的 `warmup.profiles`（默认 `[default]`）+ loader
  `warmup()`；`EXECUTOR_WARMUP=1` 时 bootstrap 只预装这些 profile、不启 bridge，
  并输出 `__EXECUTOR_WARMUP__ {...}`。调度器不需要知道这件事。
- **跨租约持久化**：本阶段只落在租约自己的盘（`/work/.executor`），没有
  新建外部存储；要跨 runtime 回收真正持久，需另开任务（见 BACKTEST-phase5.md）。

### 10.3 与 Phase 1 的行为差异

- 失败不再冒泡成“装载器报错”，仍按单元降级；但 pi 的 node 版本判定修了一个
  真 bug：loader 传的是 `facts` 映射，旧 `npm_installer(unit, node_version)` 把
  映射当字符串 `.split()`，导致 pi 在 baseline 上直接 failed/硬失败
  （`AttributeError: 'dict' object has no attribute 'split'`）。现在 installer 统一
  用 `_node_version_of(facts)` 兼容映射与字符串两种入参。
- artifact 载体关闭（`EXECUTOR_ARTIFACTS_ENABLED=0`）时，`artifacts/` 段连清单
  都不下发（`_drop_artifact_manifests`），artifact installer 直接返回 `skipped`，
  避免“禁用了却还带着 sha、只是没执行”。

## 11. 运行时 executor.yaml + manifest overlay（免发版）

2026-12-14 起，执行端配置可以放在**已挂载**的专用配置子目录里编辑，下一条新租约
即生效，不需要改仓 → 合 beta → 构建镜像 → 重启控制面。

### 11.0 路径契约（与 bridge UI 支共用，务必一致）

运行时配置**必须**落在配置根下的专用子目录，不写在配置根：

```
~/.config/colab-lab/            # 配置根（凭证库/状态/审计，勿放 executor 运行时文件）
└── executor/                   # ← 运行时配置专用子目录（契约）
    ├── executor.yaml           # 默认运行时配置
    └── manifests/              # 镜像 harness/executor/manifests/ 的 overlay 根
```

- 宿主路径：`~/.config/colab-lab/executor/`；容器内跟随 `COLAB_LAB_CONFIG`
  （默认 `~/.config/colab-lab/executor/`）。
- bridge-dash 把同一宿主目录挂到 `/home/bridge/.config/colab-lab-executor`
  （env `BRIDGE_EXECUTOR_CONFIG_DIR`），**目录内布局相同**：
  `$BRIDGE_EXECUTOR_CONFIG_DIR/executor.yaml` +
  `$BRIDGE_EXECUTOR_CONFIG_DIR/manifests/`。
- 旧布局（配置根下 `~/.config/colab-lab/executor.yaml` 与
  `~/.config/colab-lab/executor-manifests/`）**不再被读取**：等同于没有运行时
  文件，直接走镜像配置（零回归）。

### 11.1 路径与优先级

| 优先级 | 位置 | 说明 |
|---|---|---|
| 1（最高） | `COLAB_LEASE_EXECUTOR_CONFIG`（`LeaseConfig.executor_config`） | 显式路径；文件不存在时记 warning 并回退下一级 |
| 2 | `$COLAB_LAB_CONFIG/executor/executor.yaml` | 默认 `~/.config/colab-lab/executor/executor.yaml`；容器内 `/home/colab/.config/colab-lab/executor/executor.yaml`（该目录已挂载） |
| 3 | `/app/executor.yaml` | 镜像内烘焙配置（`executor_lease.default_executor_config()`） |

- 三级都没特殊设置、专用子目录也没有 `executor.yaml` 时，**行为与之前完全一致**
  （读镜像配置，无新增文件、无自动写盘）。
- 只改 profile 仍可用 `COLAB_LEASE_EXECUTOR_PROFILE`；两者可叠加
  （profile 名来自环境变量，配置内容来自运行时文件）。
- 模型走 profile 的 `default_model`，本特性不改 profile 语义、不改 loader 单元
  安装逻辑、不碰 Kaggle bootstrap / 凭据 staging。

### 11.2 manifest overlay

专用子目录下的 `executor/manifests/`（即
`~/.config/colab-lab/executor/manifests/`）是镜像内
`harness/executor/manifests/` 的 **overlay**：

- 同一相对路径（如 `agents/pi.json`、`mcp/server-filesystem/server.json`、
  `skills/<name>/SKILL.md`）**overlay 优先**；
- overlay 里新增的清单路径可被运行时 `executor.yaml` 的 profile 引用，即“新增单元”
  （skill 目录按整目录覆盖：overlay 目录里有 `SKILL.md` 就用 overlay 的）；
- overlay 只被**读取**并随 bootstrap 嵌入下发，不会复制进镜像 manifest 路径，
  也不写回任何镜像/仓库文件。

### 11.3 生效时机（代码证据）

`executor_lease._executor_bundle()` 在**每次** `build_bootstrap()` 时重新读盘：
新租约认领（`_bootstrap`）与 `restart_serve` 各调用一次，没有进程级缓存
（无 lru_cache / 无模块级变量）。因此：

- 编辑运行时 `executor.yaml` / overlay → **下一条新租约即生效**，无需重启容器；
- 已在运行的租约不受影响（配置在 bootstrap 时嵌入该租约的 cell）；
- 删掉运行时文件 → 下一条新租约立即回到镜像内配置。

控制面日志每次解析都会打一行
`executor_config_resolved path=… source=env|config-dir|image manifests=… overlay=…`，
可直接用于回测取证。

### 11.4 非法运行时配置的回退

以下情况**不会**让租约池失败：记一条 `ERROR` 日志
`executor_config_invalid path=<路径> source=<来源> reason=<异常类型: 原因>`，
然后回退镜像内 `/app/executor.yaml` + 镜像内 manifest（overlay 同时关闭，避免
坏 overlay 再次触发）：

- YAML/JSON 解析失败；
- `default_profile` / `warmup.profiles` 引用不存在的 profile；
- 配置或 overlay 清单出现凭据字段（`token`/`password`/`secret`/`api_key`/
  `credential`/`authorization`/`private_key` 等）或 URL 内联密码——loader 的
  禁凭据校验对运行时路径同样生效；
- overlay 清单不是合法映射 / skill `SKILL.md` frontmatter 非法。

镜像内配置本身非法时仍按原行为抛错（镜像配置由测试保证合法，不存在回退死循环）。
该错误目前只落日志（无独立状态面）：`/api/leases` 等现有接口不新增字段。

### 11.5 首次使用：最小步骤

```bash
# 0) 建契约目录（宿主机；bridge-dash 侧挂载到 /home/bridge/.config/colab-lab-executor）
mkdir -p ~/.config/colab-lab/executor

# 1) 把镜像内配置复制到专用子目录（不自动生成，避免意外改变行为）
docker exec <colab-lab-container> cat /app/executor.yaml \
  > ~/.config/colab-lab/executor/executor.yaml

# 2) 改 default_profile（示例：从 default 换到 pi-plus）
$EDITOR ~/.config/colab-lab/executor/executor.yaml    # default_profile: default → pi-plus

# 3) 不改代码/不重启容器，直接起一条新租约；bootstrap 证据行应显示
#    __EXECUTOR_PROFILE__ pi-plus 且 __EXECUTOR_UNITS__= 含 claude/qoder/codex/mcp/skill
#    控制面日志应出现 executor_config_resolved source=config-dir
#    且 path=…/.config/colab-lab/executor/executor.yaml

# 4) 回滚：删掉运行时文件（或把 default_profile 改回 default）
rm ~/.config/colab-lab/executor/executor.yaml
```

新增/覆盖单元示例（overlay）：

```bash
mkdir -p ~/.config/colab-lab/executor/manifests/skills/my-skill
cat > ~/.config/colab-lab/executor/manifests/skills/my-skill/SKILL.md <<'YAML'
---
name: my-skill
description: overlay 新增的 skill 样例
---
正文……
YAML
# 在运行时 executor.yaml 的某个 profile 里加：
#   skills:
#     - dir: skills/my-skill
#       enabled: true
```

校验建议：
`COLAB_LAB_CONFIG=~/.config/colab-lab python3 -m harness.executor_loader --config ~/.config/colab-lab/executor/executor.yaml --overlay-root ~/.config/colab-lab/executor/manifests --profile <name>`
（离线只打印单元清单，不安装）。

### 11.6 部署后回测清单（路径逐条核对）

```bash
C=${COLAB_LAB_CONFIG:-$HOME/.config/colab-lab}
ls -l "$C/executor/executor.yaml" "$C/executor/manifests"          # 契约路径存在
ls -l "$C/executor.yaml" "$C/executor-manifests" 2>&1 | tail -2   # 旧布局不存在（若存在可删）
grep -c executor_config_resolved <控制面日志>                      # 每次 bootstrap 一行
# 期望：source=config-dir 且 path=$C/executor/executor.yaml、
#       overlay=$C/executor/manifests（未放文件时 overlay=-，source=image）
# 容器内（Colab 语境）：
docker exec <colab-lab-container> ls -l /home/colab/.config/colab-lab/executor/executor.yaml
# bridge-dash 容器内：
docker exec <bridge-dash-container> ls -l "$BRIDGE_EXECUTOR_CONFIG_DIR/executor.yaml"
```

### 11.7 回滚

- 删除 `~/.config/colab-lab/executor/executor.yaml` 与
  `~/.config/colab-lab/executor/manifests/` 即完全回到镜像内配置；
- 或设 `COLAB_LEASE_EXECUTOR_CONFIG=/app/executor.yaml` 强制走镜像配置
  （显式路径优先级最高）。

### 11.8 控制面 loader 源码同步（`evidence.line` 部署缺口）

`executor_lease._executor_bundle()` 每次 `build_bootstrap()` 都会重新读
`Path(executor_loader.__file__).read_text(encoding="utf-8")`，没有进程级缓存。
因此，若**控制面正在使用的** `executor_loader.py` 落后于 beta（例如缺少
`703a323` 的 `__EXECUTOR_UNITS__` / `evidence.line` 落盘），即使 beta 已有代码，
新租约仍会嵌入旧 loader，表现为 `/work/.executor/evidence.json` 存在但没有
`evidence.line`、也没有 `evidence_line*` 字段。

同步工具：`harness/sync_executor_loader.py`。它会先用空 profile 跑一次
`ExecutorLoader.install()` 行为探针（要求 stdout 一行 `__EXECUTOR_UNITS__=`、
同目录 `evidence.line`、`evidence.json.evidence_line*`、`state.json.evidence_line_ok=true`），
探针不通过绝不覆盖；覆盖前备份到
`/tmp/executor_loader.py.bak-<旧sha12>-<UTC>-<pid>`，原子替换并保留 mode/owner，
替换后再探针一次，失败自动还原；支持 `--rollback`。

**先在一个已合入修复的 beta checkout 里运行**（工具默认的 `--source` 就是同目录的
`executor_loader.py`，不要从旧 checkout 运行）：

```bash
# 1) 准备 beta 源码（示例；也可用已有 beta 工作区）
git -C /home/collin/colab-lab fetch origin beta
git -C /home/collin/colab-lab worktree add /tmp/colab-lab-beta origin/beta
cd /tmp/colab-lab-beta

# 2) 找到控制面 bootstrap 实际读取的 loader 文件
#    - 控制面直接跑宿主 checkout：
TARGET=/home/collin/colab-lab/harness/executor_loader.py
#    - 控制面跑容器（通过运行中容器的 root 写 /app；先确认 PID）：
#      PID=$(pgrep -f 'harness admin' | head -1)
#      TARGET=/proc/$PID/root/app/harness/executor_loader.py
#    - 不确定时在控制面进程/容器内确认：
#      python3 -c 'import harness.executor_loader as m; print(m.__file__)'

# 3) 只读检查（默认模式）
python3 harness/sync_executor_loader.py --check --target "$TARGET"

# 4) 同步（会打印 backup 路径；无需重启控制面）
python3 harness/sync_executor_loader.py --apply --target "$TARGET"

# 5) 再检查应为 UP_TO_DATE
python3 harness/sync_executor_loader.py --check --target "$TARGET"

# 回滚
python3 harness/sync_executor_loader.py --rollback --target "$TARGET" \
  --backup /tmp/executor_loader.py.bak-<...>
```

- 生效时机：`_executor_bundle()` 每次新租约认领 / `restart_serve` 重新读盘，
  替换后**下一条新租约**即嵌入新 loader，无需重启；已在运行的租约不受影响。
- 若目标已经能产出 `evidence.line` 但字节与候选不同，`--apply` 默认拒绝覆盖
  （防止降级），确认候选更新后才加 `--force`。
- 本工具只同步 loader 取源文件；控制面其他 Python 模块（`executor_lease.py` 等）
  仍按原部署流程更新。若 `executor_lease.py` 本身落后到没有调用 loader 证据落盘
  的路径，应同步升级控制面镜像/checkout，而不是只替换 loader。
- 通过 `/proc/<pid>/root/app/...` 热替换只对**当前容器可写层**生效；容器从旧镜像
  重建会恢复旧 `/app/harness/executor_loader.py`。长期仍需把修复合入发镜像分支
  并重建镜像（本仓 `.github/workflows/docker.yml` 仅 push `main` / `v*` 构建），
  重建后重跑 `--check`。
- 部署后在线复核（本仓库 lane 不在控制面执行，见报告）：触发一条新租约后检查
  `/work/.executor/evidence.line` 与 `/work/.executor/evidence.json` 的
  `evidence_line` / `evidence_line_path` / `evidence_line_ok`。
