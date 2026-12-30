# newapi GAP-052 特殊分组前缀接线实施 — 2026-12-06（终稿）

- 本文件为分支-only 实施报告，分块 push 回读：骨架（`9430a04`）→ 分段（`58b77f3` 对照分析、`8fc3efd` 实施）→ 本终稿。终稿末行标记为本刀 DONE 标记（§7 作用域标记 `GAP052-SPECIAL-GROUPS-DONE` 仅在本报告 §10 内登记，终行以本任务书标记为准）。
- 实际后端与主机名：executor hostname `76ba248c8f1c`（`PI_MODEL=stealth/tinsel-alpha`、`PI_PROVIDER=gptload`，会话 `01a24969-bb65-76a7-b374-8fb433a2b254`）；control 面 `hcss-ecs-47d5`（无 git，Gate0 在 executor 执行）。
- 显式远端：`https://github.com/stickland1101/newapi`（未从租约文件推断远端）。
- 分支：`feat/gap052-group-prefix-20261206`，基于主头 `migration/colab-20261126` @ `5714d3e6865b5f31500a7d4a881a7f67079c3812` 新建；禁写主头、禁部署、不合主头、不本地打包。当前主头写者 D2 合入刀 3747 在飞，本 lane 分支-only。
- 背景锚：3762 `NEWAPI-GAP-REAUDIT-CLOSEOUT-DONE`（verify 分支 `verify/newapi-gap-reaudit-20261206` @ `6d11894bc7b15410cebc2a41644189637049eda5`，报告 `reports/newapi-gap-reaudit-20261206.md` §7 R1 任务书）；上游 `QuantumNous/new-api` @ `185e1e5`。

## 1. Gate0（骨架时点实测）

```
mkdir -p ~/.config/git && cp -a /work/credstage/.git-credentials ~/.config/git/credentials (0600, helper=store)
git ls-remote https://github.com/stickland1101/newapi HEAD \
  refs/heads/migration/colab-20261126 refs/heads/verify/newapi-gap-reaudit-20261206
→ HEAD                                  5ede693ac72af1ea59cf9bb0943f86ec382e1b87  rc=0
  migration/colab-20261126              5714d3e6865b5f31500a7d4a881a7f67079c3812
  verify/newapi-gap-reaudit-20261206    6d11894bc7b15410cebc2a41644189637049eda5
```

取仓纪律：独占克隆 `--filter=tree:0 --no-checkout --sparse`（本地 `/work/newapi-gap052-20261206`，sparse `src tests reports scripts`，单分支主头后 checkout `5714d3e`；上游只读克隆 `/work/newapi-gap052-upstream-185e1e5` sparse `service setting` 后 checkout `185e1e5`）。未用 raw 全量 clone 为最终工作克隆（骨架前一次全量试克隆在任何提交前已废弃重做 tree:0，如实登记）、未用 `blob:none`、未 `fetch --all`。凭据永不打印、永不入仓。

## 2. 差距初判（待分段以源码全量复核补齐）

| 面 | 上游 @185e1e5 | 本地 @5714d3e 现状 |
|---|---|---|
| 特殊组语义 | `service/group.go:14-38` `GetUserUsableGroups`：`:21` `-:` 删除、`:25` `+:` 以 desc 新增、裸名直接新增，`:34-36` 自身组兜底 `"User group"`；`:40-48` `GroupInUserUsableGroups`/`IsUserSelectableGroup`（空/`auto` 不可选，本刀不动 selectable 判定） | `src/groups.js:197-210` 明示「no special-usable-group restrictions」 |
| 选项读取 | `setting/ratio_setting/group_ratio.go:28,33` `GroupSpecialUsableGroup` 默认空 map，键 `group_special_usable_group` | `src/groups.js:100-110` 只读 `group_ratio`/`group_group_ratio` 两键；键 `group_ratio_setting.group_special_usable_group` 已在 `src/option_registry.js:213,490` 注册但从未被读 |
| 匿名隔离 | `GetUserUsableGroups("")` 不应用特殊设置、不兜底 | Q5 `publicGroups`（`src/groups.js:212+`）须逐字不变 |

adopt/reject 预判（分段定稿）：adopt 上游语义、以本地 `resolveUserGroupRatio` 补 ratio、复用已注册键；reject Go setting 框架直搬、新造选项键、`usableGroups` 外另建第二套可用组计算。非法/空前缀口径待分段登记（上游裸名兜底 vs 本地空组守卫的预期差异须逐项写明，不得静默偏离）。

### 2b. 源码全量对照与 adopt/reject 定稿（分段，ls-remote 主头仍 `5714d3e`）

上游侧实测（tree:0+sparse @`185e1e5`）：`service/group.go:14-38` `GetUserUsableGroups` 先取 `setting.GetUserUsableGroupsCopy()`（`setting/user_usable_group.go:19`，白名单 `{default,vip}` 的副本），非空 `userGroup` 时按 `GroupSpecialUsableGroup[userGroup]` 的 map 迭代序：`CutPrefix "-:"`（:21）→ `delete`；`CutPrefix "+:"`（:25）→ 以配置 desc 新增；其余裸名（含未知前缀字面）→ 直接以 desc 新增；循环后自身组不在集合则兜底 `groupsCopy[userGroup]="User group"`（:34-36）。消费面：`GroupInUserUsableGroups:40-42`、`IsUserSelectableGroup:44-48`（空/`auto` 或不在 usable 或 `ratio_setting.ContainsGroupRatio` 为假 → 不可选）、`GetUserAutoGroup:57`/`FilterUserTokenAutoGroups:75` 经 `IsUserSelectableGroup` 过滤。设置面：`setting/ratio_setting/group_ratio.go:28,33,40` 默认空 map、JSON 键 `group_special_usable_group`、经 `config.GlobalConfig.Register("group_ratio_setting",…)` 命名空间化（本地等价即已注册的 `option_registry.js:213,490` 长键）。

本地侧实测（@`5714d3e`）：`usableGroups` 唯一出口，消费方包括 `validateTokenGroup:171`（→ `resolveRequestGroup:184`、token 创建/更新校验、playground）、`src/index.js:1471`（已登录 `/api/user/groups`）、`:3727`（`token_gap034.tokenAutoGroups` 注入 `usableGroupsFn` 后按可用集过滤 AutoGroups 全局表）、`:4550,4610`（auto-groups 管理/解析面 usable 注入）、`:5568`（perf 允许组，先 usable 后再以 `groupRatio` 键过滤）、`:5965`（pricing `usable_group`，匿名时 `userGroup` 可为空）、`:6289,6494`（relay/resolve auto-plan usable 注入）、`src/users/self_account.js:300`。基线构建与上游有既存差异：本地 out = `groupNames(groupRatio)` ∪ 内置 `default/vip/svip`（`groups.js:197-210`），匿名公开集另走 Q5 `publicGroups` 白名单（`:253`，`src/index.js:1475`）。

| # | 裁决 | 理由（逐项） |
|---|---|---|
| A1 | **adopt** `-:` 删除 / `+:` 新增 / 裸名新增 / 自身组兜底，与现有 out 构建串行叠加、按配置迭代序应用 | 上游语义即最终集合语义；本地测试不得断言 map 顺序，顺序差异仅在同名先删后加/先加后删时可观测，与上游同口径 |
| A2 | **adopt** 已注册键 `group_ratio_setting.group_special_usable_group` 真实读取，解析为 `groupSpecialUsableGroup:{[userGroup]:{[special]:desc}}`，坏 JSON/非对象 fail-open `{}` | §7 定稿且键已登记（`option_registry.js:213,490`）；与现有 ratio 解析容错一致。注意本地 ratio 两键用短键 `group_ratio`/`group_group_ratio`、特殊组按注册长键读，是既存命名空间不一致的如实保留，不新造短键 |
| A3 | **adopt** 新增/兜底组 ratio 走既有 `resolveUserGroupRatio`（`group_group_ratio` 覆盖 → `group_ratio` → 1）；desc：`+:`/裸名用配置值，兜底用上游原文 `'User group'` | 上游 usable 值仅 desc、ratio 另行 `GetUserGroupRatio` 计算；本地出口形状 `{ratio,desc}` 须以同一 resolver 补齐，复用既有实现不另造 |
| A4 | **reject** 以 `GetUserUsableGroupsCopy()` 白名单替换本地基线 out | 本地基线（`groupNames`∪内置）已是 Q5/既有端点契约（`test_q5_groups_anon` C1 断言已登录 = 全目录）；替换会扩大回归面。白名单隔离由 Q5 `publicGroups` 独立承担，本刀只叠加特殊语义 |
| A5 | **reject** Go `setting`/RWMap 框架直搬、新选项键、`usableGroups` 外第二套计算 | 全部消费方已收敛单一出口（上表），第二套必然漂移；框架直搬与 Workers/本地 D1 选项模型不等价 |
| A6 | **reject 本刀改 selectable 判定**（`ContainsGroupRatio`/`auto`/空拦截） | §7 范围外：只保证 usable 集合正确。本地 `validateTokenGroup` 既存口径 = 仅查 usable 集；`+:` 新组无 `group_ratio` 行时 ratio 兜底 1 且可被显式选用（§7 预期用例），与上游 selectable 的差异如实登记于 ISSUES，不在本刀扩围 |
| A7 | **预期差异（空后戳守卫）**：`"-:"`/`"+:"` 后缀为空、裸空键 → 解析层与 `usableGroups` 双层跳过（不删 `""`、不新增 `""` 组） | 上游字面会 `delete("")`/`groupsCopy[""]=desc`，但本地 `""` 组名语义 = 继承（`normalizeTokenGroup`），新增空组直接腐蚀出口不变式且 §7.3 匿名隔离以 `''` 为判据；此为一处有登记的本地硬化偏离，非法前缀用例覆盖 |
| A8 | **adopt 上游裸名兜底**：未知前缀字面（如 `*:x`、`-x`、`+x`）不作运算符，按裸名以 desc 新增（不删除/不改写任何既有组） | 与上游 `else` 分支逐字一致（`service/group.go:29-32`）；将其当运算符拒绝反而偏离上游集合语义。key 做 `trim`+截断 64、desc `String` 化截断 128，对齐本地 `parseUserUsableGroups`/`parseRatioMap` 既有硬化口径 |
| A9 | **anon 隔离**：`userGroup===''`（含上游 `if userGroup!=""` 门）不应用特殊设置、自身组不兜底 | §7.3 + 上游 `:16` 门逐字对应；`publicGroups` 路径完全不经 `usableGroups`，双保险 |

差距清单（实施对象）：① `loadRatioMapsUncached` 未读特殊键；② `usableGroups` 明示未实现特殊限制且无自身组兜底（自定义组名不在 `groupNames` 时本地不回加，上游回加）；③ 无 `parseGroupSpecialUsableGroup` 解析与导出常量。选项注册面、schema、调用形状、Q5 公开面均无差距、无需改动。

## 3. 计划与门禁（待分段更新实测值）

1. 实施：`loadRatioMapsUncached` 增读已注册键 → `maps.groupSpecialUsableGroup`（解析失败 fail-open 空对象）；`usableGroups` 按配置迭代序应用 `-:`/`+:`/裸名 + 自身组兜底；`userGroup===''` 不应用。`validateTokenGroup`/auto-groups 注入不改调用形状，仅补测试。
2. 定向单测（扩展 `tests/test_gap052_auto_groups.mjs`，不新文件登记漂移）：前缀组 `-:`/`+:`、混合组（删后加/加后删/多项并存）、空组（自身组被删后兜底回加、`''` 匿名不变）、非法前缀（空名后戳、未知前缀按裸名口径）、D1 真实读键与坏 JSON fail-open、`validateTokenGroup` 拒绝 `-:` 组/接受 `+:` 组；`test_q5_groups_anon` 禁回归。
3. 全链与 1004 双侧回测：定向全绿后跑 `npm run test:unit` 全链（基线 `5714d3e` 同步重跑，失败集逐名对称差登记）+ 1004 双侧同配方（`backtest.py --mode local`，基线/候选独立端口/.wrangler，PASS/FAIL/SKIP 三名集对称差=0）；失败就修再跑直至全绿或逐项登记预期差异。
4. H 面 HTTP 端点清单逐项实测（API Testing MCP request）；通不了在 ISSUES 段登记 NOT-TESTED，不得冒充。
5. 主头漂移登记 rebase 面：实施期间每次分段 push 前 ls-remote 主头；漂移则登记与 `src/groups.js`/测试面的交集与 rebase 面。

## 4. ISSUES（骨架时点，已由 §9 取代）

- 骨架时点无新增阻塞；H 面与 1004 双侧结果已在 §7/§8 实测回填，NOT-TESTED 登记见 §9。

## 5. 实施段（分段，定向实测）

改动面（仅 2 文件 + 本报告；`option_registry.js` 经核键无需改动）：

| 文件 | 改动 |
|---|---|
| `src/groups.js` | 新增常量 `OPTION_GROUP_SPECIAL_USABLE_GROUP='group_ratio_setting.group_special_usable_group'`（已注册键 verbatim）；新增导出 `parseGroupSpecialUsableGroup`（fail-open `{}`、空键/空后戳丢弃、未知前缀裸名保留、desc 字符串化截断 128、key trim+截断 64）；`loadRatioMapsUncached` 查询扩为三键并回填 `groupSpecialUsableGroup`（`getRatioMaps` 缓存键不变、整图缓存）；`usableGroups` 在既有 out 上按配置迭代序应用 `-:` 删除/`+:` 与裸名新增（ratio 走 `resolveUserGroupRatio`、desc 为配置值），非空 `userGroup` 末尾自身组兜底 `{desc:'User group'}`，`userGroup===''`/未设时逐字旧行为；对缺失 `groupRatio`/`groupGroupRatio`/`groupSpecialUsableGroup` 的手建 maps 做空对象兜底（旧调用形状兼容） |
| `tests/test_gap052_auto_groups.mjs` | 扩展（不新增文件、`package.json` 链位不变）：新增 7 项定向——解析坏输入/非法空后戳、D1 真实读键+覆盖 ratio+坏 JSON fail-open、`-:`/`+:`/裸名逐组隔离+`validateTokenGroup`/`resolveRequestGroup` 正反例、混合序（删后加/加后删/`+:` 覆盖）、空组（自身删后兜底、未配置组兜底、匿名 `''`/未设隔离）、非法前缀裸名、auto-groups usable 注入（`token_gap034.tokenAutoGroups` 经 `groups.usableGroups` 过滤 `-:` 组、保留 `+:` 组） |

定向实跑（本段新鲜）：

| 命令 | 结果 | rc |
|---|---|---|
| `node tests/test_gap052_auto_groups.mjs` | 17 passed, 0 failed（原 10 + 新增 7） | 0 |
| `node tests/test_q5_groups_anon.mjs` | 12 passed, 0 failed | 0 |
| `node tests/test_token_group.mjs` | 16 passed, 0 failed | 0 |

未改面：`validateTokenGroup` 及全部 usable 消费方调用形状、Q5 公开面、schema、选项注册、管理写入面均未动（§7 OUT 逐项遵守）。全链与 1004 双侧、H 面在下段终稿回填。

## 6. 全链双侧回测（基线 `5714d3e` 同步重跑，逐名机算）

方法：候选侧为本克隆非 sparse 工作树 @ `8fc3efd`（代码面），基线侧为同仓 detached worktree @ `5714d3e`；双侧均逐段实跑 `package.json::test:unit` 的 156 段（`GAP_E2E_BASE=` 空、非 `&&` 短路、分段增量落盘 `results.tsv` + 逐段 log，证据在本机 `/work/newapi-gap052-evidence/{cand,base}`，不入仓）。`package.json` 双侧逐字一致（本刀未改链位）。

| 侧 | 提交 | 段数 | rc=0 | rc≠0 段（逐名） |
|---|---|---|---|---|
| 基线 | `5714d3e` | 156 | 156 | ∅（FAIL 集 = ∅） |
| 候选 | `8fc3efd` 代码面 | 156 | 156 | ∅（FAIL 集 = ∅） |

机算对称差：**FAIL 集对称差 = ∅、PASS 集对称差 = ∅、段名集差异 = ∅**。字面口径即达全绿，无修复目标红、无级联差异，故无需登记预期差异、未触发「修后重跑」循环（首轮双侧即全绿）。关键段：seg91 `test_gap052_auto_groups` 双侧 rc=0（候选 17 项含新增 7 项）、seg153 `test_q5_groups_anon` 双侧 rc=0、seg145 credential guard 双侧 rc=0 且跑毕双侧工作树干净。

## 7. 1004 双侧回测（同配方双侧，local 模式）

配方（双侧同序，承接 Q5 合入刀 §8.3 legacy 同配方）：两侧各自新鲜 `.wrangler` → `.dev.vars` 仅 dummy `JWT_SECRET`（与 `backtest.py` 默认 oracle 值对齐，值不入报告）→ `wrangler d1 execute newapi-db --file schema.sql --local -y`（双侧 rc=0）→ `python3 scripts/seed.py --local --reset`（双侧 rc=0）→ `wrangler dev --local`（基线 `:8899`、候选 `:8898`，`/config` 就绪回读 200）→ `python3 tests/backtest.py --mode local --no-reseed --base http://127.0.0.1:<port>`（双侧 backtest rc=1）。依赖：基线 `npm ci --ignore-scripts` rc=0（wrangler 4.162.0），候选软链同一 `node_modules`（双侧 `package-lock.json` md5 `073b2b04…` 一致）；回测覆写的 `reports/backtest-local.md` 已在双侧工作树复原，未入本仓提交，worker 停机后双端口 curl rc=7 closed。

| 侧 | 端口 | total | PASS | FAIL | SKIP | backtest rc |
|---|---|---|---|---|---|---|
| 基线 `5714d3e` | 8899 | 1004 | 881 | 120 | 3 | 1 |
| 候选 `8fc3efd` 代码面 | 8898 | 1004 | 881 | 120 | 3 | 1 |

机算（由双侧 `backtest-local.json` 复算）：**PASS/FAIL/SKIP 三名集对称差全 = 0，且三类名单各自逐序一致**；无类别迁移、无新增 FAIL。FAIL 120 项的 detail 字节差异共 27 项，经逐项抽查均为临时端口/request-id/随机名后缀/uuid 等临时值（典型：mock 上游临时端口、注册随机用户名后缀、`chatcmpl-` id），不构成行为差异；120 FAIL 与既往合入刀 legacy 基线数（881/120/3）恒等，为存量环境类失败，本刀零新增。

## 8. H 面 HTTP 端点清单（本地 harness 实测；MCP 面见 §9 ISSUES）

口径：本会话工具面未提供 API Testing MCP，故 MCP 方路径登记 NOT-TESTED（§9 I1）；下表为候选树本地 wrangler harness（fresh `.wrangler`+schema+seed 后，以本刀特殊组选项行与 `vip` 用户定向布置）的逐项实测，**不冒充生产 D1 面**。布置：`group_ratio={default:1,vip:0.5,svip:0.3,team-x:2}`、已注册特殊键 `{"vip":{"-:default":"…","-:svip":"…","+:team-x":"Team X","partner":"Partner"}}`（前两项即 `-:` 前缀）、`AutoGroups=["default","vip","team-x"]`（以 JSON 形式写入 D1，本报告不复写凭据）。

| # | 端点与动作 | 判据与实测结果 |
|---|---|---|
| H1 | 无凭据 `GET /api/user/groups` | 200；仅公开集 `{default,svip,vip}`，无 `team-x` 泄漏，特殊设置不作用于匿名面 ✔ |
| H2 | 已登录 `vip` 用户 `GET /api/user/groups` | 200；`default`/`svip` 已删，`team-x={ratio:2,desc:'Team X'}`、`partner={ratio:1,desc:'Partner'}`、`vip.ratio=0.5` ✔ |
| H3 | 已登录 `GET /api/pricing` | 200；顶层 `usable_group` 键 = `{partner,team-x,vip}`，与 H2 同视图 ✔ |
| H3b | 无凭据 `GET /api/pricing` | 200；`usable_group` 为 default 组视图（既存调用在匿名时以 `'default'` 组代入），含 `default`，且 `team-x.desc` 为基底值而非 vip 的 `'Team X'`，特殊配置不泄漏 ✔ |
| H4 | 已登录 `vip` `POST /api/token/`（`group:'default'`，即 `-:` 已删组） | `success:false`，message「令牌分组不可用: default」✔ |
| H5 | 已登录 `vip` `POST /api/token/`（`group:'team-x'`，即 `+:` 新增组） | `success:true` 令牌创建成功，组保留 `team-x` ✔ |
| H6 | 已登录 `GET /api/token/auto-groups` | 200；`groups=['vip','team-x']`——全局 AutoGroups 中的 `default` 被特殊视图过滤、`team-x` 保留 ✔ |
| H7 | 已登录 `GET /api/user/self` | 200 `success:true`，会话面正常 ✔ |
| H8 | 脏凭据 `GET /api/user/groups` | 200 且与 H1 公开集相等，不 401、不升级全目录 ✔ |

合计：H0 会话登录 + H1–H8 共 10 项检查全过（本地 harness 探针退出码 0 后 worker 已停、端口 closed）。其中 §7 点名的四处 usable 注入面（管理面、resolve 面、relay 面）与 token 校验面均经同一 `usableGroups` 出口生效，探针覆盖其两个代表出口（H4/H5/H6）+ 两个目录出口（H2/H3）。

## 9. ISSUES

| # | 项 | 登记 |
|---|---|---|
| I1 | **NOT-TESTED（MCP 面）**：本会话工具列表未提供 API Testing MCP，`request` 打通不可达；§8 已以本地 wrangler harness 逐项实测替代并标明 LOCAL 口径。生产 D1 行级面、真实 provider 实时面同样 NOT-TESTED，不冒充。复验 lane 若 MCP 可达须按 §8 清单在主头树上重跑并回填 MCP 结果 | 状态：开放，交第 6 步复验 lane |
| I2 | selectable 判定差异（A6）：上游 `IsUserSelectableGroup` 另要求 `ContainsGroupRatio`，本地 `validateTokenGroup` 仅查 usable 集。后果：`+:` 新组无 `group_ratio` 行时本地 ratio 兜底 1 且可显式选用（§7 预期的 ratio=1 用例即此面），上游则不可选。属 §7 范围外既存差异，本刀不改，登记待后续裁决 | 预期差异，如实登记 |
| I3 | 空后戳守卫偏离（A7）：`"-:"`/`"+:"`/裸空键在本实现被跳过，上游字面会增删 `""` 键。本地 `""` = 继承/匿名哨兵，增删空组会腐蚀不变式；单测锁定此口径 | 预期差异，有单测 |
| I4 | 1004 legacy 120 FAIL：双侧恒等（881/120/3），细节差异均为临时值噪声；本刀不修复存量环境类失败面（不在 GAP-052 范围） | 既存，非本刀引入 |
| I5 | pricing 匿名组口径观察（H3b）：`handlePricing` 匿名时以 `'default'` 组调用 `usableGroups`（既存调用形状，本刀未改），故为该组配置的特殊设置会对匿名 pricing 的 `usable_group` 生效（`userGroup===''` 的隔离只覆盖 Q5 公开目录路径）。与 §7.3「匿名路径」所指 Q5 面一致；此既存面不在本刀范围，登记备查 | 观察登记，不改 |

## 10. 主头漂移、rebase 面与自证

- 主头漂移核（终稿时点）：`git ls-remote https://github.com/stickland1101/newapi.git migration/colab-20261126` 仍为 `5714d3e6865b5f31500a7d4a881a7f67079c3812`，与派发基线逐字一致、未动（骨架→分段→终稿每段 push 前均复核）。本 lane 从未写主头、未合主头、未部署、未本地打包。
- 在飞 D2 合入刀面：`merge/newapi-d2-20261206` @ `b7caffb9a435854cfe130342b3dac47ced4a44c2` 与本分支同基线 `5714d3e`；其文件面（`src/anthropic.js`、`src/index.js`、`src/sse.js`、`package.json`、D2 报告与 stream-usage 测试）与本分支 3 文件面**交集 = ∅**；`git merge-tree HEAD(<8fc3efd>) origin/merge/newapi-d2-20261206` rc=0、无冲突（预测树 `bb57d50f…`，仅为该时点基线）。后续主头漂移后的 rebase 面即本分支的 `src/groups.js`、`tests/test_gap052_auto_groups.mjs`、本报告三文件；若合入序中 D2 先入主头，预期可干净重放（本刀未改 `package.json` 链位、未改 `index.js`）。
- 改动面终检：相对基线 `5714d3e` 共 3 文件（`src/groups.js`、`tests/test_gap052_auto_groups.mjs`、`reports/gap052-group-prefix-20261206.md`），零 `schema.sql`、零 `package.json`、零 `option_registry.js`、零前端改动；工作树干净（`node_modules`/`.wrangler`/`.dev.vars`/回测覆写均已清理或复原，未入提交）；凭据未打印、未入仓。
- 落点回读：实施段 push 回读分支头 `8fc3efd0c8d119c3088967ecc76d8abd9ca0868b` = 本地 HEAD、主头仍 `5714d3e…`（逐段同法回读）；本终稿提交的 ls-remote 回读值见本 lane 交付终行（报告内不自引用本提交哈希）。实际后端：executor hostname `76ba248c8f1c`，模型面 `stealth/tinsel-alpha`（`gptload`）。
- 第 6 步复验清单（交独立 lane）：P 面——主头/合入树上 gap052 定向 17 项、q5 12 项、token_group 16 项复跑，全链 156 段与基线同步重跑 FAIL 对称差，1004 同配方三名集对称差；H 面——§8 清单在合入树上逐项重跑（MCP 可达时优先 MCP 路径，并回填 I1）。本刀 §7 作用域标记 `GAP052-SPECIAL-GROUPS-DONE` 在此登记；本任务终行标记见文末。

（终稿）

NEWAPI-GAP052-DONE

