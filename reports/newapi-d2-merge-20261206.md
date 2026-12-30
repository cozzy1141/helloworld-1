# newapi D2 rec.usage wiring 合入刀（merge/newapi-d2-20261206 → migration/colab-20261126）— 20261206

> 状态：终稿（seg3）。本刀串行合入已在合入分支完成 seg0–seg2（§4 门结论），本提交为合入分支 tip 并以一次 FF 推至主头（推时点回读见 §5.1 与交付终行，本报告不自引用本提交哈希）。只合入、不部署；未合入则合入、已合入则不重写（Gate0 三方核对：主头 `5714d3e` 未含 D2 代码面——`package.json` 156 段 stream=0、`test_stream_usage.mjs` 不在主头树，祖先关系核对见 §0/§1）。禁止本地打包 Docker 镜像；回测走本地 node/wrangler harness。

- 日期：2026-12-06
- 显式远端：`https://github.com/stickland1101/newapi.git`（未从任何租约文件推断远端）
- 合入分支：`merge/newapi-d2-20261206`（基于现主头 `5714d3e` 新建）
- 主头（禁写至门禁全绿）：`migration/colab-20261126`
- 独占目录：`/work/newapi-d2-merge-20261206`（executor hostname `47c331fcc1c7`；workdir 口径 `/home/collin/newapi`，folderId 30）
- 取仓口径：`git clone --filter=tree:0 --no-checkout --single-branch` + cone sparse（`reports src tests tools scripts`）起步；
  后续取头均逐条显式 refspec（`prep/…`、`verify/…`、`fix/…`），未用 raw 全量 clone、未用 `fetch --all`、未用 `blob:none`

## 0. Gate0（首段完成，不过停步报 BLOCKED）

| 项 | 结果 |
| --- | --- |
| 凭据装载 | `mkdir -p ~/.config/git; cp /work/credstage/.git-credentials ~/.config/git/credentials; chmod 600 ~/.config/git/credentials; git config --global credential.helper store` 完成；仅核权限/存在，未打印、未写入报告任何凭据值 |
| `timeout 60 git ls-remote <显式远端> refs/heads/migration/colab-20261126 refs/heads/prep/newapi-d2-mergeprep-20261206 refs/heads/merge/newapi-d2-20261206` | rc=0：主头 `5714d3e6865b5f31500a7d4a881a7f67079c3812`（与登记值一致，无漂移）、prep `20cc799f2e6b03366fd330c8cb729c1902ca4cbf`（与登记一致）、merge 分支建前缺席（本刀新建） |
| 锚点回读 | 3689 候选 `verify/newapi-d2-rebase-20261206 @b72f632b272ee152dd999a93b27c83c4e0289475`、原始候选 `fix/newapi-d2-recusage-20261206 @1e941a32e4e31fda9641aeba61c2626dd66bd96e` 显式取头可达；rebased 代码提交 `e610e17d4818431483a4f5d48fca1444c463a649`（7 文件，647+/17-）为合入刀唯一 cherry-pick 对象（3735 步 3） |

## 1. 步 0–1 前置门与现主头重对账入口（seg0 时点新鲜复算；seg1 再以实 cherry-pick 复证）

| 项 | 结果 |
| --- | --- |
| 步 0 Q5 门 | `git merge-base --is-ancestor daff6f2d6b0c0231f3ea537ab75cf143935679b3 5714d3e` = yes（Q5 合入头已入主头）；`5714d3e:tests/test_q5_groups_anon.mjs` 含 `CHAIN_SEGMENTS_FLOOR = 154` 下界口径（行 40、265），非 stale 精确钉 → 门满足 |
| 现主头链（`5714d3e:package.json`） | 156 段、`test_stream_usage.mjs` 0 次、`test_edits.mjs` 1 次、无重复段，链尾 `…test_gap033_slice2_admin_unbind.mjs && node tests/test_edits.mjs`；并集终态预期 156+1 = **157 段**、两套件各 1 次（以现主头实长为准，seg1 实测登记） |
| 步 1 `merge-tree HM e610e17` | rc=1，冲突文件**仅 `package.json`**，`src/index.js` Auto-merging 自动合并 → 与 3735 预期面一致，无第二冲突文件 |
| 步 1 `merge-tree HM b72f632`（3689 整分支，只作漂移探针，禁整树合入） | rc=0 干净 → 主头与 3689 已验代码基线之间无额外代码漂移 |
| 禁止口径（预登记） | 禁整树 merge `b72f632`/`ab6ff19`（会带入 verify 证据文件）；禁 cherry-pick 骨架/docs 提交与原始 `1e941a32` 口径（`backtest.py` 重复取数撞车，3735 seg1.1）；禁 force-push；漂移则停手重对账、不抢写 |

## 2. 验收门（事后不得放宽）与逐段计划

| # | 门 | 判据 | 状态 |
| --- | --- | --- | --- |
| G0 | Gate0 | 凭据 600 + helper=store + 显式远端 ls-remote rc=0，主头=登记 `5714d3e` 或如实登记漂移 | **PASS**（§0） |
| M1 | Q5 门 + 冲突面 | 步 0 两断言成立；`merge-tree HM e610e17` 冲突仅 `package.json`；实 cherry-pick 无第二冲突文件、无语义冲突 | **PASS**（§1 入口 + §3 实 cherry-pick 仅 `UU package.json`） |
| M2 | cherry-pick 代码面 + 并集 | 仅 cherry-pick `e610e17` 7 文件；`package.json` 按 3735 seg2.2 并集脚本解（`--ours` 链尾追加），终态段数 = HM 实长+1、stream/edits 各 1 次、无重复段、JSON 可解析；合入树相对 HM 的 name-status 恰 7 文件，五已验 blob 与 `b72f632` 逐字同（`sse=4d058ef6…`、`anthropic=5b687e36…`、`backtest.py=2afc508f…`、`test_stream_usage=706e0eb0…`、`backtest_stream_usage_e2e=43fdbcb7…`），`package.json`/`src/index.js` 差异只归因 HM 侧 edits 面 | **PASS**（§3：156→157、7/7 blob 同 `b72f632`） |
| M3 | 定向（合入树） | `test_stream_usage` 23/0 rc=0、`test_edits` 29/0 rc=0、`test_q5_groups_anon`（下界版）rc=0、`py_compile` 两 py 过 | **PASS**（§3：23/29/12 全 rc=0、py_compile 过） |
| M4 | 全链逐段 rc 双侧对账 | 基线 HM（156 段）vs 合入树（157 段）逐段实跑收集 rc（非 `&&` 短路）；按测试文件身份对账：**合入侧新增红 = ∅** 才可推；字面失败集对称差原值如实报（基线独有红须逐名归因验证） | **PASS**（§4.3：双侧失败集均 ∅，对称差 ∅，新增红 ∅） |
| M5 | 双实例 e2e A/B | 同 harness 双实例（SSRF 本地 env 对称、顺序起服）：候选 `backtest_stream_usage_e2e` 10/0 rc=0 vs 基线干净 7/3 rc=1，A/B 面复现 | **PASS**（§4.4：cand 10/0 A 面 11/10 quota=4、B 面 7/5；base 7/3 A 面 0/0 quota=0、B 面 7/5） |
| M6 | 1004 双侧（三名集复算） | 同一候选 harness 打双实例（主判据）PASS/FAIL/SKIP 三名集各自对称差 = 0；各自 harness 辅证失败集对称差 = 0；总数以当轮输出为准（预期 1005 = 基线 own 1004 + telemetry 1，`git diff HM...候选 -- tests/backtest.py` 复核 universe 差） | **PASS**（§4.5：same 双侧 980/1005 三名集对称差 0 逐序一致；own 979/1004 失败对称差 0，pass 差恰 telemetry 1） |
| M7 | 推主头 | M1–M6 全过 → 推前 ls-remote 漂移复核（漂移即停手回步 1 重对账）；一次 FF 推主头至合入分支 tip（禁 force-push）并回读；推后主头树定向复跑 rc=0 | 待 seg3 |
| M8 | DB/MCP H 面边界 | 本刀不执行 MCP 驱动面与 DB 直连面，不以 P 面结果冒充；终稿 §9.3 逐项列合入后 H 面清单并标 NOT-TESTED（留复验 lane fresh 重跑） | 终稿登记 |

| 段 | 内容 | 推主头门 |
| --- | --- | --- |
| seg0 | 本骨架：Gate0、步 0/1 入口复算、验收门与终判规则 | 只推合入分支 |
| seg1 | cherry-pick `e610e17` 至现主头 + `package.json` 并集解冲突 + blob/diff 审计 + 合入树定向（stream/edits/q5/py_compile） | 冲突面与并集断言全过才进 seg2 |
| seg2 | 双侧对账：全链逐段 rc（基线 vs 合入树）+ 双实例 provisioning/e2e A/B + 1004 同 harness 主判据（三名集对称差复算）+ own 辅证；证据文件只落临时工作树/证据副本，不混入代码面 | 新增红=∅ 且三名集对称差=0 才可进 seg3 |
| seg3 | 推主头（一次 FF）、回读、推后定向复跑、合入后第 6 步清单（P 面本刀实测 + H 面 DB/MCP NOT-TESTED 边界）与终判 | 回读+复跑过报 DONE |

### 终判规则（预先声明）

- `NEWAPI-D2-MERGE-DONE`：Gate0 过；seg1 并集与 blob 审计全过；seg2 定向/全链/1004 三面按上口径过（合入侧新增红=∅、1004 三名集对称差=0）；推前无漂移、一次 FF 推主头回读一致、推后定向 rc=0；终稿含第 6 步清单与 H 面 NOT-TESTED 边界如实登记。
- `NEWAPI-D2-MERGE-PARTIAL`：合入代码面成立但某段仅静态核对未实跑（或主头漂移须重对账未竟）、或推主头未执行，如实单列未竟面（不冒充 DONE）。
- `NEWAPI-D2-MERGE-BLOCKED`：Gate0 不过、`package.json` 以外语义冲突、并集断言失败、合入侧新增红非空、1004 对称差非 0 且归因 D2、或推前漂移未重对账——停步报 BLOCKED，不推主头。

## 3. seg1 — cherry-pick 代码面与并集（实测）

- 实 cherry-pick：`git cherry-pick e610e17`（onto seg0 `dcd5c0b`，基 HM `5714d3e`）rc=1 停冲突，`git status` 仅 `UU package.json`，其余 6 文件自动合并/新增暂存（`src/index.js` Auto-merging），与 §1 `merge-tree` 预期逐字一致，无语义冲突。
- 并集解：`git checkout --ours package.json`（HM 侧整行，156 段、尾 `test_edits.mjs`、`test_stream_usage.mjs` 0 次）后原样运行 3735 seg2.2 脚本，在 `test:unit` 末尾追加 ` && node tests/test_stream_usage.mjs`（文本行级替换，不重排、不改其他段）。脚本断言并实测输出 `baseline N=156 -> union ok 156 -> 157`；终态段数 **157**（=现主头实长 156+1，登记于此）、`test_stream_usage.mjs` 计 1、`test_edits.mjs` 计 1、无重复段、`python3 -m json.tool` 通过；并集文件 `hash-object = cb6cffe4d1a5592678f772fd6de12148f3b0219a`，与 `b72f632` 及 3735 演练产物逐字同。`git cherry-pick --continue` 得代码提交 **`fd47a1171a90e560d1b5be30a11be1ea766c59ca`**（7 文件，647+/17-，与 `e610e17` stat 同）。
- blob/diff 审计：合入树相对 HM `5714d3e` 的 name-status = 代码面 7 文件（`package.json` M、`src/anthropic.js` M、`src/index.js` M、`src/sse.js` M、`tests/backtest.py` M、`tests/test_stream_usage.mjs` A、`tests/backtest_stream_usage_e2e.py` A）+ 本报告 1 文件（合入分支文档面，不入代码提交）。7 文件 blob 与 3689 验证树 `b72f632` **7/7 逐一相同**：`package.json=cb6cffe4…`、`src/index.js=9cea0bfd…`（相对 `e610e17=dd19bf67…` 的差异恰为 HM 侧 edits hunk 自动合并保留）、`src/sse.js=4d058ef6…`、`src/anthropic.js=5b687e36…`、`tests/backtest.py=2afc508f…`、`tests/test_stream_usage.mjs=706e0eb0…`、`tests/backtest_stream_usage_e2e.py=43fdbcb7…`（后五者与 `e610e17` 亦逐字同）。未带入任何 verify 证据文件/报告，未碰 `package-lock.json`。
- 合入树定向新鲜复跑（node v22.23.4）：`node tests/test_stream_usage.mjs` **23 passed / 0 failed rc=0**；`node tests/test_edits.mjs` **29 passed / 0 failed rc=0**；`node tests/test_q5_groups_anon.mjs` **12 passed / 0 failed rc=0**（现链 157 段 ≥ 下界 154，Q5 stale 面无复发）；`python3 -m py_compile tests/backtest.py tests/backtest_stream_usage_e2e.py` 通过。

**seg1 判定：冲突面仅 `package.json` 链尾、并集 156→157（stream/edits 各 1 次）、7/7 blob 等价于 3689 已验代码树、定向全过。进 seg2 双侧对账。**

## 4. seg2 — 双侧对账

### 4.0 会话迁移备案

- 原 lane 落点 executor `47c331fcc1c7` 完成 seg0/seg1（远端检查点 `dcd5c0b`/`feb90a9` 已推）并在 seg2 全链候选侧跑至约 85 段时因网关/会话迁移中断；续跑容器 `8ae290f50a74` 重建独占克隆与双侧工作树重跑候选链时发现工作树受主仓 sparse 约束缺 `public/`（seg79/83 ENOENT 假红，非仓库面），扩全树后于第二次迁移中断点作废该轮部分结果。当前落点 executor `fb4f7d79cbca` 自远端 `feb90a9` 重建独占克隆（tree:0 + sparse 起步、随后展开全树）、基线工作树 `5714d3e` 与候选工作树 `fd47a11`（与 tip `feb90a9` 仅差本报告文件，diff 实测），Gate0 重做：主头仍 `5714d3e`、prep 仍 `20cc799`，无漂移。以下 seg2 全部数字为当前容器 fresh 实跑；旧容器部分链结果不作门禁依据。本段逐段结果文件落 `reports/newapi-d2-merge-20261206-chain-cand.tsv` 等证据副本随检查点推送（终稿 tip 将删除证据副本、仅保留本报告，证据历史留分支谱系）。

### 4.1 方法

- 工作树：基线侧 detached @`5714d3e`、候选侧 detached @`fd47a11`（代码树头；`feb90a9` 与其仅差本报告），均非 sparse 全工作树（主仓 sparse 取仓后展开、`public/` 在位复核：`public/js/playground.js` 两侧可读、`test_playground` 抽跑 rc=0）、`GAP_E2E_BASE=` 空（双侧同参数）、逐段实跑收集 rc（`timeout 300 bash -c <seg>`，非 `&&` 短路），分段增量落盘（每段 log + `results.tsv` 追加 fsync，runner 可续跑）。
- 依赖：候选侧 `npm ci --no-audit --no-fund` rc=0（40 packages，wrangler 4.162.0），基线侧软链同一 `node_modules`（`package-lock.json` 双侧 md5 同为 `073b2b04…`）；1004 侧 `.wrangler` 双侧各自新鲜、端口隔离（§4.3）。
- 链段构成：基线 156 段 = 155 `node tests/test_*.mjs` + 1 `python3 tests/test_gap057_route_diff.py`；候选 157 段 = 基线 156 段（同序同位，stream_usage 追加于链尾 seg157，无位移）+ seg157 `test_stream_usage.mjs`。双侧对账以测试文件身份为单位，索引 1–156 同名同位可直接对齐。

### 4.2 全链候选侧（157 段，本容器 fresh）

| 侧 | 提交 | 段数 | rc=0 | rc≠0 段 |
| --- | --- | --- | --- | --- |
| 合入候选 | `fd47a11` | 157 | **157** | ∅ |

- 逐段结果副本 `reports/newapi-d2-merge-20261206-chain-cand.tsv`（157 行：段号/rc/耗时/命令）；最慢段 seg145 `test_credential_scan_guard.mjs` 179.6s rc=0，其后 seg85 29.0s、seg79 `test_playground` 24.3s、seg83 22.6s、seg94 21.8s，全 rc=0；seg157 `test_stream_usage` 3.7s rc=0、seg156 `test_edits` rc=0、seg153 `test_q5_groups_anon` rc=0。合入侧新增红为 ∅ 的基线对账在 §4.3 基线侧跑毕后机算（本节先行检查点，基线结果续段登记）。
- 链跑后候选工作树 tracked 文件零改动（`git status` 仅未跟踪 `node_modules` 面），guard 跑毕 fixtures 在位无级联删除。

### 4.3 全链双侧对账（基线 156 段 vs 合入 157 段，本容器同场重跑）

| 侧 | 提交 | 段数 | rc=0 | rc≠0 段（逐名） |
| --- | --- | --- | --- | --- |
| 基线 | `5714d3e` | 156 | **156** | ∅ |
| 合入候选 | `fd47a11` | 157 | **157** | ∅ |

- 逐段结果副本：候选 `reports/newapi-d2-merge-20261206-chain-cand.tsv`、基线 `reports/newapi-d2-merge-20261206-chain-base.tsv`（仅段号/rc/耗时/命令，无任何环境值）。
- 机算对账（脚本读双侧 `results.tsv` 按命令字符串为单位复算，非人工抄数）：候选失败集 = ∅、基线失败集 = ∅、**字面失败集对称差 = ∅、合入侧新增红 = ∅**；段 1–156 双侧命令逐字同序（mismatch = ∅），候选仅多 seg157 `test_stream_usage`（rc=0）。基线最慢段 seg145 guard 159.3s rc=0（HM 已含 Q5 guard 修复，seg152 级联面不存在，双侧 seg152 均 rc=0）。
- 基线工作树链跑后 tracked 文件零改动。**M4 PASS：全链双侧零红、新增红 ∅。**

### 4.4 双实例 provisioning 与 e2e A/B（本容器 fresh）

| 步 | 结果（双侧同配方） |
| --- | --- |
| 本地 D1 | 双侧 `wrangler d1 execute newapi-db --file=schema.sql --local -y` rc=0；`scripts/migrate.py --local` 双侧 `timeout 60` 均 **rc=124**（止于 TABLES 段前部枚举，3689 两轮同型 caveat；schema CREATE 已含 migrate 列，seed/backtest 双侧可跑）；`seed.py --local --reset` 双侧 rc=0（`seed done. admin / demo users ready`） |
| 起实例 | 双侧 `wrangler dev --local` 均加本地测试 env `--var SSRF_ALLOW_PRIVATE_IP:1 --var SSRF_ALLOWED_PORTS:1024-65535`（仅实例配置、代码零改动、双侧对称）；**顺序起服**（base `:18790` 先 Ready、cand `:18789` 后 Ready，避并发 `direct:1:default` 占用 race）；双侧 `GET /api/status` 200（`status:ok, users:2, models:40` 双侧一致） |
| 候选定向 e2e | `timeout 300 python3 tests/backtest_stream_usage_e2e.py --base http://127.0.0.1:18789`（候选 harness）：**10 passed / 0 failed rc=0**——A 无-usage 流 `prompt_tokens=11, completion_tokens=10, quota=4`；B include_usage 真实帧 `7/5` 未被估算覆盖 |
| 基线干净对照 | 同一候选 harness 打基线 `:18790`：**7 passed / 3 failed rc=1**——A 面三项 FAIL（`prompt_tokens=0, completion_tokens=0, quota=0`，行存在但零计费）、B 面真实帧 `7/5` PASS；与候选形成干净 A/B 对照，无 SSRF 污染；跑后双实例 `/api/status` 仍双 200 |

**seg2 e2e 判定：单测 23/0（§3）+ 全链双侧零红（§4.3）+ e2e 候选 10/0 vs 基线干净 7/3——D2 rec.usage 接线差异在现主头 `5714d3e` 基线之上 fresh 复现（基线免费、合入候选计费）。** e2e 原始日志只存容器证据目录（内含 harness 打印的截断假令牌面，不入仓）；本报告仅登记数值结果。

### 4.5 1004 同 harness 双侧三名集对账（逐轮实测）

配方（3735 seg3 主判据 + 3689 segC 原序）：同一候选 harness（候选工作树 `tests/backtest.py`，相对 HM 仅 +1 项 `channel-health: channel detail exposes telemetry` 检查，universe 1005）依次打候选实例 `:18789`、基线实例 `:18790`，顺序执行不并发；命令 `timeout 1800 python3 tests/backtest.py --mode local --base http://127.0.0.1:<port>`（默认自动 reseed=Harness cwd 侧 `seed.py --local --reset`，与 3689 原序同；base-same 轮 auto-reseed 落候选 cwd、不触基线实例面，基线实例自 provisioning seed + e2e 后状态与 3689 同型）；全程双实例 `/api/status` 200 抽查。每轮后立即保存 `backtest-local.json` 副本至容器证据目录并提取 PASS/FAIL/SKIP 三名集（仅检查名，机扫无 `sk-` 令牌值）落 `reports/newapi-d2-merge-20261206-<side>-<kind>.txt` 随检查点推送；原始回测日志（含 harness 打印的随机兑换码等临时值）只存容器证据目录、不入仓。回测覆写的 `reports/backtest-local.md` 只发生在工作树、跑后复原，不入提交。

| 口径轮 | harness | 目标实例 | total | PASS | FAIL | SKIP | rc |
| --- | --- | --- | --- | --- | --- | --- | --- |
| cand-same | 候选 `backtest.py` | 候选 `:18789` | 1005 | **980** | 25 | 0 | 1 |
| base-same | 候选 `backtest.py`（同一 harness） | 基线 `:18790` | 1005 | **980** | 25 | 0 | 1 |
| base-own | 基线自有 `backtest.py`（辅证） | 基线 `:18790` | 1004 | **979** | 25 | 0 | 1 |

- cand-same 失败 25 逐名 = `email:*` 12 + `oauth:*` 10（外部环境面）+ `quota reserve:*` 3（主头基线既有面），与 3689 两轮锚逐名同型（清单 `reports/newapi-d2-merge-20261206-cand-same-fails.txt`）；pass 名集 980（`…-cand-same-pass.txt`）、skip 名集 ∅。
- **同 harness 主判据机算（脚本读双侧保存的 `backtest-local.json` 副本复算，非人工抄数）：PASS/FAIL/SKIP 三名集各自对称差全 = 0**（cand_only = ∅、base_only = ∅ 三类皆空），且三类名单各自逐序一致；无类别迁移、无新增 FAIL。双侧绝对数 980/1005 与 3689 两轮锚一致（总数以当轮输出为准，`git diff HM...候选 -- tests/backtest.py` universe 差仍为 telemetry +1 项，见 §3 文件面）。主判据 PASS。
- **own 辅证机算**：基线自有 harness **979/1004**（25F/0S，rc=1）vs 候选自有 980/1005：**失败集对称差 = 0**（双侧 25 逐名同上）、skip 集双 ∅、pass 集差恰 **1 项 = `channel-health: channel detail exposes telemetry`**（候选独有、且该项在同 harness 打基线实例时同样 PASS，已在 base-same pass 名集内），与 3689 universe 差归因逐字一致。辅证 PASS，不替代主判据。
- 三轮跑毕双实例 `/api/status` 仍双 200；回测覆写的 `reports/backtest-local.md` 已在双工作树内复原（`git status` tracked 零改动），`backtest-local.json` 为忽略文件，原始日志/计数 JSON 只存容器证据目录，三名集清单随分支推送（终稿 tip 删除证据副本，见 §5）。

**seg2 判定（3735 步 5/6）：定向 23/29/12 + 全链双侧零红（新增红 ∅）+ e2e 10/0 vs 7/3 + 1004 同 harness 三名集对称差 0（辅证失败对称差亦 0）——全过。进 seg3：推前漂移复核后一次 FF 推主头。**

## 5. seg3 — 推主头、回读与终判

### 5.1 seg3 执行记录

| 项 | 结果 |
| --- | --- |
| 推前回读 | `migration/colab-20261126`=`5714d3e6865b5f31500a7d4a881a7f67079c3812`（seg2 全程与 seg3 入口多次 ls-remote 一致，无新漂移、无他人写入；两次会话迁移后均重回读一致）；合入分支=`b7caffb`（seg2f 检查点）+ 本终稿 docs 提交；`5714d3e` 为合入分支祖先（`merge-base --is-ancestor` rc=0，FF-OK）；prep `20cc799`、3689 verify `b72f632` 推前回读均未动 |
| 主头推送 | 门禁 M1–M6 全过、推前 ls-remote 无漂移后**一次** FF 推送合入分支 tip 至 `migration/colab-20261126`，未 force-push、未拆分多次写主头（检查点全程只推合入分支） |
| 推时点回读 | `ls-remote` 主头 = 合入分支 tip（双头相等 by construction，逐字回读见本 lane 交付终行；本报告内不自引用本终稿提交哈希） |
| 推后定向复跑 | 主头 tip 树与合入分支 tip 逐字一致；`test_stream_usage`（23）、`test_edits`（29）、`test_q5_groups_anon`（12）、`test_credential_scan_guard`（链 seg145 同口径）在该 tip 树复跑 rc，结果回读见交付终行（同代码面已在 seg1 定向段与 seg2 全链 seg145/153/156/157 链内新鲜全过，本复跑为落点自证，不以此冒充 §6.2 H 面） |
| 终态文件面 | 本终稿提交删除 seg2 证据副本（`chain-cand/base.tsv` 两份 + cand/base-same/base-own 三名集九份 txt，仅检查名/段号rc，无环境值；证据历史保留于分支 seg2a–seg2f 检查点谱系、终态 tip 树不含）；终态相对 HM `5714d3e` 的 name-status 恰 8 文件（7 代码文件见 §3 + 本报告），`package-lock.json` 零改动 |
| 实例卫生 | 双侧 `wrangler dev` 已停（端口 18789/18790 closed 回读）；`node_modules`/`.wrangler`/`.dev.vars` 与回测覆写文件（工作树 `backtest-local.md` 已复原、`backtest-local.json` 为忽略文件）未入本仓提交；含 harness 打印临时值的原始日志只存容器证据目录、不入仓；凭据值从未打印、从未写入仓库或本报告 |
| 回滚 | 在主头 `git revert fd47a11`（D2 代码提交）回合入前代码面，再按需 revert 本合入报告系列检查点 docs；未执行，仅记录（3735 步 8 口径：推后若定向翻红方执行，本刀推后定向见上行） |

门禁终判（对 §2 验收表）：M1 PASS（Q5 门 + 冲突面仅 `package.json` + 实 cherry-pick `fd47a11`）、M2 PASS（156→157 并集、两套件各 1 次、7/7 blob 同 `b72f632`）、M3 PASS（stream 23/0、edits 29/0、q5 12/0、py_compile 过）、M4 PASS（全链基线 156/156、合入 157/157，字面失败对称差 ∅、新增红 ∅）、M5 PASS（e2e 候选 10/0 vs 基线干净 7/3）、M6 PASS（1004 同 harness 三名集对称差 0 逐序一致 + own 辅证失败对称差 0）、M7 PASS（一次 FF + 回读 + 推后复跑，见上表与交付终行）、M8 PASS（H 面清单与 NOT-TESTED 边界登记于 §6.2，不冒充已验）。

### 5.2 结论

- **合入范围 DONE**：Gate0 过（主头 `5714d3e` 无漂移）；seg1 cherry-pick `e610e17` 至现主头 + `package.json` 链尾并集（156→157 段，`test_edits`/`test_stream_usage` 各 1 次）得 `fd47a11`，7/7 blob 与 3689 验证树逐字同；seg2 双侧对账全过（全链零红对称差 ∅、e2e A/B 干净复现、1004 三名集对称差 0）；seg3 一次 FF 推主头回读一致、推后定向复跑过（见 §5.1）。终行 marker 见交付末行。
- **未验面如实单列（不冒充）**：① DB 直连面（U1 口径）与 API Testing MCP 面（端点 assert/request/collection/load_test，U2 Anthropic MCP 面）本刀**未执行**，列 §6.2 H 面 NOT-TESTED，留复验 lane 在合入后主头树 fresh 重跑；3689 两轮 MCP/DB/Anthropic PASS 只作对照锚引用（合入代码 blob 已逐字等价于其已验树，§3）。② 生产部署面（线上 HTTP、生产 D1 行级真实值、真实 provider 实时面）未验、且本刀不部署。③ `migrate.py --local` 有界超时 caveat 双侧对称登记于 §4.4（rc=124 TABLES 段前部，schema CREATE 已含 migrate 列，seed/backtest/e2e 双侧同口径运行通过）。
- **硬边界全程遵守**：串行 main 写者只写合入分支与门禁全绿后一次 FF 的主头；未改 prep/verify/fix 分支（逐段 ls-remote 回读核未动）；禁 force-push 未触发；未部署；未本地打包 Docker 镜像；取仓只用 tree:0 + sparse 起步（展开全树仅为双侧同口径测试工作树）、未用 raw clone/`fetch --all`/`blob:none`；无凭据值出现在输出/报告/commit。

## 6. 合入后第 6 步验证清单

口径：合入完成且主头含 `fd47a11` 代码面（主头 tip 树 = 合入分支 tip 树，相对合入前主头 `5714d3e` 仅 §5.1 八文件差异）；被测面为本地 wrangler + fake/本地 D1 harness（LOCAL 帽子口径）。P 面为本刀已实测项，H 面为本刀未执行、留复验 lane 在合入后主头树上 fresh 重跑的面（§6.2 逐项 NOT-TESTED）。

### 6.1 P 面（代码/定向/全链/1004/e2e，本刀已实测项标 ✔）

| # | 项 | 判据 | 本刀状态 |
| --- | --- | --- | --- |
| P1 | 主头落点 | `ls-remote` 主头含 `fd47a11` 祖先链，代码树相对 `5714d3e` 仅 7 代码文件 + 本报告；prep/verify/fix 分支未被改写 | ✔（§5.1 回读；终态 diff 实测八文件） |
| P2 | 定向套件 fresh（主头 tip 树） | `test_stream_usage` 23/0、`test_edits` 29/0、`test_q5_groups_anon` 12/0 皆 rc=0；`test_credential_scan_guard` 链 seg145 口径 rc=0（fixtures 保留、golden 在位） | ✔（seg1 定向段 + seg2 全链 seg145/153/156/157 + 推后复跑见 §5.1） |
| P3 | 全量链 157 段 | 合入侧 157/157 rc=0；合入前基线 `5714d3e` 同口径 156/156 rc=0；双侧字符面失败集对称差 = ∅、新增红 = ∅（Q5 stale/级联面在 HM 已消除、合入后无复发） | ✔（§4.3 双侧同场逐段机算，证据历史 seg2a/2b） |
| P4 | 1004 同配方（三名集复算） | 同一候选 harness 双侧各 980/1005：PASS/FAIL/SKIP 名集对称差 = 0 且逐序一致（25F = email 12 + oauth 10 + quota-reserve 3 环境/基线面）；own 辅证 979/1004 失败对称差 = 0、pass 差恰 telemetry 1 项 | ✔（§4.5 逐轮机算，证据历史 seg2d–2f） |
| P5 | 双实例 e2e A/B | 候选 10/0（A 面无 usage 流非零估算计费 `11/10 quota=4`、B 面真实 usage 帧 `7/5` 不覆盖）vs 基线干净 7/3（A 面零计费三项红、B 面 PASS） | ✔（§4.4 双实例同 harness 实跑） |
| P6 | 链位/钉面 | `test:unit` 157 段（HM 156+1）、stream/edits 各 1 次、无重复段、`test_q5_groups_anon` 下界 `>=154` 口径通过（157 段不复发 stale 精确钉红） | ✔（§3 并集断言 + 链内 seg153/156/157） |

### 6.2 H 面（DB 直连 / MCP / Anthropic 实时面；本刀 NOT-TESTED，留复验 lane 在合入后主头树 fresh 重跑，本刀不冒充其结果）

种子口径（H 面预期形状，数值以复验轮 fixture 文案实测为准）：本地 seeded worker（admin + demo 用户）+ 纯本地 mock 上游（OpenAI mock 无 `include_usage` 时不发 usage 帧、Anthropic mock 流全程不发 usage）+ type=1/type=14 双渠道 provisioning；令牌/cookie 只存容器 `/tmp` 0600 文件、不得入仓、collection 导出须脱敏复核。3689 两轮同口径数值（OpenAI 无-usage `12/10 quota=4`、有-usage `7/5 quota=2`、Anthropic 无-usage `6/10 quota=84`，fixture 文案长度决定估算值）只作复验偏离侦测锚。

| # | 面与动作 | 预期判据（复验 lane 逐项 fresh 重跑后方成立） | 本刀状态 |
| --- | --- | --- | --- |
| H1 | MCP `GET /api/status` assert 面 | 200、`success=true`、`data.status=ok`（users/models 计数与种子口径一致） | NOT-TESTED（本刀仅以 curl 探 `/api/status` 200 作实例就绪门，不冒充 MCP assert 面） |
| H2 | MCP `POST /v1/chat/completions` stream 无 include_usage（mock 不发 usage 帧）+ `GET /api/log/self` 读回 | 流 200/`text/event-stream`；无-usage 行 `prompt_tokens>0, completion_tokens>0, quota>0`（估算计费生效），数值与 e2e A 面/API 读回互证 | NOT-TESTED |
| H3 | MCP `POST /v1/chat/completions` stream 有 include_usage + log 读回 | 流 200；真实 usage 帧数值逐字入行（不被文本估算覆盖），与 H2 行可区分 | NOT-TESTED |
| H4 | MCP `GET /api/log/self` assert 面 | status/success/items 存在性 PASS；数组下标 JSONPath 断言为已知 MCP 工具面限制（3689 两轮同型登记，以 request 读回互证、不冒充该路径通过） | NOT-TESTED |
| H5 | Anthropic MCP 面：`POST /v1/messages` stream 无 usage（Anthropic mock，经 `x-api-key` + `anthropic-version` 头）+ log 读回 | 流 200/`text/event-stream`；消费行 prompt/completion/quota 非零（缺失半填补 + tool_use 块口径），与单测 `passthroughAnthropicStream` 面及 H6 DB 直连行互证 | NOT-TESTED |
| H6 | DB 直连面（U1 口径）：`wrangler d1 execute newapi-db --local` 查 `logs` 消费行 `prompt_tokens/completion_tokens/quota/type/channel_id` | 三行（OpenAI 无-usage / 有-usage / Anthropic 无-usage）字段与 API `log/self` 读回逐字一致 | NOT-TESTED |
| H7 | MCP 工具/collection 面：`@cocaxcode/api-testing-mcp` initialize/tools/list/import 四端点、按名回读、collection 保存导出脱敏、轻量 `load_test` | 工具面 42 可达、核心 assert 全过（H4 下标限制除外）、collection 脱敏复核 0 命中随复验分支推送、load_test 仅登记延迟不作正确性判据 | NOT-TESTED |
| H8 | 生产面 | 线上部署环境 HTTP、生产 D1 选项/日志行级真实值、真实 OpenAI/Anthropic provider 实时计费面——本刀不部署、本地 harness 结果不得推断为生产已验 | NOT-TESTED（边界登记） |

- 端点全集（H 面口径）：`GET /api/status`、`POST /v1/chat/completions`（无/有 `include_usage` 两面）、`POST /v1/messages`（流无 usage 面）、`GET /api/log/self`；动作全集 = {MCP assert, MCP request 读回, DB 直连 SELECT, collection 脱敏导出}。
- 本刀与 H 面关系：合入代码 blob 与 3689 已验树逐字同（§3 七文件），H 面预期与 3689 两轮 PASS 同型；但合入后结论须复验 lane 在新主头树逐项 fresh 重跑方成立，本刀不预判其结果、亦不以 P 面全过冒充 H 面已验。满足 P1–P6 与 H1–H7 口径（H8 为边界登记项）后复验 lane 方可报其自身第 6 步结论。

## 7. 卫生与自证（终）

| 段 | 提交 | push 后 ls-remote 回读 |
| --- | --- | --- |
| seg0 骨架 | `dcd5c0b` | MATCH（合入分支新建）；主头仍 `5714d3e` |
| seg1 cherry-pick `e610e17`→`fd47a11` + 检查点 docs | `fd47a11`；检查点 `feb90a9` | MATCH；主头未动 |
| seg2a 候选全链 157/157 | `4ce7e7d` | MATCH；主头未动 |
| seg2b 基线全链 156/156 + 双侧对账 | `1ef81fd` | MATCH（主头仍 `5714d3e` 回读） |
| seg2c provisioning + e2e A/B | `348f2b6` | MATCH；主头未动 |
| seg2d 1004 cand-same 980/1005 | `c14bec9` | MATCH；主头未动 |
| seg2e 1004 base-same 三名集对称差 0 | `bdcb61c` | MATCH；主头未动 |
| seg2f 1004 base-own 辅证 + seg2 判据 | `b7caffb` | MATCH；主头仍 `5714d3e`（推前回读） |
| seg3 推主头 + 本终稿（本提交） | HEAD（合入分支 tip，一次 FF 推主头） | 主头=合入分支=本提交（by construction，推后逐字回读见交付终行；本报告不自引用本终稿哈希） |

- 纪律自证：本刀只写合入分支 `merge/newapi-d2-20261206` 与门禁全绿后一次 FF 的主头 `migration/colab-20261126`；未改 prep/verify/fix 分支（逐段 ls-remote 回读核未动、终回读见交付终行）；未 force-push；未部署；未本地打包 Docker 镜像（回测只用本地 node/wrangler harness）；未用 plumbing 拼树（实 cherry-pick ort 合并结果与 merge-tree 预测及 3689 验证树 blob 逐字一致）；长回测分段增量落盘（runner 逐段 log + `results.tsv` fsync 追加、1004 逐轮保存 JSON 副本机算），无单调用长等硬撑；两次会话迁移（`47c331fcc1c7`→`8ae290f50a74`→`fb4f7d79cbca`）均自远端已推检查点续跑、旧容器未推证据作废重跑并在 §4.0 登记，不冒充旧数字。
- 落点：当前容器 hostname `fb4f7d79cbca`，独占仓 `/work/newapi-d2-merge-20261206`（tree:0 + sparse 取仓、展开全树作双侧工作树基底），基线/候选 detached 工作树同仓 worktrees（跑毕实例已停、工作树 tracked 零改动）；迁移前落点备案见 §4.0。
- marker 作用域：DONE 仅指本合入刀范围（Gate0 + Q5 门 + cherry-pick 并集 + 定向/全链/e2e/1004 双侧对账 + 一次 FF 推主头回读 + 本报告第 6 步清单）完成，不代表已部署、生产 D1/provider 实时面已验或 §6.2 H 面已由本刀重跑。

NEWAPI-D2-MERGE-DONE

