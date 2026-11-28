# C 组收尾报告：closeout-small-items-20261128

协调员：C 组。

- 原基线：bridge 远端 main `de2fc63`，colab-lab 远端 main `32358d8`（2026-11-28 19:29 总协调员实测，C 组动手前已复核）。
- **基线更新（2026-11-28 20:26）**：bridge 远端 main 已为 **`a45160c`**（另一 lane 约 20:06 推的 B1–B3 a2a-server 合入；控制面 `git ls-remote origin refs/heads/main` 核实；`de2fc63` 是其祖先）。本分支 `closeout-c456-20261128` 即从 `a45160c` 切出。
- **范围（2026-11-28 ~20:23 父协调员指令）**：C 组只做 C4/C5/C6；C1/C2/C3/C7 已停（停下前状态见末节）。
- **分支策略**：c4/c5 子分支已推到控制面仓库，rebase 需 force push（纪律禁止），故改用 merge 合入 `a45160c` 基线分支；未动 main 侧任何改动。B1–B3 改动 6 文件（cmd/a2a-server、Dockerfile、compose 新增 a2a-server service、entrypoint 脚本、收尾报告），与 C4（cmd/acp-remote）、C5（internal/skills、internal/mcpregistry）零重叠；C6 的 compose 改动在第 14/67 行，B1–B3 插入在 ~85 行，cherry-pick 干净应用。合入顺序：`a45160c` → C6 cherry-pick `bd03859` → merge c5 `174069b` → merge c4（本提交）。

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

## C5 — skills 实测清单 + mcpregistry 决策函数 + semver 预发布

- 分支：`closeout-c5-20261128`（自 `de2fc63`）；提交：`6438306`、`c049b56`。
- 实施：C 组协调员直接实施（派发阻塞见 C1+C2 报告“派发阻塞记录”；20:00 前后 Colab load 10.30 > 10.00 准入上限，派发仍全败）。

### 5.1 实测清单（19 Pi / 7 Claude）

- 控制面实测（2026-11-28 19:33 `ls` + SKILL.md 前 8 行 name 字段核对）：Pi 19 项、Claude 7 项；设计文档旧数 18/7 已过时，文档 3 处已修正为 19/7（`~/workspace/a2a-bridge-cross-runtime-design-20261128.md` 第 78/132/216 行，控制面 `/tmp` 副本已同步）。
- 清单文件：`internal/skills/testdata/live-inventory.json`（含生成时间、来源、备注）。
- 测试：`internal/skills/live_inventory_test.go` — `TestLiveGlobalSkillsInventory`：在控制面扫描真实全局目录并逐源比对目录名集合与数量；无全局目录的环境（CI/离线）skip。2026-11-28 晚间在控制面跑通（PASS，含符号链接修复后）。
- 别名钉死：`test-driven-development-copy` 的卡 id 即目录名，Name 是 frontmatter 的 `test-driven-development`（Scan 用 DirName 做 id，frontmatter name 只用于展示）。

### 5.2 符号链接 skill 被漏扫——根因与修复（实测发现）

- 控制面跑 live inventory 测试初版时失败：Pi 只扫出 15、Claude 只扫出 3；缺的 4 项在两源完全相同：`incremental-implementation`、`tdd`、`test-driven-development-copy`、`web-design-guidelines`。
- 根因：这 4 项是符号链接 → `/home/collin/.codeg/skills/<name>`（codeg 的 skill 存放处，软链进 Pi/Claude 全局目录）。`DirEntry.IsDir()` 不跟随链接，Scan 直接跳过；且 `filepath.Walk` 不跟随根目录链接，hash 会是空内容 hash。
- 修复（提交 `c049b56`）：Scan 改用 `os.Stat` 跟随链接判断目录；`scanSkill` 在 hash 前用 `filepath.EvalSymlinks` 解析到真实目录（`Skill.Dir` 仍保留链接路径——安装落点是链接位置；hash 与文件列表来自真实内容）。坏链接（指向不存在）静默跳过，不报错。
- 影响面：此前这 4 个 skill 在注册表、`PendingConfigSync`、重装 manifest 里全部隐身——重装后新运行时会丢 `tdd` 等核心 skill。修后 19/7 全量可见。
- 测试：`TestScanFollowsSymlinkedSkillDirs`（真实目录 + 链接 skill + 坏链接；断言文件数、Dir 保留链接路径、链接 hash 与同内容真实目录一致）。控制面 PASS。
- 未动：链接文件（skill 目录内的符号链接文件）仍跳过；嵌套符号链接子目录仍不 descend——超出本次范围，见遗留。

### 5.3 Registry.Decide 单一决策函数

- 新增 `Registry.Decide(pol *Policy, endpoint, backend, runtime, serverID, toolName string) (bool, error)`（`internal/mcpregistry/registry.go`）：判定顺序 记录存在 → 记录 backend 范围 → 记录 runtime 范围 → `Policy.Allow`（端点存在 → 宿主专属 → 端点 backend/runtime 范围 → 工具白名单）；两边任一更严即拒绝。
- 拒绝返回 `*DeniedError` 带精确原因；新增 `ReasonUnknownTool`（工具不在注册表）。允许返回 `(true, nil)`。pol/r 为 nil 时返回 plain error。
- `Allow`/`Filter` 语义与既有测试不变；Decide 是新增的唯一入口，尚未接入调用方（mcpregistry 本身是纯库，接入待调用方排期——见遗留）。
- 测试：`internal/mcpregistry/decide_test.go` — `TestDecide` 12 个子用例（覆盖每个拒绝分支与 Policy/记录冲突“更严者胜”）、`TestDecideNilInputs`。

### 5.4 CompareVersions 支持 semver 预发布

- `internal/mcpregistry/registry.go`：两个版本号都合法 semver（可选 `v` 前缀、核心恰好三段数字、预发布/build 为点分 `[0-9A-Za-z-]+` 标识符）时按 semver 2.0 比较：核心数值比；正式版 > 任一预发布；预发布标识符数字按数值、字母按 ASCII、数字 < 字母、前缀相等时标识符少的更小；`+build` 忽略。任一非法则退回旧规则（数字点分比较，保留 `"1" < "1.0"` 怪癖，否则字典序）。
- Sync 语义随之：`1.0.0` 替换 `1.0.0-alpha`（Replaced），反向为 Stale。
- 测试：`TestCompareVersionsPrerelease`（semver 官方排序链 alpha < alpha.1 < alpha.beta < beta < beta.2 < beta.11 < rc.1 < 1.0.0、`+build` 忽略、v 前缀、非法 semver 回退）+ `TestSyncPrereleaseReplacement`；既有 11 个用例全部保留且通过。

### 5.5 重装清单确认为扫描生成

- `PendingConfigSync`（`configsync.go:70`）与 `BuildReinstallManifest`（`manifest.go:69`）均由 `reg.FilterBackend(opt.Backend)` 扫描结果生成；非测试代码里无 18/19 写死数量（grep 核实）。

### 测试（离线 + 控制面 live）

- 本地 Go 1.27.4：`go vet ./internal/skills/... ./internal/mcpregistry/...` 全净；`gofmt` 全净；`go test -count=1` 两包全绿。
- 控制面（`/tmp/closeout-c5-20261128` @ `c049b56`）：`TestLiveGlobalSkillsInventory` PASS、`TestScanFollowsSymlinkedSkillDirs` PASS。
- 测试本身踩过的坑（已修正，生产代码未动）：CompareVersions 非法 semver 用例我一开始把 `"1.0.0-x-y-z.-"` 当非法，实测它是合法预发布（标识符 `["x-y-z", "-"]`），应得 -1；非法用例改用 `"1.0.0-alpha..1"`（空标识符）。Decide 用例两次期望错在 `Policy.Allow` 的判定顺序上（宿主专属先于工具白名单、记录 backend 先于端点 runtime），已按实际顺序修正。

### 遗留

- Decide 尚未接入任何调用方（mcpregistry 是纯库）；调用方（a2a-server/预同步等）接入时以 Decide 为唯一入口，不再分开调 Filter+Allow。
- skill 目录内的符号链接文件、嵌套符号链接子目录仍不跟随；如有需要另立项。
- Live 侧：重装 manifest 在 Colab 新租约上的端到端（4 个链接 skill 是否正确落盘）待部署后、租约轮转时验证。

## C6 — relay-control.json 18880 stale 清理 + compose 健康端口与线上统一

- 分支：`closeout-c456-20261128`；提交：`bd03859`（cherry-pick 自旧 closeout 分支的 `2f7d861`，基线改为 `a45160c`）。
- 实施：C 组协调员直接实施（live 清理 + repo 改动，无需派发）。

### 6.1 live 状态清理（已做，2026-11-28 19:41 前后）

- `/home/collin/.local/state/bridge/relay-control.json` 曾含一组 stale 记录 `"18880": {"enabled": true, "reason": "panel enable"}`；已备份到 `relay-control.json.bak-20261128-c6`，文件重写为 `groups: {}` 空。
- 验证：relay 每秒重读该文件（`cmd/bridge/relaygroups.go` 的 ticker），relay-status 已刷新（updated 1795865919，仍只有 18881 组，agents=1）；`bridge-relay` 全程 healthy，无需重启。
- 该组已不存在的证据：`agent.json` 已从 `/home/collin/.config/bridge/executors/` 删除（仅余 `agent.json.bak-lease-improve-20261124`；其内容确认 agent 组为 `listen: {backend: 19001, relay: 18880}`）；18880/19001 上无任何监听；live 监听为 18881 + 19002/19003/19004/19005（relay pid 121728）；`docker inspect bridge-relay` 环境变量已是 `RELAY_HEALTH_PORTS=18881`；relay `/v1/health` 返回 `{"agents":1,"enabled":true,"ok":true,"role":"relay"}`。live bridge-relay 创建于 2026-11-28T10:38:28Z（docker-run 管理，无 compose 标签），镜像 `bridge-relay:local`，版本 `de2fc63`。

### 6.2 repo 改动（本提交）

- `deploy/docker/compose.control.yml` 第 67 行 `RELAY_HEALTH_PORTS: "18880,18881"` → `"18881"`，附恢复说明注释（将来恢复 agent.json 时改回 `18880,18881`）；文件头第 14 行端口列表修正为 `18881/19002/19003/19004/19005`，附 18880/19001 说明。
- `deploy/docker/healthcheck-relay.sh` 示例端口更新为 18881。
- `deploy/docker/run-control-docker.sh` 第 58 行值**保持** `18880,18881`，附解释注释：该脚本前置要求 agent.json 存在（无则 exit 2），所以它能跑的时候 18880 组必然存在；agent.json 已删期间脚本休眠，live 只有 18881。
- `docker compose -f deploy/docker/compose.control.yml config -q` 验证通过；`/tmp/bridge-audit-20261128/deploy/docker/compose.control.yml`（live 容器创建时所用的副本，依 compose 标签）已同步为同一内容，同样验证通过。
- 注意：live relay 是 docker-run 管理的，compose 文件改动本身不触动 live 容器；下次用 compose 重建 relay 时才生效。恢复 agent.json 时须把第 67 行改回 `18880,18881`。

## 已停项状态（C1/C2/C3/C7，2026-11-28 ~20:23 范围调整）

- **C1（manifest 整体 hash 统一）**：分支 `closeout-c1c2-20261128` @ `ffd5e87`（提交 `356596e` 代码+测试、`ffd5e87` 报告）。代码与跨包互认测试已完成并推到控制面仓库，**未合入 main**；旧 closeout 分支上的本地合入提交 `764cabc`（未推）已随分支重组废弃。后续归主聊 A3 队列。
- **C2（shim AutoPush 按 manifest 校验）**：同分支 `closeout-c1c2-20261128` @ `ffd5e87`。代码与测试已完成并推到控制面仓库，**未合入 main**。后续归主聊 A3 队列。Live 验证（需新 dist）同样归主聊。
- **C3（pi DropCwd 置位 + spec 重渲染重注册）**：分支 `closeout-c3-20261128` @ `e64d5b9`。代码（pi Driver 落地，DropCwd 置位）+ live spec 重渲染 + 重注册已完成，**未合入 main**；后续 spec 侧归主聊 A1 的 specs 复核。
  - 冒烟会话（停令到达前已派出，状态以 20:30 核实为准）：Pi 冒烟会话 conv 965（ext `01a2221c-8cc0-721e-9f78-c24937cd26aa`，connection `ad04d105-5c58-4549-b613-8a406eb38619`）20:23:24 派出；Initialize 7.75s 通过，20:23:57 进入 Prompting，20:24:30 `turn_complete stop_reason=end_turn`。转录 `acp-transcripts/pi-remote/01a2221c-….jsonl`（45 行，19,578 B）：token `PI-SMOKE-TOKEN-20261128-7F3A9C` 出现 3 次、`PI-SMOKE-DONE` 3 次、tool_call 30 次、工作目录 `/tmp/pi-smoke-20261128` 已回报，末事件 `turn_end`（durationMs 33757，model `gptload/hy4-flash-free`）。**结论：重渲染后的 spec（无写死 -cwd，10 个新 args）live 可用，冒烟通过**——此为停令时状态记录，C3 本身仍按范围调整停下，不合入、不再派发。
  - 停令执行：等候循环（控制面 pid 234410/234413）已于 20:25 杀死，不再有第 2/3 次派发；已派出的会话已于 20:24:30 正常结束（conv 965 状态 `pending_review`，无运行中会话，无需断开）。冒烟目录 `/tmp/pi-smoke-20261128` 仍在控制面，待清理。
  - 注意：派发脚本的 attempt-1 JSON（`/tmp/pi-smoke-attempt-1.json`）写的是 `external_id: null`、`status_after_prompt: connecting`、转录不存在——那是脚本在 prompt 后 300s 才写出、且未拿到 external_id 的过时快照，与实际（7.75s 初始化、66s 内 end_turn）不符，以 codeg.db + server 日志 + 转录为准。
- **C7（bridge-tunnel unhealthy）**：旧 closeout 分支提交 `0a08277`（C6 之上的 C7 代码+live 处理）。根因已诊断：隧道目标 8.219.203.228 是用户 2026-11-27 主动断开的旧阿里云执行端，autossh 全部连接超时；live 已 `docker stop` + `docker rm bridge-tunnel`，compose 里 tunnel service 与 path-mirror 的 `depends_on: tunnel` 已移除。**按范围调整，C7 不合入 main**（`0a08277` 仍留在旧分支历史上，live 容器移除不撤销）；主聊已定论“执行端断开、设计如此”。遗留观察（未动）：`bridge-path-mirror` 日志每 ~60s 重复同一 SSH 超时；`transcript-sync` 的 `BRIDGE_EXECUTOR` 默认值仍为 `root@8.219.203.228`。

## 合入与部署验证（合入分支组装时状态；部署后更新）

- 分支 `closeout-c456-20261128` 已组装完成（`a45160c` + C6 `bd03859` + c5 merge `174069b` + c4 merge 本提交）；离线单测 + `go vet` 在合入分支上复核后见下节。
- main 合入、GitHub 推送、部署、部署后验证、C4 e2e：待后续步骤完成后补记。
