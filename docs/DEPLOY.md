# 部署：从本机到公网 HTTPS

目标形态：`Cloudflare 边缘 (TLS/HSTS/WAF)` → `cloudflared tunnel` → `127.0.0.1:8790` 上的后台。
进程全在当前用户下跑，不用 root、不开入站端口、不碰机器上已有的 cloudflared 服务（那个跑的是 `load.uglycat.cc`）。

## 现状

| 域名 | 状态 |
|---|---|
| `colab.uglycat.cc` | ✅ 已上线（HTTP 200，HSTS + CSP 生效） |
| `colab.stickland.top` | ⏸ 服务端已配好，**卡在 DNS** |

`stickland.top` 和 `uglycat.cc` 用的是**同一对 Cloudflare 名称服务器**（`marek.ns` + `rihana.ns`），
说明两个域在同一个账号下；但这份 API 令牌的 **Zone Resources 只包含 `uglycat.cc`**，
所以 `/zones` 只返回一个域，DNS 记录写不了。补齐只需二选一：

1. **改令牌**（推荐）：Cloudflare 面板 → My Profile → API Tokens → 编辑该令牌 →
   Zone Resources → Include → Specific zone → `stickland.top`。然后
   `python3 harness/deploy_cf.py apply --hostname colab.uglycat.cc --hostname colab.stickland.top`
2. **手建记录**：面板 → `stickland.top` → DNS → 添加
   `CNAME  colab  →  d84c7983-813a-4e76-81d1-14bb0acf2407.cfargotunnel.com`（代理开启）。

两种方式做完，服务端已经就绪，无需重启（tunnel ingress 里两条 hostname 都在）。

## 起停

```bash
./harness/run_lab.sh              # admin(8790) + cloudflared，日志在 /tmp/{admin,cloudflared}.log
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
| DNS | `CNAME colab.uglycat.cc` → `d84c7983-….cfargotunnel.com`，proxied |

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
| 请求体 | 不设上限（可被撑爆内存） | 64 KiB 上限 → `413` |
| 连接 | 无超时（slowloris） | 20s socket 超时，`HTTP/1.1` 长连接 |
| 审计 | 无 | `~/.config/colab-lab/audit.jsonl`：登录成败/锁定、CSRF 拒绝、账号增删改、任务提交（0600，不记口令） |
| 限速身份 | 永远 127.0.0.1 | 信任代理时按 `CF-Connecting-IP`，各 IP 独立计数 |
| 白名单 | 脚本 + 参数 | 不变（不过 shell，`--out` 服务端注入，输出里 `ya29.*` 打码） |

没做、也不该由脚本做的：Cloudflare Access（邮箱验证码/SSO）——那是在面板加一条 Zero Trust 策略，
比在应用里手写 MFA 可靠；要对外长期开着就加它，然后把这里的口令当第二道锁。

## 运维

| 场景 | 做法 |
|---|---|
| 看谁在敲门 | `tail -f ~/.config/colab-lab/audit.jsonl` |
| 换口令 | `python3 harness/admin_app.py --set-password` |
| 隧道掉线 | `grep -E "ERR|Registered tunnel connection" /tmp/cloudflared.log`；`run_lab.sh` 会重启它 |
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

## 已知限制

* `run_lab.sh` 用 `setsid nohup` 脱离父进程组（否则父 shell 退出会把常驻进程一起带走），但机器重启仍不会自启。要长期跑就写 systemd user unit（`Restart=always`）。
* 访问日志只有审计事件，没有逐请求访问日志 —— 要看流量去 Cloudflare 面板。
* 后台仍是单 worker 串行任务队列；这和公网暴露无关，是免费档的约束。
