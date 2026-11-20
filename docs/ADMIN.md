# 管理员后台

一个页面管三件事：**谁有号**（账号）、**下一个任务派给谁**（调度）、**跑过什么、成没成**（任务）。
代码在 `harness/admin_app.py`（服务端）+ `harness/admin_ui.html`（单页），**零第三方依赖**。

## 启动

```bash
python3 harness/admin_app.py --set-password        # 首次：设管理员口令（≥8 位，scrypt 哈希入库）
python3 harness/admin_app.py --import-legacy primary --import-email me@gmail.com   # 可选：把老的单账号条目转成具名账号
python3 harness/admin_app.py --port 8790           # 打开 http://127.0.0.1:8790
```

参数：`--host`（默认 `127.0.0.1`，别急着改）、`--port`、`--min-interval`（同号两次分配最小间隔，默认 30s）、
`--job-timeout`（单任务超时，默认 900s）、`--accelerator`（默认 `T4`）。

> 本机 8765 被占（gateway 的 bridge 在听），所以示例用 8790。
> 授权回调地址固定 `http://localhost:8765/`，和监听端口无关 —— 那个页面打不开是正常的，粘 URL 回来就行。

## 三个页面

### 账号

| 列 | 含义 |
|---|---|
| 凭据 | 凭证库里有没有 `colab/account/<slug>`（没有就是「缺失」，任务会失败在取 token 那一步） |
| 状态 | 可调度 / 占用中 / 暂不可用 / 停用 |
| 连续失败 | 鼠标悬停 `ⓘ` 看最后一次错误原文 |
| 操作 | **测试**（只读探 `/tun/m/assignments`，不占额度）、**清零**（清失败计数+退避）、停用、删除 |

添加账号：填 slug 和邮箱 → 发起授权 → 浏览器跳到 `localhost:8765/?code=...`（打不开，正常）→
把**整条 URL** 粘回来 → 完成。凭据进仓库 `colab/account/<slug>`，页面上永远不回显 token。

### 调度

这张表就是「为什么没号可用」的答案，一行一个账号：

```
跳过  primary    占用中：该号当前还有一个 runtime
跳过  acct2      退避中：还剩 214 秒（连续失败 2 次）
可用  acct3      可用
```

`下一个` 标记的是真正会被派任务的账号。任务进队列时若没号可用，任务状态直接记 `no_account`
并附上每条的拒绝原因，**不会去申请 runtime**（省配额，也避免撞 412）。

### 任务

选脚本（白名单：`env_report.py`、`bench_matmul.py`）+ 填参数 → 提交。任务串行执行：

```
取号 → 强制最小间隔检查 → 分配 T4 → 包脚本执行 → 回传 __PI_ARTIFACT__ → 释放 runtime → 记账
```

产物落到 `results/<job_id>-<script>.json`，页面上「查看」。日志尾巴在行内展开，token 形式的字符串已打码。

## 调度策略

```
过滤：停用 → 占用中 → 退避中 → 距上次使用 < min_interval
排序：连续失败次数少的优先，其次最久未用的优先（轮转），最后按 slug 保证顺序稳定
失败：第 n 次连续失败冷却 60 × 2^(n-1) 秒，上限 1 小时；成功即清零
```

两条设计理由：

* **失败优先降权而不是直接排除** —— 一个号失败一次可能只是撞上邻居抢占，让它排到后面而不是永远不用。
* **最小间隔是硬门槛** —— 免费号连续两次分配很容易撞 HTTP 412（一次只能一个 runtime），
  宁可让任务等 30 秒，也别让账号进惩罚状态。

## 安全模型

| 面 | 做法 |
|---|---|
| 口令 | scrypt(n=2^14,r=8,p=1) 哈希存凭证库 `admin/password`，不可逆 |
| 会话 | `HMAC-SHA256(secret, "session:<exp>")`，secret 也在凭证库；Cookie `HttpOnly; SameSite=Lax` |
| CSRF | 所有写操作要求 `X-Colab-Lab: 1`（跨站表单带不了自定义头） |
| 暴力破解 | 同 IP 失败 5 次锁 30 秒（`429`） |
| 命令注入 | 脚本名走白名单；参数正则白名单、不过 shell；`--out` 由服务端决定，外部不可覆盖 |
| 日志泄漏 | 输出尾巴/错误里匹配 `ya29.*` 打码 |
| 暴露面 | 默认只听 `127.0.0.1`；页面 `X-Frame-Options: DENY`，接口 `no-store` |

**不防**：能读你 home 的攻击者（口令哈希和会话密钥都在同一台机器的凭证库里）、键盘记录、
拿到你浏览器的人。要对外暴露就得加 TLS 反代 + 单点登录，那不是这个脚本的范围。

## 运维手册

| 现象 | 怎么看 / 怎么办 |
|---|---|
| 任务 `no_account` | 看调度页那一列；「刚用过」就等，「退避中」看是不是真故障，是就「清零」 |
| 任务 `failed` 且 rc≠0 | 展开日志尾巴；远端脚本自身报错（参数错/超时）和配额错是两回事 |
| 账号一直「占用中」 | 说明上一轮没走到 finally（进程被 kill）。确认没有运行时在用后重启服务 |
| 授权 `state 不匹配` | 授权流程超过太久或发起了两次，重新点「发起授权」 |
| `凭据缺失` | 这个 slug 只有元数据没有 token；重走一次授权，或删除重建 |
| 怀疑有孤儿 runtime | `python3 harness/probe_assign.py --list-only` → `entries` 应为 0 |

**多账号策略**：免费号一人一次一个 runtime，所以多开账号的意义是**并行度**和**故障冗余**，不是提高单机性能。
两个号就够跑「一个基准 + 一个长任务」；再加要权衡 Google 账号的风控。

## API 一览

```
GET    /                     单页界面
GET    /api/session          是否已登录 / 是否已设口令（公开）
POST   /api/login            {password} → 下发会话 Cookie
POST   /api/logout
GET    /api/overview         账号评估表 + 任务列表 + 配置（每 3 秒轮询）
POST   /api/oauth/start      → {url, state}
POST   /api/oauth/finish     {redirect_url, slug, email}
POST   /api/accounts/<slug>/test     只读探测认证/分配状态
POST   /api/accounts/<slug>/toggle   {enabled}
POST   /api/accounts/<slug>/reset    清失败计数与退避
DELETE /api/accounts/<slug>          连同仓库凭据一起删
POST   /api/jobs             {script, argv[]}
```

## 已知限制

* 队列在内存里 —— 重启服务会丢掉排队中（未开始）的任务；已开始的任务会留下 `running` 状态。
* 单 worker、串行执行。免费档没必要并行，两个任务并行反而更容易撞配额。
* 没有「取消任务」。真跑飞了就重启服务；远端 runtime 由 `finally` 释放，但进程被 `kill -9` 时会漏。
* `tail` 只留最后 2000 字符，不落全量日志。
