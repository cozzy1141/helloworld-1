# Claude CLI 执行端卸载 + codeg MCP host-tools 隧道（Option A）

> 2026-11-21 实测。目标：把 Claude Code CLI（200–400MB/会话）放到执行端，
> 会话/工作区/工具仍由控制面 codeg 掌握；控制面只留 adapter、shim 和 MCP 隧道。
>
> 本文只描述 **本层组件**。当前 codeg agent env 的
> `CLAUDE_CODE_EXECUTABLE` 由用户会话 266（bridge 资源分配与执行器调度）
> 指向 `~/.local/bin/claude-sched`（调度器 `bridge agentwrap`）。`claude-sched`
> 的 transparent 模式复用本文的 `/opt/bridge/bin/codeg-mcp-relay` 隧道；
> 本文的 `claude-bridge` 是直连 offload 开关，二者可共存，互不覆盖。

---

## 1. 结论

已实现并端到端验证：

| 能力 | 结果 |
|---|---|
| Claude CLI 进程 | 在执行端 `agent-sandbox-01` 运行，控制面只留 adapter/shim |
| CLI 原生 bash 工具 | 在执行端执行（`hostname`、`pwd`、写文件都在执行端） |
| codeg MCP host tools | 经 stdio 隧道回控制面，`get_session_info` 实测返回 `in_progress` |
| 模型 | 网关只有 `deepseek-flash` 可用；远端环境已切到它 |
| 断线 | relay/SSH 隧道 cron 常驻；客户端自动重连并重放 initialize |
| UI | 在项目工作区创建的会话 `folder_id` 与当前会话相同，前端可见、可恢复 |

**关键限制**（详见 §8–§9）：CLI 原生 Read/Write/Bash 作用于执行端映射路径
（如 `/work/bridge`），不是控制面的 `/home/collin/bridge`；codeg MCP host tools
才在控制面。codeg 重启会使已有 CLI 的 MCP token/socket 失效，host tools 需重开会话。

---

## 2. 架构

```
codeg (控制面)
  └─ claude-agent-acp (node, ~70–130MB)
       └─ CLAUDE_CODE_EXECUTABLE
            ├─ claude-bridge (直连 offload)          ← 本文
            └─ claude-sched → bridge agentwrap       ← 用户会话 266 的调度器
                 └─ bridge shim ──HTTP/WS── bridge relay ══隧道══► 执行端 serve
                                                              └─ /opt/bridge/bin/claude
                                                                   └─ claude-real (CLI, ~190MB)

执行端 CLI 的 MCP stdio
  /opt/bridge/bin/codeg-mcp-relay (执行端)
    └─ TCP 127.0.0.1:18991  ── SSH -R ──►  控制面 127.0.0.1:18990
         └─ codeg-mcp-relay.py (控制面, collin)
              └─ /usr/local/bin/codeg-mcp --parent-pid 419316
                   └─ /tmp/codeg-delegation-419316.sock (codeg)
```

为什么不能直接把 delegation UDS 转发到执行端：`codeg-mcp` 的
`--parent-pid` 必须是 **codeg 自己的 pid**，且它对 delegation listener 有本机
父子/uid 语义。早期用 `ssh -R` 转发 UDS、把 parent-pid 改成 1，codeg 侧只看到
`[delegation] connection failed: early eof`。现在改为 **只把 MCP stdio 转回来**，
`codeg-mcp` 在控制面本地运行，参数原样，语义与本地会话完全一致。

---

## 3. 组件、端口与文件

| 位置 | 路径/端口 | 作用 |
|---|---|---|
| 控制面 | `~/.local/bin/claude-bridge`（仓库 `deploy/claude-bridge`） | 把 mcp-config 的 `command` 改为执行端 relay client；`--parent-pid` 保持 419316；默认 `bypassPermissions`（可用 `BRIDGE_CLAUDE_PERMISSION_MODE` 改） |
| 控制面 | `~/.local/bin/codeg-mcp-relay`（仓库 `deploy/codeg-mcp-relay.py`） | 127.0.0.1:18990，读一行 JSON 头（secret+args），白名单校验后本地拉起 codeg-mcp，双向搬运 stdio；token 日志脱敏 |
| 控制面 | `~/.local/state/bridge/mcp-relay.secret` (0600) | relay 共享密钥 |
| 控制面 | `deploy/offload-keepalive.sh` + cron 每分钟 | 拉起/守护 relay 与 SSH -R；进程在 `cron.service`，不受 codeg 重启影响 |
| 控制面 | SSH `-R 127.0.0.1:18991:127.0.0.1:18990 root@8.219.203.228` | 执行端 18991 → 控制面 18990 |
| 执行端 | `/opt/bridge/bin/codeg-mcp-relay`（仓库 `deploy/codeg-mcp-relay-client.py`） | 把 stdio 接到 127.0.0.1:18991；断线自动重连、重放 initialize |
| 执行端 | `/opt/bridge/bin/codeg-mcp-relay.secret` (0640 runner) | 与控制面相同的共享密钥 |
| 执行端 | `/opt/bridge/bin/claude`, `claude-real`, `claude.env` | CLI 启动器/2.1.328 实体/模型环境（0600 runner） |

SSH 隧道是控制面 → 执行端（client 在控制面），所以 `-R` 的执行端监听由执行端
sshd 建立，回连目标是控制面的 127.0.0.1:18990。执行端任何本地用户都能连 18991；
relay 用共享密钥 + 参数白名单限制，且只监听 127.0.0.1。

---

## 4. 启用与安装

### 4.1 直连 offload（本层）

codeg claude_code 的 agent env 里设置：

```
CLAUDE_CODE_EXECUTABLE=/home/collin/.local/bin/claude-bridge
```

注意：这是**共享开关**。当前它被用户会话 266 设为
`/home/collin/.local/bin/claude-sched`；不要为了本层去覆盖正在使用的调度器。
需要直连 offload 时，在 codeg UI/API 里切回 `claude-bridge`；切回后新会话生效。

`claude-bridge` 会：

- `BRIDGE_REMOTE_BIN=/opt/bridge/bin/claude`、`BRIDGE_LOCAL_BIN=<本地 SDK claude>`；
- `BRIDGE_FALLBACK=1`：执行端不可用才回落本地；
- 把 mcp-config 中 basename 为 `codeg-mcp` 的 `command` 改为
  `/opt/bridge/bin/codeg-mcp-relay`，args 原样；
- 把 `--permission-mode` 改为 `bypassPermissions`（auto 模式在 offload 会话里
  会拒绝 MCP host tools，报 “Auto mode is unavailable: its safety check does not
  run for this session”）。

### 4.2 执行端安装

```sh
scp deploy/codeg-mcp-relay-client.py root@8.219.203.228:/tmp/
ssh root@8.219.203.228 '
  install -o runner -g runner -m 0750 /tmp/codeg-mcp-relay-client.py /opt/bridge/bin/codeg-mcp-relay
  install -o runner -g runner -m 0640 /dev/stdin /opt/bridge/bin/codeg-mcp-relay.secret
' < ~/.local/state/bridge/mcp-relay.secret
```

执行端 `claude.env` 由 codeg claude-acp 环境生成（0600 runner）。本机网关
`https://gptload.stickland.top` 目前只有 `deepseek-flash` 可用，故：

```
ANTHROPIC_MODEL=deepseek-flash
ANTHROPIC_REASONING_MODEL=deepseek-flash
ANTHROPIC_DEFAULT_{FABLE,OPUS,SONNET,HAIKU}_MODEL=deepseek-flash
```

### 4.3 控制面常驻

```sh
install -m 0755 deploy/codeg-mcp-relay.py ~/.local/bin/codeg-mcp-relay
# secret: ~/.local/state/bridge/mcp-relay.secret (0600)
crontab -l | grep -v offload-keepalive.sh | { cat; \
  echo '* * * * * /bin/bash /home/collin/bridge/deploy/offload-keepalive.sh >/dev/null 2>&1'; } | crontab -
```

keepalive 用 pidfile 判断存活，子进程 `9>&-` 不继承 flock fd；实测新进程
cgroup 是 `0::/system.slice/cron.service`。

---

## 5. 实测（2026-11-21，控制面 2C/1.8G，执行端 2C/3.7G）

| 会话 | 动作 | 结果 |
|---|---|---|
| 270 | 远端 bash + 写文件；模型 | `HOST=agent-sandbox-01`、`PWD=/tmp/claude-offload-test8`、`BASH=REMOTE-BASH-OK`，约 9s；auto 模式拦截 MCP host tool |
| 271 | `get_session_info(266)` | `SESSION266=in_progress`，约 10s；bypass 后 host tool 成功 |
| 272 | CLI 原生 Write/Read | 文件落在执行端 `/work/bridge/.offload-test/filetool.txt`，控制面工作区为空 |
| 273 | 项目工作区可见验收 | `HOST=agent-sandbox-01`、`PWD=/work/bridge`、`SESSION247=in_progress`；`folder_id=74`，与当前会话同文件夹；用户从 web 打开并恢复为远端 CLI |
| keepalive | 杀 relay+tunnel，等 cron | 42s 内恢复；新 pid 在 `cron.service`；`tools/list` 正常 |
| 重连 | 保持 MCP 会话，杀 relay/tunnel，cron 拉起 | `INIT OK` / `FIRST_TOOLS OK` / `SECOND_TOOLS OK`；客户端 16:48:21 断开，16:49:06 重连 |
| 274 | 用户调度器 `claude-sched` 选择本地 | 本地运行、继承 fable 缓存；已取消。这是调度器策略，不是本层失败 |

内存（同一时刻）：

- 控制面 codeg cgroup ≈ **1.18GB**；本地 Claude CLI 两个：266 的 238MB、
  247 的 202MB；offload 的 273 在控制面只占 adapter 68MB + shim 5MB，
  CLI 193MB 在执行端。
- 执行端 used 1.23GB / available 2.5GB；远端 CLI + pi + serve 合计约 330MB。

---

## 6. 模型网关

用同一个 token 直接请求 `https://gptload.stickland.top/v1/messages`：

| model | HTTP |
|---|---|
| `deepseek-flash` | 200 |
| `claude-fable-5-2` | 503 Service Unavailable |
| `claude-sonnet-5-5` / `claude-opus-5-5` / `claude-haiku-5-5` | 503 `no_available_candidate` |

控制面与执行端结果一致，排除了执行端出网 IP 问题。本地 codeg 会话 247 能工作，
是因为它走 sonnet→`ANTHROPIC_DEFAULT_SONNET_MODEL=deepseek-flash`。远端
`claude.env` 已统一 deepseek-flash，所以 offload 会话能在 ~10s 内完成。

注意：通过 codeg API 更新 `agent_setting.env_json` 为 deepseek 后，**已在
内存中的 adapter 仍可能用旧 fable 环境**（274 就是如此）。要让本地/调度器
路径也拿到新环境，需要 codeg 重启或让 adapter 重新连接；不要为了这个直接重启
codeg，会打断用户 266/273。

---

## 7. 权限模式

- `--permission-mode=auto`：offload 会话里 MCP host tool 被 Claude Code 拒绝，提示
  “Auto mode is unavailable: its safety check does not run for this session”。
- `--permission-mode=bypassPermissions`：host tool 正常；271 验证通过。
- `claude-bridge` 默认改为 bypass；可用 `BRIDGE_CLAUDE_PERMISSION_MODE=auto` 恢复。
- 这是权限语义变化，启用前确认可接受。

---

## 8. 工作区语义（重要）

| 工具 | 执行位置 |
|---|---|
| CLI 原生 Bash / Read / Write / Edit | **执行端**，cwd 是 bridge 映射路径（`/work/bridge` 等） |
| codeg MCP host tools（feedback / session / taskboard / browser / computer） | **控制面**，经本文隧道 |
| codeg ACP fs/terminal host tools | 由控制面 adapter 提供给 ACP，未注入 CLI 原生工具 |

实测 272：原生 Write 写的是 `/work/bridge/.offload-test/filetool.txt`，控制面
`/home/collin/bridge/.offload-test` 没有文件。若要让 agent 编辑控制面本地仓库，
需要：

1. 让 agent 使用 codeg host tools（如果目标工具集包含 fs）而不是 CLI 原生工具；或
2. 在 bridge 层做执行端 → 控制面的工作区同步；或
3. 接受执行端工作区（现与 pi 的 `/work` 模式一致）。

本文不包含工作区同步。

---

## 9. 稳定性与已知边界

- relay/SSH 隧道由 cron 守护，codeg 重启不会带走；执行端客户端断线自动重连，
  失败 60 次才退出。
- **codeg 重启**：已有远端 CLI 的 `--token` / `--parent-pid` / socket path 属于旧
  codeg 实例，新 codeg-mcp 会握手失败；bridge 会话可恢复 CLI 进程，但 host tools
  要重开会话才有新配置。relay 本身不受影响。
- 已有本地会话不能热迁移（进程状态搬不走）；新会话才走 offload。
- codeg 的任务槽/并发上限仍生效：266/273 占用时，新会话会排队；274 就是排队后
  按用户调度器策略本地运行。
- 执行端每会话约 200MB（CLI）+ 少量 MCP client；3.7GB 可容纳多个，但仍是上限。
- 控制面仍有两个未迁移的本地 CLI（266/247，约 440MB）；offload 只降低**新增**
  会话的增长。要释放这部分，需要在合适时机重开这两个会话（并确保执行端有可恢复
  的会话记录），不要在当前对话中途重启。

---

## 10. 回滚

1. codeg agent env 把 `CLAUDE_CODE_EXECUTABLE` 改回用户需要值（当前
   `~/.local/bin/claude-sched`；完全不使用时清空）。
2. `crontab -e` 删除 `offload-keepalive.sh` 行。
3. `kill $(cat ~/.local/state/bridge/mcp-relay.pid ~/.local/state/bridge/mcp-tunnel.pid)`；
   删除两个 pidfile。
4. 执行端删除 `/opt/bridge/bin/codeg-mcp-relay` 与 `.secret`（可保留，体积很小）。
5. 控制面删除 `~/.local/bin/codeg-mcp-relay`、`mcp-relay.secret`、relay/tunnel 日志。
6. 执行端 `claude.env` 用 `claude.env.bak-*` 恢复（如需 fable）。
7. `claude-bridge` 可保留（直连开关）；不用时从 agent env 移除即可。

---

## 11. 与用户会话 266 的 claude-sched/agentwrap

`claude-sched` 是“带资源调度的 claude 启动器”，先问 `bridge agentwrap`
再决定本地/执行端；远端 `remote_mode=transparent` 时复用本文的
`/opt/bridge/bin/codeg-mcp-relay`，`autonomous` 时剥掉 MCP。当前 agent env
指向 `claude-sched`，所以 273 之后的新会话由调度器决定；274 选择了本地。
本文的 relay/keepalive/reconnect 组件对两种入口都适用；不要把 agent env
抢回 `claude-bridge`，除非确认调度器不再使用。
