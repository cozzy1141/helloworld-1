# generic-executor-link-20261206：执行端链路泛化（骨架检查点）

- 分支：`feat/generic-executor-link-20261206`（branch-only；不合 main、不部署、不重启控制面服务）
- 显式远端：`https://github.com/stickland1101/bridge.git`（不从租约文件推断）
- 基线：`origin/main` @ `828e506`（Gate0 `ls-remote` rc=0 自证）

## 目标

退役写死旧执行端 `8.219.203.228` 的 tunnel（autossh `-R 18991/18996`）与
path-mirror（`entrypoint-path-mirror.sh` 硬编码主机），改为配置驱动的通用
executor-link：目标清单 / 转发规则 / 路径镜像全走配置文件；无目标时服务空转且
健康；单目标失败隔离（不拖垮其他目标与服务本身）。

## 段计划

1. SegA 盘点：定位 tunnel/path-mirror 写死点（文件:行），写进本报告并推送。
2. SegB 实施：`internal/executorlink`（配置解析/空目标/逐目标隔离/退避）+
   `bridge executor-link` 子命令 + 单测；相关包 `go test` PASS 后推送。
3. SegC compose/Dockerfile：删除写死 path-mirror 服务，替换为 generic executor-link
   服务（GHCR 镜像、禁本地 build），depends_on 链解除；推送。
4. SegD 双侧对账：基线 `origin/main` 与分支头同口径 `go test ./...`，失败集对称差 0。
5. 结论段：旧端口语义去向、部署/回滚、新执行端接入三步；标记 GENERIC-LINK-DONE。

约束：不含真实凭据；不改启用门/probe spec；不碰 dash-nodata 与 stopReason 文件面；
禁止本地打包；结束前停掉自己起的服务。

## SegA 盘点：写死点清单（main @ 828e506 行号）

| 面 | 位置 | 写死内容 |
|---|---|---|
| compose service | `deploy/docker/compose.control.yml:333-345` | `path-mirror` 服务：`container_name: bridge-path-mirror`，入口 `entrypoint-path-mirror.sh` |
| 入口脚本 | `deploy/docker/entrypoint-path-mirror.sh:16,20,52` | 硬编码 `8.219.203.228`（keyscan/ssh 目标） |
| 镜像脚本 | `deploy/exec-path-mirror.sh:11` | 用法注释写死 `ssh root@<executor>`；本体参数化 |
| 宿主 keepalive | `deploy/offload-keepalive.sh:75,80-81,97,101-103` | `ssh -N -R 18991:18990 -R 18996:18995 root@8.219.203.228` + path-mirror 调用（cron 每分钟，可复活写死隧道） |
| Dockerfile | `deploy/docker/Dockerfile:203,210,215,217,238,244` | autossh 包 + "tunnel" 描述 + `entrypoint-path-mirror.sh` COPY |
| env 模板 | `deploy/docker/control.env.example:13-14` | `BRIDGE_EXECUTOR=root@8.219.203.228`（transcript-sync 相邻面） |
| compose 注释/文档 | `compose.control.yml:37-40`、`README.control-compose.md:9,24,27`、`compose.executor.yml:6` | tunnel/path-mirror 行与 18996 注释 |
| 旧 tunnel service | 已于 2026-12-02 删除（e9831b5）；宿主残留容器由监督 `docker rm` | 18991/18996 端口对 |
| 消费者（只读盘点） | `deploy/codeg-mcp-relay-client.py:5,23`、`deploy/probe/workspace-mcp-probe.py` | 执行端拨 `127.0.0.1:18991`；属已退役执行端的 offload MCP，无当前消费者 |

本 lane 处置：compose 删除 path-mirror、新增 executor-link 服务；`entrypoint-path-mirror.sh`
删除、`exec-path-mirror.sh` 参数化（src/dst）；`offload-keepalive.sh` 去掉 SSH -R 隧道与
path-mirror 调用块（防复活）；Dockerfile 换 autossh 用途注释与 COPY；文档行同步。
## 续跑 checkpoint（resume）

- 远端分支头回读：`20bb9985…`（SegA 已推），main 前提 `c063c11`，Gate0 ls-remote rc=0。
- 本地重克隆于分支头，与远端一致。继续待办段：SegB executor-link 实现+单测 → SegC compose/Dockerfile → SegD 双侧对账 → 结论段。
