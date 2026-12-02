# 分发端安全加固 lane（bridge + colab 部署配置）— 2026-12-02 重派版

> 状态：进行中（占位，逐项增量更新）

背景：2026-12-02 主代理已完成主机层加固；首派 lane（conv 2148）死于模型网关重试耗尽、无产出，本次为重派。本 lane 只在代码 + compose 层面加固，合入 main 并推远端；部署由 rootfix 监督轮在 L5R5 序列统一执行。

分支：`sec-hardening-20261202`

## 进度

- [x] 1. 删除 SSH 反向隧道 tunnel 服务
- [x] 2. compose.control.yml .ssh 挂载只读化
- [ ] 3. colab 容器 .ssh 挂载核实
- [x] 4. local 后端 allowed_roots 白名单收紧
- [x] 5. relay 注册绑定租约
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

---

## 2. compose.control.yml .ssh 挂载只读化

**改动文件**：`deploy/docker/compose.control.yml`

- `transcript-sync` 与 `path-mirror` 的 `/home/collin/.ssh:/home/bridge/.ssh:rw` → `:ro`。
- 两者各新增单文件挂载：`/home/collin/.ssh/known_hosts:/home/bridge/.ssh/known_hosts:rw`（Docker 更具体路径挂载覆盖目录挂载，故 known_hosts 可写、其余只读）。

**脚本 ssh 用法核实**：
- `deploy/claude-transcript-sync.py`：`SSH_BASE` 用 `StrictHostKeyChecking=accept-new`，未指定 `UserKnownHostsFile`（默认 `$HOME/.ssh/known_hosts`，即 rw 单文件）；ControlPath 为 `/tmp/claude-transcript-sync-%r@%h:%p`（tmpfs，可写）。除 known_hosts 外无其他 .ssh 写行为 → **无需改脚本**。
- `deploy/docker/entrypoint-path-mirror.sh`：`ensure_known_hosts` 只写 `$HOME/.ssh/known_hosts`（`touch` + `chmod` + `cat >>`，均在 rw 单文件上原地进行）；`ssh -o UserKnownHostsFile=$KNOWN_HOSTS` 读同一文件。已 pin 时该函数提前返回 no-op。除 known_hosts 外无其他 .ssh 写行为 → **无需改脚本**。

**inode 问题验证（关键）**：用本机 OpenSSH 9.6 实测 accept-new 写 known_hosts 的方式——
预置 `/tmp/kh_test`（inode=5021432），`ssh -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=/tmp/kh_test git@github.com` 后：inode 仍为 5021432（未变）、links=1、内容为原地追加。**证明 ssh 客户端以 O_APPEND 原地追加更新 known_hosts，不做 rename**。因此单文件 rw bind mount 的 inode 不会失联，选定**单文件方案**（未采用独立的 known_hosts 目录方案）。

**验证证据**：
- `python3 yaml.safe_load` 解析通过。
- 结构断言：transcript-sync / path-mirror 的 `.ssh` 目录挂载均为 `:ro`，known_hosts 均为 `:rw` → PASS；全文件已无 `:rw` 的 `.ssh` 目录挂载。

**部署前提（监督轮执行时确认）**：docker 宿主 `/home/collin/.ssh/known_hosts` 必须是**已存在的普通文件**（否则 Docker 会按目录创建导致挂载异常）。宿主 known_hosts 早已 pin 住执行端 key，正常为 no-op。

**遗留风险**：若将来某组件在宿主侧以外的方式（如编辑器原子替换）重写 known_hosts 会换 inode，使容器内单文件挂载指向旧 inode——当前容器内唯一写入方是我们自己的 ssh/ensure_known_hosts（append），无此风险。

---

## 4. local 后端 allowed_roots 收紧

**allowed_roots 的生成源**（核实结论）：
- 数据结构：`internal/router/router.go` 的 `Config.AllowedRoots map[string][]string`，JSON 键 `allowed_roots`（后端名 -> 该后端允许的 cwd/adapter 前缀）。未配置（null / 无键）时 fail-open，不做检查。
- 两个写回路径**都会保留**该字段：
  - dash `saveBackends`（`internal/dash/settings.go`）：把整个文件反序列化进 `router.Config`（`disk`），改 `Backends`/`MaxLoadPerCPU` 后整体 `MarshalIndent` 写回，`AllowedRoots` 是结构体字段，原样保留。
  - `executor apply`（`internal/executor/apply.go`）：以 `map[string]any` 读写 backends.json，未知/其它顶层键（含 `allowed_roots`）原样保留。
- 真正的"本地引擎文件操作不限制"根因：本地执行走 `cmd/bridge/exec.go` 的 `runLocalExec`，直接 `cmd.Dir = cwd` 且无任何 roots 校验（远端后端由执行端 `serve -roots` + resolvePath 兜底，本地没有任何兜底）。

**改动文件**：
- `internal/router/router.go`：新增 `(*Router).CwdFits(b, cwd) bool`，复用与 `AdapterFits` 同一套 `resolveExistingPath` + `pathWithin` 前缀语义（未配置 roots fail-open）。
- `cmd/bridge/exec.go`：本地分支在执行前调用 `s.rt.CwdFits(b, s.localCwd)`，白名单外打印拒绝原因、记结束态任务并以退出码 1 拒绝；白名单内/未配置照旧执行。远程后端分支不变。
- `internal/router/cwd_test.go`（新增）：`TestCwdFitsLocalBackend`（白名单内放行/外拒绝/空 cwd fail-open/远端未配置 fail-open）、`TestCwdFitsProductionWhitelist`（用线上 7 条白名单字面值验证，含 `/home/collin/bridgex` 字符串前缀陷阱拒绝）。
- `internal/dash/settings_test.go`：新增 `TestSettingsSaveBackendsPreservesAllowedRoots`，证明保存 backends 后 `allowed_roots` 未被清掉且热重载后仍在。

**线上 backends.json 目标值（本地后端白名单）**：
```json
"allowed_roots": {
  "local": [
    "/home/collin/bridge",
    "/home/collin/colab-lab",
    "/home/collin/newapi",
    "/home/collin/okx",
    "/home/collin/one-agent",
    "/home/collin/management",
    "/tmp"
  ]
}
```
（colab/agent 两个远端后端的 roots 不动，保持原状；未配置则继续 fail-open 由执行端 serve -roots 兜底。）

**验证证据**：
- `gofmt -l` 对改动文件无输出（干净）；`go vet ./internal/router/ ./internal/dash/ ./cmd/bridge/` 通过。
- `go test ./internal/router/ -run CwdFits -v`：两个用例 PASS。
- `go test ./internal/dash/ -run SaveBackends -v`：`PreservesAllowedRoots` 与既有 `KeepsTokenAndReloads` 均 PASS。
- `go test ./cmd/bridge/ ./internal/router/ ./internal/dash/`：全部 ok（25.1s / 7.7s / 6.8s）。

**部署说明**：线上 `~/.config/bridge/backends.json` 需按上面目标值写入 `allowed_roots.local`（data 改动，非重启；`bridge exec` 每次新建 Router 读文件，即时生效；dash 长驻 Router 走 Reload 生效）。由监督轮在部署窗口统一写入并备份，见文末部署清单。

---

## 5. relay 注册绑定租约

**现状核实**：注册协议 `registerMsg{Name, TS, Nonce, Sig, Mux}` 只有共享 token 的 HMAC 验签（`auth.Sign/Verify`），**无租约标识字段**。colab 组与 agent 组共用同一套 token 校验，无法区分"某 backend 名的注册是否对应一条真实在跑的 colab 租约"。租约文件 `colab-lease.json` 由 `internal/sched` 维护（`ColabLease{Backend, Account, ID, Status, Role, Relay, ExpiresAt}`，`ID` 即 lease_id）。

**最小协议扩展**（不破坏旧兼容）：在 `registerMsg` 增加可选字段 `Lease string`（JSON `lease,omitempty`）。签名 `auth.Sign/Verify` 的入参**不变**（lease 不进 HMAC），故旧 relay 收到新执行端带 lease 的注册会忽略该字段照常工作；反向兼容窗口内新旧互通。

**执行端（本仓库）改动**：
- `internal/relay/dial.go`：`Dial` 改为 `DialWithLease(..., lease="")` 的薄封装，新增 `DialWithLease` 把 lease 填入 `registerMsg.Lease`；lease 为空时与旧行为完全一致。
- `cmd/bridge/serve.go`：新增 `-lease-id`（env `BRIDGE_LEASE_ID`，**缺省回落到 `BRIDGE_RUNTIME_ID`**）。回落是关键：colab bootstrap 早已设置 `BRIDGE_RUNTIME_ID = lease_id`（见下），因此**无需改 colab-lab** 即可带上租约标识；agent 执行端两变量都不设 → lease 空 → 不触发租约校验。
- `cmd/bridge/relaygroups.go`：按策略 `IsColab()` 决定 `GroupKind`，并透传 `LeaseFile`、`RequireLease=IsColab()`、`LeaseGrace=(env BRIDGE_RELAY_LEASE_GRACE==1)` 进 `relay.Config`。

**relay 侧校验**（`internal/relay/relay.go`）：
- `Config` 新增 `GroupKind / LeaseFile / RequireLease / LeaseGrace`。
- `handleRegister` 在既有 replay 防护之后、签发 OK 之前：`RequireLease` 为真时调 `verifyLease(name, lease)`，返回拒绝原因就 `noteReject` + 记日志 + 关连接。
- `verifyLease`：lease 为空 → grace 模式下放行并告警、否则"缺少 lease 标识"；无现役租约→"无活跃租约"；有活跃租约但 backend/ID 不匹配→"lease 标识与活跃租约不符"。`leaseActive` 接受 `Status` 为空/`active`/`running` 且未过期（与 sched 的 HOLDING/active 语义对齐）。
- agent 组（18880，执行端本应已下线）：仅验 token，但注册成功打 `WARN REGISTER agent 组注册成功 ...`，便于发现误配/伪造。

**colab-lab bootstrap 注入点**（**无需改动**，说明如下）：`harness/colab_templates.py:start_bridge` 已设置 `env["BRIDGE_RUNTIME_ID"] = str(RUNTIME_ID or "")`，而 `executor_lease.py:build_bootstrap` 传入 `RUNTIME_ID = lease_id`（`executor_lease.py:582`）。本仓库 serve 的回落在新执行端二进制生效后，即自动把 lease_id 带到注册里。若未来希望显式解耦，可在 `colab_templates.py:start_bridge` 追加一行 `env["BRIDGE_LEASE_ID"] = str(RUNTIME_ID or "")`（colab-lab 非 git，随其自身发布流程处理，不在本仓库提交范围）。

**测试**（`internal/relay/relay_lease_test.go`，全部 PASS）：
- `TestRegisterLeaseAcceptsActiveLease`：有效活跃租约放行。
- `TestRegisterLeaseRejectsMissingLease`：无 lease 被拒。
- `TestRegisterLeaseRejectsMismatch`：ID 不匹配被拒。
- `TestRegisterLeaseRejectsNoActiveLease`：无活跃租约被拒。
- `TestRegisterLeaseRejectsExpired`：过期租约被拒。
- `TestRegisterLeaseGrace`：`LeaseGrace` 下缺省放行。
- `TestRegisterAgentGroupWarns`：agent 组注册成功后打 WARN。
- 另：`go build ./...` rc=0；`go vet ./internal/relay/ ./cmd/bridge/` 通过；`go test ./internal/relay/`、`go test ./cmd/bridge/` 均 ok。

**向后兼容 / 部署顺序（关键）**：
- **旧 relay + 新执行端**：旧 relay 忽略 `lease` 字段，照常接受 → 安全。
- **新 relay（colab 组 RequireLease）+ 旧执行端**：旧执行端不带 lease → 被拒。因此上线顺序必须是**先部署执行端（colab 镜像/二进制，携带 lease），再滚动 relay**；否则 colab 组会在 relay 先升级时短暂拒绝注册。
- 逃生口：relay 进程设 `BRIDGE_RELAY_LEASE_GRACE=1` 可临时放过"无活跃租约"的注册（仍记日志），用于执行端尚未就绪的过渡窗口；确认执行端全量带 lease 后应关闭。
- agent 组不受 RequireLease 影响，仅有 WARN 告警，无兼容风险。
