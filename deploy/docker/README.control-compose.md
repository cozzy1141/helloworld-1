# 控制面胶水层：Docker Compose 设计

一句话：**codeg 留在宿主 systemd，9 个胶水 service 进一个 Compose 栈，一行命令部署。**

## 现在是什么

控制面原来靠 5 条 cron（每分钟）+ 5 个 keepalive 脚本保活，`offload-keepalive.sh`
一个脚本里管 4 件事：mcp-relay :18990、SSH -R 隧道、transcript-sync daemon、
exec-path-mirror。relay 和 dash 已经在 Docker 里（`run-control-docker.sh`），
其余 6 个还是宿主进程 + pidfile。

## Compose 里有什么

文件：`deploy/docker/compose.control.yml`，镜像 `bridge-control:local`（Dockerfile
新增 `control` target），9 个 service 只换 command/entrypoint：

| service | 跑什么 | 端口 | 特殊点 |
|---|---|---|---|
| relay | `bridge executor relay -all` | 18880/18881/19001/19002 | 沿用 run-control-docker.sh 的命令 |
| dash | `bridge dash` | 8765 | 必须 `pid: host`，否则 /proc 看不到宿主 |
| dash-tasks | `bridge dash`（带 tasks） | 8767 | auth 从 0600 文件读 |
| mcp-relay | Python `codeg-mcp-relay` | 18990 | 必须 `pid: host` + 挂宿主 `/tmp` + 挂 `/usr/local/bin/codeg-mcp` |
| mcp-bridge | `bridge mcp-bridge` | 18995 | 依赖 mcp-relay healthy |
| tunnel | `autossh -R 18991/18996` | — | 断了 autossh 自己退出，Docker 再拉起 |
| transcript-sync | Python `claude-transcript-sync` | — | 挂 `~/.claude` + state + `.ssh` |
| ui-proxy | `bridge ui-proxy` | 18771 | 入口先等 codeg 3080 就绪 |
| path-mirror | 每 60s 跑 `exec-path-mirror.sh` | — | 唯一还留着的轮询，幂等 |

共同点：`network_mode: host`（沿用原端口，外部零改动）、`restart: unless-stopped`、
`user: "1000:1000"`（与宿主 volume 属主一致）、`read_only: true`、
`cap_drop: ALL`、`healthcheck` + `init: true`。

## 两个不能踩的坑

1. **mcp-relay 不能只挂端口。** 它 spawn 的 `codeg-mcp-workspace` 要连宿主
   `/tmp/codeg-delegation-<codeg-pid>.sock`，`--parent-pid` 必须是宿主 codeg 的
   真实 pid。容器隔离的 pid 命名空间 + 隔离的 /tmp 会让它直接失效，所以这个
   service 必须 `pid: host`，并把宿主 `/tmp`、`/usr/local/bin/codeg-mcp`、
   `codeg-mcp-workspace.py` 以原路径挂进去。
2. **dash 的 cgroup 水位在 compose 里会变差。** `run-control-docker.sh` 用的
   `--cgroupns=host` 在 compose 文件里没有对应字段，dash 的 codeg.service
   cgroup 卡片可能读到容器的视图而不是宿主的。如果这块卡片对你很重要，
   dash 就别进 compose，继续用 `run-control-docker.sh` 的方式跑。

## 密钥

不在 env 里。`mcp-relay.secret` / `ui-proxy.auth` / `dash-tasks.auth` 仍是
`~/.local/state/bridge` 下的 0600 文件，经 state volume 以原路径挂进容器。
`control.env.example` 里只有镜像名、版本、执行端地址，不要往里面写密钥。

## 上线

```bash
bash deploy/docker/run-control-compose.sh
```

它会先打 `bridge sched leases` 让你看一眼当前会话，停掉旧拉起源，注释掉
4 条 bridge keepalive cron（colab-lab 的 harness 不动），构建镜像，`up -d`，
最后自检 9 个端口 + 两个 health 端点。

**切的时机：** 隧道和 relay 重启会有约 30 秒的 MCP / relay 闪断，正在跑的
会话的 MCP 调用会断一下。等主任务 Phase 4 验证完、没有活跃会话时再切，
或者接受这 30 秒闪断。transcript-sync 重启是安全的，它按轮次恢复。

## 回滚

```bash
sudo docker compose -f deploy/docker/compose.control.yml down
crontab ~/.local/state/bridge/crontab.bak-<日期>   # 恢复 cron
```

1 分钟内 cron 把宿主进程全部拉回；relay/dash 用回 `run-control-docker.sh`。
容器停了之后宿主端口会空出来，不会抢端口。

## 校验（不动现网）

```bash
docker compose -f deploy/docker/compose.control.yml config   # 只解析，不启动
```

`config` 能过只说明 YAML 和变量没错，不代表镜像能建成。构建要 sudo
（collin 不在 docker 组里），上线那一步才会真正 build。
