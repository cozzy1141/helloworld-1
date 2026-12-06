# P1 残项收口 r2 · 终稿（2026-12-06）

- 分支：`fix/oa-p1-postmerge-residual-20261206`（**分支-only**；未写 main、未部署）
- 显式远端：`https://github.com/stickland1101/one-agent.git`（不从租约文件推断）
- 检查点：`6d537ebeb460a3bf2ef062f4196e416dc1d39f2f`（parent `aaca19f`，已冻结）
- 终稿基线：**`main @ 17d62c0b5038733ca23ccd5762e3887ba01f2042`**（执行期间 main 由 `aaca19f` → `6c180f2` → `17d62c0` 连续前进，按「当前 main」重放）
- 被续报告：`fix/oa-p1-postmerge-residual-20261206 @ cb365e4` 的 3475 PARTIAL 逐项表（`reports/oa-p1-postmerge-residual-20261206.md`）
- 范围：剩余残项逐项处置 + 定向/全量对账；不重做已完成段（D2 双 seam 代码沿用 seg1）

## Gate0

| 项 | 结果 |
|---|---|
| 凭据 | `/work/credstage/.config/git/credentials` → `~/.config/git/credentials`；mode 600 / size 397；两处 sha256 `c543bdee…49466d` 一致，值未输出 |
| helper | `credential.helper=store`（`--file ~/.config/git/credentials`） |
| `git ls-remote <显式远端> HEAD refs/heads/main refs/heads/fix/oa-p1-postmerge-residual-20261206` | rc=0；检查点时 main=`aaca19f`、本分支旧头=`cb365e4`；终稿复发时 main=`17d62c0`、分支检查点=`6d537eb` |
| 工具链 | Node v22.23.4 / npm 10.8.2 / tsc 5.9.3 / Python 3.13.18；`node_modules` 复用工作树（P2 的 undici/cross-spawn override 不参与本任务代码路径） |
| 取仓 | 独立 worktree 从检查点 `6d537eb` 起，`node_modules` 软链；未裸 clone、未改写 main |

## Rebase（检查点 → 当前 main）

- `git rebase 17d62c0`：4 提交全部重演，**冲突 0 文件**。
- 等价性：检查点 diff 与终稿 diff 的**新增行集合 sha256 同为 `a06aab39…09f8f`、删除行集合同为 `d60f1785…548d4b`** → 内容零漂移（详见 `rebase-equivalence.txt`）。
- `6c180f2` 也改 `src/app/wave3-app.tsx`（darkmode/stopretry），但与本分支 hunk 不相交；重放后 `ThemeToggle/useOaTheme` 与 `recordSubagentUsage/subagentRuntimeAttached` 并存。
- `17d62c0` 仅改 CI/报告/新 fixture 链接，与本分支 0 文件交集。

## 剩余项逐项处置（承 3475 PARTIAL）

| # | 残项 | 原判定 | 本刀处置 | 证据 |
|---|---|---|---|---|
| D1a | bundle 身份：线上 ≠ 被验候选 | BLOCKED | **DONE（对当前 main 已消除）**：线上入口已切到 `wave3-app-BuZOe9fO.js`，与 `main 17d62c0` 本地构建**逐字节 SAME**（sha256 `90521bed…b10d`，1,049,882 B，`cmp rc=0`） | `bundle-identity.json`、`online-headers.txt`、`online-home.html` |
| D1b | 本分支构建上线同源 | BLOCKED | **BLOCKED（环境性，非代码缺陷）**：本分支构建 `wave3-app-Dy9WXb_D.js`（sha256 `e41d3c72…f2d5`）含新接线；线上仍为主分支构建，`__piSubUsageSinkAttached/legacy-sub-/__piSubRuntime = 0/0/0`。任务禁写 main、不部署，故不冒充同源 | 同上 |
| D2a | `rec.usage` 代码接线 | BLOCKED → 代码侧已修 | **DONE（维持）**：wave3 入口 sink+attach 接线、legacy `rec.usage` 补丁产物、legacy 形状适配；产物 `index-9ef2b59f40.js` 从 fixture 复现已逐字节一致 | 定向 24/24、backtest 13/13、oracle 67/67、bundle 计数 1/2/1 |
| D2b | 真实委派活体核对 | BLOCKED | **BLOCKED（环境性）**：需本分支合入 main + 部署 + vault 解锁/用户 key 后，用真实子代理委派比对 `subagent:<id>:<seq>` 与父会话成本增量；本刀不越权部署 | §2.3 口径 + 线上计数 0 |
| F2 | 助手生成 `VAULT_LOCKED` | 非缺陷登记 | 维持非缺陷：vault 初装已随 `aaca19f` 合入并随 main 构建上线，但真实生成仍需用户 key/解锁；未冒充真生成 | 线上构建已更新，行为面未变 |
| P1-1 | 复验已 PASS | PASS | **回归保持**：探针 17/17、定向 27/27、双侧 typecheck rc=0、全量失败集 ∅ | §3 |
| 非缺陷 | 骨架 P0 全哈希少一 `e` | 已更正 | 无新增同类问题：本报告全部哈希由 `rev-parse`/`sha256sum`/`cmp` 实测 | — |

### D1 现场时间线（重要）

- 19:37Z 首探：线上仍为 `wave3-app-CMlvGNwm.js`（sha256 `5d5ae579…9961`，即 `274d9e0` 构建）——与检查点报告一致。
- 20:03Z 终探：线上已切为 `wave3-app-BuZOe9fO.js`（sha256 `90521bed…b10d`），与 `main 17d62c0` 构建逐字节 SAME。
- 结论：3475 的 D1「线上滞后于 main」已由发布侧解除；剩余 D1b 仅是本分支未合入/未部署的固有边界。

## 定向与专项（终稿基线 17d62c0）

| 命令 | 结果 |
|---|---|
| D2 定向 `providers_subagent_usage + providers_metering` | **24/24 pass, fail 0**（含 5 例新增：legacy 有/无 usage、双形状提取、wave3 有/无运行时） |
| P1-1 定向 7 文件集（fallback/gateway_stream/registry/catalog、oa_mcp_b4_retry_banner、oa_obs12_retry_banner、agent_replay） | **27/27 pass, fail 0** |
| `node scripts/probe_pi_retry_taxonomy.mjs` | **17/17 PASS**，rc=0 |
| `python3 tests/subagent_usage_rec_backtest.py` | **13/13 PASS**，rc=0（真跑补丁、拒二次补丁、billed 汇总、无 usage=undefined） |
| `python3 tests/session_entries_v49_backtest.py --js public/assets/index-9ef2b59f40.js --baseline-js tests/fixtures/legacy-index/index-96f833cf00.js` | **67/67 PASS**，rc=0 |
| `npm run typecheck:app`（main / branch） | rc=0 / rc=0（0 诊断） |
| `npm run build:wave3`（main / branch） | rc=0；入口 `BuZOe9fO` / `Dy9WXb_D` |

## 全量双侧对账 vs `main 17d62c0`

同一跑器 `tests/run_oa_wave3_full_suite.sh`（sha256 `1f4aa2da…a9846`）、同 Node v22.23.4、隔离 OUT：

| 项 | main `17d62c0` | 本分支 HEAD `a0f37ef` |
|---|---|---|
| tests / pass / fail / skipped | **625 / 624 / 0 / 1** | **630 / 629 / 0 / 1** |
| 失败集 | ∅ | ∅ |
| skip 集 | `A4 R-c … [BLOCKED-CODEKNIFE]` ×1 | 同名同 1 项 |
| 输出 sha256 | `a5e6dd61…046dde` | `4947ebae…6467f` |
| typecheck | rc=0 | rc=0 |

- `only_base = []`；`only_branch` 恰为 5 个新增用例（逐名见 `full-suite-summary.json`）。
- 失败集对称差 **∅**、skip 集对称差 **∅**；两侧自洽（tests = pass+fail+skipped）。
- 判定：**PASS**。

## 结论

| 段 | 结论 | 要点 |
|---|---|---|
| D1a 对当前 main | **PASS** | 线上 `BuZOe9fO` 与 `17d62c0` 构建逐字节 SAME |
| D1b 本分支线上同源 | BLOCKED（环境性） | 分支构建 `Dy9WXb_D` 待合入+部署 |
| D2a 代码接线 | DONE（本分支） | 双 seam + 补丁产物 + legacy 适配，四重证据闭环 |
| D2b 活体线上核对 | BLOCKED（环境性） | 待分支部署 + vault 解锁后真实委派比对 |
| 全量对账 | PASS | 625/624/0/1 vs 630/629/0/1，失败/skip 对称差 ∅ |
| typecheck | PASS | 双侧 rc=0 |

判定理由：D2 可修代码面已闭环，D1 对当前 main 的原始 BLOCKED 已由发布侧解除并实测逐字节同源；但「本分支构建上线同源」与「真实委派活体核对」仍受分支不合入、不部署及 vault/用户 key 前置限制——任务明示分支-only，故不谎报 DONE，终判 **PARTIAL**。

解除路径：本分支合入 main → 发布部署 → 线上入口切为 `Dy9WXb_D` 同源构建 → 用真实子代理委派核对 `subagent:<id>:<seq>` 成本增量，然后重跑本报告 §全量。

## 证据

目录 `reports/oa-p1-postmerge-residual-r2-20261206-evidence/`：`bundle-identity.json`、`online-headers.txt`、`online-home.html`、`full-suite-summary.json`、`full-suite-main-17d62c0.txt`、`full-suite-branch.txt`、`typecheck-main.txt`、`typecheck-branch.txt`、`directed-d2.txt`、`directed-p11.txt`、`probe-17.txt`、`backtest-13.txt`、`oracle-67.txt`、`rebase-equivalence.txt`。

远端仅推 `fix/oa-p1-postmerge-residual-20261206`；未写 main、未部署。

OA-P1-RESIDUAL-R2-PARTIAL
