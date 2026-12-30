# GAP-033 切片2合入（merge/gap033-slice2-20261206 → migration/colab-20261126）— 20261206

> 状态：终稿（seg3）。本刀为串行 main 写者合入刀，已 `--no-ff` 合入并 FF 推主头（推时点回读见 §8）；禁止部署，本刀未部署。
> 合入后第6步 HTTP 清单见 §9（沿用 3657 §6）；H 面由复验 lane 在合入后树上重跑，本刀不冒充其结果。

## 0. 落点与 Gate0

- 落点 hostname：`fb4f7d79cbca`
- 显式远端：`https://github.com/stickland1101/newapi.git`（不从租约文件推断远端；租约 `/work/newapi` 不是 git 工作树）
- 独占克隆目录：`/work/newapi/slice2-merge-0750`（seg0 前不存在，本刀新建，未复用他人目录）
- 取仓方式：`--filter=tree:0 --no-checkout` + sparse-checkout cone（`reports src tests scripts public tools .github tmp`）；禁止 `blob:none`、禁止无界 `ls-tree` 展开、所有 git/网络命令 `timeout` 包裹。
- Gate0：`mkdir -p ~/.config/git`；复制 `/work/credstage/.git-credentials` 到 `~/.config/git/credentials` 并 `chmod 600`，`credential.helper=store` 已设；`timeout 60 git ls-remote https://github.com/stickland1101/newapi.git HEAD` rc=0（回读 `5ede693ac72af1ea59cf9bb0943f86ec382e1b87 HEAD`）。凭据值从未写入 prompt/报告/转录。

## 1. 三方头与漂移（ls-remote 实测，seg0 时点）

| 对象 | 分支 | 头 |
|---|---|---|
| 当前主头锚 | `migration/colab-20261126` | `aceacd72eeb6a07f4eb25011c3899b437a5a6985` |
| 实施分支 | `migration/gap033-slice2-20261206` | `acfe70bb448cbc25d6fccf03e6f74910cb78b9e5` |
| 合入准备 conv 3657 | `prep/gap033-slice2-mergeprep-20261206` | `0f2a21a090fe90190be103109ab8b1f8198b4196` |
| 独立复验 conv 3618 | `verify/gap033-slice2-20261206` | `296ce9dd8aaf36390c9db77054bf24adeff5e007` |
| 本合入分支 | `merge/gap033-slice2-20261206` | seg0 前远端缺席（ls-remote 实测无此分支，本提交新建） |

- 漂移核：主头仍为锚 `aceacd7`，漂移 0；实施头仍为 `acfe70b`；3657 结论在漂移核层面仍适用，但合入前仍以现主头实测重演（rebase/merge-tree/双侧对账），不直接沿用旧数字放行推主头。
- 背景承接（3657 DONE / 3618 DONE）：全链候选 153/155 vs 基线 152/154 FAIL 名集对称差 0；1004 双侧 881/120/3 对称差全 0；D1–D5 复核成立；与 Q5 文件冲突面 0；串行建议切片2 先合。3618 HTTP 37/37。
- 实施文件面（`aceacd7..acfe70b`，6 文件）：`package.json`、`reports/newapi-gap033-slice2-20261206.md`、`src/auth/oauth_supplement.js`、`src/auth/step_up.js`、`tests/test_gap027_auth_supplement.mjs`、`tests/test_gap033_slice2_admin_unbind.mjs`。

## 2. 逐段计划（逐段 push 合入分支并 ls-remote 回读，不攒本地提交；禁止 plumbing 拼树）

| 段 | 内容 | 推主头门 |
|---|---|---|
| seg0 | 本骨架：Gate0、三方头、漂移、文件面、计划与验收门 | 只推合入分支 |
| seg1 | 实施分支 rebase 至现主头（预期 no-op；主头若已漂移先重跑双侧对账）；`merge-tree` 冲突面实测；`--no-ff` 合入实施头到合入分支；定向套件复跑 | 冲突须解决且定向全过才进 seg2；对称差非 0 停步 PARTIAL 不合入主头 |
| seg2 | 双侧全链 + 1004 同配方对账（基线现主头 vs 合入树），PASS/FAIL/SKIP 名集对称差；D1–D5 现树复核登记 | 双侧全链+1004 对称差全 0 才允许推主头 |
| seg3 | 推主头（合入分支 tip FF 至 `migration/colab-20261126`）、`ls-remote` 回读新头、推后定向复跑；终稿含冲突面、双侧数字、合入后第6步 HTTP 清单（沿用 3657 §6） | 回读+复跑通过才报 DONE |

## 3. 验收门（本刀）

| # | 门禁 | 判据 | seg0 时点 |
|---|---|---|---|
| G0 | Gate0 | 见 §0，rc=0 才继续 | PASS |
| M1 | rebase / 冲突面 | rebase 至现主头结果登记；`merge-tree(main, impl)` 与实际 `--no-ff` merge 冲突清单以现主头实测为准；与 Q5 文件冲突面登记 | 待 seg1 |
| M2 | 定向套件（合入树） | `test_gap033_slice2_admin_unbind` 6/6、`test_gap033_oauth_subset` 10/10、`test_gap027_auth_supplement` 12/12、`test_authz_gap024` 17/17、`test_gap029_2fa_admin` 19/19，皆 rc=0 | 待 seg1 |
| M3 | 全链双侧 | 基线 154 段 vs 合入 155 段逐段实跑（非 `&&` 短路）；FAIL 名集对称差 = 0；除候选独有新段外 PASS 名集对称差 = 0 | 待 seg2 |
| M4 | 1004 双侧 | 同配方双侧（`backtest.py --mode local --no-reseed` 口径，端口/.wrangler 隔离）；PASS/FAIL/SKIP 三名集各自对称差 = 0 | 待 seg2 |
| M5 | 推主头回读 | 仅 M1–M4 对称差全 0 时推主头；`ls-remote` 回读新头 = 合入分支 tip（终稿同步时点） | 待 seg3 |
| M6 | 推后复跑 | 主头 tip 定向套件新鲜 rc=0、链位 155 段 | 待 seg3 |
| M7 | DB/provider 实时面 | 本地 wrangler/fake harness 不冒充生产 D1 行级与真实 OAuth provider 实时面；如实标注 NOT-TESTED/BLOCKED | 未验，不冒充 |

## 4. 合入后第6步 HTTP 清单承接

沿用 3657 报告 §6 清单（P1–P4 代码门禁 + H1–H14 HTTP 面，端点全集：`POST /api/user/login`、`GET /api/user/self`、`GET /api/verify/methods?scope=admin.user.binding.clear`、`POST /api/verify`、`GET /api/user/:id/oauth/bindings`、`DELETE /api/user/:id/oauth/bindings/:provider_id`、`DELETE /api/user/:id/bindings/:binding_type`）。终稿 §9 将全文登记清单与 NOT-TESTED 边界，并标注本刀已实测的 P 面与留待复验 lane 的 H 面；本刀合入面不以本地 harness 结果冒充实时面已验。

## 5. 卫生与自证（seg0）

- seg0 只写本报告一文件到合入分支 `merge/gap033-slice2-20261206`（基于 `aceacd7`）；未写主头、未改实施/准备/复验分支、未部署、未本地打包 Docker 镜像、未用 plumbing 拼树。
- 每段完成即推并 `ls-remote` 回读；主头漂移核在 seg1 入口与 seg3 推前各做一次。

## 6. seg1 — Rebase 预演、冲突面与 `--no-ff` 实际合入（合入分支）

| 项 | 结果 |
|---|---|
| seg1 入口漂移核 | `ls-remote` 主头仍 `aceacd72eeb6a07f4eb25011c3899b437a5a6985`、Q5 prep 仍 `e4329830920dab683039db06837e2e523dbdebaa`；`merge-base(main, impl)=aceacd7`，impl 相对主头 +8/-0，主头无漂移（3657 数字不因漂移失效，但本刀仍 fresh 重跑双侧） |
| rebase 预演 | 本地临时分支 `tmp-rebase-check`（自 impl）`git rebase origin/migration/colab-20261126` 输出 `Current branch tmp-rebase-check is up to date` rc=0，HEAD 不变 `acfe70b`，树 `7f3f3c37d12beace6763356e5ac2b63e96e6f8bc`；预演后临时分支已删，未推、未改写实施远端分支 |
| MT-A `merge-tree(main aceacd7, impl acfe70b)` | rc=0，树 `7f3f3c37d12beace6763356e5ac2b63e96e6f8bc`，无冲突输出；与实施树逐字相等 |
| MT-B `merge-tree(seg0 708d3b3, impl acfe70b)` | rc=0，预测树 `68d6a352a587294d44f5311e14c1a780600f09de`，无冲突 |
| MT-C `merge-tree(impl acfe70b, Q5 prep e432983)` | rc=0，树 `6a2df5255173956c66858b6509a805d1209a4588`，无冲突（与 3657 MT-C 一致） |
| Q5 文件冲突面 | 实施 6 文件集与 Q5 prep 4 文件集（`reports/next1-q5-mergeprep-20261206.md`、`reports/q5-chainpin-20261206.md`、`tests/test_credential_scan_guard.mjs`、`tests/test_q5_groups_anon.mjs`）`comm -12` 为空；文件冲突面 0 |
| 实际 `--no-ff` merge | 合入分支上 `git merge --no-ff origin/migration/gap033-slice2-20261206`，merge 提交 `84dcce7ca4e7ace5f42ead6626b2fc1706d9ec36`，parents `708d3b3`/`acfe70b`，ort 策略干净合并，冲突=0，合并树 `68d6a352a587294d44f5311e14c1a780600f09de` 与 MT-B 预测逐字一致 |
| 合入 diff（`aceacd7..84dcce7`） | 7 文件：实施原 6 文件 + 本合入报告；`package.json` 链位 154→155（第 155 段 `test_gap033_slice2_admin_unbind.mjs` 末尾追加；152 `test_responses_claude_equiv`、153 `test_q5_groups_anon` 位置不变） |
| 回滚 | `git revert -m 1 84dcce7` 回 seg0 树 `f1d4dcf1b76d8ef48092399d2821bd92a24dca91`（代码面即 `aceacd7` 外仅本报告文件）；未执行，仅记录 |

合入树上定向套件新鲜复跑（本刀实跑）：

| 命令 | 结果 | rc |
|---|---|---|
| `node tests/test_gap033_slice2_admin_unbind.mjs` | 6 passed, 0 failed | 0 |
| `node tests/test_gap033_oauth_subset.mjs` | 10 passed, 0 failed | 0 |
| `node tests/test_gap027_auth_supplement.mjs` | 12 passed, 0 failed | 0 |
| `node tests/test_authz_gap024.mjs` | 17 passed, 0 failed | 0 |
| `node tests/test_gap029_2fa_admin.mjs` | 19 passed, 0 failed | 0 |

seg1 判据：rebase no-op、冲突面 0 文件、定向 6/10/12/17/19 全过，进 seg2 双侧全链+1004 对账（对称差非 0 则停步 PARTIAL、不推主头）。主头仍 `aceacd7` 未动。

## 7. seg2 — 双侧全链 + 1004 对账（基线 `aceacd7` vs 合入树 `84dcce7`，本刀 fresh 同场重跑）

方法：基线与合入树（seg1 merge 提交 `84dcce7`，其后 seg1 docs 检查点不改代码面）各用独立 git worktree（非 sparse、`GAP_E2E_BASE=` 空）；全链逐段实跑收集 rc（非 `&&` 短路，seg122/124 的 `$GAP_E2E_BASE` 空参形另以 shell 空参复核 rc=0）；1004 同配方顺序双跑（基线 :8899、合入 :8898，端口跑毕回读 closed）。回测/全链覆写与删失文件（`reports/backtest-local.*`、`tests/fixtures/nq02/*`）只发生在临时 worktree，跑后已在 worktree 内复原、未入本仓提交（`node_modules`/`.wrangler`/`.dev.vars` 均未入提交）。

### 7.1 全链双侧对账

| 侧 | 段数 | rc=0 | rc≠0 段（逐名） |
|---|---|---|---|
| 基线 `aceacd7` | 154 | 152 | 152 `tests/test_responses_claude_equiv.mjs` rc=1；153 `tests/test_q5_groups_anon.mjs` rc=1 |
| 合入 `84dcce7` | 155 | 153 | 152 `tests/test_responses_claude_equiv.mjs` rc=1；153 `tests/test_q5_groups_anon.mjs` rc=1 |

- **FAIL 名集对称差 = 0**（逐名机算）；PASS 名集对称差仅合入独有通过段 `tests/test_gap033_slice2_admin_unbind.mjs`（第 155 段）；无基线独有段。数字与 3657 结论（候选 153/155、基线 152/154）逐项一致。
- 继承红定性（本刀隔离复跑）：fixtures 复原后 `test_responses_claude_equiv` 双侧均 46/46 rc=0——链内红为 seg145 `test_credential_scan_guard` 删除 `tests/fixtures/nq02/*.golden.json`（4 文件）后的 ENOENT 级联伪影（Q5 链钉 lane 登记的预存 P2）；`test_q5_groups_anon` 双侧均 11 passed/1 failed，失败为 151 硬钉（基线 `got 154`、合入 `got 155`），预存问题（Q5 lane P1）。两段均与切片2 代码无关。
- 定向（合入树，见 §6）：6/10/12/17/19 全 rc=0；基线在全链同段（gap033_oauth_subset seg139 等）同 rc=0，`test_gap033_slice2_admin_unbind` 基线无此文件（新增段，符合预期）。

### 7.2 双侧 1004 对账（legacy 同配方，与 3657 §4.3 同构）

配方（两侧同序）：`npm ci --ignore-scripts` → 新鲜 `.wrangler` → `.dev.vars` 仅 dummy `JWT_SECRET`（与 `backtest.py` 默认 oracle 值对齐）→ `wrangler d1 execute newapi-db --file schema.sql --local` → `python3 scripts/seed.py --local --reset` → `wrangler dev --local` → `python3 tests/backtest.py --mode local --no-reseed --base http://127.0.0.1:<port>`（backtest 进程 rc=1 为 legacy 环境类 FAIL 既存，两侧相同）。

| 侧 | 端口 | total | PASS | FAIL | SKIP | backtest rc |
|---|---|---|---|---|---|---|
| 基线 `aceacd7` | 8899 | 1004 | 881 | 120 | 3 | 1 |
| 合入 `84dcce7` | 8898 | 1004 | 881 | 120 | 3 | 1 |

- **PASS/FAIL/SKIP 三类名集对称差全 = 0**（由两侧 `backtest-local.json` 机器复算，非人工抄数），且 PASS 名单逐序一致；无类别迁移、无新增 FAIL。绝对数 881/120/3 与 3657/3618 同配方数一致（与实施报告 887/114/3 的差异为跨时点环境类项、双侧同步移动），按双侧增量 0 判绿，不宣称 1004/1004。两侧 worker 均已关闭，端口回读 closed（curl rc=7）。

### 7.3 D1–D5 复核承接

合入树代码面与实施树逐字一致（`git diff acfe70b..84dcce7` 仅本合入报告一文件），故 3657 §4.4 对 D1–D5 的复核结论（D1 可接受、D2/D3 无绕过、D4 语义无偏离、D5 仍成立）在现树上代码事实不变；本刀定向/全链新鲜结果（`test_gap033_slice2_admin_unbind` 6/6 含层级拒绝不消费 proof、审计 `verification_method` 断言）与该结论一致。本刀未重跑 3657 的一次性 HTTP 探针脚本（其结论与 HTTP 清单承接见 §8），不以此冒充新的 D 探针实测。

seg2 判据：全链 FAIL 对称差 0、1004 三类名集对称差全 0，满足推主头门禁，进 seg3。

## 8. seg3 — 推主头、回读、推后复跑与终判

| 项 | 结果 |
|---|---|
| 推前回读 | `migration/colab-20261126`=`aceacd72eeb6a07f4eb25011c3899b437a5a6985`（无漂移），合入分支=`c0b5a4dde7683508d78f101abdc31f30428c4bb0`（seg2 检查点）；`aceacd7` 为合入分支祖先（FF-OK，`merge-base --is-ancestor` rc=0） |
| 主头推送 | FF `aceacd7..c0b5a4d`（含 seg0 `708d3b3`、merge `84dcce7`、seg1 检查点 `48d5dee`、seg2 检查点 `c0b5a4d`），未 force-push |
| 推时点回读 | `ls-remote`：主头=合入分支=`c0b5a4dde7683508d78f101abdc31f30428c4bb0`（树 `89630546cab5bf1652d47de14925601b8a6ca81f`）；实施 `acfe70b`、准备 `0f2a21a` 未变 |
| 推后定向复跑（主头 tip `c0b5a4d` 本地树新鲜） | `test_gap033_slice2_admin_unbind` 6/6 rc=0；`test_gap033_oauth_subset` 10/10 rc=0；`test_gap027_auth_supplement` 12/12 rc=0；`test_authz_gap024` 17/17 rc=0；`test_gap029_2fa_admin` 19/19 rc=0；链位仍 155 段 |
| 收口同步 | 本终块为 docs-only 提交，以同一提交 FF 同步推合入分支与主头（双头相等 by construction）；推后 `ls-remote` 回读见交付回复（本报告内不自引用本提交哈希） |
| 回滚 | 在主头 `git revert -m 1 84dcce7` 回 seg0 树 `f1d4dcf1b76d8ef48092399d2821bd92a24dca91`（代码面即回 `aceacd7` 外仅合入报告差异），再按需 revert 检查点 docs；未执行，仅记录 |
| 范围合规 | 只写 `merge/gap033-slice2-20261206` 与（门禁通过后）`migration/colab-20261126`；实施/准备/复验/Q5 分支未碰（推前推后回读核未动）；未部署；未本地打包 Docker 镜像；显式远端全程使用；未用 plumbing 拼树（实际 `git merge` 的 ort 合并树与 `merge-tree` 预测逐字一致） |

门禁终判（对 §3 验收表）：M1 PASS（rebase no-op、冲突面 0 文件、Q5 交集 0）、M2 PASS（合入树定向 6/10/12/17/19）、M3 PASS（全链基线 152/154 vs 合入 153/155，FAIL 名集对称差 0）、M4 PASS（1004 双侧 881/120/3，三类名集对称差全 0）、M5 PASS（seg3 FF 推主头并回读）、M6 PASS（推后定向新鲜全过、链位 155）、M7 未验如实标注（见 §9 NOT-TESTED 边界；本地/fake 面不冒充生产 D1 行级与真实 OAuth provider 实时面）。

## 9. 合入后第6步验证清单（沿用 3657 §6，含本刀实测标注）

前提口径：合入完成且 `ls-remote` 回读主头含 `acfe70b` 代码树（本刀推主头时点主头=`c0b5a4d`，终稿同步后双头为本终块提交，代码面与 `84dcce7` merge 树一致、仅本报告 docs 差异）；取仓仍 `--filter=tree:0` + sparse 起始、逐条显式 fetch，凭据不入仓。全链口径同 §7（非 sparse 工作树、`GAP_E2E_BASE=` 空、逐段实跑收集 rc）。被测面为本地 wrangler + fake/本地 D1 harness（LOCAL 帽子口径）；真实生产 D1 行级状态与真实外部 OAuth provider 实时面列为 **NOT-TESTED/BLOCKED**，不得由 HTTP 200 推断。

### 9.1 代码与定向门禁（本刀已实测项标 ✔，余为复验 lane 口径）

| # | 项 | 判据 | 本刀状态 |
|---|---|---|---|
| P1 | 主头落点 | `ls-remote` 主头含合入提交链（seg0→merge `84dcce7`→seg1/seg2 检查点），代码树=`68d6a352...`（merge 提交树）；实施/准备分支未被改写 | ✔（§8 回读；实施 `acfe70b`、准备 `0f2a21a` 未变） |
| P2 | 定向五套件 fresh | `test_gap033_slice2_admin_unbind` 6/6、`test_gap033_oauth_subset` 10/10、`test_gap027_auth_supplement` 12/12、`test_authz_gap024` 17/17、`test_gap029_2fa_admin` 19/19，皆 rc=0 | ✔（合入树 §6 + 推后 §8 双测全过） |
| P3 | 全量链 | 155 段逐段实跑：153 rc=0；失败仅允许两段继承红且须逐名登记（152 `test_responses_claude_equiv` 级联伪影、153 `test_q5_groups_anon` got 155），出现任何其它红即停步 | ✔（§7.1 双侧同口径：基线同两段红、对称差 0） |
| P4 | 1004 同配方 | 合入后主头与合入前基线 `aceacd7` 同配方各跑一次：PASS/FAIL/SKIP 名集对称差 = 0（参考 881/120/3），回测覆写文件跑后复原 | ✔（§7.2：三类名集对称差全 0、逐序一致） |

### 9.2 HTTP 面端点清单与判据（承 conv 3618 的 37 项 transcript 面，合入后由复验 lane 逐项重跑；本刀未重跑 H 面，不冒充）

种子：admin 操作员、低层级目标用户 T（custom 绑定 P 及另一绑定 Q、github 内置绑定）、同级 peer 管理员、目标 admin（层级拒绝用）。proof 在流程内签发-消费，token/cookie/口令不入留仓 transcript。

| # | 端点与动作 | 预期判据 |
|---|---|---|
| H1 | `POST /api/user/login`（admin/peer/T 各一） | 200，session cookie 可用 |
| H2 | `GET /api/verify/methods?scope=admin.user.binding.clear` | 200，methods 含 password（及 session） |
| H3 | `GET /api/verify/methods?scope=no.such.scope` | 400 `SECURITY_CONTEXT_INVALID` |
| H4 | `POST /api/verify` scope=`admin.user.binding.clear`，context 五种非法形：双字段同现、皆缺、额外字段、binding_type 33 字符、`user_id=0` | 各 400 `SECURITY_CONTEXT_INVALID`，无 proof_token，下游绑定不变 |
| H5 | `DELETE /api/user/:id/oauth/bindings/:provider_id`（admin，**无** `X-Security-Proof`） | 403 `SECURITY_PROOF_REQUIRED`；绑定 P 保留 |
| H6 | 同上，携 `account.binding.unbind` scope 的 proof | 403 `SECURITY_PROOF_SCOPE_MISMATCH`；P 保留 |
| H7 | 同上，携 context 为其它 provider / 其它 user 的本 scope proof | 403 `SECURITY_PROOF_CONTEXT_MISMATCH`；P、Q 完好 |
| H8 | peer（同级）先经 `POST /api/verify` 取其对 admin 目标的 proof，再调 H5 路径 | 403 `same or higher level`（层级拒绝）；目标绑定保留；peer 的 nonce 行**未被消费**（本地 D1 面核查 count≥1，即 3618 的 D1 检查项） |
| H9 | 未认证调 H5；低层级用户调 H5 | 401；403 权限门禁（`user:write`，在 proof 校验前），绑定不变 |
| H10 | admin 以正确 context 签发后调 H5 正确删除 P | 200 `success=true`；`GET /api/user/:id/oauth/bindings` 列表无 P、Q 保留 |
| H11 | 重放 H10 已消费 proof 删 Q | 403 `SECURITY_PROOF_CONSUMED`；无重复清理/审计 |
| H12 | 按类型面：无 proof 调 `DELETE /api/user/:id/bindings/:binding_type`；错 type 的 proof 调 github 清除；非法类型 `notatype` 调清除 | 依次 403 `SECURITY_PROOF_REQUIRED`、403 `SECURITY_PROOF_CONTEXT_MISMATCH`（github 列保留）、失败响应 `invalid binding type`（proof 前拒绝、不烧 proof） |
| H13 | 以规范化正确 proof（type 大小写/空白变体）调 `DELETE /api/user/:id/bindings/github` | 200 `success=true`；该内置列清除（本地 D1 面核查为空串），telegram 型同步删 custom 绑定若涉（如种子含）经列表确认 |
| H14 | D1/审计面（本地 D1 只读核查）：`user_oauth_bindings` 剩余集、`users` 内置列、`admin_audit` 中 `user.binding_clear` 行 | 剩余绑定恰为种子预期（3618 面为仅剩 Q）；审计行 detail 含 `"verification_method":"password"` 与目标键（`provider_id`/`binding_type`），无 proof token 标记；层级拒绝目标绑定行完好且 peer nonce 未消费 |

- 端点全集（合入后清单口径）：`POST /api/user/login`、`GET /api/user/self`、`GET /api/verify/methods?scope=admin.user.binding.clear`、`POST /api/verify`、`GET /api/user/:id/oauth/bindings`、`DELETE /api/user/:id/oauth/bindings/:provider_id`、`DELETE /api/user/:id/bindings/:binding_type`。
- 未验边界（沿 3618 NOT-TESTED）：线上部署环境 HTTP、真实 OAuth provider 授权全链与生产 D1 行级状态 NOT-TESTED；passkey 专用签发流、2FA/TOTP 签发路径的 HTTP 实测 NOT-TESTED（HTTP 面以 password 法覆盖，2fa/passkey/session 方法目录由 gap024/gap029 套件覆盖，passkey 须专用流为既有本地设计）。满足 P1–P4 与 H1–H14 后，复验 lane 方可报其自身第6步 marker；仅此面未验项不得冒充实时证据。
- 本刀与 H 面的关系：合入代码树与 3618 复验/3657 预演的候选代码树逐字一致（仅多本合入报告），故 H 面预期不变；但合入后 H 面须由复验 lane 在新主头树上 fresh 重跑方能报第6步结论，本刀不预判其结果。

## 10. 卫生与自证

| 段 | 提交 | push 后 ls-remote 回读 |
|---|---|---|
| seg0 骨架 | `708d3b3` | MATCH（合入分支新建） |
| seg1 `--no-ff` merge + 检查点 | merge `84dcce7`；检查点 `48d5dee` | MATCH；主头仍 `aceacd7` 未动 |
| seg2 双侧全链+1004 检查点 | `c0b5a4d` | MATCH；并于 seg3 作为 FF 推主头时点（`aceacd7..c0b5a4d`） |
| seg3 终稿（本提交） | HEAD（push 后回读见本 lane 终行输出的双头） | 主头=合入分支=本提交（by construction，终行复核） |

- 纪律自证：本刀只写合入分支 `merge/gap033-slice2-20261206` 与门禁通过后的主头 `migration/colab-20261126`；未改实施 `migration/gap033-slice2-20261206`、准备 `prep/gap033-slice2-mergeprep-20261206`、复验与 Q5 分支（逐段 ls-remote 回读核未动）；未 force-push；未部署；未本地打包 Docker 镜像（构建/回测只用本地 node/wrangler harness）；临时 worktree（基线/合入双侧回测与全链）跑后已移除，`node_modules`/`.wrangler`/`.dev.vars` 与回测覆写文件未入本仓提交。凭据值从未打印、从未写入仓库或本报告。
- 落点：hostname `fb4f7d79cbca`，独占目录 `/work/newapi/slice2-merge-0750`（tree:0 + sparse cone 取分支，全链/1004 前停用 sparse 取非 sparse 工作树，与基线同口径）。
- marker 作用域：DONE 仅指本合入刀范围（seg0 骨架 + rebase/冲突面 + `--no-ff` 合入 + 双侧全链/1004 对账 + 推主头回读 + 推后定向复跑 + 本报告）完成，不代表已部署、生产 DB/provider 实时面已验或合入后第6步 H 面已由本刀重跑（见 §9）。

GAP033-SLICE2-MERGE-DONE
