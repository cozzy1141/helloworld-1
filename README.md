# bridge — 通用执行端与会话级分流

把 agent 的重活从 1.8G 小服务器挪到远端，同时保证**本地体验不变**。
单二进制、无 SSH、无 rsync、无 shell 拼接。

---

## 1. 为什么重写

旧方案（bash shim + SSH stdio 代理 + rsync）能跑，但有三处硬伤，都是实测踩出来的：

| 问题 | 现象 | 根因 |
|---|---|---|
| 磁盘 IO 雪崩 | codeg 进程进 `Dsl` 态，所有 API 超时 51s+ | 每 60 秒 `rsync --delete` 整个 75M 目录，1.8G 机器的页缓存被打穿 |
| 平台不可移植 | 无法部署到 HF Space | HF 只给 7860 一个 HTTP 端口，没有 SSH、没有 rsync |
| 安全面大 | 密钥以明文出现在请求头，命令靠 shell 拼 | `ssh user@host "cd X && exec Y"` 本质是字符串拼接 |

新版把这三件事分别解决：**tar over HTTP** 取代 rsync、**WSS 双工** 取代 SSH、**argv 直传 + HMAC** 取代 shell 拼接。

---

## 2. 架构

```
                    ┌─────────────────────────────────────────┐
                    │  控制面  188.239.22.114 (1.8G)           │
                    │                                          │
  codeg-server ──► pi-acp ──► [bridge]  (shim, 6MB 常驻)        │
                    │            │                             │
                    │       backends.json  ── 健康探测/优先级    │
                    └────────────┼─────────────────────────────┘
                                 │  HTTPS + WSS
                                 │  HMAC 签名 + 证书指纹钉扎
              ┌──────────────────┼──────────────────┐
              ▼                  ▼                  ▼
      ┌──────────────┐   ┌──────────────┐   ┌──────────────┐
      │ ECS (主)     │   │ Render       │   │ local        │
      │ 2C4G 容器    │   │ 512M 分流    │   │ 本机直跑      │
      │ bridge serve │   │ bridge serve │   │              │
      └──────────────┘   └──────────────┘   └──────────────┘
```

执行端只暴露三条能力 + 一条只读画像，没有第五条：

- `POST /v1/exec` — 一次性任务，NDJSON 流式返回
- `GET  /v1/session` — WebSocket 双工 stdio（pi 会话走这里）
- `POST/GET /v1/fs/{put,get,stat}` — tar 搬运目录
- `GET  /v1/sysinfo` — 执行端主机画像（内存/Swap/CPU/负载/磁盘/网络/zram）
- `GET  /v1/procs` — 进程快照（CPU/RSS/运行时长，命令已脱敏）
- `POST /v1/kill` — 终止执行端进程（信号白名单 + 属主校验，面板"一键 kill"走这里）

---

## 3. 关键设计决策

**argv 直传，永不拼 shell。** 请求体是 `{"argv":["python3","backtest.py"]}`，服务端 `exec.Command(argv[0], argv[1:]...)`。没有 `sh -c`，注入面为零。

**WSS 而非 SSH。** HF/Cloud Run/Koyeb 这类平台只放行 HTTP。用 WebSocket 承载 stdio，同一个协议在裸机、容器、Serverless 上都能跑。

**tar 而非 rsync。** rsync 需要远端 shell，且全目录扫描在小机器上会打满 IO。tar 是单次流式，配 `--exclude` 等价逻辑（跳过 node_modules/.git/dist 等），代价是牺牲增量性。

**指纹钉扎而非 CA。** 执行端是自签证书，用 SHA256 指纹固定，既防中间人又不需要域名和 CA 链。

**健康检查带 TTL，但饱和时强制重探。** 缓存 `active` 会过期，若显示饱和就重新探测一次，避免把请求推给空闲实例。

**会话与任务分开计槽。** 长驻 pi 会话和一次性 exec 走两个独立信号量（`-max-sessions` / `-max-jobs`）。早期两者共用一个：4 个空闲会话就把 `max-jobs 4` 占满，控制面判「已饱和」，新会话全部退回本机——1.8G 机器又被压垮，分流形同失效。

**会话有活性探测。** `-session-idle 45m` 时服务端按空闲上限的 1/3 发 ping（夹在 10–30s），pong 或任意入站帧续命，超时就杀进程组并释放槽位。没有这层探测时，客户端被 `kill -9` 或 NAT 静默丢包不会发 FIN，`ReadMessage` 会永挂，槽位与子进程一起泄漏——ECS 上出现过 4/4 长期饱和就是这么来的。

---

## 4. 目录

```
cmd/bridge/          单二进制入口
  main.go            子命令分发（含 drop-in 兼容）
  serve.go           执行端
  shim.go            控制面代理（PI_ACP_PI_COMMAND 的落点）
  exec.go / sync.go / status.go
internal/
  proto/             1 字节类型 + 负载的帧协议
  auth/              HMAC-SHA256 签名、恒定时间比较、重放窗口
  server/            HTTP + WS + tar，进程组回收、输出截断
  client/            签名客户端、TLS 钉扎
  router/            优先级 + 容量 + 能力三段过滤
  archive/           tar.gz 打包解包（穿越防护）
  pathmap/           本地路径 ↔ 远端路径映射
space/               HuggingFace Space 专用镜像
deploy/              ECS / HF 部署与 codeg 挂载脚本
deploy/render/       Render 接入：attach/detach + Dockerfile + render.yaml
test/regress.sh      24 项端到端回归
```

---

## 5. 快速开始

### 构建

```bash
go build -trimpath -ldflags "-s -w -X main.Version=1.0.0" -o bridge ./cmd/bridge
bash test/regress.sh ./bridge        # 24 项回归，全绿才继续
```

### 执行端（任意 Linux / 容器）

```bash
export BRIDGE_TOKEN=$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')
./bridge serve -listen :7860 -name ecs -roots /work,/tmp \
  -max-jobs 4 -timeout 20m -max-output 8388608 \
  -tls-cert cert.pem -tls-key key.pem
```

Docker（推荐，已加固）：

```bash
docker run -d --name bridge-runner \
  --memory=3g --memory-swap=3g --cpus=1.8 --pids-limit=512 \
  --cap-drop=ALL --security-opt=no-new-privileges \
  --read-only --tmpfs /tmp:rw,exec,size=512m \
  -v /opt/bridge/data:/work -v /opt/bridge/certs:/certs:ro \
  -e BRIDGE_TOKEN -p 7860:7860 bridge-runner:1.0.0 \
  serve -listen :7860 -name ecs -roots /work,/tmp \
    -tls-cert /certs/cert.pem -tls-key /certs/key.pem
```

> 容器以 uid 10001 运行，`/work` 与证书必须对该 uid 可读可写，否则启动即失败。

### 执行端（Render 等托管平台）

托管平台只给一个 `$PORT`、TLS 在边缘终止、实例会休眠，这三点各对应一个已有开关：

```bash
# 容器里不传 -listen，serve 自己读 $PORT 并绑 0.0.0.0
./bridge serve -name render -roots /work,/tmp,/home/runner -max-jobs 2 -timeout 20m
```

接入控制面（幂等，自动备份，自带健康校验）：

```bash
bash deploy/render/create-service.sh          # 从零建 Render 服务（需 RENDER_API_KEY）
bash deploy/render/attach.sh https://<name>.onrender.com            # 已有服务
bash deploy/render/attach.sh rnd_xxx                                # 传 API Key 也行
bash deploy/render/detach.sh                                        # 摘掉
```

账号里没有镜像仓库凭据、也不想把代码推 Git 时，走「公共镜像 + 启动时拉包」：
`mkbundle.sh` 在 ECS 上打一个 25MB 运行时包（bridge + pi），`create-service.sh`
用公共镜像 `node:22-bookworm` 起服务，容器启动时经受限 SSH 密钥把包拉下来再 exec。

配置里对应的一条长这样，`wake_cmd` 同时承担「唤醒」和「等到就绪」：

```json
{ "name": "render", "url": "https://xxx.onrender.com", "token_file": "~/.config/bridge/render.token",
  "priority": 80, "session": true, "exec": true, "max_concurrent": 2,
  "wake_cmd": "for i in $(seq 1 20); do curl -fsS -m 5 https://xxx.onrender.com/v1/health >/dev/null && break; sleep 3; done" }
```

免费实例 512MB / 0.1 CPU、15 分钟无流量休眠（冷启动 30–60s），
因此 `priority` 压在 ECS 之下当分流，`max_concurrent` 只给 2。

### 更新 ECS 执行端

```bash
make build VERSION=1.4.0          # 先构建：部署脚本只搬当前仓库的产物
bash deploy/deploy-ecs.sh         # 唤醒 -> 传包 -> 远端构建镜像 -> 重启 -> 自检
tail -n 30 /home/collin/bridge-deploy/deploy.log
```

脚本第一步会把 `./bridge` 与 `deploy/remote-deploy.sh` 同步进发布包 `~/bridge-deploy`。
这一步是补出来的：以前包里留着上次的二进制，改完代码跑一遍脚本会"成功"但线上版本没变
（曾因此让 ECS 一直跑 1.2.0，新画像字段全空）。宁可多一次 `install`，也不要假的部署成功。

### 控制面配置 `~/.config/bridge/backends.json`

```json
{
  "backends": [
    { "name": "hf",  "url": "https://<user>-<space>.hf.space", "token_file": "~/.config/bridge/hf.token",
      "priority": 100, "session": true, "exec": true, "max_concurrent": 4 },
    { "name": "ecs", "url": "https://8.219.203.228:7860", "token_file": "/home/collin/.config/bridge/ecs.token",
      "tls_pin": "<证书SHA256>", "priority": 90, "session": true, "exec": true, "max_concurrent": 4,
      "wake_cmd": ". /home/collin/.config/ecs/env; PYTHONPATH=/home/collin/.local/ecs-sdk python3 /home/collin/.local/bin/ecs-ctl.py ensure-running" },
    { "name": "local", "local": true, "priority": 0, "session": true, "exec": true, "max_concurrent": 8 }
  ],
  "path_map": { "/home/collin": "/work" },
  "auto_push": true,
  "sync_pi_auth": true,
  "fallback_local": true,
  "local_bin": "/usr/local/bin/pi"
}
```

`priority` 高者优先；`wake_cmd` 让被停机的后端自动唤醒；`path_map` 解决 HF 只能写 `/work` 的限制。

### 接入 codeg

```bash
export CODEG_TOKEN=...   # codeg API token
bash deploy/mount-codeg.sh     # 挂载
bash deploy/unmount-codeg.sh   # 一键回退
```

热更新，不重启 codeg，不影响在跑的会话。

---

## 5.1 控制面面板 `bridge dash`

```bash
bridge dash -listen 127.0.0.1:8765                  # 仅回环，无需认证
bridge dash -listen 0.0.0.0:8765 -auth u:p          # 绑公网必须带认证，否则拒绝启动
bridge dash -procs 20 -history 90 -state ~/.local/state/bridge/dash-history.jsonl \
            -queue-state ~/memmon/queue_state.json  # 各参数默认值即如此
```

浏览器打开就是一屏运维视图：

| 区块 | 内容 |
| --- | --- |
| 后端卡片 | 任务/会话占用条（含并发上限、会话回收阈值）、内存/Swap/CPU/负载/磁盘/zram 进度条、网络上下行速率、内核与发行版、健康状态与延迟 |
| 趋势曲线 | 内存 % 与 1m 负载，90 点（5s 一点 ≈ 7.5 分钟），**落盘到 JSONL，重启后曲线接得上** |
| 进程表 | 每个后端 top-N（默认 12）进程：PID、CPU%、RSS、运行时长、命令行；Agent 进程带 ◆；每行一个 kill 按钮 |
| 串行闸门 | heavy-queue 的运行/排队数目、并发上限、每条命令已排队多久 |

数据全部来自执行端的 HMAC 端点（`/v1/health`、`/v1/sysinfo`、`/v1/procs`）与两个只读本地文件。
唯一的写操作是"停进程"。

设计取舍：

1. **采集在后台定时跑，页面只读内存快照**：浏览器开 10 个标签也不会把 N 个后端的健康检查打成风暴。
2. **绑非回环地址但没给 `-auth` 时直接拒绝启动**：面板暴露内存/进程信息，宁可起不来也不"默认无密"。
3. **认证用 `subtle.ConstantTimeCompare`**：避免按响应时间猜密码。
4. **路径按后缀匹配**：`/` 与 `/dash/` 都能用，反代剥不剥前缀都行，前端用相对路径取数。
5. **不引前端工具链**：页面内联在二进制里，ECS 上的构建不会因为 npm 从 20 秒变成十分钟。
6. **进程列表走独立端点而不是 `exec ps`**：exec 会占任务槽、写日志、还要解 NDJSON，5s 一次的轮询会把并发槽变成监控的代价。
7. **脱敏在产出侧做**：命令行里的 `--token=`/`Authorization:`/`ghp_…`/`sk-…` 在离开执行端之前就被替换成 `***`（`/v1/procs` 与闸门命令同样处理）。面板会把命令渲染进浏览器，靠前端遮盖等于没遮。
8. **kill 有三道闸**：`X-Bridge-Dash: 1` 自定义头（跨站表单发不出，等于 CSRF 令牌）、basic auth、服务端信号白名单（TERM/KILL/INT）+ "不许杀 pid 1 / 服务自身 / 别人的进程"。权限模型与 `exec` 一致——能签出 exec 的人本来就能跑任意命令，这里只是把常用操作变成一次点击。
9. **趋势用 JSONL 而不是数据库**：追加 O(1)、崩溃最多丢一行、出问题能直接 `tail`；超过 4MB 自动用内存环重写。项目零第三方依赖，不想为 90 个点引进 SQLite。

接管 `load.stickland.top` 的思路（面板已覆盖 HostPanel 的概览 / 趋势 / 进程 kill / 队列闸门四块）：

```nginx
# deploy/nginx/dash.conf
location /dash/ {
    proxy_pass http://127.0.0.1:8765/;   # 尾部斜杠会剥掉前缀
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    add_header Cache-Control "no-store";
}
```

两个入口并存时，HostPanel 仍是"能改配置"的那一侧（闸门开关、队列规则），
bridge dash 只读；要不要把写也搬过来，取决于是否需要让面板能改 `queue_rules.conf`。

常驻用 `deploy/systemd/bridge-dash.service`（user unit）：

```bash
mkdir -p ~/.config/systemd/user
cp deploy/systemd/bridge-dash.service ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now bridge-dash
sudo loginctl enable-linger $USER   # 让 user unit 在无登录时也能随开机启动
```

没有 linger 时（本机就是这种情况），user unit 只活到登录会话结束，所以另配一条 cron 兜底：

```
*/5 * * * * pgrep -f "[b]ridge dash -listen 127.0.0.1:8765" >/dev/null || \
  (nohup /home/collin/.local/bin/bridge dash -listen 127.0.0.1:8765 >> /home/collin/.local/state/bridge/dash.log 2>&1 &)
```

`[b]` 的写法是为了让 pgrep 不匹配到 cron 自己的 shell 命令行，否则守护永远不生效。

---

## 6. 安全模型

| 层面 | 措施 |
|---|---|
| 传输 | TLS 1.2+，自签证书 + SHA256 指纹钉扎 |
| 认证 | HMAC-SHA256 覆盖 `ts｜method｜path｜bodyhash`，token 不进请求头，300s 重放窗口 |
| 密钥存放 | `token_file`（600 权限），不写 DB、不写环境变量、不进 git |
| 进程隔离 | 非 root（uid 10001）、`cap-drop=ALL`、`no-new-privileges`、只读根文件系统 |
| 资源 | cgroup 内存/CPU/pids 限额，进程组整体回收，输出硬截断 |
| 路径 | `-roots` 白名单，非绝对路径与越界路径直接 403 |
| 文件 | tar 解包拒绝 `..`、绝对路径、软链、设备节点 |
| 失败姿态 | 无 token 拒绝启动（fail-closed）；签名不符一律 401 |

---

## 7. 实测结果

`test/regress.sh` 24/24 通过，另在真实环境验证：

| 项目 | 结果 |
|---|---|
| ECS 容器 OOM（限 1G，申请 2G） | 退出码 **137**，容器存活，后续任务正常 |
| 空闲内存占用 | **2.86 MiB** |
| 容器能力集 | `CapEff: 0`，根文件系统只读 |
| 会话握手（经 bridge 到 ECS） | **Initialize responded in 200ms** |
| 本地进程 | 只剩 `bridge`（6MB），无真 pi |
| 远端进程 | ECS 容器内 `pi` 正常运行 |
| 路径映射 + 自动推送 | `/home/collin/one-agent` → `/work/one-agent`，21.7 MiB |
| 认证同步 | `auth.json`/`models.json` 自动落到 `/tmp/.pi/agent` |
| 远端到 LLM 网关 | HTTP 200，172ms |
| 错误证书指纹 | 明确拒绝并打印双方指纹 |

---

## 8. HuggingFace 的现实约束

**免费账号跑不了 Docker Space。** 实测三种方式均被拒：

```
POST /api/repos/create  {"sdk":"docker"}                  → requires a PRO subscription
POST /api/repos/create  {"sdk":"docker","hardware":"cpu-basic"} → 同样拒绝
POST /api/repos/create  {"sdk":"static"}                  → 成功，但没有算力
```

结论：免费 HF 只能托管静态文件。Docker/Gradio Space 需要 **PRO（$9/月）**，届时可拿到 **2 vCPU / 16 GB**——内存是 ECS 的 4 倍，且不再按量计费。

代码与部署脚本已就绪，订阅后一条命令即可上线：

```bash
HF_TOKEN=hf_xxx bash deploy/deploy-hf.sh
```

脚本会：建 public Space → 写入 `BRIDGE_TOKEN` Secret（不落仓库）→ 推代码 → 轮询构建 → 健康检查。

> 注意：免费额度下 Space 必须 public，代码可见。密钥走 Secret 注入，不会出现在文件里。另外 HF 的 ToS 面向 ML 应用，长期当通用算力池使用存在被限流或停用的风险，建议保留 ECS 作为兜底（配置里已是这样）。

---

## 9. 已知限制

1. **HF 磁盘是临时的**：容器重启即清空，靠 `auto_push` 每次会话前重推。大目录会慢，故设 200MB 上限，超限退回本地。
2. **冷启动**：ECS 停机后唤醒约 90–120 秒，首次会话要等。`wake_cmd` 已自动化，但延迟无法消除。
3. **文件回写是显式触发**：不做周期同步（正是它拖死过 codeg），需要时 `bridge sync pull <dir>`。
4. **单用户假设**：同一工作目录被多个会话并发写时没有冲突消解。

---

## 10. 运维

```bash
bridge status                                  # 各后端健康/延迟/负载（JOBS 与 SESS 分开）
bridge status -v                               # 追加各后端主机画像（内存/Swap/负载/磁盘）
bridge dash -listen 127.0.0.1:8765             # 控制面面板（容量/趋势/进程/闸门）
bridge exec -cwd /home/collin -- nvidia-smi    # 远端执行
bridge sync push /home/collin/one-agent        # 推目录
bridge sync pull /home/collin/one-agent        # 拉回
BRIDGE_LOG=~/.local/state/bridge/shim.log      # shim 日志
docker logs bridge-runner                      # 执行端日志
```

`status -v` 里远端那几列是从 `/v1/sysinfo` 现拉的：分流后真正吃内存的是远端容器，
本机装什么监控面板都看不见它——OOM（退出码 137）只有事后从日志里才知道。
把远端 mem/swap 拉回控制面，选路前就能判断这台机器还能不能接活。

排障顺序：`bridge dash` 面板 → `bridge status -v` → shim 日志看 `CANDIDATES/FORWARD/DIAL-FAIL` → 执行端 `docker logs` → codeg 日志看 `Initialize responded`。

面板上按 kill 的真实链路：`dash` → `POST /v1/kill`（HMAC 签名）→ 执行端校验属主与信号 → `syscall.Kill`。
本地后端由 dash 自己发信号（同一台机器，不需要绕 HTTP）。
