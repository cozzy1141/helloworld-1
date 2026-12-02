# 分发端安全加固 lane（bridge + colab 部署配置）— 2026-12-02 重派版

> 状态：进行中（占位，逐项增量更新）

背景：2026-12-02 主代理已完成主机层加固；首派 lane（conv 2148）死于模型网关重试耗尽、无产出，本次为重派。本 lane 只在代码 + compose 层面加固，合入 main 并推远端；部署由 rootfix 监督轮在 L5R5 序列统一执行。

分支：`sec-hardening-20261202`

## 进度

- [x] 1. 删除 SSH 反向隧道 tunnel 服务
- [ ] 2. compose.control.yml .ssh 挂载只读化
- [ ] 3. colab 容器 .ssh 挂载核实
- [ ] 4. local 后端 allowed_roots 白名单收紧
- [ ] 5. relay 注册绑定租约
- [ ] 6. config-guard 仓库同步

---

## 1. 删除 SSH 反向隧道 tunnel 服务

**改动文件**：`deploy/docker/compose.control.yml`

- 整段删除 `tunnel` service（原 autossh `-R` 到 `root@8.219.203.228` 的 18991/18996 反向转发，含其 healthcheck）。
- 删除 `path-mirror` 的 `depends_on: tunnel`。
- 更新文件头注释：说明 tunnel 于 2026-12-02 因执行端下线而删除。

**验证证据**：
- `python3 yaml.safe_load` 解析通过。
- 结构校验：`services` 现为 `[a2a-server, dash, dash-tasks, mcp-bridge, mcp-relay, path-mirror, relay, transcript-sync, ui-proxy]`，无 `tunnel`；无任何 service 的 `depends_on` 指向 `tunnel` → PASS。
- 全文件 grep `tunnel` 仅剩：头注释（描述删除）与 `mcp-bridge` 的 “Cloudflare tunnel” 转发注释（与服务名无关），无残留引用。
- 说明：执行端无 docker CLI，无法跑 `docker compose config`；以上 YAML 解析 + 结构断言为等价验证。合并后由监督轮在具备 docker 的宿主执行 `docker compose -f deploy/docker/compose.control.yml config` 复核。
