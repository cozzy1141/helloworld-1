# C 组收尾报告：closeout-small-items-20261128

协调员：C 组。基线：bridge 远端 main `de2fc63`，colab-lab 远端 main `32358d8`（2026-11-28 19:29 总协调员实测，C 组动手前已复核）。

## C4 — MCP 就绪门：探活合并会话 -env；codeg-mcp wrapper 有意排除不变

- 分支：`closeout-c4-20261128`（自 `de2fc63`）；提交：`529128c`。
- 实施：C 组协调员直接实施（派发阻塞见 C1+C2 报告“派发阻塞记录”；实现不依赖 live 会话）。

### 4.1 探活合并会话 -env

- 缺口：`cmd/acp-remote/mcp_ready.go` 的 `probeMCPInitialize` 只用 server 自身的 Env（mcp.json 里的 `mcpServerConfig.Env`）组装 `ExecReq`。需要 MCP server 靠会话 -env 里的变量才能启动时（例如网关/认证 key），探活会误判失败。
- 改动（`mcp_ready.go`）：
  - `mcpProbeConfig` 新增 `sessionEnv []string`；`mcpReadyGate` 把 `acpRunner` 的 `envPairs` 传进去。`envPairs` 由 `collectAcpEnv`（`main.go:1373`）组装：`-env` 白名单收集（0600 env 文件 > settings.json > 进程环境）+ `-set` + trace ID。
  - 新增 `mergeProbeEnv(serverEnv, sessionEnv)`：会话 -env 补 server 没写的键；同名键以 server 自身的 Env 为准；会话 -env 内部重复以后者为准（与 `-set` 覆盖 `-env` 一致）；格式错误条目（无 `=`、空键名）跳过。
  - 合并在 `waitMCPReady` 的重试循环前做一次（重试复用同一份），且不改调用方的 servers（复制后合并）。合并后若有补进/覆盖的键，打一行 `MCP-READY-ENV server=%q session_keys=%q overridden=%q`——只记键名，绝不记值（会话 -env 里常有密钥；另 `r.logf` 本身经 `redactSecrets` 脱敏，且只在 `-log`/verbose 时写 stderr）。
- 冲突规则与理由：server 自身的 Env 写在 mcp.json 里，是给这个 server 的专属配置；会话 -env 是会话级转发（本为 adapter 准备的白名单 + `-set`），范围更宽。探活要复现 server 真实启动环境，专属配置优先，会话 -env 只补缺。已知局限：真实启动时 adapter 侧的合并顺序若与此相反，探活仍可能误判——以冒烟实测为准（见 e2e）。
- `probeMCPInitialize` 本身未动（仍只读传入的 `srv.Env`）；`probeableMCPServers` / `isBridgeWrapper` 未动。

### 4.2 codeg-mcp wrapper 有意排除（核实后的准确原因，不改代码）

- `probeableMCPServers()` 按 `isBridgeWrapper()` 跳过 command 为 `codeg-mcp` 的 server；`mcp_ready.go` 文件头注释已有此说明，核对准确，无需改。
- 原因：wrapper 是一次性 exec 结构——stdin 关闭后 0.2s 即主动关闭 WS（client.py），而 initialize 握手要 1.6–2.2s；一次性探活必然误报。wrapper 的安装/secret 下发由 `ensureMCPTunnel` 负责，不属于就绪门的职责。就绪门只探真正的原生 MCP server。
- 探活失败仍返回 -32603 明确错误（`rejectSessionNew`），不静默退回 bash；`BRIDGE_MCP_READY_GATE=off` 可关门（运维逃生口）。

### 测试（离线）

- `go vet ./cmd/acp-remote/...` 全净；`gofmt` 全净；`go test -count=1 ./cmd/acp-remote/...` 全绿（22.1s）。
- 新增：`TestMergeProbeEnv`（6 组：补键、server 优先、会话内重复以后者为准、值含等号、格式错误跳过、两者都空）、`TestWaitMCPReadyMergesSessionEnv`（fake exec 断言探活 Env 含会话键、同名以 server 为准、调用方 servers 未被改写、日志含键名且不含密钥值）、`TestWaitMCPReadyNoSessionEnv`（无会话 -env 时探活 Env 与原来一致）、`TestMCPReadyGateSkipsWrapperLogsSkip`（gate 级：wrapper 跳过且打 `MCP-READY-SKIP server="codeg-mcp" reason=bridge-wrapper` 日志、不被探活，原生 server 照常进待探名单）。
- 既有 mcp 相关测试全绿（`TestWaitMCPReadyThirdAttempt`、`TestWaitMCPReadyTimeoutError`、`TestProbeInitializeHandshake` 等 12 个）。

### e2e 验收步骤（给协调员：合入 + 部署后实跑）

前置：确认部署的 dist 含本次改动（`go version -m` 或部署记录核对提交 `529128c` 在内）；派发前查 `bridge sched why colab`，以 colab 后端行 `admit=true` 为准。

a. Pi 会话（pi-remote，linuxdo MCP 冒烟）：
  - 派发：`python3 ~/codeg_sessions.py dispatch --agent custom:pi-remote --workdir /tmp/<smoke-dir> --folder-id 30 --text "只许用 linuxdo MCP 的 whoami，不许用 bash 绕过；完成后在回复末尾单独一行写：LINUXDO-SMOKE-DONE" --marker LINUXDO-SMOKE-DONE --wait-secs 300`（CODEG_TOKEN 从 `~/codeg/.env` 取；工作目录须是控制面真实路径）。
  - 判定：转录（`python3 ~/codeg_sessions.py transcript --external-id <id> --agent-dir pi-remote`）里必须出现真正的 MCP 工具调用 `mcp__linuxdo__whoami`，且会话正常 `end_turn`、回报 `LINUXDO-SMOKE-DONE`；不出现 bash 绕过。辅助证据：会话的 acp-remote stderr（pi spec 带 `-log`，即 verbose）里有 `MCP-READY-OK server="linuxdo"`，以及本次新增的 `MCP-READY-ENV server="linuxdo" session_keys=[...]`（键名）。
b. Claude 会话（claude-remote，wrapper 路径未破坏）：
  - 派发一个普通任务（`custom:claude-remote`，任意工作目录），会话正常跑完。
  - 判定：会话正常结束；其 acp-remote stderr 里出现 `MCP-READY-SKIP server="codeg-mcp" reason=bridge-wrapper` 且不报错；不出现 wrapper 被探活导致的 `MCP-READY-FAIL`。
c. 日志位：`MCP-READY-OK` / `MCP-READY-ENV` / `MCP-READY-SKIP` / `MCP-READY-FAIL` 均在 acp-remote stderr（`-log` 开启时）；探活失败时客户端收到 -32603 `MCP initialize not ready`（`ACP-MCP-READY-REJECT`）。

### 遗留

- e2e（上节）待协调员在合入 + 部署后实跑；本分支只含实现 + 单测，live 验证未做。
- 冲突规则的真实 adapter 侧合并顺序未逐一核实（pi-acp-pkg / 各 adapter 自行合并 server Env 与转发 env）；若 e2e 中出现 server Env 与会话 -env 同名且行为与探活不一致，以 e2e 现象为准再调规则。
