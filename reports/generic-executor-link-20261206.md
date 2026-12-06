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