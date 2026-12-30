# newapi NEXT-3 · 测试链与 DONE 闭环批（fix/newapi-next3-20261206）

分支-only：只推 `fix/newapi-next3-20261206`，禁写主头（`main` 与
`migration/colab-20261126` 均不写）、禁部署；合入排串行序后另派复验。

接力说明：前任实施 lane conv 3644 长时间无转录增长停滞，未推任何检查点
（远端回读见 seg0 Gate0：`fix/newapi-next3-20261206` 不存在，仓内无本报告文件），
其末段活动（核查上游错误状态断言测试）无落盘证据。本 lane 为接力续作，
以远端头与磁盘现状重建断点，不重复已完成工作。本 lane 首回合落
executor `16f74cde59ae` 时 credstage staging 缺失未能推进；会话迁移后落
**backend `colab-h` / hostname `fb4f7d79cbca`**，credstage 补齐、Gate0 通过。
后续各段实际落点 hostname 以各段记录为准，终稿复核。

## seg0 · Gate0 与取仓

- Gate0：`mkdir -p ~/.config/git`；`/work/credstage/.git-credentials`
  （397 字节 / 0600）复制到 `~/.config/git/credentials`（0600），
  `credential.helper=store`、`gc.auto=0`；凭据值未打印、未写入任何文件/报告。
- 对显式远端 `https://github.com/stickland1101/newapi.git` 的 `git ls-remote` rc=0：
  `HEAD` = `5ede693ac72af1ea59cf9bb0943f86ec382e1b87`（main 旧快照）、
  `refs/heads/migration/colab-20261126` =
  `aceacd72eeb6a07f4eb25011c3899b437a5a6985`（主头未漂移，本分支自此切出）、
  `refs/heads/verify/newapi-next2-edits-20261206` =
  `5208a7272a992daf8b76a4bd9c620bd48ab50fd2`、
  **`fix/newapi-next3-20261206` 不存在**（前任未推，断点即此）。
- 取仓：独占目录 `/work/newapi/next3-20261206`，
  `git clone --filter=tree:0 --no-checkout --branch migration/colab-20261126 <显式远端>`
  + cone sparse（`reports src tests scripts public`）后 checkout；
  未用 raw 全量 clone，未用 `blob:none`，未 `fetch --all`
  （后续仅单 ref 定向 fetch：verify/next2、fix/q5-chainpin 核对姐妹修复）。
- 上游对照仓：独占 `/work/upstream-next3-185e1e5/repo`，同样
  `--filter=tree:0 --no-checkout --sparse` +
  `git fetch --depth 1 --filter=tree:0 origin 185e1e51a0110b09098f466cebbdf4633cea2855`
  后 checkout，`git rev-parse HEAD` = `185e1e5…` 已回读；上游只读，不写入。

## seg0 · NEXT-3 定义与三条件口径（范围源）

范围权威源：`reports/queue-audit-20261130.md` §4 NEXT-3（审计基于旧快照
`2bab063…` 代，本 lane 已按现头 `aceacd7` 重跑侦察，见下表）：

> **NEXT-3（P1，测试链与 DONE 闭环批）**：范围限 `package.json` 的 `test:unit`
> 与 `reports/iteration-*.md`（不改实现）：把 022/024/025/026/031/032/033/038/041
> 的现有测试加入链；034/035/038/041 等补末行 DONE 标记；033 的组合标记明确覆盖
> OAuth 子集。**验收**：这些编号三条件全成立；`npm run test:unit` 全绿（含新增项）；
> 报告末行逐条可 grep 到编号。

三条件（同文件 §0 机械口径）：(1) 有实现/接线证据；(2) 对应测试文件存在
且出现在 `test:unit`；(3) 相关 `reports/iteration-*.md` 最后非空行是覆盖该
编号的 DONE 标记（组合标记仅在明确覆盖时接受）。

## seg0 · 现状侦察（aceacd7，154 段链）

审计快照之后多批 20261206 合入已关掉大部分缺口。本 lane 逐项重跑后的缺口清单：

| 编号 | (1) 实现证据（现头） | (2) 测试在链（现头 154 段） | (3) iteration 末行 | 缺口 |
| --- | --- | --- | --- | --- |
| 022 | ✅ `src/index.js:211` import、`:624/:637` 分派；`src/auth/passkey.js:155/:158` login 两路；`passkey_settings.js:210` `explicitPasskeyEnabled`；`passkey_audit.js:25-26` 事件（remediation 三缺口已关） | passkey 四件 + webauthn ✅在链；`test_passkey_settings_audit.mjs` 存在未入链 | `iteration-022-remediation.md` 末行 `GAP-022-DONE` ✅ | 仅 (2) 差 settings_audit 一件 |
| 024 | ✅ `src/index.js:337-340` imports、`:587` catalog 分派 | `test_authz_gap024.mjs` ✅ | `iteration-024-authz-rbac-stepup.md` 末行 `GAP-024-DONE` ✅ | 无（终稿复跑确认） |
| 025 | ✅ `src/index.js:194` import、`:2312` normalize | `test_gap025_channel_fields.mjs` ✅ | `iteration-025-channel-model-fields.md` 末行 `GAP-025-DONE` ✅ | 无 |
| 026 | ✅ `src/index.js:228-237` P1–P4 imports | `test_channel_ops_gap026{,_p2,_p3,_p4}.mjs` ✅ | P1/P2/P3 末行 `GAP-026-P{1,2,3}-DONE` ✅ | 无 |
| 031 | ✅ `src/index.js:301` import、`:1586/:6564/:7082` 注入 | `test_gap031_log_fields.mjs` ✅ | 两文件末行 `GAP-031-DONE` ✅ | 无 |
| 032 | ✅ `src/index.js:269` import、`:667` 分派 | `test_gap032.mjs` + route_matrix(_e2e) ✅；`test_gap032_e2e.mjs` 存在未入链、无门控（硬编码 8793，预跑 rc=1 ECONNREFUSED） | `GAP-032-033-DONE` ✅ | (2) 差 e2e 一件（需对齐姐妹门控后入链） |
| 033 | ✅ topup 子集 + `src/auth/oauth_supplement.js` bindings（route-matrix 报告:41） | topup_matrix(_e2e) + oauth_subset ✅；`test_gap033_topup.mjs` 未入链（预跑 7/7 rc=0）、`test_gap033_e2e.mjs` 未入链无门控（预跑 rc=1） | 主报告末行 `GAP-032-033-DONE`，但正文 §3 历史称 OAuth 阻塞 GAP-027，覆盖不明确 | (2) 差 topup+e2e 两件；(3) OAuth 覆盖待明示 |
| 034 | ✅（审计已认） | gap034 + remediation ✅；`test_gap034_kv_invalidation.mjs` 未入链（预跑 6/6 rc=0） | `iteration-034-remediation.md` 末行 `GAP-034-DONE` ✅ | 仅附带入链 kv 件（见 seg1 说明） |
| 035 | ✅（审计已认） | gap035 + type_field ✅ | `iteration-035-relay-entry-done.md` 末行 `GAP-035-DONE` ✅ | 无 |
| 038 | ✅ `src/index.js:205` import、`:4677` `handleOption` | gap038 + option_registry ✅ | `iteration-038-remediation.md` 末行 `GAP-038-DONE` ✅ | 无 |
| 041 | ✅ `src/index.js:13` import safeQuota 家族、add_quota 段 `:1943` 起 `:1956/:1959/:1967` 全程饱和化（审计时 `:1717` 未改点已在后续合入修复） | `test_safe_quota.mjs` ✅ | `iteration-041-safe-quota.md` 末行 `GAP-041-DONE` ✅ | 无 |

全链阻断项（与 NEXT-3 验收「全绿」直接冲突）：
`tests/test_q5_groups_anon.mjs:261` 精确链长钉 `151`，现头实长 154，预跑
11 过 / 1 失败 rc=1（NEXT-2 终稿同型披露，彼时属 `fix/q5-chainpin` lane）。
该姐妹分支（`fix/q5-chainpin-20261206` @`ebbeff9`，未合入）已备自适应修复
（floor 154 + 段去重 + 缺文件检查）。本 lane seg1 同形采用（登记修复、
不弱化核查面），串行合入时与姐妹分支去重；其余引用 `test:unit` 的测试均为
包含式登记断言，追加段不破（grep 核：无尾段位置断言）。

## seg0 · 上游对照样本（185e1e5，只读抽样）

| 编号 | 上游证据（185e1e5） |
| --- | --- |
| 022 | `router/api-router.go:84-87` login/passkey 两路 + discoverable 两路 |
| 024 | `router/authz-router.go:11` catalog；`middleware/auth.go:410` `RequirePermission` |
| 025 | `model/channel.go:49/:51/:55/:56` status_code_mapping/auto_ban/param_override/header_override |
| 026 | `router/channel-router.go:58/:59/:83/:86/:103-106` priority/fetch_models/upstream_updates |
| 031 | `model/log.go:70/:71/:79` UseTime/IsStream/Other |
| 032/033 | `router/api-router.go:336` affinity usage cache（样本面；全量以 queue §3 为准） |
| 033 | `router/api-router.go:149-150/:160-161` oauth bindings 自助+管理两组 |
| 034 | `model/token.go:21/:25/:26/:30` accessed_time/model_limits_enabled/model_limits/cross_group_retry |
| 035 | `middleware/distributor.go:588` `TokenModelLimitAllows`；`middleware/auth.go:696-700` 注入 |
| 038 | `router/api-router.go:216-217/:226-227` request_policy + channel_affinity_cache |
| 041 | `common/quota_math.go:14` `MaxQuota = math.MaxInt32` 饱和语义 |

上游另有 Go 侧断言测试（如 `router/access_token_scope_test.go`、
`middleware/distributor_test.go` 的 TokenModelLimitAllows 用例）；NEXT-3 范围
限本地测试链登记，不移植上游测试（见下选型）。

## seg0 · 可复用开源方案搜索与采用/不采用

| 候选 | 内容 | 采用/不采用 | 理由 |
| --- | --- | --- | --- |
| 本仓既有测试文件（settings_audit/gap033_topup/gap034_kv/gap032_e2e/gap033_e2e） | 已存在、多数已预跑通过的套件 | **采用** | 零新依赖、直接入链；正是 NEXT-3「现有测试加入链」的对象 |
| `tests/live_gate.mjs::gateOrExit` 门控范式 | 链内 route_matrix_e2e 同款自门控（不可达即 SKIP rc=0、达即全量断言） | **采用** | 两支老 e2e 对齐此范式后可入链且不破坏全绿门禁；私有端口 8971 与兄弟文件一致 |
| 姐妹分支 `fix/q5-chainpin-20261206` 自适应链钉修复 | floor + 去重 + 缺文件检查 | **采用（同形）** | 复用已备修复而非另造；串行合入去重，避免双 lane 各改一版 |
| 上游 Go 测试移植（`router/*_test.go` 等） | Go 栈断言套件 | **不采用** | 栈不符（Go vs Workers JS），且 NEXT-3 范围限登记不改实现；上游面已由 queue 对照 + 本表样本覆盖 |
| 新 JS 测试框架（node:test 迁移等） | 框架替换 | **不采用** | 全链 `t()` harness 一致，迁移无收益且破坏 154 段既有语言 |
| GitHub Actions workflow 另建 CI 链 | 双轨门禁 | **不采用** | 既定门禁为本地双侧对账（test:unit + 1004 回测），双轨易漂移 |

## seg0 · 实施切片计划（本段后执行，逐段 push + ls-remote 回读）

| 段 | 内容 | 产出 |
| --- | --- | --- |
| seg0 | 本检查点：Gate0、断点判定、侦察表、上游样本、选型、计划 | 本文件 |
| seg1 | `package.json` test:unit 末尾追加 5 段（`test_passkey_settings_audit`、`test_gap033_topup`、`test_gap034_kv_invalidation`、`test_gap032_e2e`、`test_gap033_e2e`，154→159，不重排；034 kv 为附带项，支撑 034 条件 (2) 全覆盖）；两支老 e2e 对齐 `gateOrExit`+8971；q5 链钉同形采用姐妹修复（floor 154 + 去重 + 缺文件检查）。定向：新增 5 段逐个 rc + q5 复跑 + 032/033 链内既有段回归 | 改 3 文件（`package.json`、两 e2e、q5 测试）+ 本报告回填 |
| seg2 | `reports/iteration-032-033-log-audit-task-topup.md` 末行明示 OAuth 子集覆盖（保留 `GAP-032-033-DONE` 前缀可 grep）；其余编号末行已达标不动，逐条 grep 留证 | 改 1 文件 + 本报告回填 |
| seg3 | 双侧门禁：test:unit 逐段 rc 向量对账（基线 `aceacd7` vs 候选；共同 154 段 + 新增 5 段仅候选；q5 段预期内由红转绿单项登记，机器对账分栏）；完整 1004 回测双侧同配方失败集对账；失败就修再跑 | 本文件终稿回填 |
| seg4 | 终稿：三条件逐编号复核表、门禁结果、实际落点（backend/hostname/分支头）、终稿标记 | 本文件 |

范围外：`src/**` 实现改动（两支 e2e 与 q5 测试的改动限测试登记/门控对齐，
非实现面）、新端点、新测试文件、主头合入、部署、本地 Docker 打包。

## seg0 · 门禁口径（后续段执行）

- 定向：新增 5 段全绿（e2e 段在无 Worker 时自门控 SKIP rc=0，双侧一致口径）；
  受影响面（gap032/gap033 链内既有段、q5）复跑全绿。
- `test:unit`：双侧逐段独立执行命令文本对账（段后复原 guard 副作用），
  共同段 rc 向量除 q5 登记段外逐段一致；候选侧全绿（含新增）为 NEXT-3 验收线。
- 1004 回测：基线/候选同配方双跑，逐项状态对账，失败集对称差按共同检查名复算，
  单边 universe 检查单独分栏（沿 NEXT-2/D2 口径）；长跑分段增量落盘，禁单调用长等。
- 逐段 push 后 `git ls-remote` 回读分支头一致；主头 `aceacd7` 全程不写。

## seg1 · 测试链追加、门控对齐与 q5 链钉修复

- `package.json` 的 `test:unit` 末尾追加 4 段（154→158，不重排）：
  `test_gap033_topup.mjs`、`test_gap032_e2e.mjs`、`test_gap033_e2e.mjs`、
  `test_gap034_kv_invalidation.mjs`（034 附带项，支撑其条件 (2) 全覆盖）。
- **seg0 侦察纠正**：022 的 `test_passkey_settings_audit.mjs` 经逐段复核实为
  基线链第 131 段、早已在链（seg0 侦察的 pattern 命中列表被 `[:4]` 截断误判）；
  首轮追加造成同段重复、被 q5 去重断言当场抓红，遂撤除该重复追加，
  022 的 (2) 以基线第 131 段 + 其余 passkey 套件计（预跑 15/15 rc=0 属实）。
- 两支老 e2e（`test_gap032_e2e.mjs`、`test_gap033_e2e.mjs`）对齐链内兄弟范式：
  `import { gateOrExit } from './live_gate.mjs'`、默认基址 8793→8971、
  顶层 `await gateOrExit(base, '<suite>')`；无 Worker 时单行 SKIP rc=0，
  Worker 可达时断言全量执行（门控不吞失败，与兄弟文件同契约）。
- `tests/test_q5_groups_anon.mjs` 同形采用姐妹分支 `fix/q5-chainpin-20261206`
  的自适应链钉：`CHAIN_SEGMENTS_FLOOR = 154` 下限断言 + 段去重断言 +
  链引用文件存在性断言（替换精确钉 `151`，核查面不弱化反增两项）；
  `existsSync` 并入 `node:fs` 导入。串行合入时与姐妹分支同形去重。

定向结果（seg1，同机逐个独立执行）：

| 套件 | 结果 |
| --- | --- |
| `test_q5_groups_anon` | 12 passed / 0 failed，rc=0（修复前 11/1） |
| `test_gap033_topup`（新增段） | 7 passed / 0 failed，rc=0 |
| `test_gap034_kv_invalidation`（新增段） | 6 passed / 0 failed，rc=0 |
| `test_gap032_e2e`（新增段，门控后） | SKIP（8971 不可达）rc=0 |
| `test_gap033_e2e`（新增段，门控后） | SKIP（8971 不可达）rc=0 |
| `test_passkey_settings_audit`（基线第 131 段） | 15 passed / 0 failed，rc=0 |
| 邻居 `test_gap032` | 17 passed / 0 failed，rc=0 |
| 邻居 route_matrix_e2e ×2 | SKIP rc=0 |
| 邻居 `test_gap033_topup_matrix` | 5 passed / 1 skipped / 0 failed，rc=0 |
| 邻居 `test_gap033_oauth_subset` | 10 passed / 0 failed，rc=0 |

链面机器核：候选 158 段 / 158 唯一，与基线 154 段逐段对齐（前 154 段命令文本
逐字未改，仅尾部追加），无重复、无缺文件引用。

## seg2 · 033 OAuth 子集末行明示与其余编号末行复核

- 改动：`reports/iteration-032-033-log-audit-task-topup.md` 末行由裸
  `GAP-032-033-DONE` 改为明示覆盖子集的长标记（保留可 grep 前缀）：
  `GAP-032-033-DONE（含 GAP-033 OAuth 绑定子集：随 GAP-027 落地，
  src/auth/oauth_supplement.js 的 user_oauth_bindings/bindingsFor 与
  /api/user/oauth/bindings 路由，tests/test_gap033_oauth_subset.mjs 在
  test:unit 链内并通过；本文 §3「阻塞于 GAP-027」为当时状态的历史记录）`。
  正文历史结论不改写；route-matrix 验证报告正文已明示 OAuth 存在性，末行不动。
- 其余编号末行机器复核（`grep -v 空行 | tail -1` 逐文件，本段实测全 OK）：
  022→`iteration-022-remediation.md` `GAP-022-DONE`；
  024→`iteration-024-authz-rbac-stepup.md` `GAP-024-DONE`；
  025→`iteration-025-channel-model-fields.md` `GAP-025-DONE`；
  026→`iteration-026-p3-channel-ops.md` `GAP-026-P3-DONE`（P1/P2 同型）；
  031→`iteration-031-log-fields.md` `GAP-031-DONE`；
  034→`iteration-034-remediation.md` `GAP-034-DONE`；
  035→`iteration-035-relay-entry-done.md` `GAP-035-DONE`；
  038→`iteration-038-remediation.md` `GAP-038-DONE`；
  041→`iteration-041-safe-quota.md` `GAP-041-DONE`。
  均无需改动（审计快照之后 remediation/entry-done 报告已补齐）。

## seg3 · 双侧门禁（test:unit 逐段对账 + 1004 回测双侧对称差）

### 门禁 B：test:unit 双侧逐段 rc 对账

独立 runner 逐段独立执行命令文本（段后 `git checkout -- .` 复原 guard 类
副作用，`GAP_E2E_BASE` 未设、e2e 段自门控双侧一致），结果逐段增量落盘
lane 目录 `next3-gates/unit-{baseline,candidate}.jsonl`：

- 基线 `aceacd7`：154 段，总耗时 108.9s，非零仅第 153 段
  `test_q5_groups_anon`（精确钉 151≠154，陈年 stale）。
- 候选终稿（`b5dd182`）：158 段，总耗时 111.9s，**失败集为空（全绿）**；
  新增 4 段仅候选侧存在且 rc=0（`test_gap033_topup`、`test_gap034_kv_invalidation`
  实测通过；`test_gap032_e2e`、`test_gap033_e2e` 门控 SKIP rc=0）。
- 按命令文本对齐共同 154 段：**rc 差异恰 1 段**——q5 段基线 rc=1→候选 rc=0，
  即 seg1 同形姐妹修复的预期内登记更正（`151` 精确钉 → floor 154 + 去重 +
  缺文件检查，diff 仅该测试文件登记行，无 src 改动）；其余 153 段 rc 向量逐段一致。
- 首跑插曲（如实登记）：首次双侧跑 seg145 `test_credential_scan_guard` 双侧同红，
  根因是本 lane 稀疏集漏 `tools/`（扫描器模块缺失的假红，非代码命中）；
  补齐 `tools tmp .github .pi`（与 NEXT-2 cone 同集）后双侧全链重跑，
  上表为重跑后机器对账结果（逐段脚本对账，非人工抄数）。

### 门禁 A：完整 1004 回测双侧对称差（增强口径同配方）

配方（双侧同法，参照 NEXT-2/slice1 增强口径）：`npm ci --ignore-scripts`
于基线侧（wrangler **4.162.0**），候选侧软链同一 `node_modules`；两侧各自
由该侧 `scripts/migrate.py` 常量生成合并迁移 SQL（阶段一 TABLES 16 +
INDEXES 43 = **59** 条；阶段二 **7** 条 = 缺失列 `task.poll_failures` ALTER 1 +
DATA_MIGRATIONS 2 + 标记插入 2 + `DELETE FROM abilities` + abilities 标记 1，
合计 **66** 条，两侧 SQL 逐字相同）；`schema.sql` 先行 → 合并 SQL →
`seed.py --local --reset` → `wrangler dev --local`（基线 `:18891`/
inspector `:19891`，候选 `:18892`/`:19892`）。两侧 `.dev.vars` 逐键相同
（`JWT_SECRET` dummy 与 backtest oracle 默认对齐、GitHub/OAuth/EMAIL mock
开关、`COOKIE_SECURE=false`、`SSRF_ALLOW_PRIVATE_IP=true`、
`SSRF_ALLOWED_PORTS=` 空；均为本地假值 fixture，不入仓）。
回测命令两侧同为 `JWT_SECRET=<dummy> python3 tests/backtest.py --mode local
--no-reseed --base http://127.0.0.1:<port>`。

结果（两侧 `backtest-local.json` 机器对账，副本存 lane 目录 `next3-gates/`）：

| 侧 | 树 | 端口 | total | PASS | FAIL | SKIP | rc | 端口关闭 |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| 基线 | `aceacd7` | 18891 | 1004 | 1004 | 0 | 0 | 0 | 是（curl rc=7 复核） |
| 候选 | `b5dd182` | 18892 | 1004 | 1004 | 0 | 0 | 0 | 是（curl rc=7 复核） |

PASS 名单逐序一致（1004=1004），**PASS/FAIL/SKIP 三集对称差均为 0**，
全集对称差 0（PASS detail 含时间戳/随机值等动态字段，门禁按名集/序对账）。
两测/worker 已关；`reports/backtest-local.{md,json}` 生成物已复原，未入提交。
本分支 diff 不触 `src/**` 与 `tests/backtest.py`，双侧同分与此同构一致。

## seg4 · 终稿：三条件逐编号复核、提交链与落点

### 提交链（每段 push 后均 ls-remote 回读一致，主头未动）

| 段 | commit | 内容 | 远端回读 |
| --- | --- | --- | --- |
| seg0 | `0f6beef` | 本文件骨架：Gate0、断点判定、侦察表、上游样本、选型、门禁口径 | `fix/newapi-next3-20261206` = 提交哈希 |
| seg1 | `bd6ac12` | 链尾追加 4 段（154→158）+ 两支老 e2e 门控对齐 + q5 floor 钉同形姐妹修复 | 同上 |
| seg2 | `b5dd182` | iteration-032-033 主报告末行明示 OAuth 子集覆盖 | 同上 |
| seg3 | `df18538` | 双侧门禁结果回填（本节上） | 同上；`migration/colab-20261126`=`aceacd7…` 全程未写 |
| seg4 终稿 | （本提交） | 本节回填 | push 后回读见交付回复（本报告内不自引用本提交哈希） |

总 diff（`aceacd7..df18538`，不含本终稿 docs 提交）：6 文件，+260/−8——`package.json`、`reports/iteration-032-033-*.md`、本报告、
`tests/test_gap032_e2e.mjs`、`tests/test_gap033_e2e.mjs`、
`tests/test_q5_groups_anon.mjs`。**`src/**` 零改动**（NEXT-3 不改实现）；
测试文件改动限门控对齐与链钉登记形态。

### 三条件终表（终链 158 段，候选全绿口径复核）

| 编号 | (1) 实现证据 | (2) `test:unit` 内测试 | (3) iteration 末行 DONE | 判定 |
| --- | --- | --- | --- | --- |
| GAP-022 | seg0 表（passkey 路由/设置/审计三面现头俱在） | passkey 四件 + webauthn + settings_audit（基线第 131 段） | `iteration-022-remediation.md` `GAP-022-DONE` | **DONE** |
| GAP-024 | seg0 表 catalog/permission 接线 | `test_authz_gap024` | `GAP-024-DONE` | **DONE** |
| GAP-025 | seg0 表 channelGap025 接线 | `test_gap025_channel_fields` | `GAP-025-DONE` | **DONE** |
| GAP-026 | seg0 表 P1–P4 接线 | `test_channel_ops_gap026{,_p2,_p3,_p4}` | `GAP-026-P{1,2,3}-DONE` | **DONE** |
| GAP-031 | seg0 表 logExtraFields 注入 | `test_gap031_log_fields` | `GAP-031-DONE` | **DONE** |
| GAP-032 | seg0 表 handleGap032 分派 | `test_gap032` + route_matrix(_e2e) + `test_gap032_e2e`（seg1 门控入链） | `GAP-032-033-DONE`（seg2 明示） | **DONE** |
| GAP-033 | topup 子集 + oauth_supplement bindings | topup_matrix(_e2e) + oauth_subset + `test_gap033_topup`/`test_gap033_e2e`（seg1 入链） | 同上，OAuth 子集已明示 | **DONE** |
| GAP-034 | 审计已认（终链复跑绿） | gap034 + remediation + `test_gap034_kv_invalidation`（seg1 附带入链） | `iteration-034-remediation.md` `GAP-034-DONE` | **DONE** |
| GAP-035 | 审计已认（终链复跑绿） | gap035 + type_field | `iteration-035-relay-entry-done.md` `GAP-035-DONE` | **DONE** |
| GAP-038 | seg0 表 optionRegistry/handleOption | gap038 + option_registry | `iteration-038-remediation.md` `GAP-038-DONE` | **DONE** |
| GAP-041 | seg0 表 safeQuota 家族贯穿 add_quota 段 | `test_safe_quota` | `iteration-041-safe-quota.md` `GAP-041-DONE` | **DONE** |

验收三线复核：三条件对上述 11 编号全成立（seg2 机器 grep 末行 + seg3 全链实测）；
候选 `test:unit` 158/158 全绿（含新增 4 段）；双侧对账——unit 共同段唯一差异为
q5 登记段预期内更正（基线 stale 钉红→候选 floor 绿，姐妹分支同形修复在案、
串行合入去重）、1004 回测三集对称差 0。

### 落点与后续

- 实际落点：backend **`colab-h`** / hostname **`fb4f7d79cbca`**（seg0–seg4 同机；
  首回合 `16f74cde59ae` 因 credstage staging 缺失未推进、不计入实施落点）。
- 远端：显式 `https://github.com/stickland1101/newapi.git`；实施分支头以 seg4
  push 后 `ls-remote` 回读为准（见交付回复）；主头 `migration/colab-20261126`
  = `aceacd72eeb6a07f4eb25011c3899b437a5a6985` 全程未写，未部署。
- 回滚：删除远端+本地分支，或 revert `aceacd7..df18538` 四提交；主头无需处置。
- 后续不在本 lane：串行合入（与 `fix/q5-chainpin-20261206` 同形修复去重）、
  第6步独立复验另派。

NEWAPI-NEXT3-DONE
