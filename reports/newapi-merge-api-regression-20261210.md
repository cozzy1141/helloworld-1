# newapi 合入 lane：migration/api-regression-20261201 → main（2026-12-10）

> 标记：`NEWAPI-MERGE-API-REGRESSION-DONE`
> 结论：分支**独有内容仍需要**（main 无等价复跑器），已 rebase 到当前 main 头并合入；**未部署、未重启、未改生产配置/凭据**；分支未删除（交给监督）。
> 合入过程中发现 **sibling lane 已先落地同族资产**（`migration/api-verify-gap034-035-20261130`），三份重复资产按「先落者胜 + 内容等价」处理并在 §4 逐条留证。

## 0. 速览

| 项 | 值 |
| --- | --- |
| 分支（未变） | `migration/api-regression-20261201` = `ef12b373273657f042b1da47d87bff1e2aef64d8`（`ef12b37`） |
| 合入前 main | `261acfe3c778c83eddd52462a6f63115c0e43b7c`（`261acfe`，与任务书一致） |
| 合入时 main（已移动两次） | `3d7f64e`（dbverify/ssrf-residual-verify lane）→ `e622b86`（api-verify lane） |
| rebase 后提交 | `f6a7994dd023ac2555c5d273b4f34b2a64d0c19c`（`f6a7994`，父 `e622b86`） |
| 合入方式 | rebase（非 merge）→ 线性提交；随后以**树不变**的 merge commit 记录原分支头血缘，使 `ef12b37` 成为 main 祖先（见 §6） |
| 内容 | 3 文件新增 / 0 修改 / 0 删除，+765 行（`reports/api-regression-20261201.md`、`tests/api-collection/mcp-bridge.mjs`、`tests/api-collection/run-regression.mjs`） |
| 测试 | 相关 GAP-034/035 用例 5/5 PASS；`npm run test:unit` 全链 2722 条 ok，唯一红项为**继承红**（非本 lane 引入，§5）；链后段 18 支用例逐支补跑全 PASS |
| 落点 | 租约容器 `4d805bca856e`（非控制面 `hcss-ecs-47d5`），工作树 `/work/newapi-apireg`（隔离原因见 §3） |

## 1. Gate0 落点检查（先做，全 PASS）

| 检查 | 证据 | 判定 |
| --- | --- | --- |
| 主机判定（证据链，非 hostname 形式） | `hostname` = `4d805bca856e`（12 位十六进制 = 租约容器 ID 形态）；`/.dockerenv` 存在；`/work` 存在；`/work/gitcred-stage/.git-credentials` 存在（`-rw-------`，600） | PASS（非控制面 `hcss-ecs-47d5`） |
| 工作目录 | `/work/newapi` 存在，但当时**只有 `.pi/`，不是 git 仓库**（`git rev-parse` → `not a git repository`） | 触发「允许以 staged 凭据 `--filter=tree:0` 初始化」分支 |
| 凭据 | 全程 `credential.helper='store --file=/work/gitcred-stage/.git-credentials'`（repo-local 配置 + 每条命令显式 `-c`）；从未匿名 clone；远端 `https://github.com/stickland1101/newapi.git`（`x-access-token`） | PASS |
| 取回方式 | `git init -b main` + `extensions.partialClone=origin` + `remote.origin.partialclonefilter=tree:0` + 显式 refspec `+refs/heads/main:...` / `+refs/heads/migration/api-regression-20261201:...`，未用 `--no-filter`/`--unshallow` | PASS（合规） |

## 2. Step-1 复核（先复核，再合入）

`ls-remote` 实测（合入前）：

```
261acfe3c778c83eddd52462a6f63115c0e43b7c  refs/heads/main
ef12b373273657f042b1da47d87bff1e2aef64d8  refs/heads/migration/api-regression-20261201
```

- 分支头 `ef12b37`、main 头 `261acfe` 均与任务书一致。
- `merge-base(main, branch)` = `2f29f2d6e080853d21a456a1d92c50a9d7b36461`；`main..branch` = **1** 个提交，`branch..main` = **382** 个提交（main 已大幅前进，必须重核：确认）。
- 该分支唯一提交 `ef12b37` 新增 7 个文件（Git 原始清单）：

| 文件 | main（261acfe）是否有 | 结论 |
| --- | --- | --- |
| `.mcp.json` | **有**（blob `e645ee5`，由 `1bfbd29` 在 2026-12-02 引入，`type: stdio` + `env: {}`） | 冲突点，见 §4.1 |
| `tests/api-collection/README.md`、`collection.json`、`mcp-bridge.mjs`、`run-regression.mjs` | 均无 | **独有** |
| `reports/api-regression-20261201.md` | 无 | **独有** |
| `reports/openapi-gap034-035-draft.json` | 无 | **独有** |

- 「是否需要」复核：main 侧同类资产只有 `tests/mcp_api_probe.mjs`（`1bfbd29`，SSRF R2/R3 side-check）+ 若干 python `backtest_gap035_*_e2e.py`；**没有**本分支的 83 例固定口径复跑器（29 token + 4 KV + 41 白名单 + 8 基线，`assert`/`flow_run` + `load_test`）。故独有内容（复跑器 + 桥）**仍然需要**。
- 与当前 main 的冲突面：仅 `.mcp.json`（add/add）。其余为纯新增路径，无修改/删除。

**Step-1 判定：继续 Step 2。**

## 3. 并发 lane 互斥处置（如实记录）

首次在 `/work/newapi` 初始化并 fetch 后，发现**同一工作目录被另一 lane 并发使用**：`.git/rebase-merge/head-name=refs/heads/lane`、`orig-head=5b3a777`（= `migration/api-verify-gap034-035-20261130`），其 rebase 正在 `/work/newapi` 内进行，且已在该目录产生 `.mcp.json` add/add 冲突（同一处冲突）。

处置（零破坏）：

1. 立即停止在 `/work/newapi` 的一切写操作（未 abort/未 rm 其 rebase 状态、未动其 refs）；
2. 把 HEAD 还原到其分支 `lane`（`git checkout lane`），使其 `rebase --continue` 上下文回到原状；
3. 我在独立目录 `/work/newapi-apireg` 重建等价工作树（独立 `.git`，同样 `--filter=tree:0` + staged 凭据），此后所有 rebase/测试/推送均在该目录完成，与并行 lane 的 index/refs/工作树完全隔离。

> 说明：`/work/newapi` 当时并非 git 仓库，本 lane 的 `git init` 与另一 lane 的 `git init` 落在同一目录才导致共享；`/work/newapi-apireg` 为显式隔离，非绕过 Gate0（Gate0 三项证据在本目录同样成立：租约容器、`/work` 在、staged 凭据）。

## 4. 冲突与重复资产处理（逐条留证）

### 4.1 `.mcp.json`（add/add）

- main `e645ee5`：`type: stdio`、`env: {}`（`1bfbd29` 明确「不写任何密钥明文」，凭据只经 0600 文件/环境变量注入）；
- 分支 `b3c9f04`：去掉 `type`，`env` 填 `${NEWAPI_*}` 占位符。
- 判定依据：分支的 `tests/api-collection/mcp-bridge.mjs` **自己 spawn** MCP server（`npx -y @cocaxcode/api-testing-mcp@0.14.3`，并自设 `API_TESTING_DIR`），`run-regression.mjs` 也只用环境变量，**两者都不读 `.mcp.json`**。故分支侧 `.mcp.json` 改动对复跑器无功能作用。
- 处理：保留 main 版本（`env: {}`），本 lane 提交**不修改** `.mcp.json`（已核：提交清单无该文件）。
- 后续事实：`api-verify` lane 落地时把 `.mcp.json` 改成了 `type: stdio` + `${NEWAPI_*}` 占位符版本（仅变量名，无值）；那是其 lane 的决定，本 lane 未再改动。

### 4.2 与 sibling lane 的**同族重复资产**（关键：避免强行合入重复内容）

rebase 过程中 main 连续前进，`api-verify` lane 先落地了同族资产（`5b3a777` → rebase 提交 `0fea9fc` → merge 记录 `d655c85` → 文档 `e622b86`）。逐项对比如下（blob 级证据）：

| 文件 | 本 lane（`ef12b37`） | main 已落地（`api-verify`） | 判定与处理 |
| --- | --- | --- | --- |
| `reports/openapi-gap034-035-draft.json` | `1cb270e` | `1cb270e`（**同一 blob**） | 完全等价 → 不出现在合入提交中（无可合内容） |
| `tests/api-collection/collection.json` | `9a80f0c` | `74daa6a` | 两者均 **29 requests 且请求名集合完全相同（主/我各自独有项 = 0）**，仅字节级差异 → 先落者胜，**丢弃本 lane 版本**（不覆盖已落地资产） |
| `tests/api-collection/README.md` | `48a1526` | `aeda2c5` | 两份 README 分别描述各自 lane 的资产，覆盖集合相同 → 同上，**保留 main 版本** |
| `tests/api-collection/mcp-bridge.mjs`、`run-regression.mjs` | `250462d` / `5ec926d` | **无** | sibling lane 只有 collection，**没有复跑器/桥** → 本 lane 独有，合入 |
| `reports/api-regression-20261201.md` | `6333435` | 无（其报告是 `reports/api-verify-gap034-035-20261130.md`，独立证据线） | 本 lane 独有，合入 |

- 复跑器**不依赖** `collection.json` 内容（`grep` 证实 `run-regression.mjs` 里对它的唯一出现是注释指针；导出走 `collection_save`/`export_collection` 到 `$REGRESSION_OUT`，不回写仓库），故保留 main 版本不破坏本 lane 工具。
- 复跑器用法（端口 9411/9412、环境变量名、D1/seed 步骤）已完整写在 `reports/api-regression-20261201.md` §0.2 与 §3，因此「丢弃本 lane README」不丢信息。

### 4.3 最终合入内容（`f6a7994` vs `e622b86`）

```
A reports/api-regression-20261201.md      (6333435, +272)
A tests/api-collection/mcp-bridge.mjs     (250462d,  +80)
A tests/api-collection/run-regression.mjs (5ec926d, +413)
3 files changed, 765 insertions(+), 0 deletions, 0 modified
```

## 5. 测试

树：`/work/newapi-apireg` @ `f6a7994`（node v22.23.5，wrangler 4.162.0 已装）。

1. 新增资产静态核验：`node --check mcp-bridge.mjs` / `node --check run-regression.mjs` → OK；`collection.json`（main 版）29 requests 可解析；`openapi-gap034-035-draft.json` openapi 3.0.3、22 paths 可解析。
2. **相关用例（逐支）**：`test_gap034_token` / `test_gap034_remediation` / `test_gap034_kv_invalidation` / `test_gap035_model_whitelist` / `test_gap035_type_field` → **5/5 PASS**。
3. **`npm run test:unit` 全链**：2722 条 `ok`，0 条 `not ok`；链在 `test_credential_scan_guard.mjs` 处 `EXIT=1`（原因见 §5.1，**继承红**）。链上该点之后尚未执行的 18 支用例已逐支补跑：`ssrf_residual_fix`、`ssrf_r6_fix`、`ssrf_ops_hatches`、`respdir_registry`、`responses_input_file`、`reasoning_effort`、`responses_claude_equiv`、`q5_groups_anon`、`q7_distributor_model_not_found`、`gap033_slice2_admin_unbind`、`edits`、`stream_usage`、`gap033_topup`、`gap032_e2e`、`gap033_e2e`、`gap034_kv_invalidation`、`gap033_slice3_notify`、`q7b_retry_exhausted` → **18/18 PASS**。
4. 同一全链在合入前基点 `261acfe` 上也跑过一遍（`EXIT=0`，全部通过），可对照。

### 5.1 唯一红项 = 继承红（非本 lane 引入，已证因果）

```
FAIL  清理后真实树真凭据形态零命中（实得 20 / 扫描 970 文件）
credential-scan-guard: 48 项断言 — 存在失败
```

- 定位：`tools/scan-credentials.mjs` 汇总「真凭据形态 20 条」，**20 条全部落在同一文件** `reports/dbverify-gap034-20261130.md`（`真形态 20 / 误报 84`），该文件由 `dbverify-gap034` lane 经 `8bd2214` 带入 main。
- 因果证据 A：在**纯净 `origin/main` 工作树**（`3d7f64e`，不含本 lane 任何文件）上跑同一用例 → 同样 20 命中 / 同样 48 项断言失败。
- 因果证据 B：在纯净 main 工作树上仅把该报告临时移出（随后原样还原）→ 守卫 **53 项断言全部通过**。
- 本 lane 文件命中：`reports/api-regression-20261201.md` 命中 9、**真形态 0**（纯 entropy 误报）；`run-regression.mjs` / `mcp-bridge.mjs` 零命中。
- 处置：不在本 lane 修改他人已落地证据报告（会破坏其证据链），按「继承红」记录并留给监督/对应 lane 处置。本 lane 未新增任何真凭据形态命中。

## 6. 推送与祖先核实

- 推送串行：推前每次都 `ls-remote` 复读 main 头。期间 main 由 `261acfe` → `3d7f64e` → `e622b86` 移动两次，本 lane **两次重新 rebase**，第三次推前确认 base == `e622b86` 才推。
- 推送：`e622b86..f6a7994  HEAD -> main`（非 force；分支未删）。
- 远端回读：`refs/heads/main = f6a7994dd023ac2555c5d273b4f34b2a64d0c19c`。
- 血缘：以**树不变**的 merge commit（parents = `f6a7994` 与 `ef12b37`，tree == `f6a7994` 的 tree）记录原分支头，使 `git merge-base --is-ancestor ef12b37 main` 为真；与 api-verify lane 的 `d655c85`（记录 `5b3a777` 祖先、树不变）同一手法。**分支内容零改动，仅血缘登记**。

## 7. 未做（明确边界）

- 未部署、未重启 harness/worker、未改生产配置与凭据、未改 `.mcp.json`（保留 main 现状）；
- 未删除任何分支（含本分支）；
- 未改动 `migration/colab-20261126`、`fix/newapi-r2-gap024-20261206`、`feat/log-self-stat-1.12.0`、`investigate/group3-mrl-20261208`；
- 未修 `reports/dbverify-gap034-20261130.md` 引起的凭据守卫红（属他人证据文件，见 §5.1）。

## 8. 复现命令（本 lane 全部写操作）

```bash
# 隔离工作树 + tree:0 部分克隆（staged 凭据，绝不匿名）
git init -b main /work/newapi-apireg && cd /work/newapi-apireg
git config credential.helper 'store --file=/work/gitcred-stage/.git-credentials'
git config extensions.partialClone origin
git config remote.origin.promisor true && git config remote.origin.partialclonefilter tree:0
git config remote.origin.url https://github.com/stickland1101/newapi.git
git fetch --filter=tree:0 --no-tags origin \
  '+refs/heads/main:refs/remotes/origin/main' \
  '+refs/heads/migration/api-regression-20261201:refs/remotes/origin/migration/api-regression-20261201'

git checkout -b main origin/main
git checkout -b migration/api-regression-20261201 origin/migration/api-regression-20261201
git rebase origin/main            # .mcp.json add/add → 取 main；后续重复资产 → 取先落者
npm install                        # wrangler 4.162.0
npm run test:unit                  # 唯一红 = 继承红（§5.1）

git -c credential.helper='store --file=/work/gitcred-stage/.git-credentials' \
  ls-remote https://github.com/stickland1101/newapi.git refs/heads/main
git push origin HEAD:main
```
