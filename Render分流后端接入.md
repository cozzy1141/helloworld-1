# Render 分流后端 — 卡在「绑卡」，其余全部就绪

## 一、一句话结论

那个 `rnd_...` 是 **Render API Key**（不是服务 ID）。我用它查了你的账号：

> 工作区 `tea-dbvbi9e7bikc73857b8g`（cozzy's workspace，cozzy1146@gmail.com）
> 服务 **0 个**、项目 0 个、镜像凭据 0 个、环境变量组 0 个。

也就是说**没有现成的 render 容器可以"扩展"**，得先建一个。而我尝试建的时候，Render 直接拒绝：

```
POST /v1/services  →  402
{"message":"Payment information is required to complete this request.
            To add a card, visit https://dashboard.render.com/billing"}
```

我试了三种服务类型，全部同一个 402：

| 尝试 | 结果 |
|---|---|
| `web_service` + 公共镜像 `node:22-bookworm` | 402 要绑卡 |
| `web_service` + 公共 Git 仓库 | 402 要绑卡 |
| `static_site`（最轻的静态站点） | 402 要绑卡 |

这是 Render 对新账号的统一风控：**free 实例不扣费，但没绑卡就一个服务都不给建**。
这一步只能你来点（https://dashboard.render.com/billing），我没有任何绕过办法。

---

## 二、你需要做的一步

1. 打开 https://dashboard.render.com/billing 绑一张卡（free 实例 $0，只是身份验证）。
2. 回来执行（脚本已放在控制面）：

```bash
ssh -p 2233 collin@188.239.22.114 \
  'RENDER_API_KEY=rnd_xxx bash ~/deploy/render/create-service.sh'
```

一条命令会完成：建服务 → 注入密钥 → 等就绪 → 写进 `backends.json` → 健康校验。
成功后 `bridge status` 里会多一行 `render`。

> 想自己在控制台点也行：New → Web Service → Deploy an existing image →
> `docker.io/library/node:22-bookworm`，再把脚本里的 `dockerCommand` 和两个环境变量
> （`BRIDGE_TOKEN`、`BUNDLE_KEY`）填进去，效果一样。

---

## 三、为什么用"公共镜像 + 启动时拉包"

Render 要跑我们的东西，正常路径是「私有镜像仓库」或「Git 仓库 + Dockerfile」。
你的账号里**两者都没有**（无 registry credential，`stickland1101/newapi` 是私有库且没 GH token）。
所以我绕开了这两条路：

```
Render 容器 (node:22-bookworm，公共镜像)
  └─ 启动时：ssh 到 ECS，用受限密钥 cat 出 25MB 运行时包
       └─ 包内：bridge 二进制(6MB) + pi 运行时(154MB 压到 25MB)
            └─ 解包到 /tmp，exec bridge serve -name render
```

这么做的三个理由：

1. **零凭据**：不需要镜像仓库账号，也不需要把代码推到 Git。
2. **ECS 在同一个区域（新加坡）**，拉包快；ECS 本来就是这套系统的执行端，不算新增依赖。
3. **失败可控**：拉包失败容器就起不来，健康检查挂掉，路由自动回落到 ECS，不会把请求丢进黑洞。

代价我也说清楚：**冷启动多一次 25MB 下载**（Render 免费实例本身还有 30–60s 冷启动）。
如果哪天你给我一个 Docker Hub token（或 GHCR 的 PAT），我可以改成正常镜像部署，
把这一步省掉、也去掉对 ECS 的启动依赖——那时候才叫"干净"。

---

## 四、已经准备好的东西（都实测过）

| 位置 | 内容 | 状态 |
|---|---|---|
| ECS `/opt/bundle/bridge-bundle.tar.gz` | 运行时包 25MB（bridge 1.1.0 + pi 1.5.2） | 已生成 |
| ECS 用户 `bundle` | 受限密钥，`authorized_keys` 里写死 `command="cat ...tar.gz"`，无 pty、无转发 | 已建 |
| `deploy/render/mkbundle.sh` | 重新生成上面这个包（换了 bridge 版本就跑一次） | 已验证 |
| `deploy/render/create-service.sh` | 一条命令建服务（402 时会明确告诉你原因） | 已验证到 402 分支 |
| `deploy/render/attach.sh` / `detach.sh` | 接入 / 摘除，幂等 + 自动备份 | 本地模拟后端实测通过 |
| `deploy/render/Dockerfile` / `render.yaml` / `pack.sh` | 将来有仓库时的正规部署路径 | 就绪 |

**端到端预演**（在本地用 `create-service.sh` 里**原样**的镜像和启动命令跑，不是近似模拟）：

| 测试 | 结果 |
|---|---|
| 容器冷启动 → 从 ECS 拉包 → 解包 → serve | **38s** 后 `/v1/health` 200，`name=render, max_jobs=2` |
| exec 落在容器 | `hostname = fe9ad95213d9`（容器 ID，不是宿主机） |
| 容器内工具链 | `pi 1.5.2`、`python3 3.11.2` |
| 会话双工 + 路径映射 + 自动推送 | 回显 `duplex-ok`，`/work/e2e/a.txt=HELLO`、子目录 `SUB` |
| 退出码透传 | 23 |
| 安全 | 错密钥 401；越界 cwd 403 |
| 停容器后自动唤醒 | **38s** 恢复，后续任务落在 render |
| 高优先级不可用时分流 | 落在 render（容器 ID） |
| 回归 | 24/24 |

**测试逼出一个真 bug，已修**：`BUNDLE_KEY=$(ssh ...)` 的命令替换会吃掉私钥末尾换行，
原来的 `printf "%s"` 写出的 key 被 OpenSSH 判为 `error in libcrypto`，容器起不来。
改成 `printf "%s\n"` 后一次通过。修复已同步到控制面 `~/deploy/render/create-service.sh`。

链路上除"Render 不给建服务"之外，没有未验证环节。冷启动实测 38s（拉 25MB 包占大头），
`attach.sh` 里唤醒循环的 20×(5+3)s 上限够用。

---

## 五、这轮代码改动（已上线控制面）

Render 这类托管平台有三个硬性差异，对应改了三处，回归从 19 项加到 **24 项全绿**：

| 改动 | 不改会怎样 |
|---|---|
| `serve` 读 `$PORT` 并绑 `0.0.0.0` | Render 只注入 `$PORT`，原来写死 `:7860`，容器一启动健康检查就红 |
| 探测失败**后台**唤醒（单飞 + 90s 冷却，`Start` 同步调用） | 原来只在"没有任何远端候选"时唤醒，ECS 健康时 Render 永远叫不醒 |
| WS 每 25s ping 保活（`BRIDGE_WS_PING` 可调） | 边缘代理会掐静默 WebSocket，pi 思考时几十秒无帧就断 |

控制面 `~/.local/bin/bridge` 已是 1.1.0（旧版留 `bridge.bak.20261119-170633`），
实测 `ecs 12ms 2/4 健康`，在跑的会话零中断。

---

## 六、两个安全提醒

1. **这个 Render API Key 已明文出现在对话里**，接完就轮换：
   https://dashboard.render.com/u/settings → API Keys → 删旧建新。
2. ECS 上的 `bundle` 账号只读一个文件，但它确实是一条对外 SSH 通道。
   不想要了就 `userdel -r bundle && rm -f /opt/bundle/bundle_key*`，
   同时把 Render 那边的 `BUNDLE_KEY` 删掉——服务会起不来，但路由会自动回落，不会影响业务。

---

## 七、回退

```bash
bash ~/deploy/render/detach.sh                  # 只摘 render 一条
bash ~/deploy/render/detach.sh --restore <备份>  # 整份配置回滚
```

配置每个会话现读，改完下一个会话生效，不用重启 codeg。

---

## 八、UPCoder 分流后端（2026-11-19 落地）

UPCoder 免费栈（Spark，1 常驻栈 / 4C8G）已作为第三个分流后端接入，形态：

```
ecs(100, 4/4 饱和)  →  upc(80, 容器)  →  local(0, 兜底)
```

### 8.1 关键差异：走 /gradio/ 路径前缀

UPCoder 的平台 nginx 把容器 7860 端口映射到公网路径 `/gradio/`（带 WS 升级头），
所以后端 URL 必须写成 `https://<name>.apps-6.websson.cloud/gradio`。

这引出两个此前没遇到的问题，都已修复并进回归：

| 问题 | 根因 | 修复 |
|---|---|---|
| exec 全部 401 | 客户端用 `/gradio/v1/exec` 签名，nginx 吃掉前缀后服务端 `r.URL.Path` 是 `/v1/exec`，HMAC 失配 | `client.signPath()` 剥掉 base URL 的路径前缀再签名；WS 握手同理（但仍保留前缀连 WS，否则到不了服务端） |
| pi/node 找不到 | exec 子进程用固定最小 PATH，容器里 node/pi 在非标准路径 | `Backend.Env` 支持下发自定义环境；`buildEnv` 改为 extra 覆盖 base（去掉同名 base 键）；配置里给 upc 注入含 pi/bin 的 PATH |

### 8.2 不依赖 ECS

UPCoder 容器连不上 ECS 的 22 端口，所以没走 Render 那套"启动时从 ECS 拉包"。
改为一次性把完整运行时包（bridge 1.1.1 + pi 1.5.2，25MB）经 FileBrowser 上传，
解压到 `~/.upcbridge/`，pi 启动脚本里的硬编码路径已改成实际路径。

### 8.3 部署与接入

```bash
# 控制面执行：URL 带 /gradio 前缀，env 注入 pi/node 路径
bash ~/deploy/render/attach-upcoder.sh \
  https://<name>.apps-6.websson.cloud/gradio \
  --priority 80 --max-concurrent 2 \
  --env "PATH=/home/uppcoder/.upcbridge/pi/bin:/home/uppcoder/app/.pixi/envs/web-express/bin:/usr/local/bin:/usr/bin:/bin"
```

幂等，改配置前自动备份。回退恢复备份即可。

### 8.4 实测（ecs 饱和 4/4 的真实状态）

| 项 | 结果 |
|---|---|
| `bridge status` | upc healthy，507ms，0/2 |
| exec hostname | `dab0b88c5c40`（UPCoder 容器） |
| exec pi / python | 1.5.2 / Python 3.15.2 |
| 会话自动分流 | ecs 饱和时新会话落到 upc，回显 + 路径映射 + 自动推送全通 |
| 单测 + 回归 | client/server/auth 单测全绿，回归 24/24 |

### 8.5 持久化启动（2026-11-19 补）

问题：bridge serve 之前是 `setsid` 手动拉起的，栈重启/进程崩溃后不会恢复。

UPCoder（web-express 模板）的常驻进程由 supervisord 管理。平台 entrypoint 的
`add_user_programs()` 会在**每次栈启动时**把 `~/.config/supervisor.d/*.conf` 里的
`[program:x]` 校验后 include 进主配置（主配置 root:root，用户不可写，但 supervisor.d
属主是 uppcoder）。这就是官方的持久化入口。

落地：写入 `~/.config/supervisor.d/bridge.conf`：

```ini
[program:bridge]
command=/home/uppcoder/.upcbridge/bridge serve -listen 0.0.0.0:7860 -name upc \
  -roots /home/uppcoder/app,/tmp,/home/uppcoder -max-jobs 2 -timeout 20m -max-output 8388608
directory=/home/uppcoder/app
autostart=true
autorestart=true
startsecs=2
environment=BRIDGE_TOKEN="<共享密钥>",HOME="/home/uppcoder",PATH="<含 pi/bin 的 PATH>"
stdout_logfile=/home/uppcoder/log/bridge-stdout.log
stderr_logfile=/home/uppcoder/log/bridge-stderr.log
```

一键脚本（本地跑，通过 bridge exec 下发，不需要进容器 / gate code）：

```bash
bash ~/deploy/render/persist-upcoder.sh \
  --url https://<name>.apps-6.websson.cloud/gradio \
  --token <HMAC共享密钥>          # 不指定则从 backends.json 的 upc 条目读取
  # 先 dry-run，加 --apply 才写入
```

已验证：
- 写入前用平台同款 `RawConfigParser(strict=True)` 校验，CONF_VALID
- entrypoint 的 include 逻辑逐行确认（只收 `[program:x]`、名字不冲突、有 command）
- 写入后当前 health 200、exec 正常，服务未中断

**生效时机**：需在 portal 点一次 **Restart 栈**，之后 `[program:bridge]` 由 supervisord
托管（autorestart）。当前手动进程继续服务到重启为止；重启后不再需要手动 setsid。
> 本次未能自动触发重启：gate code 已过期、`upc_` portal key 非 admin（重启接口需控制台会话）。

### 8.6 安全提醒

UPCoder 的 API Token（`upc_...`）、bridge HMAC 共享密钥与之前 Render 的 API Key
都以明文出现在对话里，用完请轮换（轮换后需同步更新 backends.json 与 bridge.conf）。

---

## 九、SnapDeploy 分流后端（2026-11-19 落地，待接入控制面）

第四个分流后端。SnapDeploy 是 AWS 上的 Docker 托管平台，免费层 512MB/0.25vCPU、
100 小时/月、空闲 15 分钟休眠（唤醒约 30-60s）、最多 4 容器。定位为**低成本兜底**：
priority 建议 70（低于 ecs 100 / upc 80）。

### 9.1 部署形态

容器：`bridge-sd-pi`，URL `https://bridge-sd-pi.containers.snapdeploy.app`（无路径前缀）。
实测：health 200（name=sd）、exec hostname/pi 1.5.2/python 3.12.16/node v22.23.5 全通。

### 9.2 三个关键坑（都已解决并固化成脚本）

| 坑 | 根因 | 解法 |
|---|---|---|
| arm64 镜像构建 | SnapDeploy 上传的镜像必须 arm64；沙箱无 qemu 无法 RUN | `build-arm64.sh` 用**纯 COPY** Dockerfile：bridge 交叉编译 arm64 静态二进制、node 从 arm64 镜像 COPY、pi 的 node_modules 纯 JS（自带 linux-arm64 prebuild）从 amd64 镜像 COPY |
| 首启无 token 卡死 | deploy/image 忽略 environmentVariables，bridge fail-closed 崩溃→容器 STARTING→FAILED 卡死，之后 PUT /env 救不回 | 把 token 内置进镜像 entry.sh（`export BRIDGE_TOKEN=...`），首次启动即带密钥 |
| ghcr 推不上去 | fine-grained PAT 无 `write:packages` | 改走 SnapDeploy 自家 presigned S3 上传 API |

### 9.3 API 要点（PAT = `sd_pat_...`，deploy scope）

- 认证头：`X-API-Key: <token>`（不是 Bearer）；端点在 `/api/mobile/**`
- 上传：`GET /deploy/image-upload-url?filename=&size=` → `PUT <presigned url>`（Content-Type: application/x-tar）→ `POST /deploy/image {s3Key, containerName, port}`
- 其它：`GET /bootstrap`（账号/容器/额度）、`GET|PUT /containers/{id}/env`、`GET /containers/{id}/logs`
- 免费额度：**5 次部署/天**（滚动 12 小时 5 次，失败也计数）；本次因前两次试错已用掉 3 次

脚本：`deploy/render/build-arm64.sh`（构建）、`deploy-snapdeploy.sh`（部署）、
`attach-snapdeploy.sh`（接入控制面 backends.json）。

### 9.4 接入控制面（本次未能执行——控制面不可达）

`188.239.22.114` 当前 ping 100% 丢包、22 端口不通（历史 IP 47.236.143.52 / 187.111.28.131
密钥也不匹配）。**容器已就绪但尚未写入 backends.json**。控制面恢复后执行：

```bash
bash ~/deploy/render/attach-snapdeploy.sh \
  https://bridge-sd-pi.containers.snapdeploy.app \
  --priority 70 --max-concurrent 2 \
  --token 58db2bc0173d5e10916ee93c257a718e413726a9798f0e1e
```

接入后验证 `bridge status` 应出现 sd(70)，exec hostname 应返回 `ip-10-...ec2.internal`。

### 9.5 注意事项

- 免费层会休眠：作为后端时，冷启动首次请求会慢（30-60s），控制面健康检查需放宽超时/重试。
- token 内置在镜像层：轮换 token 需重新 build + deploy 镜像（消耗一次部署额度）。
- SnapDeploy 禁止 API key 做删除操作（403 INTERACTIVE_SESSION_REQUIRED），试错产生的
  `bridge-sd-test`、`bridge-sd` 两个失败容器只能在网页控制台手动删。
- `sd_pat_...` token 以明文出现在对话里，用完请轮换（需重建镜像）。
