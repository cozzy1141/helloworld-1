# 执行端接入契约（colab-lab ↔ bridge）

本文定义一个边界：**执行端侧只声明“我有什么”，控制面要的配置全部由 bridge 推导。**

- 策略文件（执行端侧写）：`~/.config/bridge/executors/<name>.json`
- 读取与落地（bridge）：`bridge executor apply` / `bridge executor relay`
- 结果落在：`backends.json`、`sched.json`、relay 进程参数

## 1. 为什么需要这个边界

接一个 Colab runtime 曾经要同时改三处：

1. `backends.json`：`url` / `token_file` / `kind` / `priority` / `max_concurrent`
2. `sched.json`：`colab` 段的一堆阈值（`reserve_slots`、`drain_before_s`…）
3. 手写一条 relay 命令行：`-listen 127.0.0.1:18881 -backend colab=127.0.0.1:19002 -token-env RELAY_TOKEN`

三处必须严格一致，而其中真正的“事实”只有执行端自己知道（隧道地址、roots、
会话上限、token 文件、租约文件），其余全是控制面的推导。于是漂移必然发生：

- relay 用 `-token-env` 读到的是**启动瞬间**的密钥，租约重建轮换 token 后
  永远验签不过 → 端口有人守着、注册永远 401（2026-11-22 实际踩过）；
- `backends.json` 指向被占用的端口，`sched colab` 显示满载但根本没有会话；
- `sched.json` 的 `reserve_slots` 和实际槽位对不上，2 槽机器上等于永不准入。

现在这些推导都收进 `bridge executor`：执行端侧只有一份策略文件。

## 2. 策略文件

```json
{
  "version": 1,
  "name": "colab",
  "kind": "colab",
  "tunnel": "wss://colab-relay.example/v1/tunnel/register",
  "token_file": "~/.config/bridge/colab.token",
  "lease_file": "~/.config/bridge/colab-lease.json",
  "roots": ["/work", "/tmp", "/content"],
  "sessions": { "max": 2, "idle": "45m" },
  "path_map": { "/home/collin": "/work" },
  "priority": 50,
  "max_concurrent": 2,
  "agents": ["pi"],
  "listen": { "backend": 19002, "relay": 18881 },
  "sched": { "reserve_slots": -1 }
}
```

| 字段 | 谁的知识 | 说明 |
|---|---|---|
| `name` | 执行端 | 也是 `backends.json` 的 name、relay 的 `-backend` 名 |
| `kind` | 执行端 | 空=常驻；`colab`=带租约 TTL 的临时运行时（启用 `sched.json` 的 colab 段） |
| `tunnel` | 执行端 | 执行端自己拨的注册地址；bridge 只用于校验与展示 |
| `token_file` | 共享 | 必须已存在且 ≥24 字符，否则 `apply` 直接失败（不接没有密钥的执行端） |
| `lease_file` | 执行端 | `kind=colab` 必填：调度器据此判断租约到期/排空 |
| `roots` / `sessions` / `path_map` | 执行端 | 执行端的能力声明；`sessions.max` 必须与执行端 `-max-sessions` 一致 |
| `priority` / `max_concurrent` / `agents` | 让渡给运维 | 准入旋钮，直接写进 `backends.json` |
| `listen.backend` / `listen.relay` | 控制面领地 | 端口由 bridge 校验冲突，不做二次分配 |
| `sched` | 让渡给运维 | 只对 `kind=colab` 生效，合并进 `sched.json` 的 `colab` 段 |

策略只写**要覆盖的键**：策略里没有的 `sched` 键不落盘，默认值仍归调度器自己的
`normalize`，避免两处各存一份默认值。

## 3. 命令

```bash
bridge executor ls                  # 已接入执行端：类型/后端/relay/会话/密钥/配置是否漂移
bridge executor show colab          # 策略推导结果 + 即将执行的 relay 命令
bridge executor apply               # 物化：backends.json + sched.json（幂等、写前备份）
bridge executor apply -dry-run      # 只报告
bridge executor check               # 比对策略与配置，有漂移退出码 1（给 cron 用）
bridge executor relay -name colab   # 用策略参数起 relay
bridge executor relay -name colab -if-idle   # 端口已在监听就安静退出（cron 用）
```

`apply` 的纪律：

- **幂等**：内容相同就一个字节都不写，可以每分钟跑；
- **只动自己那一条**：其它后端、`sched.json` 的其它段、未知字段原样保留
  （按 map 合并，不经过 typed struct 往返）；
- **冲突不猜**：端口撞车、全局 `path_map` 已被别的值占用，报错或跳过并说明，
  绝不静默覆盖；
- **写前备份 + 原子替换**：`*.bak.<时间戳>`，权限 0600；
- **不部分成功**：任何一份策略非法就整体失败（半套配置比没有配置更难查）。

## 4. relay 的密钥来源：`-token-file`，不是 `-token-env`

`bridge relay -token-file PATH` 在**每轮验签前**重读文件（按 mtime+size 缓存，
同秒内重写也能识别；文件瞬时读不到时沿用上一次的值，不会把在线执行端踢下线）。

这是把“令牌漂移”整类故障消掉的关键：relay 是常驻进程，环境变量在启动时冻结，
而 token 会随租约重建轮换。`bridge executor relay` 生成的就是 `-token-file` 形式：

```bash
bridge relay -listen 127.0.0.1:18881 -backend colab=127.0.0.1:19002 \
             -token-file /home/collin/.config/bridge/colab.token
```

因此 colab-lab 的 keepalive 里不再需要 `/proc/<pid>/environ` 比对那种补丁式守卫。

## 5. 接入一个新执行端的完整步骤

执行端侧（只需两件事）：

1. 写入共享密钥：`head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > <token_file>`；
2. 写好策略文件 `~/.config/bridge/executors/<name>.json`。

控制面侧（各一次，之后由 cron 保持在位）：

```bash
bridge executor apply -dry-run   # 先看会改什么
bridge executor apply
bridge executor check            # 应输出“配置与策略一致”
```

之后 keepalive 每分钟做的是同一件事，因此新增/调整执行端只需要改策略文件：

```bash
bridge executor apply -name colab        # 幂等
bridge executor relay -name colab -if-idle
```

## 6. 当前 colab 接入的实际取值

| 项 | 值 |
|---|---|
| 策略文件 | `~/.config/bridge/executors/colab.json`（由 `colab-lab/harness/executor-colab.json` 安装） |
| 后端 url | `http://127.0.0.1:19002` |
| relay | `127.0.0.1:18881`，`-backend colab=127.0.0.1:19002`，`-token-file` |
| 密钥 | `~/.config/bridge/colab.token`（64 字符） |
| 租约 | `~/.config/bridge/colab-lease.json` |
| 调度 | `sched.json` 的 `colab.reserve_slots = -1`（不保留槽位，见 `colab-scheduling.md` §9.1） |

## 7. 与非托管执行端的关系

`agent` 这类常驻执行端目前仍直接写在 `backends.json` 里（`priority 100`）。
它们同样可以用策略文件描述，`apply` 只 upsert 同名条目，不会与手写条目冲突；
迁移与否不影响调度语义。
