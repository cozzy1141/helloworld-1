# colab-lab

免费号 Google Colab GPU 的**可举证测试台**：先拿到环境证据，再做性能基线，最后才评判"哪个 headless 控制工具能用"。

存在的理由：网上的 Colab 工具对比大多是二手转述（语言写错、仓库 404、免费档支持靠猜）。这里的原则是 —— **没有 `results/` 里的实测 JSON，就不下结论**。

## 目录

```
harness/env_report.py     # 采集环境/GPU/驱动/内存/磁盘/网络证据 -> JSON
harness/bench_matmul.py   # T4 基线：matmul / 显存带宽 / 端到端延迟
harness/probe_assign.py   # 只读探测 /tun/m/* 分配状态，区分"认证失败 / 未授权 / 配额耗尽 / 可分配"
harness/run_remote.py     # 远端执行：分配 -> 跑脚本 -> 回传产物 -> 释放
harness/cred.py           # 凭证库：AES-256-GCM 逐条加密，替代明文 token.json
harness/vault_backup.py   # 凭证库异地备份/恢复（rclone；只传密文，密钥不上云）
harness/vault_backup_cron.sh # cron 入口：flock + umask，防止两轮备份重叠
harness/session_backup_cron.sh # 会话快照：codeg.db + claude/pi transcript（硬链接增量，保留 24 份）
harness/colab_auth.py     # 把 mcp-server-colab-exec 的取 token 路径接到凭证库
harness/scheduler.py      # 账号调度：过滤/轮转/退避（纯函数，可离线单测）
harness/remote_runner.py  # 远端原语：给定 token 分配/执行/释放，拆产物
harness/cpu_runner.py     # 本地 CPU 执行器：真子进程 + rlimit + 进程组超时/取消（非沙箱）
harness/uploads.py        # 上传代码落盘：0700/0600、TTL + 预算 GC
harness/admin_app.py      # 管理员后台（标准库 http.server）+ harness/admin_ui.html 单页
harness/executor_lease.py # Colab CPU 执行端租约：分配/保活/bootstrap/探活/停止
harness/artifacts-colab.json # 远端工件清单：URL + sha256 + 安装目标（内容寻址缓存）
harness/bridge_executor.py # GPU provider：把一个 Colab runtime 常驻挂成 bridge 执行端
docs/RUNTIME-LIFECYCLE-2026-11-22.md # 预检/容量/密钥/工作区/清理的现状与路线
docs/SESSION-PERSISTENCE-2026-11-23.md # 会话持久化：codeg/Colab pi/admin/租约四层与故障矩阵
docs/ADMIN.md             # 后台的使用、策略、安全边界与运维手册
docs/LOGGING.md           # 结构化日志：字段、脱敏、轮转、任务日志与查询
docs/BACKUP.md            # 凭证库异地备份：rclone/Drive、cron、恢复演练、密钥托管
docs/DEPLOY.md            # 公网部署：Cloudflare tunnel + DNS + 加固清单
docs/PROVIDER-STATUS-HEALTH.md # provider-status 的 health 口径：逐槽位 /v1/health、判定条件、抑制计数
harness/deploy_cf.py      # Cloudflare tunnel/ingress/DNS 幂等部署（令牌只从凭证库取）
harness/run_lab.sh        # 一键起 后台 + tunnel
tests/test_cred.py        # 凭证库行为测试（含"密钥/密文被动过必须失败"）
tests/test_vault_backup.py # 备份/恢复：只传密文、先传后验、默认不覆盖、历史版本
tests/test_uploads.py     # 上传存储：文件名/大小/权限/预算 GC
tests/test_cpu_runner.py  # CPU 执行器：超时杀进程组/rlimit/环境隔离/产物
tests/test_admin_extended.py # 上传/CPU 双后端/取消/产物/错误码
notebooks/00_env_report.ipynb
notebooks/01_bench_matmul.ipynb
docs/TESTPLAN.md          # 三工具 × 四维度的判定矩阵与 pass/fail 标准
results/TEMPLATE.md       # 结果记录格式（一次运行一份）
```

## 快速用法

### 1. 在 Colab 里（免费 T4）

```python
!git clone https://github.com/stickland1101/colab-lab.git /content/colab-lab
%run /content/colab-lab/harness/env_report.py
%run /content/colab-lab/harness/bench_matmul.py
```

或者直接开 `notebooks/00_env_report.ipynb`。

### 2. 在本地（不占 Colab，纯静态）

```bash
python3 harness/env_report.py --out results/env-local.json   # 无 GPU 也能跑，验证脚本自身
python3 harness/probe_assign.py --list-only                  # 只读：看当前有没有分配中的 runtime
```

### 3. 用官方 CLI 跑（Linux/macOS，需 `google-colab-cli`）

```bash
colab run harness/bench_matmul.py --gpu T4
```

### 4. 用 colabctl 跑（需 Python 3.12+）

```bash
uv tool install "colabctl[cli,sdk]"
colabctl auth status
colabctl run harness/bench_matmul.py --gpu T4
```

## 平台限制（写在这里避免重复踩）

| 工具链 | 本机 Python 3.11 能否用 | 备注 |
|---|---|---|
| `harness/*.py`（本仓库） | 能，stdlib + 可选 torch | 3.9+ 即可 |
| 官方 `google-colab-cli` | 能（仅 Linux/macOS） | Windows 不支持 |
| `colabctl` | **不能**，硬要求 3.12+ | 因依赖 `google-colab-cli>=0.6` |
| `mcp-server-colab-exec` | 能（3.10+） | OAuth 走 VS Code 扩展公有 client |
| `Replicant` | 需 Rust toolchain | 另需自建 GCP OAuth client |

## 判定纪律

1. `env_report.py` 必须显示 `gpu_name` 非空，否则这次运行作废（说明拿到的不是 GPU runtime）。
2. `probe_assign.py` 的输出要能落到明确的四选一结论，而不是"报错了"。
3. 每个工具的结果都写进 `results/<日期>-<工具>.md`，附 JSON 路径。
4. 免费号额度是动态的：**单次失败不等于不支持**，同一工具至少重复 3 次、跨 2 个时段。

## 凭证存储（`harness/cred.py`）

OAuth 拿到的 `refresh_token` 原来明文躺在 `~/.config/colab-exec/token.json`。这个库把它换成加密仓库：

```bash
python3 harness/cred.py init                     # 生成 32 字节密钥 + 空仓库（均 0600，目录 0700）
python3 harness/cred.py put colab/oauth --from-file ~/.config/colab-exec/token.json --meta account=me@x
python3 harness/cred.py get colab/oauth --field token --mask
python3 harness/cred.py list                     # 只列条目名/时间/元数据，不打印秘密
python3 harness/cred.py doctor [--strict]        # 权限 / KDF / 逐条解密自检 / 明文残留
python3 harness/cred.py rotate                   # 换密钥并重加密全部条目
python3 harness/cred.py rm colab/oauth
```

存储位置：`~/.config/colab-lab/{vault.json,master.key}`（可用 `COLAB_LAB_CONFIG` 改前缀）。

### 设计取舍

| 点 | 做法 | 理由 |
|---|---|---|
| 加密 | AES-256-GCM，**每条独立 nonce** | 一条被改不会连累其他条 |
| 绑定 | AAD = `name + 格式版本` | 把 A 的密文改名成 B 会解密失败，不是静默成功 |
| KDF | 默认 keyfile；`COLAB_LAB_PASS` 时用 `hashlib.scrypt` | 不自己发明密码学 |
| 写入 | 临时文件 + `os.replace` + `fsync` | 崩在中途不会留下半个仓库 |
| 权限 | 密钥/仓库 0600，目录 0700，**每次读都检查** | 权限被放宽就拒绝服务，而不是继续用 |
| 换密钥 | 全部条目先解一遍再重加密，任一条解不开就中止 | 避免把损坏状态固化 |

**它防什么**：仓库文件被误提交/被日志打包/被同步到云盘、备份泄漏、同机其他用户读取。
**它不防**：能读你 home 的 root、能读进程内存的本地攻击者、键盘记录。密钥文件与仓库同机，这是「简单」的代价；要更高的门槛就把 `master.key` 挪到别处（`--key-file`）或改用口令模式（`COLAB_LAB_PASS`，密钥不落盘）。

### 异地备份（Google Drive / rclone）

`harness/vault_backup.py` 把 `vault.json` 的**密文**备份到 rclone 远端；本地仓库仍是唯一真源。
Drive 不提供原子 CAS/锁，**不把它们当实时主库**——只做备份/恢复：

```bash
python3 harness/vault_backup.py backup --dry-run  # 先看会执行什么
python3 harness/vault_backup.py backup            # 未变化时跳过；上传后下载回验 sha256
python3 harness/vault_backup.py status            # 本地/远端/上次成功上传
python3 harness/vault_backup.py restore --to /tmp/vault.restored.json
python3 harness/vault_backup.py restore --in-place --force   # 灾难恢复，先留 .pre-restore
```

要点：只上传 `vault.json`，`master.key`/`.rotate.bak`/`.pre-restore` 一律拒绝；覆盖前先把
远端旧版本归档到 `history/<UTC>/`；`rclone.conf` 必须 0600；恢复默认不覆盖，逐条解密
校验通过才写目标。配置、cron、密钥托管与恢复演练见 [docs/BACKUP.md](docs/BACKUP.md)。

### 接进工具链

`harness/run_remote.py` 开头会 `colab_auth.install()`，把 `mcp-server-colab-exec` 的
`get_credentials()` 换成「从仓库取 → 过期就刷新 → 刷新结果写回仓库」。
实测：删掉明文 `token.json` 后整条链路仍能分配 T4 并跑完基准 —— 明文不再需要存在。

## 管理员后台

```bash
python3 harness/admin_app.py --set-password     # 首次设置口令（scrypt 哈希进凭证库）
python3 harness/admin_app.py --port 8790        # http://127.0.0.1:8790
```

三块能力：**账号**（多账号录入/自检/停用/清零）、**调度 / 执行后端**（GPU 下一个派给谁、
每个号被跳过的原因，CPU 池忙不忙）、**任务**（内置脚本或上传 `.py`，选 CPU/GPU；GPU 串行，
CPU 本地并发；支持取消、详情与产物下载）；外加 **设置** 标签，登录后可修改管理员口令，
改完其他已登录会话立即失效。

GPU 仍是单 worker 串行；CPU 走独立队列和 `N` 个 worker，不碰 Colab 账号/配额。
上传只接受 `.py`，默认 128 KiB / 30 天 / 32 MiB 预算，可用 `--no-upload` 全局关闭。
CPU 执行器**不是沙箱**（同 UID、可读宿主/联网），只做工作目录、环境白名单和 rlimit 误伤隔离。

调度策略：停用 → 占用中 → 退避中 → 最小间隔（30s）逐层过滤；失败少的优先、最久未用次之；
第 n 次连续失败退避 `60×2^(n-1)` 秒（上限 1 小时），成功清零。
没号可用时任务直接记 `no_account` 并附上每条的拒绝理由，**不会去申请 runtime 白烧配额**。

安全：口令 scrypt、会话 HMAC 签名 Cookie、写接口要求 `X-Colab-Lab` 头、接口/参数白名单、
上传路径完全由服务端生成、输出里的 token 打码、前端动态内容统一转义、默认只监听 `127.0.0.1`。
细节、取消语义、错误码与运维手册见 [docs/ADMIN.md](docs/ADMIN.md)。

## 挂到公网

```bash
./harness/run_lab.sh                                   # 后台(127.0.0.1:8790) + cloudflared
python3 harness/deploy_cf.py apply --hostname colab.example.com   # 建 tunnel / ingress / CNAME
```

线上端口只监听回环，TLS 由 Cloudflare 终止，入站零端口。加固与运维细节见
[docs/DEPLOY.md](docs/DEPLOY.md)：HSTS、CSP(nonce)、`Secure` Cookie、4h+45min 空闲会话、
默认 64 KiB 请求体上限（仅 `/api/uploads` 放宽）、socket 超时、`CF-Connecting-IP` 限速、
JSONL 审计日志与结构化运行日志（页面「日志」页可查）。上传/CPU 目录权限与宿主影响见
[docs/DEPLOY.md](docs/DEPLOY.md)，日志字段/脱敏/轮转见 [docs/LOGGING.md](docs/LOGGING.md)。

## 作为 bridge 执行端（Colab GPU，exec-only）

`harness/bridge_executor.py` 把一个 Colab runtime **常驻**挂载为 bridge 执行端：
分配 runtime → 上传 bridge 二进制/env → 后台起 `serve` → 每 60s 刷新账号 token 保活 →
掉线先重启 serve，runtime 真死再重新分配。它不碰 root relay，只在本机起第二 relay
（`127.0.0.1:18881`，仅挂 `colab`），经现有 Cloudflare tunnel 暴露注册端点。

```bash
python3 harness/bridge_executor.py --account primary --accelerator T4 --name colab
# 挂上后保持前台；Ctrl-C 会 unassign。常驻交给看门狗：
harness/bridge_executor_keepalive.sh          # cron 每分钟；flock + pidfile + setsid
```

provider 自己写 `~/.local/state/colab-lab/bridge-executor/provider.pid`（不是包装 shell 的 `$!`），
结构化日志在 `~/.local/state/colab-lab/logs/bridge-executor.jsonl`，stderr 在
`logs/bridge-executor.out`。

> **一个账号同一时间只能有一个消费者**。上面的 GPU provider（`bridge_executor.py`）
> 和下面的 CPU 执行端租约（`executor_lease.py`）都会占该账号唯一的 runtime 槽位；
> 两者同时跑会互相 `unassign`。切到 CPU lease 前先停掉 provider 及其 cron。

验收（2026-11-21，Tesla T4）：

```bash
./bridge exec -backend colab -cwd /content -- python3 -c \
  "import torch;print(torch.cuda.is_available(), torch.cuda.get_device_name(0))"
# True Tesla T4
./bridge exec -backend colab -cwd /content -- nvidia-smi -L
# GPU 0: Tesla T4 (UUID: GPU-...)
```

要点：

* **GPU 驱动库不在默认 loader 路径**（Colab T4 在 `/usr/lib64-nvidia`）。执行端给子进程的是
  固定 env，必须由 serve 侧 `-env-passthrough LD_LIBRARY_PATH` 透传；provider 已把
  `LD_LIBRARY_PATH=/usr/lib64-nvidia` 写进远端 `executor.env`。否则 `torch.cuda.is_available()`
  为 False、`nvidia-smi` 报找不到 `libnvidia-ml.so`。
* 健康判定以 relay `/v1/agents` 里 `colab` 是否在线为准：连续 3 次（约 60s）缺失才重启
  relay + serve；**runtime 代理仍能应答就绝不 `unassign`**，只有代理也失联才重分配。
  避免单次探测抖动触发 unassign → 重分配的 2 分钟抖动循环。
* 单实例 `flock`（`provider.lock`）：固定 notebook hash 会让两个 provider 落到同一
  runtime 并互相 unassign；`--once` 在已有 provider 时直接拒绝（rc=3）。
* 重启 serve 前先杀掉远端 `serve.pid` 里的旧进程，避免同名隧道互相踢；二进制按
  sha256 去重，未变化不重复上传。
* relay 在线但 `/v1/agents` 不响应时会先停掉再拉起（并采纳外部/systemd 启动的 relay），
  不会每 20s 拉一个注定 `address already in use` 的新进程。
* Colab 没有完整 agent 运行时，因此 `serve -session=false`；codeg/pi 会话不要放过去，
  GPU 任务走 `bridge exec -backend colab`。

## 提交前预检与远端工件缓存

一次性任务不再“直接 exec，等 relay 回 503”：

```bash
bridge exec -why -backend colab                  # 只打印 lease/健康/排空/拒绝原因
bridge exec -backend colab --fallback -- nvidia-smi
bridge exec -backend colab -wait 60s -- nvidia-smi   # 容量暂时不足时排队，而不是 503
bridge exec -backend colab -wait 60s -queue-priority 10 -queue-deadline 45s -- nvidia-smi
# 优先级越大越先；deadline 从提交起算，过期票据自动离队，不挡后面的人。
# colab 不可用时会打印具体原因（lease expiring / draining / 503），
# 只有“零输出 + 连接级错误”才换端，避免重复副作用。
```

trace id 会贯穿 `bridge exec`/`acp-remote`、执行端 `meta/exit` 事件与
`serve`/`sessionlog` 日志；dash 的 Sched 卡片直接显示
`colab active 42m`、排空/冷却状态（`/api/sched` 的 `colab` 段）。

每次 `exec`/`acp-remote` 还会写一条 trace 级任务记录（backend、exit code、
error_code、远端 PID、峰值 RSS、排队耗时、fallback 来源）：

```bash
bridge tasks list                       # 最近 20 条
bridge tasks show <trace> -json         # 单条详情
bridge queue list                       # -wait 的跨进程 FIFO 票据与位置
```

dash 的「任务」页与 `/api/tasks` 展示同一份历史。Colab 侧 adapter 孤儿回收
默认只观察（`reap_orphans()`），确认无误后再用 `reap_enforce=True` 开启。

codeg custom agent 的密钥可以只存凭证库，渲染成 acp-remote 的本地 env 文件
（0600，不打印值）：

```bash
python3 harness/acp_env.py render --entry bridge/acp-remote --dry-run  # 只列 key
python3 harness/acp_env.py render --entry bridge/acp-remote            # 写 ~/.config/bridge/acp-remote.env
# 从现有 custom-agent spec 一键迁移（默认 dry-run；--apply 生成 .migrated.json）
python3 harness/acp_agent_env_migrate.py
python3 harness/acp_agent_env_migrate.py --apply
# spec 里只留 -set；acp-remote 用 -env-from / ACP_REMOTE_ENV_FILE 读取
```

`acp-remote` 走同一套预检，并把敏感环境变量写成远端 `/tmp/.acp-env/*.env`
（0600，进程退出即删），argv 里不再出现 `ANTHROPIC_*`。默认还会按 `path_map`
双向改写 ACP JSON-RPC 里的已知路径字段（`cwd`/`path`/`uri`/terminal 等），
不动 prompt/content；`-path-rewrite=false` 可关闭。需要搬工作区时显式加
`-sync push|pull|both`（默认 none，排除 `.git/node_modules` 等，`-sync-max-mb`
默认 64）。

Colab 重启后的 bootstrap 是幂等的：`harness/artifacts-colab.json` 声明工件
（claude-agent-acp、pi-acpinator 等）的 URL/sha256/目标，按内容 sha256 缓存在
`/work/.cache/bridge/artifacts/sha256/`（与 `bridge artifacts` 共用），清单写在
`/work/.colab-lab/manifest.json`；`pi --version` 已匹配时跳过 `npm i -g`。
可选工件下载失败不会阻断 bridge/pi。手动校验/清理用
`bridge artifacts ensure|gc -backend colab`，`acp-remote` 默认也会在会话前
按需 ensure adapter。
现状、缺口与分阶段计划见 [docs/RUNTIME-LIFECYCLE-2026-11-22.md](docs/RUNTIME-LIFECYCLE-2026-11-22.md)。

## 自测

```bash
python3 -m unittest discover -s tests -v
# 259 项（2026-11-22 审计 + 备份 + 日志）：凭证库 15（密钥错/密文篡改/改名/换密钥/并发写/口令模式）
#        凭证备份 30（只传密文/拒绝密钥与明文/跳过未变化/先传后验/历史版本/
#                  损坏远端/错误密钥/默认不覆盖/in-place 留副本/dry-run/配置权限）
#        调度 21（退避封顶/占用/最小间隔/轮转/排序/状态持久化/坏 state 隔离）
#        后台 40（未登录/限速/CSRF/伪造 Cookie/白名单/无账号/异常存活/打码
#                + CSP/413/HSTS/空闲过期/滑动续期/按真实 IP 限速/审计/口令下限
#                + 改口令/旧会话失效/任务日志持久化与下载/日志查询过滤）
#        日志 9（脱敏/上下文/轮转/读取/路径穿越/任务日志截断与清理）
#        上传 12（文件名校验/权限/大小边界/TTL+预算 GC/sha256）
#        CPU 19（rc/异常/语法错/超时杀进程组/产物/截断/rlimit/环境隔离/abort）
#        扩展后台 25（上传 API/CPU 绝不取 token/双队列并发上限/取消/产物/错误码/UI 标记）
#        执行端租约 32（并发创建/stop-bootstrap 竞态/recover/分页发布/强制释放）
#        稳定代理 10（切换只影响新连接/坏 control/旧 generation/状态文件）
#        热轮转 27（预算/排空/后继失败/terminal active/用量窗口）
#        Cloudflare 7（ingress 合并/失败关闭/自定义 bridge host）
#        租约 HTTP 12（鉴权/CSRF/二进制下载/账户占用冲突/token 重读）
```
