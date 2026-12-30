# newapi · GAP-033 切片1合入（merge/gap033-slice1-20261205 → migration/colab-20261126）

- 任务：串行唯一 newapi 主头写者；GAP-033 切片1合入刀法（此前实施+独立复验已封板，本刀只做合入对账）。
- 显式远端：`https://github.com/stickland1101/newapi.git`（不从租约文件推断远端）
- 合入分支：`merge/gap033-slice1-20261205`（基于现主头 `776ef1d` 新建）
- 现主头（合入前回读）：`migration/colab-20261126` @ `776ef1d679a76ca11fb5f6b313edafb2a055e174`（Q7 合入后）
- 切片1实施头：`migration/gap033-slice1-20261205` @ `0eeeb5db8c21c3872a5fb8afb97bae2b0cdca4ab`（已封板，只读合入）
- 合入预备（3443）：`merge/gap033-slice1-mergeprep-20261205` @ `9927188afe259cba2c8bc2d38796d5e5db469461`
- 独立复验（3449）：`verify/gap033-slice1-20261205` @ `578dc4651987fd62b0e5d9b9c43ce42010d98198`（PARTIAL；A/B/C 新鲜全过、双侧 880/121/3 对称差 0，PARTIAL 唯一因 DB/provider 实时工具界，监督裁定合入条件满足）
- BASE（切片1 与旧主头共同祖先）：`23c94b98e98eb748a50a823519629ca744183eac`
- 切片2分支：不碰（`migration/gap033-slice2-prep-20261205`、`migration/gap033-nextslice-20261205` 只读回读核未动）

## Gate0（先做，失败即 BLOCKED）

状态：PASS。

- 凭据：已由暂存源复制到 `~/.config/git/credentials` 与 `~/.git-credentials`，两处 mode=600；`git config --global credential.helper store` 已设置。凭据值从未输出、从未写入本仓、未 cat `.git/config`。
- 显式远端回读：`git ls-remote <显式远端> HEAD refs/heads/migration/colab-20261126 …` rc=0；主头 `776ef1d`、实施头 `0eeeb5d`、预备头 `9927188` 与任务背景逐字一致；合入分支 `merge/gap033-slice1-20261205` 合入前不存在（本刀新建）。
- rclone：`/work/rclone-bin-stage/rclone` 在位，`RCLONE_CONFIG=/work/rclone-stage/rclone.conf` 在位，`listremotes` 返回 20 段。
- 取仓：只用 `--filter=tree:0 --sparse --no-checkout` 克隆后 cone sparse（`reports src tests scripts public tools .github tmp`）；未用 raw 全量 clone/fetch，未用 `blob:none`，未碰 `data/*`（sparse 无 data）。

## 0. seg0 骨架（本提交先推合入分支并 ls-remote 回读自证）

本段只落本报告骨架+验收表；不合实施头、不写主头。后续逐段单独提交、逐段 push 合入分支：

| 段 | 内容 | 推主头门 |
|---|---|---|
| seg0 | 本骨架：三头回读、3443 表承接、文件面与链位预期、逐段计划 | —（只推合入分支） |
| seg1 | 按现主头实测重演冲突面：`merge-tree(776ef1d, 0eeeb5d)` + 实际 merge 实施头（冲突清单以现主头实测为准）；合后 gap033 定向段复跑（10/12/19/17）与相邻门禁 | 冲突须已解决且定向全过才进 seg2 |
| seg2 | 双侧 1004 回测同配方对账：基线侧 `776ef1d` vs 合入侧（seg1 合并树），PASS/FAIL/SKIP 名集分别对称差；880/121/3 基线口径双记（历史口径与本刀新鲜口径并列，不得只报一侧） | 失败集等三类名集对称差=0 才允许推主头 |
| seg3 | FF 推主头 `migration/colab-20261126` → `ls-remote` 回读；推后定向段复跑；本报告终块收口（同样 FF 同步合入分支与主头） | 推后回读+复跑通过才报 DONE |

### 3443 预备表承接与 Q7 漂移订正

3443（@`9927188`）在旧主头 `23c94b9` 上实测：`merge-tree(23c94b9, 0eeeb5d)` rc=0 无冲突、三提交 rebase 恒等、`package.json` diff 空、链位 153 段（切片1 不改 `package.json`），并给出串行序规则「谁先合谁基于现主头，后合者重算」。Q7 已随后合入（主头 13 提交前移至 `776ef1d`，链位 153→154，Q7 段 `test_q7_distributor_model_not_found.mjs` 追加末段 seg154）。因此本刀不沿用旧锚数字，逐项以现主头实测重演：

| 项 | 3443 旧口径（`23c94b9`） | 本刀现主头实测预期（`776ef1d`，seg0 时点） | seg1/seg2 复核点 |
|---|---|---|---|
| `package.json` `test:unit` 链位 | 153 段 | 154 段（seg153 q5、seg154 q7） | 合入后仍 154（切片1 零改 `package.json`，不插段） |
| 文件面交叠 | 切片1 vs 主头无交叠 | name-status 实测仍不相交：切片1 改 `src/auth/step_up.js`、`src/auth/oauth_supplement.js`、两测试+实施报告；主头（Q6/Q7）改 `package.json`、`src/index.js`、`src/relay/pipeline.js`、新增 `src/relay_exhaustion.js`、`tests/test_q7_*.mjs`、Q7 报告 | seg1 merge 冲突清单以实际 merge 为准 |
| merge-tree 预演 | rc=0，无冲突 | `merge-tree(776ef1d, 0eeeb5d)` rc=0（无冲突输出），预测树 `694eeb46…`（seg0 报告文件入树后实际合并树会随之变化，seg1 按 seg0 树重算） | seg1 记录实际合并树与预测是否一致 |
| 1004 门禁 | 双侧 `23c94b9`/`0eeeb5d` 880/121/3，三名集对称差 0 | 本刀双侧改为现主头 `776ef1d` vs 合入树，同配方对账；880/121/3 作为历史基线口径双记，新鲜结果如实报（不预设全绿） | seg2 逐名集合机器对账，SymDiff≠0 不推主头 |

### 切片1文件面（合入范围，不扩围）

| 文件 | 处置 |
|---|---|
| `src/auth/step_up.js` | 注册 `account.binding.unbind` scope（`ACCOUNT_BINDING_UNBIND_SCOPE`） |
| `src/auth/oauth_supplement.js` | self 解绑消费 step-up proof + 最后登录方式守卫 + 陈旧绑定 409 + 条件删除检查；admin 分支零改动 |
| `tests/test_gap033_oauth_subset.mjs` | 10 例（含 proof 必需/scope/context、LAST_LOGIN_METHOD、409、重放、provider_id=0） |
| `tests/test_gap027_auth_supplement.mjs` | self 解绑改先取 proof（12 例）；admin 调用不变 |
| `reports/newapi-gap033-slice1-20261205.md` | 实施原报告，随合入原样保留 |

排除复核：SLICE-2（admin 解绑/按类型清除 step-up）、SLICE-3（通知真实化）、topup 端点、`src/billing/**`、新增端点、`package.json` 链位均不属于本切片；切片1 三提交 `fb28856`/`0f57541`/`0eeeb5d` 相对 `23c94b9` 线性。

### 验收表（本刀门禁）

| # | 门禁 | 判据 | seg0 时点 |
|---|---|---|---|
| G0 | Gate0 凭据/远端/rclone | 见上 Gate0 全 PASS 才开工 | PASS |
| M1 | 合入冲突面 | `merge-tree` + 实际 merge 冲突清单记录；有冲突须逐项解决并说明语义，不许静默覆盖 | PASS（seg1：冲突=0） |
| M2 | gap033 定向段 | 合入树上 `test_gap033_oauth_subset` 10/10、`test_gap027_auth_supplement` 12/12、`test_gap029_2fa_admin` 19/19、`test_authz_gap024` 17/17（与 3449 B 段同口径新鲜复跑） | PASS（seg1 新鲜） |
| M3 | 相邻链位 | 合入后 `test:unit` 仍 154 段；seg154 Q7 定向仍 rc=0（防合入误伤 Q7 树） | PASS（seg1：154 段，seg154 11/11） |
| M4 | 双侧 1004 对账 | 基线 `776ef1d` 与合入树同配方（独立 `.wrangler`/端口、seed、`backtest.py --mode local --no-reseed`）；PASS/FAIL/SKIP 三名集各自对称差=0 且无新增 FAIL；880/121/3 历史口径与新鲜口径双记 | PASS（seg2 双口径双记，对称差=0） |
| M5 | 推主头回读 | 仅 M4 对称差=0 时 FF 推 `migration/colab-20261126`；`ls-remote` 回读主头=合入分支 tip（推时点） | PASS（seg3：`776ef1d..f310006` FF） |
| M6 | 推后定向复跑 | 主头 tip 上 gap033 定向段（至少 10/12 两套件）新鲜 rc=0 | PASS（seg3：10/12/19/17+seg154） |
| M7 | DB/provider 实时面 | 远程/生产 D1 内部（nonce 单次消费行、条件 DELETE 行数、登录方式计数 SQL、enabled JOIN、审计行）与真实 OAuth provider 交换/投递：本地/fake 面不冒充实时面，如实标注未验（承接 3449 PARTIAL 边界；监督已裁合入条件满足，本刀不以此单独阻断合入，但不宣称已验） | 未验（REALTIME-BLOCKED，见 §3；不冒充） |

## 1. seg1 合入实施头（冲突面以现主头实测为准）

| 项 | 结果 |
|---|---|
| 文件面交叠复核 | 切片1-vs-`23c94b9` 文件集（5）与主头漂移集 `23c94b9..776ef1d`（8）交集为空（`comm -12` 0 行）；Q7 后锚漂移不产生交叠 |
| `merge-tree(seg0 eecd8e8, 0eeeb5d)` | rc=0，无冲突输出，预测树 `ad9c8e11c4283f4744723586f456c8e32684b9d3` |
| 实际 merge | `3400a24f15416519611163af152fc32d4c4a9183`，parents `eecd8e8`/`0eeeb5d`，ort 策略干净合并，冲突=0（无 union 手工编辑，切片1 与 Q7 语义原样保留），合并树=`ad9c8e11…` 与预测逐字一致 |
| 合入 diff（`776ef1d..3400a24`） | 6 文件：切片1 原 5 文件（报告新增、`oauth_supplement.js`/`step_up.js` 修改、两测试修改）+ 本合入报告；`package.json` 零改动 |
| 链位 | `test:unit` 仍 154 段（seg153 `test_q5_groups_anon.mjs`、seg154 `test_q7_distributor_model_not_found.mjs`） |
| 回滚 | `git revert -m 1 3400a24` 回 seg0 树 `9f67352a…`（代码面=BASE `776ef1d` 外仅本报告文件差异） |

合入树上定向段新鲜复跑（本刀实跑，非沿用 3449 历史结果）：

| 命令 | 结果 | rc |
|---|---|---|
| `node tests/test_gap033_oauth_subset.mjs` | 10 passed, 0 failed | 0 |
| `node tests/test_gap027_auth_supplement.mjs` | 12 passed, 0 failed | 0 |
| `node tests/test_gap029_2fa_admin.mjs` | 19 passed, 0 failed | 0 |
| `node tests/test_authz_gap024.mjs` | 17 passed, 0 failed | 0 |
| `node tests/test_q7_distributor_model_not_found.mjs`（seg154） | 11/11 passed | 0 |

seg1 已推合入分支并回读：merge 提交 `3400a24…` push 后 `ls-remote` 与本地一致；主头仍 `776ef1d` 未动（M4 对账前禁推主头）。

## 2. seg2 双侧 1004 同配方对账（880/121/3 基线口径双记）

对账对象：基线侧 `776ef1d`（现主头） vs 合入侧 `3400a24`（seg1 merge 提交，树 `ad9c8e11…`；其上 seg1 docs 检查点不改代码面，本段不用它作回测树）。两侧各自 archive-export 到租约外临时目录、独立 `.wrangler` 本地 D1、独立端口、worker 跑完即关端口，同配方逐项如下；用例名集合由两侧 `backtest-local.json` 机器复算（非人工抄数）。

### 2.1 主口径（Q7 合入同款增强配方，与 Q7 merge 报告配方同构）

- 依赖：`npm ci --ignore-scripts`（锁版 wrangler 4.162.0）装于基线侧，合入侧软链同一 `node_modules`（同二进制）；两侧 schema/migrate 常量取各自导出树内 `scripts/migrate.py`。
- D1：`wrangler d1 execute newapi-db --local --file schema.sql` → 合并迁移 SQL（由该侧 `migrate.py` 常量生成、两阶段 `wrangler d1 execute --file` 执行）：阶段一 TABLES 16 + INDEXES 43 = 59 条；阶段二缺失列 ALTER 仅 `task.poll_failures` 1/59（其余 58 列 fresh schema 已含）+ DATA_MIGRATIONS 2 条 + 标记插入 2 + `DELETE FROM abilities` + abilities 标记 = 7 条；合计 66 条，与 Q7 merge 报告的 66 条口径一致。→ `python3 scripts/seed.py --local --reset`。
- Worker：`wrangler dev --local`（基线 `:18891`/inspector `:19891`，合入 `:18892`/`:19892`），两侧 `.dev.vars` 逐键相同：dummy JWT（与 backtest 默认 oracle 值对齐）、伪 GitHub client id/secret、`GITHUB_OAUTH_MOCK=1`、`OAUTH_MOCK=1`、`EMAIL_VERIFY_ENABLED=true`、`EMAIL_MOCK=1`、`COOKIE_SECURE=false`、`SSRF_ALLOW_PRIVATE_IP=true`、`SSRF_ALLOWED_PORTS=`（空）。回测命令两侧同为 `JWT_SECRET=<dummy> python3 tests/backtest.py --mode local --no-reseed --base http://127.0.0.1:<port>`，跑毕关端口并回读确认 closed。
- 首跑透明记录：本刀先以 `python3 scripts/migrate.py --local` 逐条法跑基线侧，900s 超时停在 INDEXES 倒数第二条（最后 1 索引 + 空表数据迁移/abilities 未执行），该跑仍得 1004/1004 且 PASS 序与下述基线行逐序一致；为求迁移完整与双侧严格同配方，改用上述合并 SQL 法双侧完整重跑，下表为完整重跑结果（非超时跑）。

| 侧 | 树 | 端口 | total | PASS | FAIL | SKIP | rc |
|---|---|---|---|---|---|---|---|
| 基线 | `776ef1d` | 18891 | 1004 | 1004 | 0 | 0 | 0 |
| 合入 | `3400a24` | 18892 | 1004 | 1004 | 0 | 0 | 0 |

PASS 名集对称差=0（且逐序一致，1004=1004）、FAIL 对称差=0（空=空）、SKIP 对称差=0（空=空）；合入侧新增 FAIL=0。

### 2.2 基线口径双记（旧口径：880/121/3）

- 历史口径（3384 实施 / 3449 独立复验，旧基线 `23c94b9` vs 候选 `0eeeb5d`，配方=全新 `.wrangler`→`schema.sql`→`seed.py --reset`→`wrangler dev`→`backtest.py --no-reseed`，`.dev.vars` 仅 dummy JWT）：双侧均为 **880 PASS / 121 FAIL / 3 SKIP**，三名集对称差=0。121 条为环境类 FAIL（样本：`base_url rejected: port … is not allowed`、mock GitHub secret 未配等），非代码失败。
- 本刀新鲜旧口径复算（基线 `776ef1d` vs 合入 `3400a24`，同上旧配方、去 SSRF/mock 放行）：

| 侧 | total | PASS | FAIL | SKIP | rc |
|---|---|---|---|---|---|
| 基线 `776ef1d` | 1004 | 881 | 120 | 3 | 1 |
| 合入 `3400a24` | 1004 | 881 | 120 | 3 | 1 |

PASS/FAIL/SKIP 三名集各自对称差=0（逐序一致），无新增 FAIL。计数相对历史 880/121/3 双侧同漂移 1 例（881/120/3），漂移在基线侧同样出现、与切片1 无关（切片1 增量恒为 0）；rc=1 系旧口径环境 FAIL 既存（样本同上：端口不允许、mock secret 未配），按增量 0 判绿，不宣称旧口径全绿。

### 2.3 门结论

M4 PASS：主口径双侧 1004/1004 全绿且对称差 0，旧基线口径双记（历史 880/121/3 + 新鲜 881/120/3）对称差亦 0。满足「失败集对称差=0 才推主头」门禁，进 seg3。两口径 worker 均已关闭、端口回读 closed。回测覆写的 `reports/backtest-local.{json,md}` 只落在临时导出侧，未入本仓。

## 3. seg3 推主头、推后复跑与终判

| 项 | 结果 |
|---|---|
| 推前回读 | `migration/colab-20261126`=`776ef1d…`（无漂移），合入分支=`f310006…`（seg2 检查点）；`merge-base`=主头 tip、`--is-ancestor` FF-OK |
| 主头推送 | FF `776ef1d..f310006`（含 seg0 `eecd8e8`、merge `3400a24`、seg1 检查点 `a32f0bf`、seg2 检查点 `f310006`），未 force-push |
| 推时点回读 | `ls-remote`：主头=合入分支=`f310006d39407d9b289935866001f56088b65582` |
| 推后定向复跑（主头 tip `f310006` 本地树新鲜） | `test_gap033_oauth_subset` 10/10 rc=0；`test_gap027_auth_supplement` 12/12 rc=0；`test_gap029_2fa_admin` 19/19 rc=0；`test_authz_gap024` 17/17 rc=0；seg154 `test_q7_distributor_model_not_found` 11/11 rc=0；链位仍 154 段 |
| 收口同步 | 本终块为 docs-only 提交，以同一提交 FF 同步推合入分支与主头（双头相等 by construction）；推后 `ls-remote` 回读见交付回复（本报告内不自引用本提交哈希） |
| 回滚 | 在主头 revert `3400a24 -m 1` 回 seg0 树 `9f67352a…`（再按需 revert 检查点 docs）；代码面即回 `776ef1d`。未执行，仅记录 |
| 范围合规 | 只写 `merge/gap033-slice1-20261205` 与（门禁通过后）`migration/colab-20261126`；切片2 两分支（`gap033-slice2-prep-20261205` @ `61524d2e…`、`gap033-nextslice-20261205`）未碰（推前回读 slice2-prep 未动，推后终回读见交付）；未部署；显式远端全程使用 |

DB/provider 实时面终判（M7，如实标注）：

- **未验（BLOCKED-REALTIME）**：远程/生产 D1 的 `authz_proof_nonces` 行级单次消费、条件 DELETE 的 `meta.changes`、剩余登录方式计数 SQL、provider `enabled` JOIN、审计行，以及真实 OAuth provider 的授权/令牌/用户信息交换、回调与真实通知投递——本刀均未做受控实时只读核查，不从本地结果推断为已验。
- 已验范围仅限：本地 wrangler D1（miniflare sqlite）双侧 1004 回测（主口径 1004/1004、旧口径 881/120/3 对称差 0）与 fake-harness 定向段（10/12/19/17，含 proof 单次使用/CONSUMED、409、LAST_LOGIN_METHOD 的端点可见结果）。此边界承接 3449 PARTIAL 的唯一未验面；监督已裁定该工具界不阻断合入，本刀按裁定合入但不冒充实时已验。

终判：M1-M6 全 PASS（冲突=0、定向新鲜全过、双口径双侧对称差=0、主头 FF 回读一致、推后复跑全过），M7 实时面未验如实标注。故本合入刀报 DONE（合入面完成），其 DB/provider 实时未验边界以上述 BLOCKED-REALTIME 标注为准，不因 DONE 字样而视为实时已验。

NEWAPI-GAP033-SLICE1-MERGE-DONE
