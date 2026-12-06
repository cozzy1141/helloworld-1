# bridge pi-acp settled 抑制加固 + bundle 重建 repin（分支-only）

Status: IN-PROGRESS（检查点 1：Gate0 + 基线登记 + 骨架；实施段随后）
Scope: 分支-only；不合 main、不部署、不动生产运行实例。

## 0. Gate0（本 lane 实测）

- 显式远端（未从租约文件推断）:
  - bridge `https://github.com/stickland1101/bridge.git`
  - bridge-artifacts `https://github.com/stickland1101/bridge-artifacts.git`
  - colab-lab `https://github.com/stickland1101/colab-lab.git`
- 凭据：`mkdir -p ~/.config/git`；`/work/credstage/.git-credentials` ->
  `~/.config/git/credentials`，`chmod 600`，`credential.helper=store`。
  凭据文件 397 bytes / mode 600；凭据值未打印、未写入报告或仓库文件。
  注：本 lane execution container 在首次探测时暂未见 `/work/credstage`，
  其后该暂存文件出现在该路径（600，397 bytes），本 lane 按任务指定路径使用。
- 连通性：三显式远端 `git ls-remote` 均 **rc=0**（自证）。
- 取仓：`git init` + 显式 `remote add origin` + `sparse-checkout init --no-cone`
  + `fetch --filter=tree:0 --no-tags origin main`；未用 raw 全量 clone、
  未用 `blob:none`、未用 `fetch --all`。

## 1. 基线登记（main 现头自回读）

| ref | sha |
|---|---|
| bridge `refs/heads/main` | `3034f0738a0a76bacf5b0dc7d16c18d42f030ae2` |
| bridge-artifacts `refs/heads/main` | `04ac1ccf451fbd27224b7d901660be3b9e8710be` |
| colab-lab `refs/heads/main` | `11ea578d2f64b4b2aa631f9b6ca573024006eb4c` |

- 本文件所在分支：`fix/piacp-settled-retry-guard-20261206`（基于 bridge main `3034f07`）。
- 背景沿用已查实结论不重查：生产 bundle `a5d02238`（bridge-artifacts `04ac1cc`）
  无 `retryPending`，`agent_end` 后 2s settleFallback 误发 end_turn；
  抑制源码已合 bridge main（dist sha256 `081e5c7d...`，已回读一致），
  但重建 bundle 从未 pin/部署；pin-align 候选对齐目标 `a5...` 已过期，
  本 lane 产出新目标 sha 供后续合入刀改 pin。

## 2. 执行计划（本 lane）

1. 源码加固：`deploy/docker/pi-acp-mcp-patched-dist.js` 在 `agent_settled`
   处理与 `settleTurn` 入口加 `retryPending` 守卫（`retryExhausted`/`cancel`
   除外）；settled 矩阵加第 8 例；矩阵 8/8 + `node --check`。
2. 在执行端重建 bundle：`scripts/build-pi-acp-pkg.sh`（禁控制面构建），
   登记新 sha256/字节数/工具链版本；断言 `retryPending>0`、`settleFallback=0`；
   矩阵对新 bundle 8/8。
3. Repin 三处（全分支-only）：bridge `internal/artifact/agents.json`、
   bridge-artifacts 分支 `fix/piacp-bundle-repin-20261206` 新 `pi-acp-pkg.cjs`、
   colab-lab `harness/artifacts-colab.json` 对应 pin；三处 sha 一致并回读自证。
4. Go 侧：artifact 相关定向测试 + 双侧失败集对称差 0（基线同步重跑，不预设）。
5. 本终稿分段 push 回读；写明合入刀改 pin 目标（新 sha 取代 pin-align 的 `a5`
   目标）与部署清单。
