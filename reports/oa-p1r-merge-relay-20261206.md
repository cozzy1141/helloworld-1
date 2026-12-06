# one-agent P1 残项合入刀接力（唯一 main 写者，只合入不部署）2026-12-06

合入状态判定（首段，骨架时点）：**未合入**。`git ls-remote` 回读 `main=94be2cfe2e13695772e28451a13b750d9e086628`、候选 `fix/oa-p1-postmerge-residual-20261206=793f2975ed47c963be0c5128f0c4df1e04866c28`、预备 `merge/oa-p1r-mergeprep-20261206=4168bc40b7ae7fa0b375ae0b84b144eb1258371b`；`merge-base(main,候选)=17d62c0b5038733ca23ccd5762e3887ba01f2042`，候选与预备对当前 main 的祖先校验均 rc=1，当前 main 自 `17d62c0` 前进的 8 个提交全为 vault-keyfix 合入（94be2cf 等），无 P1 残项合入提交。后续按 mergeprep 报告对当前 main 重演 rebase/merge、双侧对账，门禁全绿后只推 main 一次；若中途发现已被他人合入则停写、只做合入后核对。

- 显式远端：`https://github.com/stickland1101/one-agent.git`（不从租约文件推断远端）。
- 候选：`fix/oa-p1-postmerge-residual-20261206 @793f2975ed47c963be0c5128f0c4df1e04866c28`。
- 合入准备：`merge/oa-p1r-mergeprep-20261206 @4168bc40b7ae7fa0b375ae0b84b144eb1258371b`，报告 `reports/oa-p1r-mergeprep-20261206.md`（终判 `OA-P1R-MERGEPREP-DONE`，仅对基线 `main@17d62c0` 有效；当前 main 已前进，结论须对新 main 重测）。
- 本刀工作分支：`merge/oa-p1r-merge-relay-20261206`（自预备尖起，本骨架检查点为起点）。
- 落点：hostname `26c0e14ccc2c`；取仓独占目录 `/work/one-agent/p1r-merge-relay`，`git clone --filter=tree:0 --no-checkout`；未 raw 全量 clone、未 `blob:none`、未 `fetch --all`。
- 纪律：串行唯一 main 写者；合入全程逐段只推工作分支检查点，main 只在门禁全绿后一次推送；推 main 后 ls-remote 回读；GHCR/CI 只读登记，不本地构建 Docker 镜像、不部署。

## Gate0

| 项 | 实测 |
|---|---|
| 凭据 | `/work/credstage/.git-credentials` 复制到 `~/.config/git/credentials`，mode=0600，`credential.helper=store`；值不输出、不入文件/报告 |
| `git ls-remote <显式远端> HEAD refs/heads/main <候选> <预备>` | rc=0；`HEAD=main=94be2cfe2e13695772e28451a13b750d9e086628`；候选=`793f2975ed47c963be0c5128f0c4df1e04866c28`；预备=`4168bc40b7ae7fa0b375ae0b84b144eb1258371b`；本刀工作分支无回读行（尚不存在） |
| 工具链 | Node v22.23.4 / npm 10.8.2 / Python 3.13.18 / git 2.43.0 |
| 三方核对（骨架时点） | 候选祖先 rc=1、预备祖先 rc=1、`merge-base=17d62c0`（旧基）；main 自旧基仅 vault-keyfix 8 提交 → 未合入（详见终稿三方核对表） |

（seg0 骨架；合入执行、双侧对账、推 main 回读与 CI/GHCR 只读登记随段补齐。）

## seg1 · 三方核对定案 + 对当前 main 的 merge-tree 预演

骨架检查点：本报告 seg0 提交 `5cb1345` 已推 `merge/oa-p1r-merge-relay-20261206`，`ls-remote` 回读该分支=`5cb1345066c8cea54d9bd0fc8c6dc67a34f29f6b`、main 未动（仍 `94be2cf`）。

### 三方核对（合入状态定案：未合入）

| 核对面 | 实测 | 判定 |
|---|---|---|
| 祖先关系 | `merge-base(main,候选)=17d62c0`；候选 / 预备 / 本刀骨架对 main 的 `merge-base --is-ancestor` 均 **rc=1** | 未合入 |
| 合入提交 | main 自 `17d62c0` 的提交仅 vault-keyfix 8 个（`482381d..94be2cf`）；`git log --grep oa-p1r/P1残项/postmerge-residual` 于 main 无命中；`git cherry main 候选` 5 提交全为 `+`（无等价已合） | 无 P1 合入提交 |
| 报告登记 | main 树 `reports/` 无 `oa-p1r-*` / `oa-p1-postmerge-*` 文件；main 的 `wave3-app.tsx` 中 `__piSubRuntime`/`legacy-sub-` 等候选标记计数 0（候选侧 3 行） | 未登记、代码未入 |

### 对当前 main（94be2cf）的 merge-tree 预演（只读）

mergeprep 结论只对旧基 `17d62c0` 有效；main 已前进 8 提交（vault-keyfix，改动面与候选交集仅 `src/app/wave3-app.tsx`：main 侧 +50 行的 vault 写路径 hunk 与候选侧 D2 接线 hunk 不相交）。对新 main 重跑：

| 预演 | 结果树 | rc | 冲突 |
|---|---|---|---|
| `merge-tree main(94be2cf) × 源候选(793f297)` | `dae093feebca8eaed049ea20c22c60e0cb8320e7` | 0 | 0 文件 |
| `merge-tree main(94be2cf) × 预备(4168bc4)` | `86c938e6ef9a719c83fc2f10494272f47eae9028` | 0 | 0 文件 |
| `merge-tree main(94be2cf) × 本刀骨架(5cb1345)` | `b4f5288ae516f15355b0ddbcf39c0920c0165ac3` | 0 | 0 文件 |

### 合入方式定案

- 按 mergeprep §3.2 口径：以 `--no-ff` 合入本刀工作分支（其上含预备的等价重放 5 提交 + 预备报告 + 本报告），保留重放与证据提交边界，不 squash、不整文件 ours/theirs。merge-tree 对新 main 零冲突，**不做 rebase**（rebase 会全量改 hash 且无冲突收益；双侧门禁仍按本刀任务书对新 main 整轮重跑，不复用 mergeprep 旧基计数冒充）。
- `wave3-app.tsx` 若终合出现相邻 hunk，并存保留 vault-keyfix 写路径与 P1 的 `__piSubUsageSinkAttached`/`legacy-sub-`/`__piSubRuntime` 接线（预演已证当前无文本冲突，终合树须与 merge-tree 结果树一致，否则停手）。
- 串行纪律：合入前再次 `ls-remote` 核 main 未漂移（仍 `94be2cf…`）才许只推 main 一次；推送被拒（他人抢先）即停、重判状态，禁 force。

（seg1 检查点；seg2 双侧对账见下。）

## seg2 · 本地预合并 + 双侧对账（对当前 main 整轮重跑）

### 预合并（本地、未推 main）

- 再次 `ls-remote` 核 main 仍 `94be2cfe2e13695772e28451a13b750d9e086628` 后，本地以 `--no-ff` 合入工作分支尖 `613a3ea`，得预合并提交 `a4722158dda5143ecfa38d3c3f395eb444a5b9bb`（父：`94be2cf` + `613a3ea`），树 `295f5fca0c588e5986c4b977555b4800811f46fc` **与 seg1 的 merge-tree 结果树逐字节一致**，零冲突。该提交仅作受测载体；seg2 报告写定后，终推的 merge 提交以 seg2 后工作尖为第二父重建，终树相对受测树仅差本报告 seg2 段（终稿在工作分支补记实际 merge 提交与终树，并验非报告文件 diff 为空）。
- 双工作树：main 侧 detached `94be2cf`（树 `f6d47931ebe6a0b0c8f7475703ccb479ec227a95`），合入侧 detached `a472215`（树 `295f5fca…`，1315 / 1349 文件）。两侧 `package.json`（sha256 `48b4086f…`）、`package-lock.json`（`b512dbc7…`）、跑器 `tests/run_oa_wave3_full_suite.sh`（`1f4aa2da…a9846`）逐字节一致；`npm ci`（273 包，rc=0）装于合入侧，main 侧软链复用。合入侧非报告 diff 面恰为候选代码 6 文件：`public/assets/index-9ef2b59f40.js`、`scripts/patch_subagent_usage_rec.py`、`src/app/wave3-app.tsx`、`src/providers/subagentUsage.ts`、`tests/providers_subagent_usage.test.ts`、`tests/subagent_usage_rec_backtest.py`。

### typecheck 与定向（合入侧）

| 门 | main `94be2cf` | 合入侧 `a472215` |
|---|---|---|
| `npm run typecheck:app` | rc=0，0 诊断（217 s） | rc=0，0 诊断（171 s） |
| `node scripts/probe_pi_retry_taxonomy.mjs` | — | **17/17 PASS**，rc=0 |
| `python3 tests/subagent_usage_rec_backtest.py` | — | **ALL PASS（13/13）**，rc=0 |
| `python3 tests/session_entries_v49_backtest.py --js public/assets/index-9ef2b59f40.js --baseline-js tests/fixtures/legacy-index/index-96f833cf00.js` | — | **67/67 PASS**，rc=0 |

### 双侧全量（同跑器、同 Node v22.23.4、隔离 OUT）

| 项 | main `94be2cf` | 合入侧 `a472215` |
|---|---|---|
| tests / pass / fail / skipped | **634 / 633 / 0 / 1** | **639 / 638 / 0 / 1** |
| 本地日志（字节 / sha256 前缀） | 151547 / `11ac372e21e0…` | 152377 / `249e5ad1f2ba…` |
| 全程耗时 | 821 s | 540 s |

逐名对账（解析 TAP 的 `ok/not ok N - <name>` 全名集）：

| 集合 | 结果 |
|---|---|
| 失败集对称差（main △ 合入侧） | **∅（0）**——两侧失败集均为空 |
| skip 集对称差 | **∅（0）**——两侧同名同 1 项：`A4 R-c: an evicted value must not reach the mirror as plaintext [BLOCKED-CODEKNIFE]` |
| `only_main`（仅 main 有的测试名） | **∅** |
| `only_cand`（仅合入侧新增） | **5 例**，全为 D2 子代理用量面，与 mergeprep seg2 同名同集：`legacy direct result with rec.usage is recorded under a synthesised id`、`legacy direct result without usage still records nothing`、`subagentRunFromResult reads v26 registry and legacy direct shapes`、`wave3 services wire the subagent sink and wrap a host runtime`、`wave3 services without a host runtime still expose the sink` |

计数较 mergeprep 旧基（625→634）多出的 9 例是 main 前进的 vault-keyfix 新测试，两侧同列。**双侧对账判定：失败集逐名对称差 = 0，满足推 main 门禁。**

（seg2 检查点；seg3 终推与回读见下。）

## seg2b · main 漂移发现与停手重判（seg2 后、终推前）

- seg2 推 `c0d6095` 后的 `ls-remote` 回读发现 main 已漂移：`94be2cfe…` → **`c0b5e223f5fa41a1e32bd139f5027963d6808572`**。按纪律**未推 main、未抢写**，旧预合并 `a472215`（父为 `94be2cf`）作废，不作终推对象。
- 漂移内容：仅一笔直推 main 的 CI-only 测试修复 `c0b5e22 fix(oa-ci): K9 tamper flake …`，单文件 `tests/oa_vault_providerkey_write.test.ts`（+11/−1），无 src/bundle 改动。
- 重判：对新 main 复核候选 / 预备 / 本刀尖的祖先校验均仍 **rc=1**，`git diff` 交集（漂移文件 × 候选文件）为空 → **P1 仍未合入**，不是他人已合入。处置：对新 main `c0b5e22` 重建预合并 + merge-tree 预演，并**整轮重跑双侧 typecheck 与全量对账**（不复用 seg2 对旧 main 的计数推新 main）；终推前最后一刻再 `ls-remote` 核 main，若再漂移则停手重判，禁 force、禁抢推。

（seg2b 检查点；重跑结果见 seg2c。）

## seg2c · 会话迁移续推（旧租约中断，新租约接力）

- 中断事实：seg2b 后执行端会话迁移、旧租约传输中断（hostname `26c0e14ccc2c` → `fb4f7d79cbca`）；旧工作树与本地测试日志（`p1r-testlogs-*`、本地预合并提交）不随迁移，**以远端为准续推，不重做 seg0–seg2b**，本地日志证据在新租约整轮重演（下 seg2d）。
- Gate0 复发（新租约实测）：`/work/credstage/.git-credentials` → `~/.config/git/credentials`（0600、397 B，值未输出、未入库），`credential.helper=store`；`git ls-remote` 显式远端 **rc=0**：`main=c0b5e223f5fa41a1e32bd139f5027963d6808572`、源=`793f2975…`、预备=`4168bc40…`、本刀=`c20619979729ec2798f105882eaf6b5f626244eb`。工具链不变（Node v22.23.4 / npm 10.8.2 / Python 3.13.18 / git 2.43.0）。
- 取仓：独占重建 `/work/one-agent/p1r-merge-relay`，`git clone --filter=tree:0 --no-checkout` 检出 relay 分支 `c206199`；未 raw 全量 clone、未 `blob:none`、未 `fetch --all`。
- 续推点复核：候选 / 预备 / 本刀对当前 main 的祖先校验仍均 rc=1（未合入、无新漂移）；`merge-tree(main c0b5e22 × c206199)` 重演 **rc=0，结果树同为 `948bdcec7ed3d2a6c06c5d80597f521bbb86494e`**，与迁移前预测逐字节一致。后续在新租约重建本地预合并（同父母合同、同树）并跑双侧 typecheck + 定向 + 全量逐名对账，门禁全绿且终推前 main 未漂移才推 main 一次。

（seg2c 检查点；重演对账见 seg2d。）

## seg2d · 新租约重演双侧对账（基线 main `c0b5e22`）

- 预合并（本地测试载体）：`main(c0b5e22) --no-ff × 287b86d` → `36eb659a55f4f3cf8950b49a0648374cc8fb6978`，树 `e76dcd64b206666632202daaa1806a2526962737` = merge-tree 预测树。双工作树 detached 重建（1315 / 1349 文件），两侧 `package.json`/`package-lock.json`/跑器哈希同 seg2；合入侧 `npm ci` 273 包 rc=0，main 侧软链复用。

| 门 | main `c0b5e22` | 合入侧 `36eb659` |
|---|---|---|
| `npm run typecheck:app` | rc=0，0 诊断（183 s） | rc=0，0 诊断（178 s） |
| 定向（仅合入侧） | — | probe **17/17**、subagent backtest **ALL PASS 13/13**、oracle **67/67**、vault K9 套件 **9/9**（含 c0b5 修复面） |
| 全量 `run_oa_wave3_full_suite.sh` | **634 / 633 / 0 / 1**（711 s；日志 151069 B / sha256 `781c438e…`） | **639 / 638 / 0 / 1**（431 s；日志 152156 B / sha256 `c836f30b…`） |

逐名对账：失败集对称差 **∅**、skip 集对称差 **∅**（同名 1 项 BLOCKED-CODEKNIFE）、`only_main=∅`、`only_cand` 恰 5 例 D2（同 seg2 名单）。本对仅对基线 `c0b5e22` 有效。

## seg2e · main 二次漂移发现与停手（5508d80）

- seg2d 跑完、拟写终推段时 `ls-remote` 发现 main 再次漂移：`c0b5e22` → **`5508d80880a67e68aeead0acb9551702e0f07293`**。未推 main、未抢写；`36eb659` 预合并（父 `c0b5e22`）作废，不作终推对象。
- 漂移内容：dark-residual 合入一链 10 提交（`cb04f6b..5508d80`，含合并提交 `6eca8e2` 与 seg-final 文档提交），改动面 `src/index.js` + dark 测试两件 + 两份报告，与候选文件集**交集为空**；其报告载明 Actions run `47594515808`（head `6eca8e2`）success。
- 重判：候选 / 预备 / 本刀对新 main 祖先校验仍均 rc=1（P1 未被他人合入）；`merge-tree(5508d80 × 287b86d)` **rc=0，结果树 `709bc3b1b5c5956ec74ebb2096a3c1b32c82d17b`**。处置：对 `5508d80` 重建预合并并整轮重跑双侧门禁（seg2f），终推前最后一刻再核 main。

（seg2d/e 检查点；5508 对重跑见 seg2f。）

## seg2f · 对当前 main `5508d80` 的最终预合并与双侧对账

- 预合并（本地测试载体）：`main(5508d80) --no-ff × 7080b39` → `7138bd18dfe88ec610e66c52c3555158203aae1a`，树 `bcc915d5c0a1908ed4004d9436e50e7a281a0d21` = merge-tree 预测树（diff 面：dark 推进文件 × 候选文件交集为空，`src` 的 ts/tsx diff 为空）。终推时以本 seg2f 后工作尖为第二父按同合同重建 merge 提交，终树相对受测树仅差本报告 seg2f 段（seg3 补记实际终树并验非报告 diff 为空）。

| 门 | main `5508d80` | 合入侧 `7138bd1` |
|---|---|---|
| `npm run typecheck:app` | rc=0（37 s） | rc=0（60 s） |
| 定向（合入侧） | — | probe **17/17**、backtest **13/13 ALL PASS**、oracle **67/67**、vault K9 **9/9**、dark-residual **6/6** |
| 全量 | **640 / 639 / 0 / 1**（258 s；151881 B / sha256 `72e205a9…`） | **645 / 644 / 0 / 1**（183 s；152988 B / sha256 `08b7e1ad…`） |

逐名对账：失败集对称差 **∅**、skip 集对称差 **∅**（同名 1 项）、`only_main=∅`、`only_cand` 恰 5 例 D2（同前名单）。640 = 634 + dark 新增 6 例，两侧同列。测试期间及对账后 `ls-remote` 复核 main 仍 `5508d80…`。**满足推 main 门禁：失败集逐名对称差 = 0。**

（seg2f 检查点；seg3 终推回读见下。）
