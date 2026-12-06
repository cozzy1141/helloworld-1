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

状态：seg0 骨架已推 `8a627de` 并 ls-remote 回读一致（main 仍 `cbf8b43`）。

## seg1a main/3682/3705 对账（只读 ls-remote + 祖先/文件集，2026-12-06T02:19Z 复核）

任务派发前提是 3682 P1 与 3705 深色两刀在飞并行写 main；实测二者已**先后串行落地**，
本 prep 的基点 `cbf8b43` 已包含两刀（派发与落地竞态登记如下，不按在飞前提虚构）：

| 刀 | 远端进度面（实测） | 落地形态 |
|---|---|---|
| 3705 深色残留合入 | `merge/oa-dark-residual-20261206@2ae3cda` 为 main 祖先（YES）；源 `fix/oa-dark-residual-20261206@83fccd7` 未改写 | 先行：合并提交 `6eca8e2`（父 `c0b5e22`+`2ae3cda`，01:42:57Z）→ seg-final 文档 `5508d80`（01:52:12Z，marker `OA-DARK-RESIDUAL-MERGE-DONE`，Actions run `47594515808` success 系其报告自证，本后端无 GH 读口未直读） |
| 3682 P1 合入 | 原检查点分支 `merge/oa-p1-merge-20261206@bceb063` 仅 seg0、基点 `17d62c0`、非 main 祖先 | 实际经接力分支 `merge/oa-p1r-merge-relay-20261206@ab066c3`（为 main 祖先 YES）落地：合并提交 `cbf8b43`（父 `5508d80`+`ab066c3`，02:14:04Z，`OA-P1R-MERGE`）；该 relay 报告在 main 上止于 seg2f（对 `5508d80` 双侧对账），无 seg-final 段——登记为残留 R5 |
| 3697/3709 verify | `919c0af`/`7b3651e` 均非 main 祖先，与 main 的 merge-base 同为 `c0b5e22` | 报告未入 main（main 树三路径皆无，见 seg1b 索引）；与现 main 的 merge-tree 均 rc=0（树 `f4536b0…`/`da4eb07…`） |

串行纪律旁证：P1R relay 两度发现 main 漂移（`94be2cf→c0b5e22`、`c0b5e22→5508d80`）均停手、
作废旧预合并、整轮重跑双侧对账后才终合（其 seg2b/seg2e/seg2f）；深色刀变基时面交集为空（其 Gate0）。
即两刀未发生同时写 main 的成功推送，顺序为 **3705 深色 → 3682(P1R) 后**。

文件碰撞面（`git diff --name-only` 实测）：

| 对 | 交集 | 说明 |
|---|---|---|
| 深色（`c0b5e22..6eca8e2`：`src/index.js`+dark 测试2+报告2）× vault-keyfix（`17d62c0..94be2cf`：`src/app/wave3-app.tsx`、`src/providers/settings.ts`+测试2+报告2） | **空** | 两侧文件互不相交，变基零冲突（深色报告 Gate0 同判） |
| P1R（`5508d80..cbf8b43`：`src/app/wave3-app.tsx`、`src/providers/subagentUsage.ts`、`scripts/patch_subagent_usage_rec.py`、`public/assets/index-9ef2b59f40.js`+测试2+报告/证据 29）× vault-keyfix | **`src/app/wave3-app.tsx` 唯一同文件** | hunk 不相交（relay seg1：vault 写路径 hunk 与 D2 接线 hunk 并存，merge-tree 零冲突且终树与预测树一致）；此为全链唯一代码级串行碰撞面，续改该文件须串行并双侧对账 |
| P1R × 深色 | **空** | 文件集不交（relay seg2f 同判） |
| 本 prep × main/两 verify 分支 | **空**（`merge-tree(main×prep@8a627de)` rc=0） | prep 只新增本报告（+seg2 证据图）；verify 两分支各只新增自己那份报告，路径互不相同，任意先后合并预期干净（证据：merge-tree 三组均 rc=0） |

rebase 面：prep 基点 `cbf8b43` 已含两刀，后续合入前若 main 再前进，prep 侧 diff 仍为
reports-only（+证据 PNG），变基预期零冲突；唯一需复核项是 main 是否新增同名
`reports/oa-vault-obs1-closeout-20261206.md`（合并前 ls-tree/ls-remote 复核）。

生产漂移注记（02:19:42Z curl 实测，本段同步）：生产入口仍为 `wave3-app-wVuegqX5.js`
（1,050,816 B，sha256 `98bddeaf…a14c17`，etag `ba7d88f8…`，与 3697/3709 逐值同），
bundle 内 P1 标记（`__piSubUsageSinkAttached`/`legacy-sub-`/`__piSubRuntime`）计数皆 0——
即 `main@cbf8b43` 的 P1 代码**尚未部署上线**（02:14Z 才合入）。seg2 真测以测时线上
实际 bundle 为准并记录其名/sha；cbf 部署切换后的 bundle 复核口径见 seg3 任务书。
