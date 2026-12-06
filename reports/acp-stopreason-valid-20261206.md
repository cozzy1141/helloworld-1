# ACP stopReason 合法性修复（fix/acp-stopreason-valid-20261206）

Status: 进行中（段1/段2 已落地；段3/段4/段5 待执行端租约或 GitHub Actions）
Marker（本刀）: `SRW3968-FRESH-OK`
分支头（本刀推送到显式远端后）: `b6fe7d9224ed51e6ed0b2abfd4a2f0758d3a0641`

## 0. Gate0 / 显式远端（本刀实测）

- 显式远端（未从任何租约文件推断）：`https://github.com/stickland1101/bridge.git`
- 凭据：`mkdir -p ~/.config/git`；`cp /work/credstage/.git-credentials ~/.config/git/credentials`；
  `chmod 600`（397 bytes，`sha256` 与 staging 一致）；`credential.helper=store`。
  凭据值未打印、未写入任何报告或仓库文件。
- `git ls-remote https://github.com/stickland1101/bridge.git fix/acp-stopreason-valid-20261206`
  -> **rc=0**，回读头 `76b5ba0dc7e183f24fba77a511dd88ec094bb9de`（与任务给定一致）。
- 进场分支头 `76b5ba0`（`docs(stopreason): seg1 inventory`）；本刀在其上新增段2提交 `b6fe7d9`。

## 1. 背景

- 用户 2026-12-06 20:37 报 ACP 协议错误：codeg 反序列化拒绝 stopReason `"error"`
  （合法集仅 `end_turn`/`max_tokens`/`max_turn_requests`/`refusal`/`cancelled`）。
- 根源：2026-11-25 提交 `0d6e275` 让 pi-acp 终局错误以 `"error"` 结算；codeg 侧
  `turn_end=rejected`、连接成僵尸。
- 修复目标：pi-acp 改抛 JSON-RPC error；acp-remote pump 在最终转发出口加合法性守卫
  （空→`end_turn`；非法→同 id JSON-RPC `-32603`），codeg 永远看不到非法 stopReason。

## 2. 段1（已完成，前序提交 `647801f`）：pi-acp 终局错误改抛 JSON-RPC error

- 文件：`deploy/docker/pi-acp-mcp-patched-dist.js`（+49/-12）、
  `tests/piacp_acp_client.py`、`tests/test_piacp_retry_settled.py`、
  `tests/fixtures/piacp-retry/{terminal_error_180,empty_180,error_cancel_180}.json`。
- 语义：`session/prompt` 终局错误以 JSON-RPC `-32603` 拒绝，message 带供应商错误原文；
  `empty` 在响应构建处映射为 `end_turn`；其余非法值抛错；cancel 并发仍 `cancelled`；
  `lastTurnError` 透传。
- 定向矩阵（pytest）：terminal_error→JSON-RPC error、empty→end_turn、error+cancel→cancelled、
  exhaust→JSON-RPC error，既有 recover/settled/wedged/noretry 全绿（10 passed, 1 skipped）。

## 3. 段2（本刀完成，提交 `b6fe7d9`）：pump 转发出口 stopReason 合法性守卫

### 3.1 实现（`internal/sessionclient/turnretry.go`）

- 合法集 `acpLegalStopReasons` = `end_turn`/`max_tokens`/`max_turn_requests`/`refusal`/`cancelled`
  （与 codeg 反序列化器、pi-acp bundle 的 `ACP_LEGAL_STOP_REASONS` 一致）。
- `guardStopReasonLine(line)` 判定表：
  - 非 JSON-RPC 响应 / result 无 stopReason / JSON-RPC error 响应 / 残行 → 原样放行；
  - stopReason 合法 → 原样放行；
  - stopReason == `"empty"` → 只改取值字节为 `end_turn`（其余不动）；
  - 其余非法值（`error`/`rejected`/`unknown`/…）→ 整行改写为**同 id** 的 JSON-RPC error
    响应（code `-32603`，message 优先取行内 `error.message`，否则带原 stopReason）。
- `guardStopReasonOut(out)`：逐行过守卫，无 `"stopReason"` 字样时零开销快速返回。
- `TurnRetryWriter.writeDownstream` 成为**唯一下游写出口**：`Write` / `emitAsync` / `Flush`
  全部经它先过守卫再写出。守卫只作用于最终转发帧，**不影响** TurnRetrier 内部的扣留、
  宽限与重试分类（可重试 turn 仍被扣住、退避、注入 continue）。

### 3.2 定向测试（新增 `internal/sessionclient/stopreason_guard_test.go`）

- `TestGuardStopReasonLineTable`：合法集逐值原样、empty→end_turn、非法值
  （error/rejected/unknown/weird）→ `-32603` 同 id 且无 result、errMsg 透传、
  请求/通知/error 响应/非 JSON/无 stopReason 原样。
- `TestTurnRetryWriterGuardForwardsLegal`：合法帧（含通知与 JSON-RPC error 响应）经
  writer 出口逐字节不变。
- `TestTurnRetryWriterGuardRewritesHeldOnFlush`：可重试 rejected 被扣住（下游不见），
  `Flush` 放行时改写为 `-32603` 同 id（`id=7`），且不触发重试注入。
- 既有断言按新出口契约更新（`settlegrace_test.go` 的 empty→end_turn、
  `turnretry_test.go` 的 held rejected→`-32603`）；语义未放宽，只是出口形态改变。

### 3.3 测试证据（本刀实测，go1.27.4 linux/amd64）

| 命令 | 结果 |
|---|---|
| `go vet ./internal/sessionclient/` | rc=0 |
| `go test -count=1 ./internal/sessionclient/` | **ok** 9.720s |
| `go test -count=1 -race ./internal/sessionclient/ -run 'TestGuardStopReasonLineTable\|TestTurnRetryWriterGuardForwardsLegal\|TestTurnRetryWriterGuardRewritesHeldOnFlush'` | **ok** 1.065s |
| `go test -count=1 ./cmd/acp-remote/ ./internal/artifact/... ./internal/agents/...` | **ok**（acp-remote 74.7s / artifact 0.3s / agents 0.1s） |

- 说明：`go vet ./...` 报 `internal/dash/three_pool.go:377: struct field Generation
  repeats json tag "generation"`，该文件本刀未改、为**进场前既有**问题（与 stopReason 无关），
  不计入本刀回归。

## 4. 段3（待执行端租约 / GitHub Actions）：pi-acp bundle 重建与三处 pin

- 当前生产 pin（`internal/artifact/agents.json`）：`pi-acp-pkg` sha256 =
  `306bec7f0942f065026ec678d5ab4a8fe6cb0c6bdc294afe57f8145ff7feea8d`（settled-pin）。
- 新 pi-acp bundle sha（目标）：段1 已改 `deploy/docker/pi-acp-mcp-patched-dist.js`，
  重建后 sha 必与 `306bec7f…` 不同。上一轮重建实测**前缀 `c49f01dd…`**；完整 64 位
  以执行端租约 / GitHub Actions 重建回读为准（**控制面不构建**，本刀不落完整 sha）。
- 重建命令（执行端）：`scripts/build-pi-acp-pkg.sh <out-dir>`，记录
  `pi-acp-pkg.cjs` 的 `sha256`/`bytes`/toolchain，并 grep 断言响应构建处无 `"error"`
  stopReason 出口。
- 三处 pin 同车（sha 必须一致）：
  1. bridge `internal/artifact/agents.json`（`pi-acp-pkg` sha256，`required=true`）；
  2. `bridge-artifacts` 远端分支（`pi-acp-pkg.cjs` + `pi-acp-pkg.cjs.sha256`）；
  3. colab-lab `harness/artifacts-colab.json`。

## 5. 含 pump 守卫的 acp-remote 发布版本

- 现役：`0.1.26`（tag 对象 `443c2693…` → `16cddaf`），**不含**本刀 pump 守卫。
- 目标：**`0.1.27`（待发）** —— 首个包含段2 `writeDownstream` 守卫的 acp-remote。
- 构建路径：`.github/workflows/acp-remote-build.yml`（`workflow_dispatch`）在合入 main 的
  提交上构建 `cmd/acp-remote`，产物 artifact `acp-remote-<sha>`（`acp-remote.tar.gz` +
  `acp-remote.sha256`）；**不在控制面编译、不本地打包 Docker**。
- 发车序：bundle 列车可先独立止血（段3）；pump 守卫随 `0.1.26` 之后的下一发车（`0.1.27`）。

## 6. step6 验收判据

- S6.1 守卫定向测试全绿：`TestGuardStopReasonLineTable` /
  `TestTurnRetryWriterGuardForwardsLegal` / `TestTurnRetryWriterGuardRewritesHeldOnFlush`。
- S6.2 `go vet ./internal/sessionclient/` rc=0；`go test ./internal/sessionclient/`、
  `./cmd/acp-remote/`、`./internal/artifact/...`、`./internal/agents/...` 全绿。
- S6.3 下游帧断言：任何到 codeg 的 `session/prompt` 响应 `stopReason` ∈ 合法集；
  非法值→同 id `-32603`；`empty`→`end_turn`；请求/通知/JSON-RPC error 响应不受影响。
- S6.4 段4 双侧 `go test -count=1 -json ./...`：基线 main 与分支头失败集**对称差 0**，
  包集合对称差 0，flake 隔离复跑定性。
- S6.5 段3 三处 pin 同车：agents.json / bridge-artifacts / colab-lab `artifacts-colab.json`
  的 `pi-acp-pkg` sha256 完全一致，且重建 grep 断言无 `"error"` stopReason 出口。
- S6.6 分支-only 纪律：未合 main、未部署、未本地打包 Docker；每小步 commit+push 到本分支并
  `ls-remote` 回读核对。

## 7. 约束遵守

- 分支-only：所有提交仅落在 `fix/acp-stopreason-valid-20261206`；未写 main、未部署。
- 构建：本刀未做任何控制面构建、未本地打包 Docker；bundle / acp-remote 构建均标注为
  执行端租约或 GitHub Actions 待办。
- 凭据：仅复制 staging 凭据到 `~/.config/git/credentials`（600），值未输出、未落盘到仓库。
- 检查点：段2 已 `commit` + `push`，`ls-remote` 回读头 `b6fe7d9`。

## 8. 段4/段5（待续）

- 段4：全仓 `go test` 双侧对账（基线 main `950cbc2` 同步重跑 vs 分支头），失败集对称差 0。
- 段5：终稿分节 append 逐节提交，补段3/段4 证据、三 pin 原子同车与合入序、标记行
  `ACP-STOPREASON-VALID-DONE`。