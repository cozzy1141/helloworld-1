# one-agent vault+OBS-1 生产面收口准备（分支-only）2026-12-06

- 分支（只做收口准备，禁写 main、禁部署）：`prep/oa-vault-obs1-closeout-20261206`
- 显式远端：`https://github.com/stickland1101/one-agent.git`（不从租约文件推断远端）。
- 执行后端：pi harness（executor 租约容器，hostname `bfc9cc765b0e`）；独占克隆
  `/work/oa-vault-obs1-closeout-20261206`（非共享工作树 `/work/one-agent`，其 `main` 停在 `5508d80`）。
- 背景输入：3709 `OA-VAULT-OBS1-PROD-PASS`（`verify/oa-vault-obs1-prod-rerun2-20261206@7b3651e`，
  基线 bundle `wave3-app-wVuegqX5.js` 与 3697 逐值同）；3697 vault 生产 PASS
  （`verify/oa-vault-prod-rerun2-20261206@919c0af`）；3683 部署已切换（同 bundle）。
- 纪律：本刀只推本分支检查点，main 只读对账；不合 main、不部署、不写生产密钥
  （真测只用随机哨兵口令/key，值不入报告/证据）；分块 ≤60 行逐块 push 后 ls-remote 回读。

## Gate0（首段，实测）

| 项 | 实测 | 判定 |
|---|---|---|
| 凭据 | `mkdir -p ~/.config/git` 后从 `/work/credstage/.git-credentials` 复制到 `~/.config/git/credentials`，397 B / mode 600，`credential.helper=store`、`gc.auto=0`；只核大小/权限，值不输出 | PASS |
| ls-remote（显式 URL） | rc=0；`HEAD=main=cbf8b43d4d89d7f351197ee6c44913e4a10483d5`；`verify/oa-vault-obs1-prod-rerun2-20261206=7b3651e09f38d93b0b8c8e477d4f401392b32642`；本 prep 分支回读前不存在 | PASS |
| 独占克隆 | `/work/oa-vault-obs1-closeout-20261206` 全量克隆显式远端（1353 文件），切 `prep/oa-vault-obs1-closeout-20261206` 于 `origin/main@cbf8b43`；本地 identity 沿用仓内 `one-agent lane <lane@one-agent.local>` | PASS |
| 工具链 | Node v22.23.4 / npm 10.8.2 / git 2.43.0 / curl / jq / python3（本 executor）；`agent-browser` 初始不在 PATH，seg2 按 3697 法安装后复核 | 待 seg2 |

## 计划（逐块 push）

- seg0（本段）：Gate0 骨架检查点。
- seg1：main/3682/3705 对账（谁先谁后、祖先关系、文件碰撞面、rebase 面）+ 收口清单索引
  + 残留项逐项登记（哨兵 401 分栏、空转窗时序注记）。
- seg2：前端真任务复核（`agent-browser skills get core`→`dogfood`，`--session oa-vault-closeout`
  headless，线上 bundle 真任务、截图清单、console/network、PLAN 已删入口不存在）；
  后端面以 API 请求打通相关端点（本后端无独立 API Testing MCP 工具时用 curl 等价请求并如实注明）。
- seg3：收口任务书（合入序：排在 3682/3705 落地后——若对账时二者已落地则登记为已满足的前置，
  本 prep 的 rebase 面收窄为 reports-only）+ 部署后复测口径；终稿定 marker。

状态：seg0 骨架已推 `8a627de` 并 ls-remote 回读一致（main 仍 `cbf8b43`）。

## seg1a main/3682/3705 对账（只读 ls-remote + 祖先/文件集，2026-12-06T02:19Z 复核）

任务派发前提是 3682 P1 与 3705 深色两刀在飞并行写 main；实测二者已**先后串行落地**，
本 prep 的基点 `cbf8b43` 已包含两刀（派发与落地竞态登记如下，不按在飞前提虚构）：

| 刀 | 远端进度面（实测） | 落地形态 |
|---|---|---|
| 3705 深色残留合入 | `merge/oa-dark-residual-20261206@2ae3cda` 为 main 祖先（YES）；源 `fix/oa-dark-residual-20261206@83fccd7` 未改写 | 先行：合并提交 `6eca8e2`（父 `c0b5e22`+`2ae3cda`，01:42:57Z）→ seg-final 文档 `5508d80`（01:52:12Z，marker `OA-DARK-RESIDUAL-MERGE-DONE`，Actions run `47594515808` success 系其报告自证，本后端无 GH 读口未直读） |
| 3682 P1 合入 | 原检查点分支 `merge/oa-p1-merge-20261206@bceb063` 仅 seg0、基点 `17d62c0`、非 main 祖先 | 实际经接力分支 `merge/oa-p1r-merge-relay-20261206@ab066c3`（为 main 祖先 YES）落地：合并提交 `cbf8b43`（父 `5508d80`+`ab066c3`，02:14:04Z，`OA-P1R-MERGE`）；该 relay 报告在 main 上止于 seg2f（对 `5508d80` 双侧对账），无 seg-final 段——登记为残留 R5 |
| 3697/3709 verify | `919c0af`/`7b3651e` 均非 main 祖先，与 main 的 merge-base 同为 `c0b5e22` | 报告未入 main（main 树三路径皆无，见 seg1b 索引）；与现 main 的 merge-tree 均 rc=0（树 `f4536b0…`/`da4eb07…`） |

串行纪律旁证：P1R relay 两度发现 main 漂移（`94be2cf→c0b5e22`、`c0b5e22→5508d80`）均停手、
作废旧预合并、整轮重跑双侧对账后才终合（其 seg2b/seg2e/seg2f）；深色刀变基时面交集为空（其 Gate0）。
即两刀未发生同时写 main 的成功推送，顺序为 **3705 深色 → 3682(P1R) 后**。

文件碰撞面（`git diff --name-only` 实测）：

| 对 | 交集 | 说明 |
|---|---|---|
| 深色（`c0b5e22..6eca8e2`：`src/index.js`+dark 测试2+报告2）× vault-keyfix（`17d62c0..94be2cf`：`src/app/wave3-app.tsx`、`src/providers/settings.ts`+测试2+报告2） | **空** | 两侧文件互不相交，变基零冲突（深色报告 Gate0 同判） |
| P1R（`5508d80..cbf8b43`：`src/app/wave3-app.tsx`、`src/providers/subagentUsage.ts`、`scripts/patch_subagent_usage_rec.py`、`public/assets/index-9ef2b59f40.js`+测试2+报告/证据 29）× vault-keyfix | **`src/app/wave3-app.tsx` 唯一同文件** | hunk 不相交（relay seg1：vault 写路径 hunk 与 D2 接线 hunk 并存，merge-tree 零冲突且终树与预测树一致）；此为全链唯一代码级串行碰撞面，续改该文件须串行并双侧对账 |
| P1R × 深色 | **空** | 文件集不交（relay seg2f 同判） |
| 本 prep × main/两 verify 分支 | **空**（`merge-tree(main×prep@8a627de)` rc=0） | prep 只新增本报告（+seg2 证据图）；verify 两分支各只新增自己那份报告，路径互不相同，任意先后合并预期干净（证据：merge-tree 三组均 rc=0） |

rebase 面：prep 基点 `cbf8b43` 已含两刀，后续合入前若 main 再前进，prep 侧 diff 仍为
reports-only（+证据 PNG），变基预期零冲突；唯一需复核项是 main 是否新增同名
`reports/oa-vault-obs1-closeout-20261206.md`（合并前 ls-tree/ls-remote 复核）。

生产漂移注记（02:19:42Z curl 实测，本段同步）：生产入口仍为 `wave3-app-wVuegqX5.js`
（1,050,816 B，sha256 `98bddeaf…a14c17`，etag `ba7d88f8…`，与 3697/3709 逐值同），
bundle 内 P1 标记（`__piSubUsageSinkAttached`/`legacy-sub-`/`__piSubRuntime`）计数皆 0——
即 `main@cbf8b43` 的 P1 代码**尚未部署上线**（02:14Z 才合入）。seg2 真测以测时线上
实际 bundle 为准并记录其名/sha；cbf 部署切换后的 bundle 复核口径见 seg3 任务书。

## seg1b 收口清单：证据链归档索引 + 残留项登记

归档索引（报告本体均在各自分支，本 prep 不复制其正文，合入序见 seg3）：

| # | 证据 | 定位（分支@头 / 文件 / 关键值） | 判定 |
|---|---|---|---|
| E1 | 3697 vault 生产复测 | `verify/oa-vault-prod-rerun2-20261206@919c0af29fdfe7aac662fc947123ce26aa09227e` / `reports/oa-vault-prod-rerun2-20261206.md`，marker `OA-VAULT-PROD-RERUN-PASS`；基线 `main@c0b5e22`；K1–K9 9/9 旁证、写路径 index 双条目、真发送脱离 `UNKNOWN_KEY` 改网关 401 | PASS（引报告） |
| E2 | 3709 vault+OBS1 生产复测 | `verify/oa-vault-obs1-prod-rerun2-20261206@7b3651e09f38d93b0b8c8e477d4f401392b32642` / `reports/oa-vault-obs1-prod-rerun2-20261206.md`，marker `OA-VAULT-OBS1-PROD-PASS`；五面 PASS（vault 锁定/错口令/fail-closed/`VAULT_LOCKED`、哨兵写路径、Stop/Retry、console/network 零 ERR、PLAN DOM 全 false）；截图入 Drive `gdrive:oa-vault-obs1-prod-rerun2-20261206/`（18 PNG+sha256，写前 about rc=0 回读对位） | PASS（引报告） |
| E3 | 3683 部署切换 | 3697 seg0 载：`main@c0b5e22`（K9 确定性 flake 直推）→ Actions run `47588485870` success → 生产入口切 `wave3-app-wVuegqX5.js`、Version `8f455325`；本后端无 GH 读口（API 未授权 404）未直读 Actions，以 E1/E2 与 seg1a/seg2 的生产实测（同名同 sha）为据 | PASS（引用+实测对位） |
| E4 | bundle 身份（全链同一锚） | `wave3-app-wVuegqX5.js`，1,050,816 B，sha256 `98bddeaf6101bf58ff8ff86bf92344f141f11621e14ee134ea29c4ac13a14c17`（3697/3709 逐值同、3683 预注册、keyfix 候选构建；标记 `VAULT_KEY_WRITE_FAILED`=3、`金库未解锁或不可写`=1、`OA_PROVIDER_API_KEY`=2、`OA_VAULT_VERIFIER`=1、`credential resolution failed`=1、`UNKNOWN_KEY`=5）；本 lane 02:19Z curl 复测同值（seg1a） | PASS |
| E5 | 代码合入链（main 上） | vault-keyfix：`fix/oa-vault-providerkey-20261206@a596253`→ 合并 `94be2cf`（onto `17d62c0`），文件 `src/providers/settings.ts`、`src/app/wave3-app.tsx`、K1–K9 测试2、报告 `oa-vault-keyfix{,-merge}-20261206.md`；OBS-1 Stop/Retry：合并 `f2545f8`（`merge/oa-stopretry-mergeprep-20261206@7932ef8` onto `4d254ec`），报告 `oa-obs1-stopretry{,-merge}-20261206.md`；vault 初装合并 `b71ccd3`（`OA-VAULT-MERGE`） | 已在 main（祖先实测） |
| E6 | 本 prep 证据 | 本报告各段 + seg2 截图清单（文件/字节/sha256，见 seg2）；截图本体随本分支证据目录归档（见 seg2 登记） | seg2 落 |

残留项逐项登记（不冒称、不计熔断）：

| # | 残留 | 口径 |
|---|---|---|
| R1 | **哨兵 401 预期面（与写路径分栏）** | 3709：network 唯一 4xx 为 5×`POST /api/proxy 401`（初发+Retry×4，request id 对位），console/errors 0 B、无 ERR 条目。判定分栏：写路径（填 key→IDB index 含 `OA_PROVIDER_API_KEY`、`localHasSentinelKey=false`）PASS；生成回合以网关 401 `Invalid token (new_api_error)` 且 `UNKNOWN_KEY=false` 判「解析取到哨兵 key 且请求已发出」PASS（预期拒绝面）；字面「400–599 为空」不成立，终稿须分栏书写、不得冒充零 4xx |
| R2 | **真实密钥生成成功未测** | 禁写/禁用生产密钥纪律下哨兵必 401；3697/3709 均如实登记未测。须另行真实凭据 lane 按分工验真生成，本收口不冒称 |
| R3 | **Stop 空转窗时序注记** | 源码（现 main）：`generation-stop` 在 streaming 阶段即渲染（`wave3-app.tsx:1460`），但 `stopCurrentRef.current=requestStop` 在回合执行到凭据解析之后才赋值（`:876`，前有 apiKey 解析/空 key 的 error 返回）；哨兵回合快速 401 时按钮在窗而点击落空转窗（3709 前两测未停、改同回合页内反复点击后达 `stopped`）。判：哨兵面 Stop 可达 PASS（附注记）；真实模型长生成「部分文本中途停」未测，登记待 R2 的真实凭据 lane 一并验 |
| R4 | idle 15 分钟口径 | 代码常量 `DEFAULT_VAULT_IDLE_TIMEOUT_MS=15*60*1000`（`src/execution/vault-session.ts:46`，现 main 未变）；真机 idle 倒计时/Snapshot 面由 3683 链 G6（旧刀）覆盖，本 lane seg2 不重复全跑，仅在真测中记录 UI「空闲 15 分钟自动锁定」文案面 |
| R5 | 部署/报告尾巴 | (a) keyfix-merge 报告「部署复验追加段」在 main 上未出现（状态行仍「待 Actions 部署复验」），3683 证据以 E3 引用保管；(b) P1R relay 报告止于 seg2f，`cbf8b43` 部署状态待其 lane seg-final 或部署刀收口——本 lane 02:19Z 实测未上线，seg3 任务书把「cbf 构建部署后 bundle 对位 + vault/OBS1 快验」列为部署后复测第 1 项；(c) `merge/oa-p1-merge-20261206@bceb063` 为 seg0-only 非祖先检查点，已被 relay 链取代，收口合入时**勿合该分支** |
| R6 | verify 报告未入 main | E1/E2 两份报告不在 main 树（seg1a 实测三路径皆无）；seg3 任务书记载其单文件合入序（merge-tree 已证 rc=0），本 prep 不提前复制以免与未来直合产生双加冲突 |

状态：seg1 完成（对账 9fafcce 段 + 本段），待 seg2 真测后推送。

## seg2a 前端真任务复核（agent-browser，session `oa-vault-closeout`，2026-12-06T02:29–02:34Z）

工具链：`npm i -g agent-browser` rc=0（0.45.0）；`agent-browser install` 装 Chrome
158.0.8127.107 rc=0；`install --with-deps` 的 apt 步超时未竟后，最小补装
`libatk1.0-0t64/libatk-bridge2.0-0t64/libxcomposite1/libatspi2.0-0t64` rc=0 解决缺库
（环境注记，非产品面）。顺序执行 `skills get core` rc=0（272 行）、`skills get dogfood`
rc=0（224 行）后以 headless 会话测生产 `https://agent.stickland.top/`（标题
`one agent · 浏览器里的个人智能体`，浏览器内脚本面含 `wave3-app-Dijh9RIt.js`，与 seg2b curl 一致）。
哨兵口令（30 字符）/provider key（36 字符）随机生成仅存 600 临时文件，报告不记原值；
字段均为 `type=password`（`VaultUnlockPanel.tsx`/`wave3-app.tsx:1569`），截图为掩码面。

①vault 链：`首次设置`→填哨兵口令+确认→`创建 vault`→`已解锁 · 空闲 15 分钟自动锁定`
+ `立即锁定`（`data-vault-status=unlocked`）；IDB `one-agent-idb/kv` count=2（键 hex 解码
含 `OA_VAULT_VERIFIER`+`index`）、`localStorage` 空。点 `立即锁定`→`locked`、`首次设置`
按钮消失。错口令解锁→保持 `locked`、文案 `口令错误`。正确口令→`unlocked`。
锁定态发送一轮见 ③。截图 01–06。判定 PASS（创建/锁定/错拒/正解锁闭环；解锁 KDF
在负载下耗时数秒，以轮询到 `unlocked` 为准）。

②OBS-1 写路径+真生成回合（与生成成功分栏，承 R1/R2）：`配置模型与网关`→网关默认
`https://jpn.cdn.moxuna.com/v1` 未改→纯 UI `fill @API key` 哨兵 key→回读 IDB
**count 2→3**、entry 键 hex 解码为 `[OA_PROVIDER_API_KEY, OA_VAULT_VERIFIER]`+`index`；
`localStorage` 仅 `oa.wave3.active.v1/oa.wave3.sessions.v1/oa-wave3-settings-v1`，
页内检 `localHasSentinelKey=false`、`localHasSentinelPass=false`。截图 07–09。写路径 PASS。

③三轮发送（哨兵面）：
- Round A（Stop）：Send 后 streaming（`等待首 token…`、Stop 在窗），页内每 100ms 重复点击
  `generation-stop`，第 40 轮落定→面板 `已停止生成（部分文本已保存到会话）`、助手文
  `生成已停止（尚无已生成文本）。`，正文无 401（响应前中止，network 无该轮 proxy 条目）。
  判定：哨兵面 Stop 可达 PASS；空转窗时序同 R3（按钮先渲染、`stopCurrentRef` 后赋值，
  单次点击可能落空，须同回反复点）；真实长流部分文本 Stop 未测（R2 同 lane 待验）。截图 10。
- Round B（401+Retry）：再 Send→终态 `401 Invalid token (new_api_error)`（request id
  `…6K3MyLElf`）、`UNKNOWN_KEY=false`、Retry 在窗；点 Retry→新 request id `…5UGS7NkN`
  再次 401、`UNKNOWN_KEY=false`。判定：解析取到 vault 哨兵 key 并发出网关请求（预期拒绝面
  PASS，承 R1 分栏）；Retry 重发 PASS。截图 11–12。
- Round C（锁定 fail-closed）：`立即锁定`→发送→`生成失败：credential resolution failed:
  VAULT_LOCKED`（network 无新增 proxy 条目，见 seg2b）；再以正确口令解锁成功（锁定未伤
  vault）。判定 PASS。截图 13。

④收尾面：`console` 0 字节、`errors` 0 字节（初始与终检）；PLAN 已删入口 DOM——
`邀请/专家中心/技能/连接器/资料库/斐波那契/PLAN.md/PLAN/search-overlay` 全 `false`、
`search-overlay` DOM 不存在；清本会话 IDB kv + `localStorage` 后 reload，`首次设置`
重现（空 vault 复位，截图 14），生产数据未触碰。会话用后 `close` rc=0。
截图共 14 PNG（03 与 06 解锁态同图同 sha，作一证据面看待），本体随本分支
`reports/evidence-oa-vault-obs1-closeout-20261206/screenshots/` 归档，`screenshots.sha256`
同目录，逐文件清单见 seg2b。

## seg2b 后端 API 面 + bundle 身份对位 + 截图清单

后端口径说明：本执行后端（pi）工具面无独立 API Testing MCP `request` 工具，以下以 curl
对生产端点发等价真实请求（同 URL/方法/载荷形态，响应实测为准），不冒称 MCP 调用。
2026-12-06T02:35:51Z curl 批次 + 浏览器 network 终检（24 条）对账：

| 端点 | 请求 | 实测 | 判定 |
|---|---|---|---|
| `GET /` | curl | HTTP 200（3263 B），入口 `assets/wave3-app-Dijh9RIt.js`（+`pi-logger-c5fd8d090d.js`） | PASS |
| `POST /api/proxy` | `{url: https://jpn.cdn.moxuna.com/v1/chat/completions, headers: Bearer <哨兵>, body:{model, messages:[hello], stream:false}}`（形态依 `src/index.js handleProxy` 与 `src/providers/gateway-stream.ts:19`） | HTTP **401** `Invalid token (new_api_error)`（124 B）；非 400/404/502（proxy 已转发上游并回透状态） | PASS（哨兵预期拒绝面，承 R1 分栏，与 UI Round B 同面） |
| `POST /api/logs/ingest` | 单条标注 probe 事件 `oa-vault-obs1-closeout api probe 20261206`（同浏览器遥测形态） | HTTP 200 `{"ok":true,"written":1,"rejected":0}`；浏览器期 ingest 亦 8×200 | PASS |
| `GET /container` `/lab` | curl | 均 200（19,103 B / 31,068 B），均含 `localStorage.getItem('oa-theme')` boot，`--oa-` 引用 74 / 107 处，与 3705 seg-final 值逐一一致；无 `PLAN.md` | PASS（3705 深色面在线上仍在） |
| 旧 bundle `wave3-app-wVuegqX5.js` | curl GET | HTTP **404** | PASS（入口已切换，非残留双活） |
| browser network 终检 | `network requests` 24 条 | Document/Script/Stylesheet/favicon/ingest/provider 分片全 200；无 ERR/失败条目；`--status 400-599` 仅 2×`POST /api/proxy 401`（Round B 初发+Retry，request id 对位）；Round A（Stop 中止）与 Round C（锁定）均无 proxy 条目 | PASS（附 R1 注记：字面 4xx 非空、成因预期） |

bundle 身份（部署切换实证，更新 R5(b)）：02:19:42Z curl 尚见 `wVuegqX5`，02:21:34Z 已切
`wave3-app-Dijh9RIt.js`（1,053,776 B，sha256
`8160499f6319dd769b1d5eb3ce7a1d70270d523ace70de177be69b1643c3f6bd`，etag `e41b9a5c…`）；
新 bundle 标记：vault 组与 `wVuegqX5` 逐值同（`VAULT_KEY_WRITE_FAILED`=3、`金库未解锁或不可写`=1、
`OA_PROVIDER_API_KEY`=2、`OA_VAULT_VERIFIER`=1、`credential resolution failed`=1、`UNKNOWN_KEY`=5、
`VAULT_LOCKED`=2），P1 组新在（`__piSubUsageSinkAttached`=1、`legacy-sub-`=2、`__piSubRuntime`=1，
旧 bundle 三者皆 0）。本机于 prep 树（= `main@cbf8b43` + reports-only 提交）`npm ci` rc=0（273 包）+
`bash scripts/build-wave3-release.sh` rc=0，产出**同名 `Dijh9RIt`、同 sha256 `8160499f…`**——
线上即 `main@cbf8b43` 构建逐字节同（reports-only 差异不入 vite 构建面）；构建产物已清理
（`public/index.html` 还原、未跟踪 bundle 删除），工作树恢复干净。R5(b) 的部署事实至此独立
证毕，剩 P1R lane 自行补 seg-final 报告尾巴（不阻塞本收口）。

截图证据清单（`reports/evidence-oa-vault-obs1-closeout-20261206/screenshots/`，全量 sha256
见同级 `screenshots.sha256` 并已 `sha256sum -c` 回读全 OK；03/06 同 sha 同面）：

| # | 文件 | B | sha256 前 12 |
|---|---|---|---|
| 01 | `01-initial.png` | 41,672 | `6ebac3b33889` |
| 02 | `02-vault-pass-filled.png` | 45,048 | `b271b039b149` |
| 03 | `03-vault-created-unlocked.png` | 42,429 | `ba30e43a2189` |
| 04 | `04-vault-locked.png` | 41,375 | `cca683b23685` |
| 05 | `05-wrong-pass-locked.png` | 42,939 | `69a3507fd536` |
| 06 | `06-correct-unlock.png` | 42,429 | `ba30e43a2189`（同 03） |
| 07 | `07-model-config.png` | 65,987 | `2d613919b040` |
| 08 | `08-apikey-filled.png` | 66,815 | `9a001ce4645f` |
| 09 | `09-message-filled.png` | 43,273 | `df434de3656c` |
| 10 | `10-stop-stopped.png` | 49,864 | `5725480b1394` |
| 11 | `11-error401-retry.png` | 69,395 | `cd787266f03a` |
| 12 | `12-after-retry-401.png` | 70,886 | `396df9b87e1d` |
| 13 | `13-locked-send-vaultlocked.png` | 65,849 | `ee1ede68d00f` |
| 14 | `14-cleaned-initial-again.png` | 43,930 | `f860be15313d` |

状态：seg2 完成（真测段随 99a8e7f 推送 + 本段），待 seg3 收口任务书与终判。

## seg3 收口任务书（合入序 + 部署后复测口径）与终判

前置状态（实测更新，覆盖派发时「两刀在飞」前提）：3682 P1 与 3705 深色**均已落地且已部署**
（3705：`6eca8e2`/`5508d80`；3682 经 P1R relay：`cbf8b43`，02:19→02:21Z 间生产切至
其构建 `Dijh9RIt`，seg2b 已证与 `main@cbf8b43` 本地构建逐字节同）。本 prep 基点即 `cbf8b43`，
合入序在二者之后已满足，唯一串行约束是 main 写者互斥。

合入序（串行唯一 main 写者执行，本 lane 不合 main）：

1. 合入前最后一刻 `git ls-remote <显式远端> refs/heads/main` 复核；若 main 自 `cbf8b43` 再
   前进，先对 prep 做 merge-tree/`status` 复核（prep diff = 本报告 + evidence 截图目录，
   reports-only，预期零代码冲突）；再前进若改 bundle 事实，本报告已测段不改写、另追加漂移注记。
2. `--no-ff` 合入 `prep/oa-vault-obs1-closeout-20261206`；合入 diff 须仅
   `reports/oa-vault-obs1-closeout-20261206.md` +
   `reports/evidence-oa-vault-obs1-closeout-20261206/**`（15 文件），无 `src/`/`tests/` 变更，
   推送前以 `git diff --stat main...prep` 自证。
3. 其后按证据链时间序合入两 verify 报告单文件：先 3697
   （`verify/oa-vault-prod-rerun2-20261206@919c0af` 的 `reports/oa-vault-prod-rerun2-20261206.md`），
   再 3709（`verify/oa-vault-obs1-prod-rerun2-20261206@7b3651e` 的
   `reports/oa-vault-obs1-prod-rerun2-20261206.md`）；对 `cbf8b43` 的 merge-tree 已证均 rc=0、
   路径互不相交，任意先后亦干净，合入前仍复核同名路径未被他人占用（R6）。
4. 勿合：`merge/oa-p1-merge-20261206@bceb063`（seg0-only 检查点，已被 P1R relay 取代，R5c）、
   部署前旧尝试 `verify/oa-vault-obs1-prod-rerun-20261206@7f99c54`（3709 报告载其仅 seg0）。
5. P1R lane 的 seg-final 报告尾巴（R5b 报告面）由其写者自行补记，不阻塞以上合入；
   部署事实已由 seg2b 独立证毕。

部署后复测口径（本 prep 合入触发的再部署、及后续每次部署共用）：

1. **bundle 对位**：合入推送后 `ls-remote` 回读 main 头 → curl 生产入口名/sha256 与
   `scripts/build-wave3-release.sh` 本地构建（同树）逐字节 `cmp`；src 无变更时预期仍为
   `wave3-app-Dijh9RIt.js` / `8160499f…3f6bd`，旧名应 404。入口在测窗内切换须记起止双值并按
   标记组（vault 组/P1 组计数）归属到具体主头，不得混判（本 lane 02:19→02:21Z 即一例）。
2. **vault 真任务**：全新浏览器 profile（headless，`skills get core`→`dogfood` 先行），
   哨兵口令走创建→锁定→错口令（保持 `locked`、`口令错误`）→正确解锁→锁定发送
   `VAULT_LOCKED` 五态；IDB 以 entry hex 解码核 `OA_PROVIDER_API_KEY`/`OA_VAULT_VERIFIER`，
   `localStorage` 哨兵检须 `false`；截图仅 password 掩码面。损坏 vault fail-closed 面
   已由 3709 覆盖，常规复测不重复翻转密文，专项复测时按 3709 法执行。
3. **OBS-1 生成面分栏**：纯 UI 填哨兵 key→IDB count/decode 回读（写路径判）；发送→
   streaming 内同回反复点 Stop（空转窗注记 R3）→`已停止生成`；401 终态验 `UNKNOWN_KEY=false`
   后点 Retry→新 request id 再 401（哨兵预期拒绝判定语，须胜于字面零 4xx 表述，R1）。
4. **零报错面**：`console`/`errors` 0 字节；network 无 ERR，4xx 仅哨兵
   `POST /api/proxy 401` 且与 UI request id 对位；PLAN 已删词条（含 `技能`、
   `search-overlay` DOM 不存在）全 `false`；`/container`+`/lab` boot 脚本与 `--oa-` 计数复核。
5. **后端 API 面**：`GET /` 200、`POST /api/proxy`（哨兵 Bearer）401 `new_api_error`、
   `POST /api/logs/ingest` 标注 probe 200 `written>=1`（或以浏览器期 ingest 全 200 替代自写）；
   无 API Testing MCP 的后端须在报告注明实际工具（本 lane：curl 等价请求，seg2b）。
6. **未测保留项**：真实密钥生成成功、真实长流中途 Stop 部分文本（R2/R3）仅限真实凭据 lane
   验，判据为非 401 完成文本 / 流中途停留部分文本，不得以哨兵面替代。

终判表（本 lane 实测；E1–E5 为引用对位，标明）：

| 面 | 实测 | 判定 |
|---|---|---|
| Gate0 | 凭据 397 B/600 + helper=store；显式 URL ls-remote rc=0；独占克隆 `/work/oa-vault-obs1-closeout-20261206`；骨架 `8a627de` 先推回读 | PASS |
| 3682/3705 对账 | 深色先（`6eca8e2`→`5508d80`）、P1R 后（`cbf8b43`），祖先/merge-base/文件集实测；唯一同文件面 `wave3-app.tsx`（vault×P1，hunk 不交）；prep×main×verify merge-tree 均 rc=0 | PASS（前提已落地的更新口径） |
| 证据链索引 | E1 3697 `919c0af`、E2 3709 `7b3651e`、E3 3683（run `47588485870` 引 3697）、E4 bundle `98bddeaf…`、E5 main 合入链，逐项定位登记；R1–R6 残留分栏 | PASS（引用+对位） |
| 前端真任务（新 bundle） | vault 创建/锁定/错口令/解锁、`VAULT_LOCKED` fail-closed、写路径 IDB 双条目、Stop 落定、401+Retry（新 request id）、`localHasSentinel*=false`（seg2a） | PASS（哨兵面；真实生成/长流部分文本未测承 R2/R3） |
| 后端 API | `/` 200、`POST /api/proxy` 401 new_api_error、`/api/logs/ingest` 200 written=1、`/container`·`/lab` token 计数与 3705 一致、旧 bundle 404（curl 等价，工具面已注明） | PASS |
| bundle 身份 | 线上 `Dijh9RIt`/`8160499f…` 与本机 `main@cbf8b43`+reports 树构建逐字节同；vault 标记组与 `wVuegqX5` 逐值同、P1 标记组新在 | PASS |
| console/network/PLAN | console/errors 各 0 B；network 无 ERR、4xx 仅哨兵 proxy 401×2（R1 分栏）；PLAN 九词条全 false、`search-overlay` 不存在 | PASS（附 R1 注记） |
| 收口任务书 | 合入序 1–5（前置已满足、reports-only、勿合两旧分支）+ 部署后复测口径 1–6 已定 | PASS |
| 纪律 | 只推本 prep 分支 5 检查点（骨架/seg1a/seg1b/seg2a/seg2b，+本 seg3）；main 全程 `cbf8b43` 未写；未部署（生产切换系 3682 lane 部署，非本刀）；哨兵值未入报告/截图（掩码面），临时文件 600 且不入 git | PASS |

实际落点：后端 pi harness executor（hostname `bfc9cc765b0e`），独占克隆
`/work/oa-vault-obs1-closeout-20261206`；证据目录
`reports/evidence-oa-vault-obs1-closeout-20261206/`（14 PNG + `screenshots.sha256`）。
逐段推送：seg0 `8a627de`、seg1a `9fafcce`、seg1b `873d49e`、seg2a `99a8e7f`、
seg2b `3bcea2d`、seg3 本提交（哈希以推送后 `ls-remote` 回读为准，见收尾消息）；
main 于各段回读均 `cbf8b43d4d89d7f351197ee6c44913e4a10483d5`。

OA-VAULT-OBS1-CLOSEOUT-DONE
