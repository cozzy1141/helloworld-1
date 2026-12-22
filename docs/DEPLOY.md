# 部署：从本机到公网 HTTPS

目标形态：`Cloudflare 边缘 (TLS/HSTS/WAF)` → `cloudflared tunnel` → `127.0.0.1:8790` 上的后台。
进程全在当前用户下跑，不用 root、不开入站端口、不碰机器上已有的 cloudflared 服务（那个跑的是 `load.uglycat.cc`）。

## 现状

| 域名 | 状态 |
|---|---|
| `colab.uglycat.cc` | ✅ 已上线（HTTP 200，HSTS + CSP 生效），保留可用 |
| `colab.stickland.top` | ✅ 已上线（DNS CNAME 已建，Cloudflare 边缘 200），**新域名为主** |

> 注：控制面本机使用内网 resolver `100.125.1.250`，新记录刚建时可能仍返回 NXDOMAIN
> （负缓存）。用 `dig +short @1.1.1.1 colab.stickland.top` 或
> `curl --resolve colab.stickland.top:443:<CF_IP> https://colab.stickland.top/` 验证边缘；
> 等负缓存过期后 `getent hosts` 即恢复。

两个域在同一个 Cloudflare 账号下，令牌已包含 `stickland.top` 的 Zone Resources。
`apply` 默认**合并** ingress：未在本次命令行出现的 host 会保留；只有 `--replace`
才会整体替换。迁移命令（显式列出两个 hostname，便于审计每次变更）：

```bash
python3 harness/deploy_cf.py apply --hostname colab.uglycat.cc --hostname colab.stickland.top
python3 harness/deploy_cf.py status --hostname colab.uglycat.cc --hostname colab.stickland.top
```

注意：`apply` 会先 GET 现有 ingress；**读取失败会直接中止**，不会拿空配置去 PUT。
DNS 侧只更新指向本 tunnel 的 CNAME；遇到已有的 A/AAAA/MX 或别人的 CNAME 会报冲突并
返回非 0，确认后再加 `--force-dns`。

已完成：ingress 两条 hostname 都指向 `http://127.0.0.1:8790`；`colab.stickland.top`
的 proxied CNAME 已建立；旧域名保留可用。Tunnel 是远端管理配置，下发后无需重启。

## 起停

```bash
./harness/run_lab.sh              # admin(8790) + cloudflared，日志在 ~/.local/state/colab-lab/logs/
python3 harness/deploy_cf.py status --hostname colab.uglycat.cc   # 健康检查 + 端到端探测
```

分开跑（调试时更清楚）：

```bash
python3 harness/admin_app.py --port 8790 --trust-proxy --secure-cookie   # 必须带这两个开关
python3 harness/deploy_cf.py run                                        # 前台跑 tunnel
```

`--trust-proxy` 让限速/审计按 `CF-Connecting-IP` 算真实来源，**不开的话所有访客都是 127.0.0.1，
一个人输错五次就把所有人锁死 30 秒**。`--secure-cookie` 保证 Cookie 带 `Secure`（HTTP 回环调试时别加）。

## Cloudflare 侧的三个对象

| 对象 | 值 |
|---|---|
| Tunnel | `colab-lab` / `d84c7983-813a-4e76-81d1-14bb0acf2407`（远端管理，ingress 由 API 下发） |
| ingress | `colab.uglycat.cc`、`colab.stickland.top` → `http://127.0.0.1:8790`，兜底 `404` |
| DNS | `CNAME colab.uglycat.cc` / `colab.stickland.top` → `d84c7983-….cfargotunnel.com`，proxied |

令牌存在凭证库 `cloudflare/api-token`（AES-GCM），脚本**只从仓库取**，不接受命令行参数。
**这个令牌在聊天里明文出现过，用完请到面板轮换。**

## 这次做的加固

| 项 | 之前 | 现在 |
|---|---|---|
| 传输 | 纯 HTTP | Cloudflare 终止 TLS；页面带 HSTS（1 年，含子域） |
| 会话 | 8h 固定有效期 | 4h 绝对 + **45min 空闲**；活动中自动滑动续期 |
| Cookie | `HttpOnly; SameSite=Lax` | 追加 `Secure`（HTTPS 时自动） |
| 口令 | ≥8 位 | **≥12 位**，scrypt(n=2^14) 哈希；已轮换成 24 位随机 |
| CSP | 无 | `default-src 'none'`，脚本/样式用**随机 nonce** 放行，禁内联、禁外连 |
| 其他头 | `X-Frame-Options` | 加 `Referrer-Policy: no-referrer`、`Permissions-Policy`、`COOP`、`nosniff` |
| 版本泄漏 | `Server: colab-lab-admin/1 Python/3.11` | `Server: lab`（`sys_version` 已清空） |
| 请求体 | 不设上限（可被撑爆内存） | 默认 64 KiB；仅 `/api/uploads` 放宽到 `4×代码上限 + 8 KiB`（默认约 520 KiB）→ `413` |
| 连接 | 无超时（slowloris） | 20s socket 超时，`HTTP/1.1` 长连接 |
| 审计 | 无 | `~/.config/colab-lab/audit.jsonl`：登录成败/锁定、CSRF 拒绝、账号增删改、任务提交/取消、上传增删（0600，不记口令） |
| 运行日志 | 无 | `~/.local/state/colab-lab/logs/*.jsonl`：逐请求访问、任务生命周期、provider/代理事件；页面「日志」可查，详见 [LOGGING.md](LOGGING.md) |
| 限速身份 | 永远 127.0.0.1 | 信任代理时按 `CF-Connecting-IP`，各 IP 独立计数 |
| 白名单 | 脚本 + 参数 | 不变（不过 shell，`--out` 服务端注入，输出里 `ya29.*` 打码）；上传代码仍只对管理员开放 |

没做、也不该由脚本做的：Cloudflare Access（邮箱验证码/SSO）——那是在面板加一条 Zero Trust 策略，
比在应用里手写 MFA 可靠；要对外长期开着就加它，然后把这里的口令当第二道锁。

## 上传目录、CPU 工作目录与宿主影响

| 路径 | 权限 | 说明 |
|---|---|---|
| `~/.config/colab-lab/uploads/` | `0700` 目录 / `0600` 文件 | 每个上传一个 12-hex 子目录；不进仓库、不进 `results/` |
| `~/.config/colab-lab/work/` | `0700` | 每个 CPU 任务一个临时目录，结束后删除（`--keep-workdir` 可保留） |
| `~/.config/colab-lab/audit.jsonl` | `0600` | 只追加 JSONL；排障用 `request_id` 对 |
| `~/.local/state/colab-lab/logs/` | `0700` 目录 / `0600` 文件 | 结构化日志（按大小轮转）与 `jobs/<id>.log` 任务日志 |

* **上传请求体**：Cloudflare 的单请求体硬上限是 100 MB，默认 128 KiB 代码远低于它。
  但如果 WAF 自定义规则检查 `http.request.body`，需要确认 `/api/uploads` 放行；其余路由仍是 64 KiB。
* **CPU 并发**：`--cpu-workers` 默认 1，夹在 1..8。每个任务会占一个 Python 进程；默认
  `RLIMIT_AS=1 GiB`、`RLIMIT_FSIZE=256 MiB`。多开会对宿主 CPU/IO 有真实影响，按机器规格调。
* **不是沙箱**：CPU 子进程与后台同 UID，能读宿主文件、能联网；只放可信代码。要真正隔离，
  把 `--cpu-work-root` 指到容器/systemd slice 的挂载点，或干脆 `--no-upload` 关闭上传。
* **上传保留**：默认 30 天 / 32 MiB，超出删最旧；仍被 `queued/running/cancelling` 任务引用的不删。
* **GPU 取消**：远端 kernel 没有 cancel API，`cancelling` 会持续到当前调用结束/超时；
  不要因为看到 `cancelling` 就反复重启服务。

## 运维

| 场景 | 做法 |
|---|---|
| 看谁在敲门 | `tail -f ~/.config/colab-lab/audit.jsonl` |
| 换口令 | 登录后页面 **设置 → 修改管理员口令**（需当前口令）；或 `python3 harness/admin_app.py --set-password`。明文存于凭证库 `admin/web-password`（已存在时自动同步），用 `python3 harness/cred.py get admin/web-password --field text` 取回 |
| 隧道掉线 | `grep -E "ERR|Registered tunnel connection" ~/.local/state/colab-lab/logs/cloudflared.log`；`run_lab.sh` / `keepalive.sh` 会重启它 |
| 想临时关公网 | `pkill -f "[c]loudflared tunnel --no-autoupdate --metrics"`，本机 8790 仍可用 |
| 彻底下线 | 删 DNS 记录 + `DELETE /accounts/<acc>/cfd_tunnel/<id>`；本机删 `~/.config/colab-lab` |
| 怀疑凭据泄漏 | 轮换 Cloudflare 令牌；`cred.py rotate` 换主密钥；Google 侧到 `myaccount.google.com/permissions` 撤销 |

## WAF 放行（踩过的坑）

`uglycat.cc` 上有一条既有规则：非 CN/HK/TW 的请求一律 `managed_challenge`，
按 hostname 逐个写 `not http.request.full_uri contains "https://x/"` 放行。
后台是传统 HTML 页面、路径里没有 `/api`，于是被挑战成 **403「Just a moment...」**
（`/api/*` 反而一直是 200，非常容易误判为"服务正常"）。

`skip` 动作在 Free 档不被授权（错误 20120），所以用改表达式的方式加一个 host 子句：

```bash
python3 harness/waf_exempt.py list    --host colab.uglycat.cc   # 看规则集现状
python3 harness/waf_exempt.py apply   --host colab.uglycat.cc   # 放行（先自动备份）
python3 harness/waf_exempt.py revert  --host colab.uglycat.cc   # 撤销
python3 harness/waf_exempt.py status  --host colab.uglycat.cc   # / 与 /api/session 都探
```

备份在 `~/.config/colab-lab/waf-backup/`（0600），只动这一条规则的一个子句，
别的域名行为不变。`stickland.top` 是另一个 zone，将来上线要单独跑一次。

## 在 bridge 执行端运行 colab-lab

放置规则文件 `~/.config/bridge/placement.json`（本机 dash 的“会话放置”也读写它）：

```json
{"pins":{"cwd:/home/collin/colab-lab":{"backend":"agent","updated_at":1795243354,
  "note":"colab-lab runs on bridge executor; use bridge sync pull to bring changes back"}}}
```

本次执行（2026-11-21）：

1. 连续 3 次 `bridge exec -cwd /home/collin/colab-lab -- bash -lc 'pwd'` 均返回 `/work/colab-lab`；
2. `bridge sync push /home/collin/colab-lab`：129.6 KiB；`harness/admin_ui.html`、
   `harness/admin_app.py`、`tests/test_admin_extended.py` 的本地/远端 md5 一致；
3. 放置切到 `agent` 后再次起会话，日志显示 `PLACEMENT backend=agent`，`pi --version`
   经执行端返回 1.5.2。备份：`placement.json.bak-20261121-144234`。

边界（务必知道）：

* 执行端的 `/work/colab-lab` **没有 `.git`、没有凭证库、没有 8790 后台、没有 cloudflared**。
  它适合跑“只改代码/跑测试”的任务；涉及 Cloudflare、管理员口令、线上重启的工作必须在控制面本地做。
* 在执行端改的文件不会自动回来：用 `bridge sync pull /home/collin/colab-lab` 拉回，
  再在本地 commit。拉回前先确认本地没有未提交改动，避免覆盖。
* 回滚到本地：把 `placement.json` 里该键的 `backend` 改成 `local`（或删除该键）。放置只影响
  下一次新建/接续会话，不会迁移正在运行的进程。

## 执行端放置：只读检查与回滚

**当前状态（2026-11-21 15:15 复核，只读检查、未改动）：**

```json
{"pins":{"cwd:/home/collin/colab-lab":{"backend":"local","updated_at":1795244006,
  "note":"supervisor: pi task needs vault/8790; task 4 verified separately"}}}
```

> 上面这段与本节开头那次“切到 `agent`”的记录不同：之后监督方把该键改回了 `local`
> （`placement.json` mtime 2026-11-21 14:53:26，备份 `placement.json.bak-20261121-145326`），
> 目的是让需要凭证库/8790 的工作留在控制面。放置只影响**之后新建或接续**的会话，
> 不迁移已经在跑的进程。

**检查清单（注意：`bridge exec` 在 `auto_push: true` 时会把本地目录推到执行端，
不是严格只读；只想看落点时优先用 `bridge status`/`cat`）：**

```bash
cat  ~/.config/bridge/placement.json          # pins 里 cwd:<dir>.backend 是 local 还是 agent
ls   ~/.config/bridge/placement.json.bak-*    # 改动前必须有备份
bridge status                                 # agent / local 两个后端的健康与并发
bridge exec -cwd /home/collin/colab-lab -- pwd   # 实际落点：local 打印本地路径，agent 打印 /work/colab-lab
```

`bridge exec` 的实际落点是唯一可信判据：`cat placement.json` 只说明“规则是什么”，
`pwd` 才说明“这次真的落在哪”。

**回滚 / 切换步骤（改放置属于运维动作，不是代码改动）：**

1. 备份：`cp ~/.config/bridge/placement.json ~/.config/bridge/placement.json.bak-$(date +%Y%m%d-%H%M%S)`
2. 改键：把 `pins["cwd:/home/collin/colab-lab"].backend` 改成 `local`（回控制面）或
   `agent`（放执行端）；只想恢复默认就把整个键删掉。
   **不要**在校验通过前删掉备份。
3. 校验：`bridge exec -cwd /home/collin/colab-lab -- pwd` —— `local` 必须打印
   `/home/collin/colab-lab`，`agent` 必须打印 `/work/colab-lab`；再用
   `md5sum` 对同一批关键文件做本地/远端比对。
4. 反向同步：执行端上的改动用 `bridge sync pull /home/collin/colab-lab` 拉回，
   拉之前先确认本地工作区干净；`auto_push: true` 时 `bridge exec` 会**自动把本地推上去**，
   远端手改会被静默覆盖。
5. 失败即回滚：把 `backend` 改回原值（或恢复步骤 1 的备份文件），再跑一次步骤 3。

## Kaggle 租约控制器自启/看门狗（2026-12-17，2026-12-20 容器内固化）

宿主机重启后 Colab 的 admin/relay 由 `harness/keepalive.sh` 恢复，但 Kaggle
租约控制器此前是裸进程、未进任何自启编排：进程消失后
`~/.config/bridge/kaggle-lease.json` 不再更新，所有 Kaggle 槽位丢光。

**现行机制（容器内，重建容器不丢）**：

* admin 容器 entrypoint 在启动 admin 前拉起
  `python3 -m harness kaggle-autostart --loop --interval 60`（
  `docker/entrypoint.sh`）；不再依赖宿主机手工 crontab。
* 默认 `COLAB_LAB_KAGGLE_AUTOSTART=auto`：只在 `admin` 命令且租约文件
  （`KAGGLE_LEASE_FILE`，默认 `~/.config/bridge/kaggle-lease.json`）存在时启动；
  `=1` 强制开、`=0` 关闭。`KAGGLE_AUTOSTART_INTERVAL_S` 可调周期。
* `harness/keepalive.sh` 的 cron 段保留为遗留/兼容路径。两种入口共用
  `$COLAB_LAB_STATE/kaggle-autostart.lock` 单实例锁，不会同时拉起两个控制器。
* 控制器进程缺失：写 `ALERT controller_missing ...` 并拉起
  `python3 -u -m harness kaggle-lease run --interval 60`（日志：
  `$COLAB_LAB_STATE/logs/kaggle-controller.log`，0600）。
* 控制器进程还在，但 `kaggle-lease.json` 的 mtime 超过 15 分钟未更新：
  写 `ALERT lease_stale ...`，先 SIGTERM（超时 SIGKILL）回收旧进程再拉起。
  终止失败时不拉起第二个副本，只告警交由人工处理。
* 拉起失败/立即又挂：按 60/120/300/600/900 秒退避（状态文件
  `$COLAB_LAB_STATE/kaggle-autostart.json`，0600），恢复健康（进程在且租约
  新鲜）后自动清零。
* 不修改、不关闭任何错峰参数；子进程 `close_fds` + `start_new_session`，不
  继承 keepalive 的 flock fd 9。命令、日志、状态均不含 token 内容。

部署侧同步清单（控制面/宿主机，代码合并后才算部署完成，勿把本仓库改动当成
已经上线）：

1. 用包含本改动的镜像重建/重启 admin 容器（`Dockerfile` 现在同时 COPY
   `harness/` 与 `kaggle/`，后者提供 `kaggle/bootstrap.py` 默认内核模板）。
   保留宿主机现有的 `harness/kaggle-accounts.json` / relay 策略映射文件，
   不要用仓库模板覆盖线上账号与端口配置。
2. 确认 `~/.config/bridge` 卷里仍有 `kaggle-lease.json`；非默认路径时给容器
   设置 `KAGGLE_LEASE_FILE`（账号文件非默认时设 `KAGGLE_ACCOUNTS_FILE`）。
   若宿主 crontab 里为 Kaggle 单独加过 `docker exec ... kaggle_autostart.py`，
   可以删掉；保留也不会双拉（单实例锁）。
3. 确认没有被 legacy systemd/supervisor/手工 `kaggle_lease.py run` 同时拉起
   的第二个控制器；若宿主机有旧 unit 应先停用。
4. 手动跑一次并验证无副作用：
   `python3 harness/kaggle_autostart.py --dry-run --json`；
   容器内确认 loop 在跑：`pgrep -af 'kaggle-autostart --loop'` 恰好 1 个，
   `pgrep -af 'kaggle-lease run'` 恰好 1 个，租约文件 mtime 在 2 分钟内更新。
5. 重启演练：`sudo reboot` 后 2 分钟内检查（a）`pgrep -af 'kaggle-lease run'`
   只有 1 个进程；（b）`stat -c '%y' ~/.config/bridge/kaggle-lease.json` 在
   5 分钟内且 `updated` 持续刷新；（c）容器日志出现
   `ALERT controller_missing`（或 `lease_stale`）与
   `action=launched/recycled`；（d）5 个 Kaggle 槽位不是同一秒批量启动，
   相邻 push 仍满足既有相位/30min 硬底错峰；（e）控制器日志无 token 泄漏。
6. 回滚：回退镜像/部署仓库到前一提交并保留状态/租约文件；不要删
   `kaggle-autostart.json`，不要执行 `pkill kaggle-lease` 后不拉起。

### 部署形态回归（entrypoint / compose / cron）

三种形态共用同一套路径与单实例锁，回归夹具在
`tests/test_kaggle_autostart_deploy_20261222.py`（隔离 `HOME`/state/lease，
PATH 里用只记录 argv 的 `python3` stub，不需要 `/app` 或 root）：

| 形态 | 实际入口 | 契约 |
| --- | --- | --- |
| entrypoint | `docker/entrypoint.sh` 收到显式 `admin ...` | `admin` 且需要时恰好拉起 1 个 `kaggle-autostart --loop`，lease/state/log 与控制面同一路径 |
| compose | 镜像 `ENTRYPOINT` + 默认 `CMD`（compose 不写 `command`）或不改 entrypoint 的 `command: admin ...` | 与 entrypoint 同；`Dockerfile` 的 `ENTRYPOINT`/`CMD` 组合被测试钉住。仓内没有 compose 文件，实际 compose 由控制面部署仓维护 |
| cron（遗留） | `harness/keepalive.sh` 的 Kaggle 段 | 同一 `kaggle_autostart.py`，带 `--root/--lease-file/--state-dir/--log` 且 `9>&-` 不继承 flock fd |

`COLAB_LAB_KAGGLE_AUTOSTART`：`auto`（默认，仅 `admin` 且租约文件存在）、
`1`（强制开）、`0`（关）。冷启/重启演练与真进程冒烟结果见
`reports/colab-kaggle-autostart-check-20261222.md`。

回归命令：

```bash
python3 -m pytest -q tests/test_kaggle_autostart.py \
  tests/test_kaggle_autostart_deploy_20261222.py
```

## 已知限制

* `run_lab.sh` 用 `setsid nohup` 脱离父进程组（否则父 shell 退出会把常驻进程一起带走），但机器重启仍不会自启。要长期跑就写 systemd user unit（`Restart=always`）。
* Kaggle 租约控制器的自启由 admin 容器 entrypoint 负责（见上一节）；若容器没有运行或 entrypoint 被替换，则只剩遗留的 cron/keepalive 路径。
* 逐请求访问日志、任务生命周期和审计事件都在结构化日志里（页面「日志」或
  `~/.local/state/colab-lab/logs/*.jsonl`）；流量分析仍建议看 Cloudflare 面板。
* GPU 仍是单 worker 串行任务队列；CPU 是独立的本地池（默认 1 worker），两者互不阻塞。
* CPU 执行器不是沙箱；上传/CPU 的宿主影响见上一节。
* GPU 取消只能标记 `cancelling`，不能真正中断远端 kernel；CPU 取消会 SIGTERM/SIGKILL 进程组。
