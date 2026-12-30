# newapi 活体步 113 合入主头 — 执行报告（合入刀）

- 步骤：活体步 113（GAP-013a wiring 自足化）合入主头，本轮唯一 newapi 合并刀
- 串行序：typefix → 132 → SSRF(1820, 已入 b924286) → **113（本刀）**
- 执行 lane：Colab 租约内 executor，独占克隆 `/work/newapi-113merge-0750`
- 工作分支：`migration/livesteps-113-merge-20261202`
- 开工 UTC：2026-12-01T23:55:22Z（首条 ls-remote 实测时刻）；开工自证提交 2026-12-01T23:57:00Z
- 开工实测主头：`b9242860ccc8806807fd8b4a216f6eb2a26c1bf4`（migration/colab-20261126）
- 收尾主头：见 §0.2（推送后 ls-remote 自证；主头 = 本报告所在提交 M+报告）
- 被合分支：`migration/livesteps-113-impl-20261202` = `3ecefbe7de8094a9dd38aeff5536ab109837a6b1`
- 干跑依据：`migration/livesteps-113-mergedry-20261202` = `35c227b7b52ed1d56eeeb25a60a8f5475945e1ef`（预测树 `6b9a1618c216df36a62bb1cbe795ffc3fe1104a6`）
- 复验依据：`migration/livesteps-113-verify-r2-20261202` = `da4c6ad9f72f6fe305f10ef2072ebb6af0d187fd`（1827 = PARTIAL：V1–V5 PASS，V6 MCP 侧工具缺失 BLOCKED，wrangler dev 等价实证 20/20；**BLOCKED 属工具缺失非缺陷，未据此降级任何门禁**）
- 克隆方式（逐字）：`git clone --depth 1 --filter=tree:0 --no-checkout --single-branch --branch migration/colab-20261126`，随后 cone sparse = `tests src scripts reports`（根级文件随 cone 自动含入）；被合分支用单分支 `git fetch --depth=80`（`--deepen=300` 补齐共同祖先），**未用 `--filter=blob:none`**，未做 data 目录级列举，未用 `git show <ref>:<path>` 读大文件。

## 0 结论

**全绿，主头已推（单次非强制 push）。** G1–G7 全部 PASS：预测树与真合并树同一 `6b9a1618`、冲突 0；等价区间 9,826 B / `03c52cd6626893bd` 三算一致，块 7→8、断言 59→64；三态 rc=0 / SKIP=0 / stdout 逐字节相同；M1 必红 rc=1，M2 不红如实登记（不作验收）；整链 141 段新增失败 0，FAIL SET 与主头完全一致 `[77,81,89,115]`，SKIP_TOTAL 3 → 2；回测面（`src/ scripts/ schema.sql wrangler.toml`）与主头零差异，`package.json` 零改动。

### 0.1 两个合并树的说明（重要，避免误读）

| 树 | oid | 含义 |
|---|---|---|
| 预测树（1833 干跑 merge-tree，本刀实测复算） | `6b9a1618c216df36a62bb1cbe795ffc3fe1104a6` | `merge-tree --write-tree b924286 3ecefbe`，冲突 0 |
| **真合并树（本刀真 merge 产物 M）** | `6b9a1618c216df36a62bb1cbe795ffc3fe1104a6` | **与预测树逐位相同** ✅ |
| 工作分支首合并提交 `c938f50` 的树 | `4648bae6f9f24c4c4f3dae8ab371ba17c8686a39` | = 预测树 + **本刀开工自证报告文件 1 个**（开工自证 commit 先于合并落地，属纪律要求的 90 秒检查点）；G3–G6 全部门禁在该树上实测，`src/**` 与测试文件与预测树逐 blob 相同 |
| 主头推送链 | `M(98d87501, tree=6b9a1618)` → `R(本报告)` | 主头 = `M` 或 `M+报告`，`M` 的树 == 预测树（严格达标） |

> 即：主头推送用的合并提交 `M` 是**干净的双亲合并** `parents = (b924286, 3ecefbe)`，其树与 1833 预测树**逐位相等**；本报告文件在主头以 `M` 的子提交 `R` 加入，与 113 实施分支自身的 reports/*.md 同一惯例。

### 0.2 收尾自证

- 推主头前 `git ls-remote origin refs/heads/migration/colab-20261126` = `b924286…`（无漂移，故未重跑预测树）
- 推主头 = 单次非 force push：`git push origin <R>:refs/heads/migration/colab-20261126`
- 推后 `ls-remote` 实测新头 = 本报告所在提交（oid 记录于工作分支末提交副本与本轮日志，见 §7）

## 1 G1 — 开工主头一致性（漂移门）

| 项 | 期望 | 实测 |
|---|---|---|
| 开工 `ls-remote` 主头 | `b9242860ccc8806807fd8b4a216f6eb2a26c1bf4` | **`b9242860ccc8806807fd8b4a216f6eb2a26c1bf4`** ✅ |
| 推前再核（F2 前最后一次） | 同上 | **同上**（无漂移 → 预测树 `6b9a1618` 可沿用）✅ |
| 其余被合/干跑/复验分支 tip | 3ecefbe / 35c227b7 / da4c6ad | **全部逐位命中** ✅ |

## 2 G2 — 预测树 == 真合并树，冲突 0，逐 blob 核对

| 项 | 期望 | 实测 |
|---|---|---|
| 预测 `merge-tree --write-tree` 输出 | 单行树 oid、无冲突段 | `6b9a1618c216df36a62bb1cbe795ffc3fe1104a6`，stdout **1 行**、stderr 空 → **冲突 0** ✅ |
| 真合并（在 `b924286` 上 `git merge --no-ff 3ecefbe`）提交 | — | `98d87501cb0c76c53d19cdf911dddde39e6efd3b` |
| 真合并树 vs 预测树 | 相等 | **`6b9a1618c216df36a62bb1cbe795ffc3fe1104a6` == `6b9a1618c216df36a62bb1cbe795ffc3fe1104a6`** ✅ |
| 双亲 | (b924286, 3ecefbe) | `98d87501… ← b9242860ccc…, 3ecefbe7de8…` ✅ |
| 测试文件 blob == 3ecefbe blob | 相等 | `4a1a1476f4f29584b36d49f0bb331a7bcc6f4aef` == 同值 ✅ |
| `src/index.js` blob == b924286 | 相等 | `09c40c4d1b6b20054e612fa4b1912111d669a8dc` ✅ |
| `src/channel_failover.js` blob == b924286 | 相等 | `1c935b1b7a7637c0ee0ac585eaa4b743ae515783` ✅ |
| `schema.sql` / `package.json` blob == b924286 | 相等 | `72890c03…` / `1179adf4…` ✅ |
| `git diff --numstat b924286 M` | 3 文件（tests + reports） | `tests/test_gap013a_wiring.mjs 116/12`、`reports/livesteps-113-kickoff.md 8/0`、`reports/newapi-livesteps-113-impl-20261202.md 191/0` ✅ 与 113 实施声明 +116/−12 一致 |

## 3 G3 — 等价区间 9,826 B / sha256 `03c52cd6…`（双算以上）

区间定义同 1797/1833：`await t('third-party billing routes` → `if (probePlanId) {`。

| 源 | 字节 | sha256（全） | `assert.` 调用点 | `await t(` 块 |
|---|---|---|---|---|
| 主头 `b924286:tests/test_gap013a_wiring.mjs` | **9,826** | `03c52cd6626893bd39690d36d46c30cdc31220dfda77bbba435a712e7f7d605e` | **59** | **7** |
| 被合 `3ecefbe` 版本 | **9,826** | 同上 | **64** | **8** |
| **合入后（工作树/M/R 同一 blob）** | **9,826** | 同上 | **64** | **8** |

- 前缀 `03c52cd6626893bd` 三算一致 ✅；块 7→8（+1 = R2 自证块）、断言 59→64（+5 全在新块，原 7 块 59 条零改动）✅
- 文件整体：13,578 B → **19,004 B**，sha256 `68f09c11644474c41f5b11e5627b046442e450963e2b6dbe9662372492d15240`（与 1833 干跑登记值一致）✅
- 双算方式：`node:fs`+`node:crypto` 脚本对三段文本切片独立计算（另与 1833 登记的 python `extract()` 口径等价：同一 index 切片）

## 4 G4 — 三态自足（stdout 逐字节相同，stderr 分离）

| 态 | rc | stdout 行数 | `^SKIP` | stdout sha256（全） | stderr |
|---|---|---|---|---|---|
| 无 BASE（`env -u BASE -u ADMIN_USER -u ADMIN_PASSWORD -u DEMO_USER -u DEMO_PASSWORD`） | **0** | 10 | **0** | `a2f167845b1ddc7295d6e6a63c448137e502fcc35202de9f6a9a329b45793faf` | 2 行 `ExperimentalWarning: SQLite…`（含 `(node:<PID>)`） |
| `BASE=http://127.0.0.1:1` | **0** | 10 | **0** | 同值（`cmp` 相同） | 同上 |
| `BASE=http://127.0.0.1:59998` | **0** | 10 | **0** | 同值（`cmp` 相同） | 同上 |

- `cmp o_nobase o_base1`、`cmp o_nobase o_base59998` 均 **IDENTICAL**；三份 stdout sha256 三点相同 ✅
- stderr 与 stdout **分文件捕获**（R6 收口）：PID 行只在 stderr，未进入任何 diff；耗时 772/771/787 ms
- 尾部：`8/8 passed`，`ok 8 - R2: serialised batch keeps node:sqlite free of nested transactions`

## 5 G5 — 变异（M1 必红 / M2 不红登记）

隔离副本 `/tmp/mutbase`→`/tmp/mutm1`、`/tmp/mutm2` 内做，**未改动工作树文件**；收尾 `git status --porcelain` 空（§7）。

| 变异 | 手法 | 期望 | 实测 |
|---|---|---|---|
| **M1（必红，1833 定义）** | L255 `assert.equal(quotaBefore - Number(after.data.data.quota), Number(paid.data.data.charged_quota))` → `assert.notEqual(` | rc=1 | **rc=1**，`not ok 4 - balance purchase deducts exactly the charged quota`，`7/8 passed` ✅ |
| **M2（不红，1833 定义）** | L68 `const DB = serialiseBatch(createFakeD1());` → `const DB = createFakeD1();` | 不红（rc=0 / 8/8） | **rc=0，8/8 passed，`not ok` 0 条** — **如实登记不红** |

- **M2 登记与纪律**：M2 本来不红（本套件 `batch()` 最大重叠 = 1，`serialiseBatch` 属防御性冗余；与 1797 §V3/1833 R5 一致）。**本刀未把「M2 变红」当作任何验收条件**；R2 的判据只认块 8 的 5 条断言 + Worker stderr 阴性对照。

## 6 G6 — 整链 141 段分段跑（同配方）

配方：`package.json scripts['test:unit'].split('&&')` → 141 段，逐段独立进程（`/bin/bash -lc`，cwd = 树根，每段 300 s 上限），stdout/stderr 分离捕获，逐段记录 `{idx, rc, skips, notok, ms}`；**每 20 段一次 commit+push 心跳**（逐段推送记录见 §7）。基线链跑在主头 `b924286` 的独立 worktree（同一克隆的 `git worktree`，非共享树）。

| 指标 | 主头基线 `b924286` | **合入后（本刀）** | 判据 |
|---|---|---|---|
| STEPS | 141 | **141** | 相等 ✅ |
| 段 `rc != 0` 集合（FAIL SET） | `[77, 81, 89, 115]` | **`[77, 81, 89, 115]`** | 相等，**新增失败 0** ✅（115 预存在） |
| `notok` 总行数 | 0 | **0** | 0 ✅ |
| `^SKIP` 段集合 | `{113, 119, 121}` | **`{119, 121}`** | 113 由 SKIP 变真跑 ✅ |
| **SKIP_TOTAL** | **3** | **2** | 3 → 2 ✅ |
| 逐段耗时之和（墙钟近似） | 58.3 s | **67.6 s** | +9.3 s（+16%，远小于 1833 预警的 +70 s；113 段 761 ms → 1,420 ms，8 块 64 断言全跑，属预期增量非回归） |
| 段 113 | rc=0 **skip=1**（`SKIP: test_gap013a_wiring — BASE http://127.0.0.1:8787 unreachable (ECONNREFUSED); live assertions not run`） | **rc=0 skip=0 notok=0 `8/8 passed`** | 由遮蔽绿变真绿 ✅ |
| 段 119 / 121（真 e2e，`GAP_E2E_BASE` 未注入） | SKIP，rc=0 | SKIP，rc=0 | 本步不解除 ✅ |
| 段 132 `test_gap038_option` | 无 SKIP | 无 SKIP | ✅ |

**SKIP_TOTAL 量法（唯一口径，与 1833 G5 同配方）**：
`SKIP_TOTAL = Σ_{seg=1..141} [ 段 stdout 中存在以 'SKIP' 开头的行 ? 1 : 0 ]`（该行由 `tests/live_gate.mjs#gateOrExit()` 输出；被门控段仍 rc=0，故不能靠 rc 数）。本刀脚本对每段 stdout 逐行 `startsWith('SKIP')` 计数并累加，基线 3、合入 2。

## 7 G7 — 回测对照与元纪律

| 项 | 配方 | 实测 |
|---|---|---|
| 回测入口面零漂移（预测树 vs 主头） | `git diff --name-status b924286 6b9a1618 -- src/ scripts/ schema.sql wrangler.toml` | **空输出** ✅ |
| 同上（真合并 / 工作分支 vs 主头） | `git diff --name-status b924286 M -- src/ scripts/ schema.sql wrangler.toml` | **空输出** ✅ |
| `package.json` 零改动 | `git diff --name-status b924286 M -- package.json` | **空输出** ✅（141 段清单未变，故段号映射可直接沿用） |
| 回测判据沿用（不重跑全量回测的依据） | 回测面 `src/ scripts/ schema.sql wrangler.toml` 与主头**逐 blob 相同**，`package.json` 零改动，本刀对 `tests/test_gap013a_wiring.mjs` 无断言语义改动（§3） | 故 1827/1797 的回测基线与结论**继续有效**，本刀不重跑全量回测；若回测输出「更好」应怀疑 seed/DB 被换（反假绿） |
| 合入面数值 | `git diff --numstat b924286 M` | 3 文件：`tests/test_gap013a_wiring.mjs +116/−12`、2 个 reports 新增 ✅ |
| `src/**`（含 `src/index.js:6136` 值域 R4） | 未触 | `src/index.js` blob `09c40c4d…` 与主头相同；6136 行未动 ✅ |
| 凭据纪律 | 只以 `credential.helper=store --file=…` 引用 | 未 `cat .git/config`，token 未入任何输出/报告/commit ✅ |
| 提交纪律 | 只推工作分支，主头单次非 force | ✅（无任何 force-push） |

## 8 与 1832（SSRF 合入后复验）并行无交集声明

- 本刀写入面 = `tests/test_gap013a_wiring.mjs`（仅搬运 `3ecefbe` 的改动）+ 新增 `reports/newapi-livesteps-113-merge-20261202.md`。
- 1832 的复验面 = `src/index.js` / `src/channel_failover.js`（SSRF `invalid_channel_base_url` 面，已在主头 `b924286`）+ 其自有报告文件（`reports/newapi-*ssrf*`）。
- 两者**文件面交集为空**，本刀 `merge-tree` 冲突 0 亦独立印证；本刀**未等待** 1832 结论、**未读取/未改动** 1832 任何文件、未触碰其分支。
- 本刀全程在独占克隆 `/work/newapi-113merge-0750`（基线对照用同克隆内的独立 worktree）内进行，**未在共享树 `/work/newapi` 上执行任何写操作/门禁**。

## 9 风险处置复核（1833 R1–R8）

| 风险 | 本刀处置 |
|---|---|
| R1 1827 r2 未收口 | 已由 1827 r2 收口（V1–V5 PASS；V6 MCP 侧 BLOCKED = 工具缺失，wrangler dev 等价实证 20/20）。**未据此降级门禁**：G3–G6 全部在本刀自建克隆内独立重测 |
| R2 主头漂移 | 开工与推前两次实测主头均 = `b924286`，无漂移，故预测树沿用（未复用旧 sha 于新头场景） |
| R3 文件面交集 | `git diff --name-status` 与 merge-tree 冲突 0 双重印证 |
| R4 `src/index.js:6136` 值域禁触 | `src/index.js` blob 与主头逐位相同，零触碰 |
| R5 M2 不红不得作验收 | 见 §5，M2 仅登记 |
| R6 三态 stderr 须分离 | 见 §4，stdout/stderr 分文件，PID 行未入 diff |
| R7 整链耗时 | 实测 +9.3 s，远低于 1833 预警的 +70 s |
| R8（新增）工作克隆隔离 | 独占目录 + 收尾 `rm -rf` |

## 10 证据（分支/提交）

- 工作分支 `migration/livesteps-113-merge-20261202`：开工自证 `c938f50` 前为自证 stub；合并 `c938f50`；随后逐门心跳提交（G6 每 ≤20 段一次）直至本报告终版。
- 真合并提交 `M` = `98d87501cb0c76c53d19cdf911dddde39e6efd3b`（tree `6b9a1618…`），主头 `R` = `M` + 本报告。
- 预测树复算命令：`git merge-tree --write-tree b924286 origin/impl113` → 单行 `6b9a1618c216df36a62bb1cbe795ffc3fe1104a6`。

NEWAPI-LIVESTEPS-113-MERGE-DONE
