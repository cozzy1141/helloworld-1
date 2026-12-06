# one-agent vault+OBS-1 生产面收口准备（分支-only）2026-12-06

- 分支（只做收口准备，禁写 main、禁部署）：`prep/oa-vault-obs1-closeout-20261206`
- 显式远端：`https://github.com/stickland1101/one-agent.git`（不从租约文件推断远端）。
- 执行后端：pi harness（executor 租约容器，hostname `bfc9cc765b0e`）；独占克隆
  `/work/oa-vault-obs1-closeout-20261206`（非共享工作树 `/work/one-agent`，其 `main` 停在 `5508d80`）。
- 背景输入：3709 `OA-VAULT-OBS1-PROD-PASS`（`verify/oa-vault-obs1-prod-rerun2-20261206@7b3651e`，
  基线 bundle `wave3-app-wVuegqX5.js` 与 3697 逐值同）；3697 vault 生产 PASS
  （`verify/oa-vault-prod-rerun2-20261206@919c0af`）；3683 部署已切换（同 bundle）。
- 纪律：本刀只推本分支检查点，main 只读对账；不合 main、不部署、不写生产密钥
  （真测只用随机哨兵口令/key，值不入报告/证据）；分块 ≤60 行逐块 push 后 ls-remote 回读。

## Gate0（首段，实测）

| 项 | 实测 | 判定 |
|---|---|---|
| 凭据 | `mkdir -p ~/.config/git` 后从 `/work/credstage/.git-credentials` 复制到 `~/.config/git/credentials`，397 B / mode 600，`credential.helper=store`、`gc.auto=0`；只核大小/权限，值不输出 | PASS |
| ls-remote（显式 URL） | rc=0；`HEAD=main=cbf8b43d4d89d7f351197ee6c44913e4a10483d5`；`verify/oa-vault-obs1-prod-rerun2-20261206=7b3651e09f38d93b0b8c8e477d4f401392b32642`；本 prep 分支回读前不存在 | PASS |
| 独占克隆 | `/work/oa-vault-obs1-closeout-20261206` 全量克隆显式远端（1353 文件），切 `prep/oa-vault-obs1-closeout-20261206` 于 `origin/main@cbf8b43`；本地 identity 沿用仓内 `one-agent lane <lane@one-agent.local>` | PASS |
| 工具链 | Node v22.23.4 / npm 10.8.2 / git 2.43.0 / curl / jq / python3（本 executor）；`agent-browser` 初始不在 PATH，seg2 按 3697 法安装后复核 | 待 seg2 |

## 计划（逐块 push）

- seg0（本段）：Gate0 骨架检查点。
- seg1：main/3682/3705 对账（谁先谁后、祖先关系、文件碰撞面、rebase 面）+ 收口清单索引
  + 残留项逐项登记（哨兵 401 分栏、空转窗时序注记）。
- seg2：前端真任务复核（`agent-browser skills get core`→`dogfood`，`--session oa-vault-closeout`
  headless，线上 bundle 真任务、截图清单、console/network、PLAN 已删入口不存在）；
  后端面以 API 请求打通相关端点（本后端无独立 API Testing MCP 工具时用 curl 等价请求并如实注明）。
- seg3：收口任务书（合入序：排在 3682/3705 落地后——若对账时二者已落地则登记为已满足的前置，
  本 prep 的 rebase 面收窄为 reports-only）+ 部署后复测口径；终稿定 marker。

状态：seg0 骨架待 push 回读。OA-VAULT-OBS1-CLOSEOUT-RUNNING（检查点，非终判）
