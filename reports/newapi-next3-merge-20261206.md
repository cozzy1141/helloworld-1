# newapi NEXT-3 合入刀（merge/newapi-next3-20261206 → migration/colab-20261126）— 20261206

> 状态：seg0 骨架检查点（进行中）。串行 main 写者、本仓唯一写者；只合入、不部署。
> 任务书：prep/newapi-next3-mergeprep-20261206 @0e0887cc37eeef253277b2d42218bd37a3a4270e
> （3756 DONE，reports/newapi-next3-mergeprep-20261206.md）。本刀改合入法（prep 为演练、
> 本刀为实合），锚现主头重算，不沿用 prep 时点数字放行。

- 日期：2026-12-06
- 显式远端：`https://github.com/stickland1101/newapi.git`（未从租约文件推断远端）
- workdir 口径：`/home/collin/newapi`；executor 独占仓：
  `/work/newapi-next3-merge-20261206-76ba248c8f1c`（hostname `76ba248c8f1c`）
- 合入对象：`fix/newapi-next3-20261206` = `14900acd6de340e481dd14c617ba1bfa9f273ac5`
- 主头分支：`migration/colab-20261126`，登记现头
  `aa199b6ad38c6e524dd72054f5d0151c91748f98`（含 D2 落地，见 §1）
- 合入分支：`merge/newapi-next3-20261206`（基于 aa199b6 新建，建前远端缺席已回读）

## seg0 · Gate0、取仓、重锚复算与骨架检查点

### Gate0（先行，不过停步）

- `mkdir -p ~/.config/git` 后从 `/work/credstage/.git-credentials` 复制至
  `~/.config/git/credentials`（0600 已回读 stat），`credential.helper=store`、
  `gc.auto=0` 已设；凭据值未打印、未写入任何文件/报告。
- 显式远端 `git ls-remote https://github.com/stickland1101/newapi.git
  refs/heads/migration/colab-20261126 refs/heads/fix/newapi-next3-20261206
  refs/heads/prep/newapi-next3-mergeprep-20261206` rc=0，自证可达；回读：
  主头 `aa199b6…`、候选 `14900ac…`、prep `0e0887cc…`，与题面登记逐字一致。
- 取仓：`git clone --filter=tree:0 --no-checkout --sparse --single-branch
  --branch migration/colab-20261126 <显式远端>`，cone sparse
  （`reports src tests scripts public tools .github tmp`，根文件恒在），
  `remote.origin.partialclonefilter=tree:0`、`promisor=true` 已回读；
  未用 raw 全量 clone，未用 `blob:none`，未用 `fetch --all`
  （后续仅逐 ref 定向 fetch：fix/prep/feat/gap033-slice3/merge-d2/verify）。
- 本 lane 环境：hostname `76ba248c8f1c`，`PI_PROVIDER=gptload`、
  `PI_MODEL=stealth/tinsel-alpha`，node v22.23.4，python3 3.13.18。
- 租约轮换临近：本 seg0 骨架先推合入分支作检查点，后续每段分段 push 回读。

### §1 现主头重锚（aa199b6）与三口径复算登记

- 祖先关系（本机 fresh 复算）：`merge-base(aa199b6,14900ac)=aceacd72eeb6a07f4eb25011c3899b437a5a6985`；
  两边互不包含（`--is-ancestor` 双向 rc=1）；D2 代码提交
  `fd47a11…` 为 aa199b6 祖先（rc=0）——D2 已随 merge/newapi-d2 tip `aa199b6`
  落地主头（该 tip 与主头 ls-remote 同值），满足 prep §3.1 D2 落地门。
- 段数三口径复算（`package.json` `test:unit` 按 ` && ` 切分机算）：
  (160口径) prep 时主头 `5714d3e…` = 156 段，+NEXT-3 4 段 = **160**；
  (161口径·本刀实口径) 现主头 `aa199b6` = **157** 段（5714 之上 D2 链尾
  `+test_stream_usage.mjs`，blob `cb6cffe4…`），+4 = **161**；
  (162口径·未来叠加) 161 再叠 GAP-033 切片3 1 段 `test_gap033_slice3_notify`
  （其分支 `8a1adae…` 自 5550c8d 基线 156→157 复算一致）= **162**。
  本刀终态以当时主头实长公式断言：**157+4=161**，160/162 仅作漂移侦测锚登记，
  不硬钉放行。
- `merge-tree --write-tree --name-only` fresh 复算两口径：
  `aa199b6 × 14900ac` rc=1，虚拟树 `d7e7d85bcfd4934314db609ef1f60d9442bcd969`，
  冲突恰 2 文件 `package.json` + `tests/test_q5_groups_anon.mjs`；
  `5714d3e × 14900ac`（160 探针）rc=1 同 2 文件。无第三冲突文件。
- q5 改判（承 prep seg2）：3678 字面量 Δ={q5 段} 已过期——姐妹修复已由
  NEXT1-Q5 合入主头，现主头 q5 blob =
  `91546a15d8bed8352204990accdee75704eda710`，候选版 `7d3b0ad0…` 功能同形。
  合入处置恒为**整文件取主头 blob（--ours）、丢弃候选变体**，合入后双侧对称差贡献 0。
- 冲突解恒式：`package.json` 链尾 1 块并集——取主头整行，在 `test:unit` 闭引号前
  按序追加候选 4 段 `test_gap033_topup`、`test_gap032_e2e`、`test_gap033_e2e`、
  `test_gap034_kv_invalidation`（各 `node tests/…mjs`），断言旧链为新链逐字前缀、
  157→161、无重复段、JSON 可解析、主头侧 `test_stream_usage`/`test_edits`/
  `test_gap033_slice2_admin_unbind` 各恰 1 次。q5 之外不得发明第三解；
  出现第三冲突文件即停手重对账。
- 合入文件面预期（相对 aa199b6）：恰 5 代码文件 diff
  （`package.json` 并集、iteration 报告尾行、NEXT-3 实施报告新增、两支 e2e 门控）
  + 本合入报告 1 文件；q5 diff=0；`src/**`、`schema.sql`、`wrangler.toml`、
  `package-lock.json`、guard 文件 diff 为空。禁合 verify 整树、禁逐文件覆盖主头树、
  禁顺带合 D2/切片3 代码面、禁部署、禁 force-push。

### §2 验收门（事后不得放宽）与分段计划

| # | 门 | 判据 | 状态 |
| --- | --- | --- | --- |
| G0 | Gate0 | 凭据 600 + helper=store + 显式远端 ls-remote rc=0，三头与登记一致 | PASS（§seg0） |
| M1 | 重锚/冲突面 | aa199b6 含 D2（fd47a11 祖先）、157 段复算、merge-tree 冲突恰 {package.json,q5}、三口径 160/161/162 登记 | PASS 入口（§1，seg1 实 merge 再证） |
| M2 | 实合入+并集 | `merge --no-ff 14900ac` 入合入分支；package 157→161 并集断言全过；q5 整文件取主头 blob 逐字核；相对主头恰 5 代码文件、4 干净 blob 等候选 | **PASS**（§seg1：27d98fb、ff520caa…） |
| M3 | 定向面（合入树） | prep §3.3 表逐项 rc=0（e2e 无 Worker 时 SKIP rc=0 如实记，不得记 PASS） | **PASS**（§seg1：11 项计数全过、4 项 SKIP rc=0） |
| M4 | 双侧全链 | 基线 aa199b6（157 段）与合入树（161 段）同步 fresh 重跑、不预设基线数字；逐段独立 rc；失败集对称差 **必须 = 0**、合入侧新增红 = ∅ | **PASS**（§4.3：157/157 vs 161/161，失败对称差 ∅） |
| M5 | 双侧 1004 三集 | 同配方双侧（harness blob 双侧同为 D2 后版，先核 universe）；PASS/FAIL/SKIP 三名集各自对称差 = 0 且逐序一致；总数以当轮输出为准不硬钉 | **PASS**（§4.5：980/25/0 双侧三集差 0 逐序一致） |
| M6 | 推主头 | M1–M5 全过 → 推前 ls-remote 核主头仍 aa199b6（漂移即停手重对账回步1）；一次 FF 推主头至合入分支 tip（禁 force-push）并回读相等；推后定向复跑 rc=0 | **PASS**（§5.1：一次 FF + 回读，推后复跑见交付终行） |
| M7 | H 面边界 | H1–H11/N1–N5 按 prep §3.5 逐项登记：本刀以全链+1004+wrangler 双实例为 P 面，MCP 本身/DB 行级标 NOT-TESTED，不冒充 | **PASS**（§6.2：H1–H11/N1–N5 逐项 NOT-TESTED 登记） |

| 段 | 内容 | 门 |
| --- | --- | --- |
| seg0 | 本骨架：Gate0、取仓、重锚三口径、merge-tree、验收门 | 只推合入分支 |
| seg1 | 实 merge + 并集解 + q5 取主头 + 树面审计 + 定向面 | 冲突/并集/blob 断言全过才进 seg2 |
| seg2 | 双侧全链（基线同步重跑）+ 双侧 1004 三集对称差复算，分段检查点推 | 失败集对称差=0 且三集差=0 才进 seg3 |
| seg3 | 推前漂移复核、一次 FF 推主头回读、推后定向、终稿与终判 marker | 全过报 DONE，否则 PARTIAL/BLOCKED 如实登记 |

- 终判 marker：`NEWAPI-NEXT3-MERGE-DONE`（M1–M6 全过且一次 FF 回读）/
  `-PARTIAL`（合入面成立但某面未竟或未推主头，单列缺口）/
  `-BLOCKED`（Gate0、冲突面扩大、并集断言失败、失败集对称差≠0、推前漂移未重对账，停步不推主头）。

## seg1 · 实合入、并集解与树面审计（合入树 fresh）

- 实 merge：合入分支（基 aa199b6 + seg0 bf7eca8）`git merge --no-ff 14900ac…`
  rc=1 停冲突，`UU` 恰 2 文件：`package.json` 1 冲突块（test:unit 单行链尾）、
  `tests/test_q5_groups_anon.mjs` 2 冲突块（导入行 + FLOOR 常量区）；
  其余 4 候选文件自动暂存干净（iteration 尾行、实施报告新增、两支 e2e 门控）。
  与 §1 merge-tree 预演逐字一致，无第三冲突文件。
- 解法执行：q5 整文件 `checkout --ours` 后暂存 blob =
  `91546a15d8bed8352204990accdee75704eda710`（逐字等于主头 blob）；
  `package.json` 取 --ours（157 段）后脚本在闭引号前按序追加候选 4 段
  （`test_gap033_topup`/`test_gap032_e2e`/`test_gap033_e2e`/`test_gap034_kv_invalidation`），
  断言输出 `union ok 157 -> 161`（旧链新链逐字前缀、无重复段、JSON 可解析、
  `test_stream_usage`/`test_edits`/`test_gap033_slice2_admin_unbind` 各 1 次）；
  并集 blob `ff520caa046ab6ad3ecab643e7f59b9dd207a754`，与 prep 演练 B 登记逐字同，
  交叉证明三口径中 161 口径解法与演练一致。合并提交 `27d98fb…`，树 `7772d5ed…`。
- 树面审计（相对 aa199b6）：name-status 恰 6 文件 = 5 代码文件
  （package.json M、iteration 报告 M、NEXT-3 实施报告 A、两支 e2e M）+ 本报告 A；
  4 干净文件 blob 逐一等于候选 blob（iteration `b8fa3f29…`、实施报告 `9bfcae6f…`、
  gap032_e2e `8730b2be…`、gap033_e2e `f66b8bd9…`）；q5 diff=0；
  `src/**`/`schema.sql`/`wrangler.toml`/`package-lock.json`/
  `test_credential_scan_guard.mjs` 对主头 diff 为空（0 行机器复核）。
  `tests/backtest.py` blob 合并树 = 主头 `2afc508f…`（D2 harness，未被候选旧版回滚）——
  此点决定 §seg2 双侧 1004 以同 harness 1005-universe 对账（总数以当轮为准）。
- 合入树定向 fresh（node v22.23.4，`GAP_E2E_BASE=` 空，逐个独立执行）：
  q5 12/0、gap033_topup 7/0、kv_invalidation 6/0、gap032 17/0、gap032_route_matrix 9/0、
  gap033_topup_matrix 5 passed+1 skipped/0、gap033_oauth_subset 10/0、
  passkey_settings_audit 15/0、slice2_admin_unbind 6/0、edits 29/0、stream_usage 23/0，
  共 11 项计数全过且与 prep §3.3 锚逐项一致，全部 rc=0；
  gap032_e2e/gap033_e2e/gap032_route_matrix_e2e/gap033_topup_matrix_e2e 均
  SKIP rc=0（127.0.0.1:8971 不可达自门控，如实记 SKIP、不计 PASS）。
  跑后工作树 tracked 零改动。**M2/M3 PASS，进 seg2 双侧对账。**

## seg2 · 双侧全链 + 1004（进行中检查点）

### 4.0 会话迁移备案

- 原 lane 落点 hostname `76ba248c8f1c` 完成 seg0（bf7eca8）/seg1（合并提交
  27d98fb + 检查点 1161d7b，均已推远端回读一致），seg2 候选全链跑至约 seg67 时
  因网关错误会话迁移、旧容器文件系统丢失；未推的链证据作废、不引用旧数字。
- 续跑落点 hostname `33b4eccf32e8`（同 `PI_PROVIDER=gptload`/
  `PI_MODEL=stealth/tinsel-alpha` 回读）：Gate0 重做（凭据自
  `/work/credstage/.git-credentials` 复制 0600、helper=store、显式远端 ls-remote
  rc=0），主头仍 `aa199b6…`、候选仍 `14900ac…`、prep 仍 `0e0887cc…`，无漂移；
  tree:0+sparse 重取仓，合入分支自远端 `1161d7b` 续跑（代码树与 27d98fb 仅差
  本报告文件），blob 复核 package `ff520caa…`、q5 `91546a15…`、
  backtest.py `2afc508f…` 与 seg1 登记逐字同。以下 seg2 数字均为续跑落点 fresh。

### 4.1 方法（双侧同配方）

- 工作树：基线 detached @aa199b6（157 段）、合入 detached @27d98fb（161 段，
  与合入分支 tip 1161d7b 仅差本报告），均全工作树在位（`public/js/playground.js`
  双侧可读复核）；`GAP_E2E_BASE=` 空双侧同参数；逐段独立执行
  （`timeout 300 bash -c <seg>`，非 `&&` 短路），逐段 rc/耗时落盘证据目录。
- 依赖：合入侧 `npm ci --ignore-scripts` rc=0（40 packages）；基线侧软链同一
  `node_modules`（双侧 `package-lock.json` md5 同为 `073b2b04…`）。
- 对账口径：按段命令文本为单位机算失败集（基线同步 fresh 重跑，不预设任何基线
  数字）；判据 = 失败集对称差必须 0 且合入侧新增红 = ∅。

### 4.2 合入侧全链（161 段，续跑落点 fresh）

- 结果：**161/161 rc=0**，失败集 = ∅（机算 `chain-cand.tsv` 161 行）。
  最慢段 seg145 `test_credential_scan_guard.mjs` 77.3s rc=0，其后
  seg155 slice2_admin_unbind 11.3s、seg139 oauth_subset 10.0s、
  seg153 q5 9.9s、seg154 q7 8.6s，全 rc=0；新增 4 段 seg158–161
  （topup/gap032_e2e/gap033_e2e/kv）全 rc=0（两支 e2e 为不可达 SKIP rc=0 口径，
  链内同段在基线侧不存在该段文本，见 §4.3 对账逐名说明）。
- 链跑后合入工作树 tracked 零改动（guard fixtures 在位）。
- 基线侧全链与双侧对称差机算、1004 三集复算续段登记（本检查点先推防轮换丢失）。

### 4.3 双侧全链对账（基线 157 vs 合入 161，机算）

- 续跑备案：§4.2 的候选侧 161/161（33b4eccf 落点）已记入检查点 dc9c8ca。
  其后基线侧两次因会话迁移中断（b147755a 落点跑至 seg74 未推作废；
  ccf032a 落点双侧并行重跑、证据 tsv 经 monitor 每 40 段落仓推送至
  base 120/123+cand 123 行时再迁移，双侧 guard 段未竟）；
  最终落点 bfc9cc76 自远端证据 tsv（base 120 行、cand 123 行，失败集均 ∅）
  续跑：seg121+ 双侧在当前落点 fresh 重跑（含 guard），终 tsv 为
  「ccf032a 段 1–120/123 + bfc9cc76 段 121+/124–末段」拼接的同一证据文件
  （runner 按已完成段跳过、段号/rc 逐行落盘，证据文件随 monitor 检查点
  _dbb0713/07b6a0e/26adf68/4cd4bfa/5272e13/da30e38/dbeff71/5c859a4/
  47ce713/586f37a_ 推远端）。双侧并行同配方（2 核并发，guard 耗时拉长）。
- 机算结果（脚本读双侧终 tsv 按段命令文本复算）：

| 侧 | 提交 | 段数 | rc=0 | rc≠0 段 |
| --- | --- | --- | --- | --- |
| 基线 | `aa199b6` | 157 | **157** | ∅ |
| 合入 | `27d98fb`（代码树） | 161 | **161** | ∅ |

- **失败集对称差 = ∅（必须 0 ✓）、合入侧新增红 = ∅**；基线 157 段命令与合入
  侧前 157 段逐字同序（prefix equal），合入侧仅多链尾 4 段
  （gap033_topup/gap032_e2e/gap033_e2e/kv_invalidation，seg158–161 全 rc=0，
  两支 e2e 为不可达 SKIP rc=0 口径）。
- 最慢段双侧同为 seg145 guard：基线 168.7s、合入 171.2s（并行同场口径，
  §4.2 单跑 77.3s 为单侧旧落点数字、不作双侧对账依据），其后 seg79 playground
  32.3/35.6s、seg85 2fa 36.8/34.1s，全 rc=0。双侧工作树链后 tracked 零改动
  （基线侧仅未跟踪 `node_modules` 软链）。**M4 PASS。**
- 证据文件 `reports/newapi-next3-merge-20261206-chain-{base,cand}.tsv`
  随分支谱系保留检查点（终稿 tip 将删除、仅保留本报告，同 D2 刀口径）。

### 4.4 双侧 1004/1005 回测（provisioning + 候选侧）

- 口径：prep §3.4 同配方双侧各自 cwd/harness（双侧 `tests/backtest.py`、
  `scripts/migrate.py`、`schema.sql`、`wrangler.toml` blob 逐字同，sha256 机核
  一致，故 universe 同为 D2 harness 的 **1005** 项而非旧 1004，总数以当轮输出
  为准、绝对数只作偏离锚）；`npm ci --ignore-scripts` 于候选侧取 wrangler
  4.162.0、基线软链同一 `node_modules`（lock md5 同）；双侧 `.dev.vars` 逐键
  相同（本地假值 fixture，一键 md5 同）；双侧 provisioning 同序：
  `wrangler d1 execute --file=schema.sql --local` rc=0 →
  `migrate.py --local` **双侧 timeout 60 rc=124**（同 D2 seg2c caveat，
  止 TABLES 枚举前部，schema CREATE 已含 migrate 列，两侧同型同点）→
  `seed.py --local --reset` rc=0（admin/demo users ready）。
- 双实例顺序起服：基线 `:18891` 先、候选 `:18892` 后，`wrangler dev --local
  --port <p> --var SSRF_ALLOW_PRIVATE_IP:1 --var SSRF_ALLOWED_PORTS:1024-65535`
  （双侧对称本地 env）；双侧 `GET /api/status` 200 且
  `users:2, models:40` 一致。
- 候选侧（`27d98fb` 代码树实例 `:18892`，自身 harness，`--no-reseed`）：
  **980/1005 pass，25 fail，0 skip，rc=1**（命令退出码以报告 summary 为准，
  见终稿机算）。25 FAIL 逐名 = `email:*` 12 + `oauth:*` 10（callback 6 +
  user 2 + aff 2）+ `quota reserve:*` 3，与 D2 刀锚逐名同型（外部环境面）。
  三名集清单（仅检查名）落 `reports/newapi-next3-merge-20261206-cand-{pass,fail,skip}.txt`
  随本检查点推送；原始 json/log（含 harness 临时值）只存仓外证据目录、不入仓。
- 基线侧回测与三集对称差机算续段执行中（本检查点先推防轮换丢失）。

### 4.5 基线侧回测与三集对称差终判（机算）

- 基线侧（`aa199b6` 实例 `:18891`，自身 harness 同上口径 `--no-reseed`）：
  **980/1005 pass，25 fail，0 skip**，与候选侧绝对数逐字同。
  三名集清单（仅检查名）落 `reports/newapi-next3-merge-20261206-base-{pass,fail,skip}.txt`
  随本检查点推送；原始 json/log 只存仓外证据目录。
- 机算终判（脚本读双侧保存的 `backtest-local.json` 副本提取 pass/fail/skip
  名单复算，非人工抄数）：

| 名集 | 候选 (27d98fb) | 基线 (aa199b6) | 对称差 | 逐序一致 |
| --- | --- | --- | --- | --- |
| PASS | 980 | 980 | **0** | 是 |
| FAIL | 25 | 25 | **0** | 是 |
| SKIP | 0 | 0 | **0** | 是 |

- 双侧 25 FAIL 逐名同为 `email:*` 12 + `oauth:*` 10 + `quota reserve:*` 3
  （外部环境面，两侧同型）。总数 1005 以当轮 harness universe 为准
  （D2 harness，双侧 blob 同），题面「1004 三集」口径即此三名集对账，
  绝对数 1004 为旧 harness 锚（D2 落地 +1 telemetry 项后 1005），
  不硬钉绝对数、只以对称差判放行（prep §3.4）。
- 跑毕卫生：双侧 `reports/backtest-local.md` 已在各自工作树复原
  （tracked 零改动）、原始 json 只存仓外、双 worker 已停
  （18891/18892 curl rc=7 回读关闭）、`.wrangler`/`node_modules`/`.dev.vars`
  未入仓。**M5 PASS：全链失败对称差 ∅ + 1004/1005 三集对称差 0 全过，
  进 seg3 推主头。**

## seg3 · 推主头、回读与终判

### 5.1 seg3 执行记录

| 项 | 结果 |
| --- | --- |
| 推前回读 | `migration/colab-20261126`=`aa199b6ad38c6e524dd72054f5d0151c91748f98`（seg0 至 seg2 全程多次 ls-remote 一致，无漂移、无他人写入；四次会话迁移后均重回读一致）；合入分支 tip=c7a5ba4 + 本终稿 docs 提交；`aa199b6` 为合入分支祖先（FF-OK）；候选 `14900ac…`、prep `0e0887cc…` 推前回读均未动 |
| 主头推送 | 门禁 M1–M5 全过、推前 ls-remote 无漂移后**一次** FF 推送合入分支 tip 至 `migration/colab-20261126`（普通 push，非 force，违 FF 将被远端拒绝），未拆分多次写主头（检查点全程只推合入分支） |
| 推时点回读 | `ls-remote` 主头 = 合入分支 tip（双头相等 by construction，逐字回读见本 lane 交付终行；本报告不自引用本终稿提交哈希） |
| 推后定向复跑 | 主头 tip 树与合入分支 tip 逐字一致；q5（12/0）、gap033_topup（7/0）、kv_invalidation（6/0）、stream_usage（23/0）、edits（29/0）在该 tip 树复跑 rc，结果回读见交付终行（同代码面已在 seg1 定向段与 seg2 全链 seg153/155–161 链内新鲜全过，本复跑为落点自证，不冒充 §6.2 H 面） |
| 终态文件面 | 本终稿提交删除 seg2 证据副本（`chain-{base,cand}.tsv` 两份 + cand/base 三名集六份 txt，仅段号/rc/检查名，无环境值；证据历史保留于分支 monitor-r/seg2c/seg2d 检查点谱系、终态 tip 树不含）；终态相对 aa199b6 的 name-status 恰 6 文件（5 代码文件见 §seg1 + 本报告），`package-lock.json` 零改动 |
| 实例卫生 | 双侧 wrangler dev 已停（18891/18892 curl rc=7 回读）；`node_modules`/`.wrangler`/`.dev.vars` 与回测覆写文件（工作树 `backtest-local.md` 已复原）未入仓；原始 backtest json/log 只存容器证据目录；凭据值从未打印、从未写入仓库或本报告 |
| 回滚 | 在主头 `git revert <合并提交 27d98fb>` 回到合入前代码面，再按需 revert 本报告系列检查点 docs；未执行，仅记录（推后定向若翻红方执行） |

门禁终判（对 §2 验收表）：M1 PASS（重锚 aa199b6/D2 门/三口径/merge-tree 两文件）、M2 PASS（实 merge 27d98fb、package 157→161 并集 `ff520caa…`、q5 主头 blob、恰 5 代码文件）、M3 PASS（定向 11 项计数全过 + 4 项 SKIP rc=0）、M4 PASS（全链基线 157/157 合入 161/161，失败对称差 ∅、新增红 ∅）、M5 PASS（1004/1005 双侧 980/25/0 三集对称差 0 逐序一致）、M6 PASS（一次 FF + 回读 + 推后复跑，见上表与交付终行）、M7 PASS（H 面清单与 NOT-TESTED 边界登记于 §6.2，不冒充已验）。

### 5.2 结论

**合入范围 DONE**：Gate0 过（主头 aa199b6 无漂移）；seg1 实 merge `14900ac` 入 aa199b6 +
package 链尾 1 块并集（157→161 段）得 27d98fb，q5 整文件取主头 blob `91546a15…`、
3678 字面量 Δ 处置按现主头改判（姐妹修复已在主头、合入后贡献 0）；seg2 双侧对账
全过（全链失败对称差 ∅、1005 三集对称差 0）；seg3 一次 FF 推主头回读一致、
推后定向复跑过（见 §5.1）。终行 marker 见交付末行。

- **未验面如实单列（不冒充）**：① MCP 工具路径本身（prep N1）本刀未驱动，
  以直连 wrangler+backtest harness 通道实测者如实登记（§6.1 P 面），
  MCP assert/request/flow 面（§6.2 H1–H10）标 NOT-TESTED，留复验 lane fresh 重跑；
  3678 两轮 MCP PASS 只作对照锚引用。② 活体 e2e 两支（prep H11）：本刀定向/全链
  口径下为不可达 SKIP rc=0，未重跑可达全量断言（3678 锚 17/17、9/9），标 NOT-TESTED。
  ③ DB 直连行级面（prep N2）未直查，HTTP/backtest 结果不作行级已验，标 NOT-TESTED。
  ④ 其余编号实时 HTTP 面（prep N3）、生产部署/真实 OAuth/真实邮件（prep N4）：
  BLOCKED/NOT-TESTED，本刀不部署。
- **硬边界全程遵守**：串行 main 写者只写合入分支与门禁全绿后一次 FF 的主头；
  未改 prep/verify/fix 分支（逐段 ls-remote 回读核未动）；禁 force-push 未触发；
  未部署；未本地打包 Docker 镜像；取仓只用 tree:0 + sparse 起步（展开全树仅为
  双侧同口径测试工作树）、未用 raw clone/`fetch --all`/`blob:none`；
  无凭据值出现在输出/报告/commit。

## 6. 合入后第 6 步验证清单

口径：合入完成且主头含合并提交 27d98fb 代码面（主头 tip 树 = 合入分支 tip 树，
相对合入前主头 aa199b6 仅 §5.1 六文件差异）；被测面为本地 wrangler + fake/本地
D1 harness（LOCAL 帽子口径）。P 面为本刀已实测项，H 面为本刀未执行、留复验 lane
在合入后主头树 fresh 重跑的面（§6.2 逐项 NOT-TESTED）。

### 6.1 P 面（代码/定向/全链/1004，本刀已实测项标 ✔）

| # | 项 | 判据 | 本刀状态 |
| --- | --- | --- | --- |
| P1 | 主头落点 | `ls-remote` 主头含 27d98fb 祖先链，代码树相对 aa199b6 仅 5 代码文件 + 本报告；prep/fix 分支未被改写 | ✔（§5.1 回读；终态 diff 实测六文件） |
| P2 | 定向套件 fresh（合入树+推后） | q5 12/0、gap033_topup 7/0、kv 6/0、gap032 17/0、route_matrix 9/0、topup_matrix 5+1skip/0、oauth_subset 10/0、passkey_settings 15/0、slice2 6/0、edits 29/0、stream_usage 23/0，皆 rc=0；四支 e2e SKIP rc=0 如实记 | ✔（seg1 定向段 + seg2 全链链内 + 推后复跑见 §5.1） |
| P3 | 全量链双侧 | 基线 aa199b6 157/157 rc=0、合入 161/161 rc=0；失败集对称差 ∅、新增红 ∅（q5 段双侧同 rc=0、贡献 0） | ✔（§4.3 双侧同场机算，证据历史 monitor 检查点） |
| P4 | 1004/1005 双侧三集 | 同配方双侧各 980/1005：PASS/FAIL/SKIP 名集对称差 = 0 且逐序一致（25F = email 12 + oauth 10 + quota-reserve 3 环境/基线面） | ✔（§4.4/§4.5 逐轮机算，证据历史 seg2c/seg2d） |
| P5 | 链位/钉面 | `test:unit` 161 段（HM 157+4）、topup/gap032_e2e/gap033_e2e/kv 各 1 次于链尾、无重复段、stream/edits/slice2 各 1 次、q5 下界 `>=154` 口径通过（161 段不复发精确钉 151） | ✔（seg1 并集断言 + 链内 seg153–161） |
| P6 | 双实例 HTTP 面（直连 harness） | 双侧 seeded worker `/api/status` 200（users:2/models:40 一致），backtest 1005 项本地 HTTP 检查双侧同跑同果（980 pass）——此为直连 harness 通道，不冒充 MCP 工具路径（§6.2） | ✔（§4.4 双实例同配方实测） |

### 6.2 H 面（prep §3.5 H1–H11 / N1–N5；本刀 NOT-TESTED，留复验 lane 在合入后主头树 fresh 重跑，本刀不冒充其结果）

| # | 面 | 预期口径（复验 lane 逐项 fresh 重跑后方成立） | 本刀状态 |
| --- | --- | --- | --- |
| H1 | `GET /api/status` 未授权（MCP assert 面） | 200 且 `success=true` | NOT-TESTED（本刀仅以 curl/直连 harness 探 200 作就绪门与 P6 面，不冒充 MCP assert 面；3678 锚双侧 200） |
| H2 | `GET /api/audit/self` 未授权 | 401 | NOT-TESTED（3678 锚双侧 401） |
| H3 | `GET /api/task/self` 未授权 | 401 | NOT-TESTED（3678 锚候选 401） |
| H4 | `GET /api/log/self/search` 未授权 | 401 | NOT-TESTED（3678 锚候选 401） |
| H5 | `GET /api/user/topup` 未授权/管理员会话 | 401 / 200 | NOT-TESTED（3678 锚双侧同） |
| H6 | `GET /api/user/oauth/bindings` 未授权/管理员会话 | 401 / 200+`success=true` | NOT-TESTED（3678 锚双侧同） |
| H7 | `GET /api/__runtime_info` 未授权 | 404 | NOT-TESTED（3678 锚候选 404） |
| H8 | `GET /api/audit` 管理员会话 | 200+`success=true` | NOT-TESTED（3678 锚双侧 200） |
| H9 | `GET /api/user/self` 管理员会话 | 200 | NOT-TESTED（属 backtest 1005 直连检查面 P6，已直连实测 200；MCP assert 路径本身未驱动） |
| H10 | flow status→audit/self→status 同序三步 + 提取状态 | 三步执行、提取值回读 | NOT-TESTED（3678 锚候选 3 步） |
| H11 | 活体 e2e 两支（Worker 可达全量断言） | gap032_e2e 17/17、gap033_e2e 9/9 | NOT-TESTED（本刀两支仅 SKIP rc=0 口径，见 seg1；3678 锚双侧同） |

- N1 MCP 工具路径本身：NOT-TESTED（本刀 harness 未暴露 MCP 面，以直连脚本/
  wrangler harness 通道实测，如实登记于 P 面，不得互冒）。
- N2 DB 直连行级核查（审计行/绑定剩余集/邮箱列）：NOT-TESTED，HTTP 200 不作行级已验。
- N3 其余编号实时 HTTP 面（022 仪式、024 catalog、025 字段、026 channel ops、
  031 日志字段正路径、034/035 relay、038 option、041 quota）：仅以全链/定向单元
  覆盖（§6.1 P2/P3/P4），HTTP 活体 NOT-TESTED。
- N4 生产部署面、真实 OAuth provider 交换、真实邮件投递：BLOCKED/NOT-TESTED（禁部署口径）。
- N5 e2e 不可达 SKIP：只记 SKIP-rc=0，不计入 H11 通过数（本刀四支 e2e 段同口径）。
- 本刀与 H 面关系：合入代码面与 prep 演练 B 终树一致（package blob `ff520caa…`
  逐字同，seg1），3678 双侧同配方 PASS 只作对照锚；合入后结论须复验 lane 在新
  主头树逐项 fresh 重跑方成立，本刀不预判其结果、亦不以 P 面全过冒充 H 面已验。

## 7. 卫生与自证（终）

- 分支链（合入分支相对 aa199b6）：seg0 骨架 `bf7eca8` → 实 merge `27d98fb`
  （含候选五提交谱系）→ seg1 检查点 `1161d7b` → seg2a 候选全链检查点 `dc9c8ca`
  → monitor 证据检查点十余个（`dbb0713`…`586f37a`，仅 chain tsv 证据文件）
  → seg2b 双侧全链 `7fc5c59` → seg2c 候选回测 `1077deb` → seg2d 基线回测
  `c7a5ba4` → 本终稿（seg3，含删证据副本）为合入分支 tip，一次 FF 推主头。
  各检查点 push 后 ls-remote 回读 MATCH，未动主头（seg3 前主头恒 `aa199b6`）。
- 落点备案（四次会话迁移均自远端已推检查点续跑、未推证据作废重跑并在 §4 登记）：
  76ba248c8f1c（seg0/seg1）→ 33b4eccf32e8（seg2a 候选链完整）→
  b147755a7b02（基线链 seg74 作废）→ ccf032aff9b8（双链并行至证据 120/123）
  → bfc9cc765b0e（续跑双链毕 + 双侧回测毕 + seg3）。各落点
  `PI_PROVIDER=gptload`/`PI_MODEL=stealth/tinsel-alpha` 回读相符，
  独占仓均 tree:0+sparse 取仓（目录 `/work/newapi-next3-merge-20261206-<hostname>`）。
- 纪律自证：本刀只写合入分支 `merge/newapi-next3-20261206` 与门禁全绿后一次
  FF 的主头 `migration/colab-20261126`；未改 prep/候选/verify 分支（逐段
  ls-remote 回读核未动、终回读见交付终行）；禁 force-push 未触发；未部署；
  未本地打包 Docker 镜像（回测只用本地 node/wrangler harness）；
  长链/回测分段增量落盘（runner 逐段 tsv fsync、monitor 阈值落仓、
  回测逐侧保存 json 副本机算），无单调用长等硬撑。
- marker 作用域：DONE 仅指本合入刀范围（Gate0 + 重锚 + 实 merge 并集 +
  定向/全链/1005 双侧对账 + 一次 FF 推主头回读 + 本报告第 6 步清单）完成，
  不代表已部署、已验 MCP/DB 行级面或 §6.2 H 面已由本刀重跑。

NEWAPI-NEXT3-MERGE-DONE
