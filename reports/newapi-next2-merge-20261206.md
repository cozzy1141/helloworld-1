# newapi NEXT-2 · POST /v1/edits 合入刀（merge/newapi-next2-merge-20261206 → migration/colab-20261126）— 20261206

> 状态：终稿（seg3）。本刀为串行 main 写者合入刀，本仓唯一写者（本 lane），已 `--no-ff` 合入并 FF 推主头（推时点回读见 seg3 节）；禁止部署，本刀未部署。
> 合入后第6步 HTTP 清单见 §9（承 3614 复验面）；H 面由复验 lane 在新主头树上重跑，本刀不冒充其结果。
> `--no-ff` 合入并 FF 推主头须在双侧对账对称差 0 后执行。禁部署、禁 force-push、禁本地打包。
> 之前试过独立复验法（conv 3614 DONE），这次改合入刀法；3614 数字仅作背景转录，本刀结论一律 fresh 重跑。

## seg0 · Gate0 与取仓（实测，无凭据值）

- 落点 hostname：`fb4f7d79cbca`
- 显式远端：`https://github.com/stickland1101/newapi.git`（不从租约文件推断远端；租约 `/work/newapi` 不是 git 工作树）
- 独占目录：`/work/next2-merge-20261206/repo`（本刀新建，未复用 mergeprep/slice2 等他人目录）
- Gate0：`mkdir -p ~/.config/git`；从 `/work/credstage/.git-credentials` 复制到 `~/.config/git/credentials`（0600 已回读 `stat 600`，大小与源一致未打印值），`credential.helper=store`、`gc.auto=0` 已设；凭据值从未打印、从未写入任何文件/报告。
- Gate0 自证：`timeout 60 git ls-remote https://github.com/stickland1101/newapi.git HEAD` rc=0，回读 `5ede693ac72af1ea59cf9bb0943f86ec382e1b87 HEAD`。
- 取仓方式：`git clone --filter=tree:0 --no-checkout --sparse --single-branch --branch migration/colab-20261126 <显式远端>` + 本地 `gc.auto=0` + cone sparse（`src tests scripts reports public tools tmp .github .pi`）后 checkout；`remote.origin.partialclonefilter=tree:0`、`promisor=true` 已回读。余分支按显式 ref 逐支 `git fetch --filter=tree:0 origin <ref>:<ref>`（实施/复验/准备三支）。未用 raw 全量 clone/fetch，未用 `blob:none`，未用 `fetch --all`。

## seg0 · 三方头、漂移与文件面（ls-remote + 本地实测）

| 对象 | 分支 | 头 |
|---|---|---|
| 当前主头锚 | `migration/colab-20261126` | `769d2c8f6fc2409f42e57c3be963536f90f3c5d3` |
| 实施分支 | `fix/newapi-edits-20261206` | `3e8317082332a3ff4edf3c12eb7f9649c7742664` |
| 独立复验 conv 3614 | `verify/newapi-next2-edits-20261206` | `58d9565507d34422537dafc446c6c8fc471d9852` |
| 合入准备 lane | `prep/next2-edits-mergeprep-20261206` | `0ce8fd824b437551f0adb65db70d7b135919b705`（含 seg2 定向检查点，非本刀结论） |
| 本合入分支 | `merge/newapi-next2-merge-20261206` | seg0 前远端缺席（ls-remote 实测无此分支，本提交新建）；基于 `769d2c8` 切出 |

- 漂移：主头仍为任务锚 `769d2c8`（切片2合入 `84dcce7` 之后第 3 代检查点 `769d2c8`），漂移 0；实施头仍为 `3e83170`；3614 时主头为 `aceacd7`。
- `merge-base(main, impl) = aceacd72eeb6a07f4eb25011c3899b437a5a6985`（3614 时主头）。
- `main..impl` = 6 提交：`c588140 70255ca 6456da8 7724f91 8f068c1 3e83170`。
- `impl..main` = 13 提交（gap033-slice2 系列，`793350a 68e24ed fd1ab4b b1ab417 746429f 5d66769 788ebff acfe70b 708d3b3 84dcce7 48d5dee c0b5a4d 769d2c8`，顺序以 `git log` 为准）。
- `impl..verify3614` = 3 提交（`2dcd6e4 5208a72 58d9565`），`verify..impl` = 0，即复验分支是实施直系后代、代码面未改（仅复验报告+evidence）。
- 文件面：`base..main(769d2c8)` 改 7 文件、`base..impl(3e83170)` 改 10 文件，交集仅 `package.json` 1 文件（`git diff --name-status` 实测）。
- `package.json` 链位：`aceacd7` 154 段；主头 `769d2c8` 155 段（尾加 `test_gap033_slice2_admin_unbind.mjs`）；实施 `3e83170` 155 段（尾加 `test_edits.mjs`）；预演合入并集应为 156 段（主头尾段保留，其后接 edits 段），seg1 以 fresh 解法核验为准。

### 背景转录（非本刀 fresh 结论，作双侧配方对照）

- 实施（`reports/newapi-next2-edits-20261206.md` @ `3e83170`）：定向 `test_edits.mjs` 29/29；双侧 `test:unit` 共同 154 段 rc 向量对称差 0（唯一非零双侧同存第 153 段 `test_q5_groups_anon` D2 stale）；1004 回测双侧均 1004/1004 PASS、FAIL 0、对称差 0（增强口径）。
- 独立复验 3614 DONE（`58d9565`）：定向 29/29、HTTP 36/36、1004 对称差 0；DB 直查面与 API-Testing-MCP 工具路径本身登记 NOT-TESTED（本刀 seg 终稿复核如实承接，不冒充已测）。
- 合入准备 lane（prep @ `0ce8fd8`）：merge-tree 冲突仅 `package.json`（双侧链尾追加）、rebase 到 `769d2c8` 单文件冲突并以并集追加解为 156 段、定向 fresh 全过。本刀不直接采信，seg1 将以现主头 fresh 重演 rebase 预演 + merge-tree + 实际 `--no-ff` 合入对账。

## seg0 · 本刀纪律与逐段计划（逐段 push 并 ls-remote 回读，不攒本地提交）

| 段 | 内容 | 推主头门 |
|---|---|---|
| seg0 | 本骨架：Gate0、取仓、三方头、漂移、文件面、计划与验收门 | 只推合入分支 |
| seg1 | rebase 预演（本地临时分支，禁 force-push 实施分支）：实施 6 提交重放到 `769d2c8`，冲突面逐项登记；`merge-tree(main, impl)` 预演与实际 `--no-ff` merge 在合入分支上执行，`package.json` 并集解法核验（保留主头链序、尾接 edits，156 段不重排不删段）；合入树定向复跑 | 冲突须逐项登记且解法核验、定向全过才进 seg2；对称差非 0 停步 PARTIAL 不合入主头 |
| seg2 | 双侧对账（同配方）：基线 `769d2c8` vs 合入树，全链 `test:unit` 逐段 rc 失败名集 + 完整 1004 回测 PASS/FAIL/SKIP 名集，失败名集对称差须 0，继承红逐名归因；定向集双侧对账 | 全链+1004 对称差全 0 才允许推主头 |
| seg3 | `--no-ff` 合入提交已在 seg1 产生（合入分支）；本段 FF 推主头（合入分支 tip → `migration/colab-20261126`，禁 force）、`ls-remote` 回读新主头、推后定向复跑；终稿含实际落点 hostname、双侧数字、新主头、回滚与合入后第6步清单 | 回读+复跑通过才报 DONE |

说明（rebase 与禁 force-push 的口径）：rebase 只在本地临时分支预演并登记冲突面，不 force-push 改写实施远端分支 `fix/newapi-edits-20261206`（远端头全程应仍为 `3e83170`，逐段回读核）；实际合入以合入分支上 `git merge --no-ff fix/newapi-edits-20261206` 完成，合并树代码面须与 rebase 预演树（除本报告外）逐字对账。禁止 plumbing 拼树。

## seg0 · 验收门（本刀）

| # | 门禁 | 判据 | seg0 时点 |
|---|---|---|---|
| G0 | Gate0 | 见上，`ls-remote HEAD` rc=0，凭据 0600，值未打印 | PASS |
| M1 | rebase / 冲突面 | rebase 至 `769d2c8` 冲突面逐项登记（预期仅 `package.json`，以 fresh 实测为准）；`merge-tree` 与实际 `--no-ff` 冲突清单对账；并集解法 156 段、无重排无删段 | PASS（seg1：三方冲突面一致，仅 `package.json`） |
| M2 | 定向套件（合入树） | `test_edits` 29/29、`test_gap035_model_whitelist` 47/47、`test_gap054_relay_pipeline` 13/13、`test_completions` 35/35、`test_images` 31/31、`test_image_edits` 4/4（3614/prep 口径分母，fresh 以实测为准），皆 rc=0 | PASS（seg1d 合入树 + seg3 推后主头 tip 双测同数全过） |
| M3 | 全链双侧 | 基线 `769d2c8` 155 段 vs 合入 156 段逐段实跑（非 `&&` 短路）；FAIL 名集对称差 = 0；继承红逐名归因（不宣称全绿冒充） | PASS（seg2.1：基线 153/155 vs 合入 154/156，FAIL 对称差 0） |
| M4 | 1004 双侧 | 同配方双侧（配方见 seg2.2，legacy 同配方）；PASS/FAIL/SKIP 三名集各自对称差 = 0 | PASS（seg2.2：双侧 881/120/3，三类名集对称差全 0、逐序一致） |
| M5 | 推主头回读 | 仅 M1–M4 对称差全 0 时 FF 推主头；`ls-remote` 回读新主头 = 合入分支 tip（终稿同步时点） | PASS（seg3：FF `769d2c8..a8007ad`，回读双头相等） |
| M6 | 推后复跑 | 主头 tip 定向套件新鲜 rc=0、链位 156 段 | PASS（seg3：主头 tip `a8007ad` 新鲜树定向全过、156 段） |
| M7 | NOT-TESTED 边界 | DB 直查面（logs/quota 逐行）与 API-Testing-MCP 工具路径本身如实 NOT-TESTED，不冒充已测；生产面不冒充 | 未验，如实标注（seg3/§9：DB 直查、MCP 工具路径、合入后 H 面重跑均留复验 lane，本刀不冒充） |

## seg1 · rebase 预演、merge-tree 与 `--no-ff` 实际合入（实测）

### seg1a · merge-tree 预演（rebase/actual merge 前）

| 项 | 结果 |
|---|---|
| MT-A `merge-tree(main 769d2c8, impl 3e83170)` | rc=1（有冲突），树 `211634de854cfc5509edbfc5817ec87a29edb520`，冲突文件仅 `package.json`：`CONFLICT (content): Merge conflict in package.json` |
| MT-B 同口径显式 `--merge-base=aceacd7` | rc=1，树同为 `211634de…`，冲突仅 `package.json`（复算一致） |
| MT-C `merge-tree(seg0 0095ca2, impl)`（实际合入预测） | rc=1，树 `6f770256501ded866fa5dcc5ec9f6ce296c9f905`，冲突仅 `package.json`；与合入树差异仅该冲突文件（含标记版） |
| 冲突性质 | 双侧均在 `test:unit` 长链尾追加一段：主头尾 `…test_q7_distributor_model_not_found.mjs && node tests/test_gap033_slice2_admin_unbind.mjs`，实施尾 `…test_q7_distributor_model_not_found.mjs && node tests/test_edits.mjs`（共同前缀至 q7 段，6148 字节同前缀已断言）；无其他文件冲突 |

### seg1b · rebase 预演（本地临时分支，只预演不推实施分支）

- 执行：临时分支 `tmp-rebase-check-next2`（自 `fix@3e83170`）`git rebase migration/colab-20261126 (769d2c8)`，重放实施 6 提交。预演后临时分支已删、从未推送；远端实施头 `3e83170` 全程回读不变（rebase 未改写远端，禁 force-push 遵守）。
- 停点：(1) `c588140` 干净、(2) `70255ca` 干净、(3) `6456da8` 在 `package.json` **单文件**冲突（`tests/test_edits.mjs` 新增干净），(4) `7724f91`、(5) `8f068c1`、(6) `3e83170` 干净重放，rebase rc=0。**无预演外冲突面。**
- 解法：解析冲突双行（共同前缀至 q7），取主头行并在闭引号前追加 ` && node tests/test_edits.mjs`；冲突标记清零、`package.json` JSON 解析通过、解析段数 = **156**（154 基线 + 主头 slice2 段 + edits 段），末 5 段序 `responses_claude_equiv, q5_groups_anon, q7_distributor_model_not_found, gap033_slice2_admin_unbind, edits`。无段重排、无删段。
- 重放映射（原 → 重放后）：`c588140→42709c6`、`70255ca→4034046`、`6456da8→ddbd4f8`（含解法）、`7724f91→73f38c5`、`8f068c1→e05b6f9`、`3e83170→2b15646`；重放树 `593804bb509da46692fdec2c040060e4648ff30d`。
- 树面核验：重放树 9 个非-package 实施文件 blob 与 `fix@3e83170` 及 prep@`0ce8fd8` 逐一相同；`package.json` blob 与 prep 相同、与实施/主头均不同（并集）；主头漂移文件（`step_up`、`oauth_supplement`、`test_gap033_slice2_admin_unbind`、`test_gap027_auth_supplement`）blob 与 `769d2c8` 逐一相同。

### seg1c · 实际 `--no-ff` 合入（合入分支上，ort 策略）

- 执行：合入分支（seg0 `0095ca2`）上 `git merge --no-ff fix/newapi-edits-20261206`，停点与 MT-C 预测一致：仅 `package.json` 冲突（其余 9 实施文件干净合入：`src/edits.js`、`src/relay/edits.js`、`src/index.js`、`tests/test_edits.mjs`、gap035/gap054 注册、`scripts/route_diff.py`、`reports/route-diff.md`、实施报告）。
- 解法与预演同一并集解法（保留主头链序、尾接 edits 段），JSON 解析通过、156 段、末段序同上、无重排无删段。
- merge 提交：`dcee16e9fc68585bfc992ad89448be7cca27042e`，parents `0095ca2`（seg0）/ `3e83170`（实施），树 `5efc919f64acf42338b5d38204677721154e7f0c`。
- 合入树对账：合入树与 rebase 预演树差异**仅** `reports/newapi-next2-merge-20261206.md`（本报告，A）；`769d2c8..dcee16e` 共 11 文件（实施 10 文件 + 本报告）；9 非-package 文件 blob 与实施/prep 相同、`package.json` 与 prep 相同，代码面与预演逐字一致。
- 回滚（未执行，仅记录）：合入分支/main 上 `git revert -m 1 dcee16e` 回 seg0 树（代码面即 `769d2c8` 外仅本报告），再按需 revert 检查点 docs。

### seg1d · 合入树定向 fresh 复跑（本刀实测）

| 命令 | 结果 | rc |
|---|---|---|
| `node tests/test_edits.mjs` | 29 passed, 0 failed | 0 |
| `node tests/test_gap035_model_whitelist.mjs` | 47/47 passed | 0 |
| `node tests/test_gap054_relay_pipeline.mjs` | 13/13 passed | 0 |
| `node tests/test_completions.mjs` | 35 passed, 0 failed | 0 |
| `node tests/test_images.mjs` | 31 passed, 0 failed | 0 |
| `node tests/test_image_edits.mjs` | 4 passed, 0 failed | 0 |
| `node tests/test_gap033_slice2_admin_unbind.mjs`（主头侧回归，并集未伤） | 6 passed, 0 failed | 0 |

seg1 判据：rebase/merge-tree/实际合入冲突面三方一致（仅 `package.json`）、解法核验 156 段、定向全过，进 seg2 双侧全链+1004 对账（对称差非 0 则停步 PARTIAL、不推主头）。主头仍 `769d2c8` 未动（本检查点提交后回读）。

## seg2 · 双侧对账（基线 `769d2c8` vs 合入树 `dcee16e`，本刀 fresh 同场重跑）

方法：基线与合入树各用独立 git worktree（detached、sparse 已停用、`GAP_E2E_BASE=` 空）；全链按 `package.json` 命令文本逐段以 `bash -c` 实跑收集 rc（非 `&&` 短路，段间不复原以复现真实链内相互作用，单段 timeout 300s）；结果逐段增量落外置 `results/`（不入仓），机算对账非人工抄数。回测/全链覆写与删失文件只发生在临时 worktree，跑后已在 worktree 内复原、未入本仓提交（`node_modules`/`.wrangler`/`.dev.vars` 均未入提交）。

### seg2.1 全链双侧对账（实测）

| 侧 | worktree 树 | 段数 | rc=0 | rc≠0 段（逐名） |
|---|---|---:|---:|---|
| 基线 | `769d2c8` | 155 | 153 | 152 `tests/test_responses_claude_equiv.mjs` rc=1；153 `tests/test_q5_groups_anon.mjs` rc=1 |
| 合入 | `dcee16e`（merge 提交） | 156 | 154 | 152 `tests/test_responses_claude_equiv.mjs` rc=1；153 `tests/test_q5_groups_anon.mjs` rc=1 |

- 按命令文本机算：共同段 155（基线全部段均在候选侧、顺序不变），候选独有段仅第 156 段 `node tests/test_edits.mjs`（rc=0）；共同段 rc 向量逐段一致，**FAIL 名集对称差 = 0**，PASS 名集对称差仅候选独有通过段，无基线独有段。总耗时基线 429.3s / 合入 613.4s（差主要在第 145 段 credential_scan_guard 的 111s/121s 时长抖动，非 rc 差异）。
- 继承红逐名归因（本刀隔离复跑）：
  - `test_responses_claude_equiv`（双侧链内 rc=1，尾行均为 `ENOENT open …/tests/fixtures/nq02/upstream-request-openai_responses_to_claude.golden.json`）：第 145 段 `test_credential_scan_guard` 以 `rmSync(tests/fixtures, {recursive:true, force:true})` 删除该目录 4 个 golden 文件后未复原，后续段读 fixture 触发 ENOENT 级联伪影（worktree 状态回读：恰 4 文件 ` D`，无其他改动）。fixtures 复原（`git checkout -- .`）后隔离复跑：双侧均 **46 passed, 0 failed, rc=0**。与 edits 代码无关，属预存链序伪影。
  - `test_q5_groups_anon`（双侧链内 rc=1；隔离复跑双侧均 11 passed / 1 failed rc=1）：唯一失败 `D2 wiring: … chain registered`，断言链长须 151，基线实长 155、合入实长 156（数字差正是本刀新增的 edits 段；基线在合入前已红）。同一测试名双侧同存，属预存 stale 钉（Q5 chainpin 独立 lane 处理），非 edits 代码引入的功能失败。
- 定向（合入树，seg1d）：edits 29、gap035 47、gap054 13、completions 35、images 31、image_edits 4、slice2 6 全 rc=0；基线在全链同段同 rc=0（gap033_slice2 第 155 段基线/候选均 rc=0，edits 段基线无此文件，符合预期）。

seg2.1 判据：全链 FAIL 名集对称差 0 通过。1004 双侧同配方对账见 seg2.2。

### seg2.2 双侧 1004 对账（legacy 同配方，与切片2 merge 刀同构）

配方（两侧同序）：在上述双侧 worktree 内 `npm ci --ignore-scripts`（wrangler **4.162.0**，两侧同版回读）→ 新鲜 `.wrangler` → `.dev.vars` 仅 dummy `JWT_SECRET`（与 `backtest.py` 默认 oracle 值对齐）→ `wrangler d1 execute newapi-db --local --file=schema.sql` rc=0 → `python3 scripts/seed.py --local --reset` rc=0 → `wrangler dev --local`（基线 `:18899`/inspector `:19899`，合入 `:18898`/`:19898`；选用该组端口因开跑时 `:8898`/`:9229` 已被他 lane workerd 占用，本刀未动他方进程）→ `JWT_SECRET=<dummy> python3 tests/backtest.py --mode local --no-reseed --base http://127.0.0.1:<port>`。回测覆写文件（`reports/backtest-local.*`）只发生在临时 worktree，结果副本存外置 `results/`，跑后 worker 已关（双侧端口 curl rc=7 复核、pid 已死）。

| 侧 | 树 | 端口 | total | PASS | FAIL | SKIP | backtest rc |
|---|---|---|---:|---:|---:|---:|---:|
| 基线 | `769d2c8` | 18899 | 1004 | 881 | 120 | 3 | 1 |
| 合入 | `dcee16e` | 18898 | 1004 | 881 | 120 | 3 | 1 |

- **PASS/FAIL/SKIP 三类名集对称差全 = 0**（由两侧 `backtest-local.json` 机器复算），且三类名单逐序一致；无类别迁移、无新增 FAIL。绝对数 881/120/3 与切片2 merge 刀在基线 `aceacd7`/合入树上的同配方数逐项一致；按双侧增量 0 判绿，不宣称 1004/1004（legacy 口径的 120 FAIL 为两侧同存的环境类既存项，backtest 进程 rc=1 双侧相同）。PASS 条目 detail 含时间戳等动态值，双侧 235 例条目全文不同，门禁按名集/序对账（与既有 lane 口径一致）。

seg2 判据：全链 FAIL 对称差 0（seg2.1）+ 1004 三类名集对称差全 0（seg2.2），满足推主头门禁，进 seg3。

## seg3 · 推主头、回读、推后复跑与终判（实测）

| 项 | 结果 |
|---|---|
| 推前回读 | `migration/colab-20261126`=`769d2c8f6fc2409f42e57c3be963536f90f3c5d3`（无漂移），合入分支=`a8007adacc3e2ead271b10bcdf8cd5004aff9ac3`（seg2.2 检查点）；`769d2c8` 为合入 tip 祖先（`merge-base --is-ancestor` rc=0，FF-OK） |
| 主头推送 | FF `769d2c8..a8007ad`（含 seg0 `0095ca2`、merge `dcee16e`、seg1 检查点 `04d1f64`、seg2.1 `1494b5f`、seg2.2 `a8007ad`），未 force-push |
| 推时点回读（新主头） | `ls-remote`：主头=合入分支=`a8007adacc3e2ead271b10bcdf8cd5004aff9ac3`（树 `a050a7052168a3f9c1897cee5bb2a1c64c00f597`）；实施 `3e83170`、复验 `58d9565` 未变 |
| 推后定向复跑（主头 tip `a8007ad` 新 worktree 新鲜树） | `test_edits` 29/29 rc=0；`test_gap035_model_whitelist` 47/47 rc=0；`test_gap054_relay_pipeline` 13/13 rc=0；`test_completions` 35/35 rc=0；`test_images` 31/31 rc=0；`test_image_edits` 4/4 rc=0；`test_gap033_slice2_admin_unbind` 6/6 rc=0；链位仍 156 段（末段 `test_edits.mjs`） |
| 收口同步 | 本终块为 docs-only 提交，以同一提交 FF 同步推合入分支与主头（双头相等 by construction）；最终主头哈希以推后 `ls-remote` 回读为准（见交付回复，本报告内不自引用本提交哈希）；推主头时点新主头为 `a8007ad`（上行） |
| 回滚 | 在主头 `git revert -m 1 dcee16e` 回 seg0 树（代码面即回 `769d2c8` 外仅本报告差异），再按需 revert 检查点 docs；未执行，仅记录 |
| 范围合规 | 只写 `merge/newapi-next2-merge-20261206` 与（门禁通过后）`migration/colab-20261126`；实施/复验/准备分支未碰（逐段 ls-remote 回读核：实施 `3e83170`、复验 `58d9565` 全程未变；准备分支他 lane 自行推进，本刀未写）；未部署；未本地打包 Docker 镜像；显式远端全程使用；未用 plumbing 拼树（实际 `git merge` 的 ort 合并树与 `merge-tree` 预测、rebase 预演树逐字对账见 seg1） |

门禁终判（对验收表）：M1 PASS（冲突面仅 `package.json`、并集 156 段）、M2 PASS（合入树及推后定向 29/47/13/35/31/4/6 全 rc=0）、M3 PASS（全链基线 153/155 vs 合入 154/156，FAIL 名集对称差 0，继承红逐名归因见 seg2.1）、M4 PASS（1004 双侧 881/120/3 legacy 同配方，三类名集对称差全 0、逐序一致）、M5 PASS（FF 推主头并回读，推时点新主头 `a8007ad`）、M6 PASS（推后定向新鲜全过、链位 156）、M7 未验如实标注（§9 NOT-TESTED 边界；DB 直查面、API-Testing-MCP 工具路径与合入后 H 面留复验 lane）。

## 9. 合入后第6步验证清单（承 3614 复验面，含本刀实测标注）

前提口径：合入完成且主头含实施代码树（本刀推主头时点主头=`a8007ad`，终稿同步后双头为本终块提交，代码面与 merge 提交 `dcee16e` 树一致、仅本报告 docs 差异）；取仓仍 `--filter=tree:0` + sparse 起始、逐条显式 fetch，凭据不入仓。被测面为本地 wrangler + fake/本地 D1 harness（LOCAL 口径）；真实生产面列为 **NOT-TESTED**，不得由本地结果推断。

### 9.1 代码与定向门禁（本刀已实测项标 ✔，余为复验 lane 口径）

| # | 项 | 判据 | 本刀状态 |
|---|---|---|---|
| P1 | 主头落点 | `ls-remote` 主头含合入提交链（seg0 `0095ca2` → merge `dcee16e` → seg1/seg2 检查点至 `a8007ad`），代码树=`5efc919f…`（merge 提交树）；实施 `3e83170`/复验 `58d9565` 未被改写 | ✔（seg3 回读；双头终稿同步见交付回复） |
| P2 | 定向七套件 fresh | `test_edits` 29/29、gap035 47/47、gap054 13/13、completions 35/35、images 31/31、image_edits 4/4、gap033_slice2 6/6，皆 rc=0 | ✔（合入树 seg1d + 推后主头 tip seg3 双测全过） |
| P3 | 全量链 | 156 段逐段实跑：154 rc=0；失败仅允许两段继承红且须逐名登记（152 `test_responses_claude_equiv` 级联伪影、153 `test_q5_groups_anon` stale got 156），出现任何其它红即停步 | ✔（seg2.1 双侧同口径：基线同两段红、对称差 0；隔离归因见 seg2.1） |
| P4 | 1004 同配方 | 合入后主头与合入前基线 `769d2c8` 同配方各跑一次：PASS/FAIL/SKIP 名集对称差 = 0（参考 legacy 881/120/3），回测覆写文件跑后复原 | ✔（seg2.2：三类名集对称差全 0、逐序一致） |

### 9.2 HTTP 面清单与判据（承 3614 的 36 项 transcript 面，合入后由复验 lane 在新主头树上逐项重跑；本刀未重跑 H 面，不冒充）

端点全集（3614 口径）：`POST /v1/edits`（本体 E01–E28）、`GET /v1/edits`（E24 非 200）、`POST /v1/chat/completions`、`POST /v1/completions`（相邻回归）、`GET /v1/models`、`POST /api/user/login`、`POST /api/token/`、`GET /api/user/self`（装配与 API 可见计费）。

| # | 面与动作 | 预期判据（3614 HEAD 实测转录，复验 lane 以 fresh 为准） |
|---|---|---|
| H1 | 合法 edits（模型/指令/输入组合、prompt 别名、n=0→1、n=128） | 200，`object:"edit"`，文本为确定性回显，usage 三段自洽非零 |
| H2 | 参数拒绝（n=129/1.5/true、缺 model/instruction、空白/非字符 instruction、input 对象型、temperature/top_p 越界、size `×`、stream 非布尔、未知模型、超长 instruction） | 各 400（size 情形含 `use 'x' instead` 提示），无计费递减（3614 隔离面：紧随的 400 请求 quota 递减 0） |
| H3 | 鉴权与词表（无鉴权/坏令牌、词表受限令牌他模型/允许模型） | 无鉴权/坏令牌 401；他模型 403 `permission_error`，允许模型 200 |
| H4 | 畸形 JSON、input 令牌数组接受、size `x` 接受、temperature/top_p 边界值 | 畸形 JSON 400，其余按 3614 口径接受并透传 |
| H5 | 流式 SSE（默认与 include_usage） | `edit` 帧 + usage 帧（当请求）+ `[DONE]` |
| H6 | API 可见计费（`/api/user/self` quota 前后差） | 合法请求按 usage 递减（3614 隔离面：usage 4+3=7 时递减 1），错误请求递减 0；DB 表逐行核对不在此面（见下 NOT-TESTED） |
| H7 | 相邻面回归（chat/completions、completions、models 鉴权探针） | 与 3614 同口径可用；基线对照面（合入前快照）合法 edits 应为 404（缺口对照由复验 lane 按其配方登记） |

- 未验边界（沿 3614 NOT-TESTED）：DB 直查面（logs/quota 表逐行 SQL 核对）——`NOT-TESTED`，边界：本刀与 3614 均无 DB MCP/直查工具面，仅 API 可见 quota 验证计费，不冒充 DB 已验；API-Testing-MCP 工具路径本身——`NOT-TESTED`（工具面未暴露实例，3614 以直连 request/assert 替代）；线上部署环境 HTTP 与真实上游渠道实时面——`NOT-TESTED`。满足 P1–P4 与 H1–H7 后，复验 lane 方可报其自身第6步 marker；仅此面未验项不得冒充实时证据。
- 本刀与 H 面的关系：合入代码面与 3614 复验/实施的候选代码面逐字一致（`src/edits.js`、`src/relay/edits.js`、`src/index.js` 等 9 文件 blob 与 `fix@3e83170` 相同；仅 `package.json` 链尾并集与主头 slice2 代码叠加），故 H 面预期不变；但合入后 H 面须由复验 lane 在新主头树上 fresh 重跑方能报第6步结论，本刀不预判其结果。另注：`tests/backtest.py` 内无 `/v1/edits` 用例，1004 为其他面回归网，edits 本体由专测与 H 面承担。

## 10. 卫生与自证

| 段 | 提交 | push 后 ls-remote 回读 |
|---|---|---|
| seg0 骨架 | `0095ca2` | MATCH（合入分支新建）；主头仍 `769d2c8` |
| seg1 `--no-ff` merge + 检查点 | merge `dcee16e`；检查点 `04d1f64` | MATCH；主头仍 `769d2c8` 未动 |
| seg2.1 全链检查点 | `1494b5f` | MATCH |
| seg2.2 1004 检查点 | `a8007ad` | MATCH；并于 seg3 作为 FF 推主头时点（`769d2c8..a8007ad`） |
| seg3 终稿（本提交） | HEAD（push 后双头回读见交付回复） | 主头=合入分支=本提交（by construction，终行复核） |

- 纪律自证：本刀只写合入分支 `merge/newapi-next2-merge-20261206` 与门禁通过后的主头 `migration/colab-20261126`；未改实施 `fix/newapi-edits-20261206`（全程 `3e83170`）、复验 `verify/newapi-next2-edits-20261206`（全程 `58d9565`）与准备分支（逐段回读核）；未 force-push；未部署；未本地打包 Docker 镜像（构建/回测只用本地 node/wrangler harness）；临时 worktree（基线/合入/推后三侧）跑后已移除，`node_modules`/`.wrangler`/`.dev.vars` 与回测覆写文件未入本仓提交，工作树终核干净。凭据值从未打印、从未写入仓库或本报告（Gate0 仅记路径/权限/回读哈希）。
- 落点：hostname `fb4f7d79cbca`，独占目录 `/work/next2-merge-20261206/repo`（tree:0 + sparse cone 取分支；双侧对账前停用 sparse 取非 sparse 工作树，与基线同口径）。
- 双侧数字总表：全链 基线 `769d2c8` 153/155 vs 合入 `dcee16e` 154/156（FAIL 名集对称差 0）；1004 legacy 双侧均 881/120/3（PASS/FAIL/SKIP 三类对称差全 0、逐序一致）。
- marker 作用域：DONE 仅指本合入刀范围（seg0 骨架 + rebase/冲突面 + `--no-ff` 合入 + 双侧全链/1004 对账 + 推主头回读 + 推后定向复跑 + 本报告）完成，不代表已部署、生产/DB 实时面已验或合入后第6步 H 面已由本刀重跑（见 §9）。

## seg 状态（终稿时点）

- seg0 Gate0+取仓+三方头+文件面+计划：**DONE**（本提交，push 后 ls-remote 回读合入分支头）。
- seg1 rebase 预演 + merge-tree + `--no-ff` 合入（`dcee16e`）+ 定向：**DONE**（见 seg1 节；本检查点提交后 push 回读合入分支头）。
- seg2 双侧全链+1004 对账 + 继承红归因：**DONE**（seg2.1 全链 FAIL 对称差 0 + seg2.2 1004 三类对称差全 0）。
- seg3 推主头回读 + 推后定向复跑 + 终稿：**DONE**（见 seg3 节；终稿提交同步双头后回读见交付回复）。

NEWAPI-NEXT2-MERGE-DONE
