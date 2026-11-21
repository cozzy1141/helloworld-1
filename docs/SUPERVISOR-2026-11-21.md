# colab-lab pi-agent 运行监督日志（2026-11-21）

本文件由监督方（Claude，工作目录 /home/collin/bridge）维护，记录启动 pi agent 的过程、
发现的问题、调试动作与验证结果。pi agent 自己的问题记录写入
`docs/RUNLOG-2026-11-21.md`，两份文件互不覆盖。

## 0. 任务

在 codeg 的 `colab-lab` 项目（folder id 91，路径 `/home/collin/colab-lab`）中创建 pi agent
会话，并由该 agent 继续完成：

1. 把站点从 `colab.uglycat.cc` 迁移到 `colab.stickland.top`；
2. 美化 colab-lab 管理后台 UI；
3. 创建管理员密码并确认访问鉴权；
4. 把 colab-lab 挂到 bridge 的执行端（session placement / 工作区同步）。

用户最初写成 `colab.stickland.cc`，随后明确更正为 **`colab.stickland.top`**。

## 1. 启动前勘察（2026-11-21 14:1x）

| 项 | 结果 |
|---|---|
| codeg 项目 | folder `colab-lab`（id 91）已存在且 is_open=1 |
| codeg 运行时 | codeg-server 0.47.0，endpoint `/home/collin/.local/share/codeg/cli/endpoint-366556.json` |
| pi agent | `codeg-cli agents` 中 `pi` = enabled/installed |
| colab-lab 仓库 | `git status` 干净；56 项单测（README 记录） |
| 后台进程 | `admin_app.py --port 8790 --trust-proxy --secure-cookie`（pid 368215）运行中 |
| tunnel 进程 | `cloudflared tunnel ... run`（pid 368220）运行中，tunnel `colab-lab` healthy（4 连接） |
| `colab.uglycat.cc` | HTTPS 200，HSTS 生效 |
| `colab.stickland.top` | **DNS 无记录**，解析失败（tunnel ingress 里已经有该 hostname） |
| Cloudflare zone | `stickland.top`（f812…）、`uglycat.cc`（debc…）均可由令牌访问 |
| Cloudflare tunnel | `colab-lab` = d84c7983-813a-4e76-81d1-14bb0acf2407；ingress 两条 hostname + 404 兜底 |
| stickland.top WAF | 无 custom ruleset（当前不需要放行规则；如有挑战规则再处理） |
| bridge relay | `127.0.0.1:18880`，执行端 `agent` 在线；`bridge exec -cwd /home/collin/colab-lab -- pwd` → `/work/colab-lab` |
| 执行端工作区 | `/work/colab-lab` **是旧副本**（无 `.git`，文件日期 11-21 00:09），与本地仓库不一致 |
| 放置规则 | `~/.config/bridge/placement.json` 不存在（默认会优先选远端 agent） |
| admin 会话 | `/api/session` → `{"authenticated": false, "configured": true}`（已设过口令） |

### 已做的准备

- 用户提供的新 Cloudflare API 令牌已写入凭证库 `cloudflare/api-token`（AES-GCM），并附带
  `account_id=2546f6264180281e1d77a1cbff9aecf1`。**没有**写入日志、提示词或命令行参数。
- 验证该令牌可读 `stickland.top` / `uglycat.cc` 两个 zone、可读 tunnel 配置与 DNS。
- 为了让本次 pi 会话在**控制面本机**执行（需要访问凭证库、8790 上的后台进程、cloudflared），
  启动前写入放置规则 `cwd:/home/collin/colab-lab → local`；任务 4 由 agent 在最后显式改成
  `agent` 并验证，避免本次工作直接落到执行端的旧副本上。

## 2. 发现的问题

### P1. 目标域名口径不一致（已由用户更正）

- 现象：用户首条消息写 `colab.stickland.cc`；该域在 DNS 上不存在，Cloudflare 账号里也没有
  `stickland.cc` 这个 zone。
- 处理：用户确认目标是 `colab.stickland.top`；账号里有该 zone，且 tunnel ingress 已包含
  `colab.stickland.top`，只缺 DNS 记录。

### P2. bridge 执行端工作区是旧副本，auto-push 不会更新它

- 现象：`bridge exec -cwd /home/collin/colab-lab -- ls -la` 显示执行端 `/work/colab-lab`
  没有 `.git`，文件停留在 11-21 00:09；本地仓库已有 11-21 12:54 的改动。
- 原因：shim 的 auto-push 只在远端目录**不存在或为空**时触发（`cmd/bridge/shim.go`），
  已存在但过期的目录会被跳过。
- 影响：若直接把 colab-lab 会话钉到 `agent`，agent 会改旧副本，改动也不会自动回到本地。
- 处理：任务 4 中要求 agent 显式 `bridge sync push /home/collin/colab-lab` 并校验，
  再切换放置规则；同时记录“远端改动需 `sync pull` 才能回本地”的边界。

### P3. bridge 健康探测偶发 401 `signature v2 required`

- 现象：shim 日志里出现过
  `AUTOPUSH-SKIP ... stat_err=401 Unauthorized: signature v2 required` 与
  `DIAL-FAIL ... websocket: bad handshake (http 401)`，随后同一后端又有
  `FORWARD-RESILIENT backend=agent ...` 成功。
- 判断：后端/执行端与 shim 的 v2 签名握手存在时序或能力探测差异（当前工作树正在做 v2 改造）。
- 影响：任务 4 切换放置规则后，新会话可能偶发落到 401；放置规则是硬约束，届时不会回落本地，
  会直接失败。
- 处理：要求 agent 在切换前用 `bridge exec` 连续验证多次；若仍不稳定，保留 `local` 并记录，
  不把用户会话置于必然失败的状态。

## 3. 运行记录

（启动后在此追加）


## 4. 接管（2026-11-21 14:30）

会话 253 断流后，由当前监督会话接管。已：
- 将 `/home/collin/colab-lab` 快进到 `07b861e`（与线上部署一致，109 测试通过）；
- 完成域名迁移、UI 美化、管理员口令与凭证库存储，并部署验证（双域名 200、登录/登出 401、HEAD 200）；
- 完成任务 4：仓库同步到执行端、md5 一致、placement 切到 `agent` 并验证新会落在 `/work/colab-lab`；
- 详细命令与证据写入 `docs/RUNLOG-2026-11-21.md` 第 9 节。
