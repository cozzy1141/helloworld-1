# one-agent vault+OBS-1 生产面复测 fresh 接力 2026-12-06（rerun2）

- 分支（只测不修，branch-only）：`verify/oa-vault-obs1-prod-rerun2-20261206`
- 显式远端：`https://github.com/stickland1101/one-agent.git`（不从租约文件推断远端）
- 基线：`main@c0b5e223f5fa41a1e32bd139f5027963d6808572`（与 3697 一致）
- 已封板对位：3697 `OA-VAULT-PROD-RERUN-PASS`（`verify/oa-vault-prod-rerun2-20261206@919c0af2`，生产 `c0b5e22/wVuegqX5`、K1-K9 9/9）；3558 OBS-1 准备定性已被 3613 keyfix+合入部署（94be2cf）解堵。本复测不重复已 PASS 面全跑，只做抽查+新增面。
- 前任失败定性：3641 deepseek 绑定链式等待 lane 绑定已死不 resume；旧尝试 `verify/oa-vault-obs1-prod-rerun-20261206@7f99c54` 仅 seg0、基线 17d62c0（部署前）。本次 Tinsel Alpha fresh 自封板重建。
- 纪律：只测不修、禁写 main、禁部署、禁写生产密钥；哨兵口令/key，`localHasSentinelKey` 须 false；凭据永不打印；截图不进 git，入 Drive。
- 落点：hostname 见 Gate0；独占克隆 `/work/one-agent-obsprod-20261206`；证据目录 `/tmp/oa-vault-obs1-prod-rerun2/`。

## Gate0（首个工具调用为真实 bash）

| 项 | 实测 | 判定 |
|---|---|---|
| hostname | `fb4f7d79cbca` | - |
| 凭据配置 | `mkdir -p ~/.config/git; cp /work/credstage/.git-credentials ~/.config/git/credentials; chmod 600; git config --global credential.helper store`（值不打印） | 待终稿复核 stat |
| `git ls-remote https://github.com/stickland1101/one-agent.git HEAD` | rc=0，`c0b5e223… HEAD` | PASS |
| 取仓 | `--filter=tree:0 --sparse` 定向取 main c0b5e22 + fetch `verify/oa-vault-prod-rerun2-20261206@919c0af2` 对位；禁 raw clone/blob:none/fetch --all；仓内 identity=Tinsel Alpha rerun2 | PASS |
| rclone 写前实测 | `/work/rclone-stage/rclone` + `RCLONE_CONFIG=/work/rclone-stage/rclone.conf`；`about gdrive: --json` rc=0（total 16106127360, free 7668965165）；`about colab-lab-backup:` 同值 rc=0；`listremotes` 20 段 | PASS（写前已 about） |

## 复测计划（分块 ≤60 行逐块 push，终稿独立成回合）

- seg0（本段）：Gate0 骨架 ≤40 行，push+回读。
- seg1：生产入口/bundle 复核（对位 3697 wVuegqX5 sha）+ PLAN 静态面 + agent-browser skills。
- seg2：①vault 抽查：首次设置→创建→锁定→错口令→解锁、损坏 vault fail-closed；②OBS-1 写路径：纯 UI 填哨兵 key→index 回读→真生成回合（哨兵预期 401 分栏，写路径与生成成功分开判）；③Stop/Retry 抽查（哨兵面为界，未测项如实登记）；④console/network、PLAN DOM 全 false、`localHasSentinelKey=false`、截图哈希 + Drive 上传回读。
- seg3：终稿独立回合，marker `OA-VAULT-OBS1-PROD-PASS/-PARTIAL/-FAIL`，注明后端与分支头。

状态：seg0 骨架待 push 回读。

## seg1 agent-browser + 生产 bundle 静态复核 + PLAN 静态面

- agent-browser：`agent-browser 0.45.0`（`/tools/node/bin`，预装复用，未重装）；`skills get core` rc=0（272 行）、`skills get dogfood` rc=0（224 行），存 `/tmp/oa-vault-obs1-prod-rerun2/skills-*.txt`。
- 生产入口实测（curl，`2026-12-06T01:32:05Z`）：`GET https://agent.stickland.top/` HTTP 200（3263 B，etag `ba7d88f8…`），入口 `assets/wave3-app-wVuegqX5.js`（+`pi-logger-c5fd8d090d.js`），与 3697/3683 预注册一致。
- bundle：1,050,816 B，sha256 `98bddeaf6101bf58ff8ff86bf92344f141f11621e14ee134ea29c4ac13a14c17`，与 3697 逐字节一致；旧 `wave3-app-BuZOe9fO.js` HTTP 404。标记计数：`VAULT_KEY_WRITE_FAILED`=3、`金库未解锁或不可写`=1、`OA_PROVIDER_API_KEY`=2、`OA_VAULT_VERIFIER`=1、`credential resolution failed`=1、`UNKNOWN_KEY`=5。与 3697 seg1 完全同值。
- PLAN 已删入口（静态面）：`git ls-tree -r HEAD` 无 `PLAN`；`src/` 内 `邀请/专家中心/连接器/资料库/斐波那契/search-overlay` 命中文件数全 0。DOM 面在 seg2 浏览器复核。
- 源码面（只读定位，判读依据）：vault 面板 `src/ui/VaultUnlockPanel.tsx`（`data-testid=vault-unlock-panel/vault-init-input/vault-init-confirm-input/vault-unlock-input/vault-unlock-lock`，口令 ≥8 字符，错口令文案 `口令错误/解锁失败`，损坏走 DECRYPT_FAILED/INVALID_ENVELOPE 归一）；Stop/Retry 在 `src/app/wave3-app.tsx`（`generation-stop` 仅 streaming 阶段、`generation-retry` 仅 error 且有 lastFailedGeneration 时；Retry 以 `appendUser:false` 重发原 prompt）；IDB 库 `one-agent-idb/kv`，记录 `{key,value,updatedAt,bytes}`。

状态：seg1 完成，seg2 生产浏览器真测（①vault 锁定/错口令/损坏抽查 ②OBS-1 写路径+真生成回合 ③Stop/Retry 抽查 ④零报错/PLAN DOM/截图入 Drive）待跑。

## seg2 生产面真测（agent-browser `--session vault-obs1-rerun2`，哨兵随机生成仅存 600 文件不打印）

会话与入口：headless，`open` rc=0，标题 `one agent · 浏览器里的个人智能体`，脚本 `[pi-logger-c5fd8d090d.js, wave3-app-wVuegqX5.js, beacon]`（与 seg1 curl 一致），用后 `close` rc=0。截图 18 PNG 存 `/tmp/oa-vault-obs1-prod-rerun2/screenshots/` 并入 Drive（见下），哈希清单 `screenshots.sha256` 同步入 Drive。

①vault 抽查：
- 首次设置→填哨兵口令（长度 31）+确认→`创建 vault`→面板 `已解锁 · 空闲 15 分钟自动锁定`+`立即锁定`；IDB `one-agent-idb/kv` count=2、解码键含 `OA_VAULT_VERIFIER`（index 条目）、`localStorage` 空。截图 01-03。
- `立即锁定`→`已锁定`（`data-vault-status=locked`）、`首次设置`按钮消失（init probe=ready）。截图 04。
- 错口令：解锁→填错误哨兵（长度 31）→提交→`口令错误`、status 仍 `locked`。截图 05。
- 正确口令→`已解锁`（unlocked）。截图 06。判定 PASS（创建/锁定/错拒/正解锁四态闭环）。

②OBS-1 写路径+真生成回合（与生成成功分栏）：
- 纯 UI：`配置模型与网关`→网关默认 `https://jpn.cdn.moxuna.com/v1` 未改→`fill @API key` 哨兵 key（长度 36）→2.5s 回读 IDB **count=3、键 `[OA_PROVIDER_API_KEY, OA_VAULT_VERIFIER, index]`**。截图 07-08。判定：3613 写路径在生产通达 PASS。
- 密钥面：`localHasSentinelKey=false`、`localHasSentinelPass=false`（`localStorage` 仅公共设置键）。PASS。
- 真发送：填任务→Send→phase `streaming`（`等待首 token…`、Stop 在窗）→终态 `error: 401 Invalid token (new_api_error)`（request id `…zse5m57P`），正文 `UNKNOWN_KEY=false`。判定：解析已取 vault 哨兵 key 并发出网关请求、哨兵被鉴权拒绝（预期失败面）；**真实生成成功未测、不冒称**（无真实密钥）。

③Stop/Retry 抽查：
- Retry：error 态 `generation-retry` 可见，连续 5 次点击（retry1-5）均 rc=0 并重发同 prompt，各产生新 401 request id（`…j4VfDvMA/…yUEcq5UP/…Txt4lyD3/…7apmUg2A`）或进 streaming。Retry 重发面 PASS。
- Stop：streaming 态 `generation-stop` 存在（多轮轮询证）。前两测点击未落 stopped（跨命令延迟错过窗、页内 poll1 点击落空转窗——与源码 `stopCurrentRef` 在凭据解析后才赋值、按钮在 phase=streaming 起即渲染的时序一致），终态仍 401；修正为第 3 轮起同回合反复页内点击后，`generation-panel=stopped`、status `已停止生成（部分文本已保存到会话）`、`hasStopped=true`。截图 14。判定：Stop 在哨兵快速失败竞态下可达 PASS（附时序注记）；真实模型长生成 Stop（部分文本中途停）未测，如实登记。
- 锁定 fail-closed：解锁态→锁定→发送→`credential resolution failed: VAULT_LOCKED`、genPanel=error、尾部无 401（未发网关请求）。再以正确口令解锁成功（锁定未伤 vault）。截图 15。PASS。
- 损坏 fail-closed：再锁定→页内翻转 verifier 条目深层字符串（`tampered=true`，不打印密文值）→正确口令解锁被拒 `无法校验口令：vault 内没有可用于校验的条目（fail-closed，未解锁）`、status=`locked`；锁定+损坏发送仍 `VAULT_LOCKED`。截图 16-17。PASS。
- 清理：清除本会话 IDB kv + 设置键→reload→`首次设置` 重现（空 vault 复位，截图 18）；生产数据未触碰（测试会话 profile 独立）。

④零报错/已删入口/Drive：
- `console` 0 字节、`errors` 0 字节（终检）。`network requests` 37 条、无 ERR；`--status 400-599` 仅 5 条 `POST /api/proxy 401`（初发+retry1-4 各一，与 request id 对位；retry5 被 Stop 中止未产生第 6 条；锁定/损坏发送无网关请求）。该 401 为哨兵预期拒绝，计生成面而不冒充页面故障（字面 4xx 非空，终稿分栏）。
- PLAN 已删入口 DOM：`邀请/专家中心/连接器/资料库/斐波那契/PLAN.md/search-overlay` 全 `false`、`search-overlay` DOM 不存在。截图含初始/终态面。
- Drive：写前 `about gdrive: --json` rc=0（`2026-12-06T01:40:33Z`，total 16106127360/free 7668965165）→`rclone copy` 18 PNG+`screenshots.sha256`（3.3 MB）到 `gdrive:oa-vault-obs1-prod-rerun2-20261206/`→`lsl` 回读 19 文件大小逐一与本地一致（01=94869 … 18=163731）。PASS。

状态：seg2 完成，seg3 终稿独立成回合定 marker。

## seg3 终稿（独立回合）

逐段推送回读（显式 URL `ls-remote`；本 lane 只推本分支，从未写 main）：

- seg0 `a8d5fb509016884b087e0bde11558017712f349f` Gate0 骨架
- seg1 `37fc88acc657ec08402623fbd86e48ae3ed1a604` 生产 bundle wVuegqX5 sha/标记与 3697 一致 + PLAN 静态面
- seg2 `858f849c5548d6f015a2ea7104e208feb0d35d3d` vault 锁定/错口令/损坏抽查 + OBS-1 写路径与 401 分栏 + Stop/Retry + Drive 上传
- seg3 本提交：终稿定 marker（本提交哈希以推送后 `ls-remote` 回读为准，见收尾消息）

实际落点：后端 executor 租约容器，hostname `fb4f7d79cbca`；独占克隆 `/work/one-agent-obsprod-20261206`（工作区 `/work/one-agent`）；证据 `/tmp/oa-vault-obs1-prod-rerun2/` + Drive `gdrive:oa-vault-obs1-prod-rerun2-20261206/`。分支 `verify/oa-vault-obs1-prod-rerun2-20261206`，基线 `c0b5e223f5fa41a1e32bd139f5027963d6808572`。

main 外部推进注记：seg2 回读时发现 `main` 已由他 lane 于 `2026-12-06T01:42:57Z` 推进至 `6eca8e2`（OA-DARK-RESIDUAL-MERGE，rebased onto c0b5e22）——晚于本测浏览器段（01:34–01:40Z）；终检 `01:43:34Z` 生产入口仍为 `wave3-app-wVuegqX5.js`。本 lane 的 push 目标全程仅本 verify 分支，main 推进非本 lane 所为。K1-K9 本轮按「不重复已 PASS 面全跑」未重跑，引 3697 于同一基线 c0b5e22 的 9/9 旁证对位。

| 复测面 | 实测 | 判定 |
|---|---|---|
| Gate0 | 凭据 0600（值未打印）；`ls-remote HEAD` rc=0=`c0b5e22`；tree:0+sparse 定向取仓；rclone 写前 about rc=0 | PASS |
| 生产 bundle 对位 3697 | `wVuegqX5.js` 1,050,816 B sha256 `98bddeaf…a14c17`，标记计数与 3697 逐值同；旧 bundle 404；浏览器内脚本面一致 | PASS |
| ①vault 创建/锁定/错口令/解锁 | 创建后 unlocked、IDB 仅 verifier；锁定后首次设置消失；错口令 `口令错误` 保持 locked；正确口令解锁 | PASS |
| ①损坏 vault fail-closed | 翻转 verifier 深层字符串后正确口令被拒 `无法校验口令…（fail-closed，未解锁）`、locked；锁定发送 `VAULT_LOCKED` | PASS |
| ②写路径通达（3613 面） | 纯 UI 填哨兵 key 后 IDB count 2→3、键含 `OA_PROVIDER_API_KEY`；`localHasSentinelKey=false` | PASS |
| ②哨兵生成回合（分栏·预期鉴权失败） | 初发+Retry 共 5 次 `401 Invalid token (new_api_error)`（request id 各异）、`UNKNOWN_KEY=false`、脱离 UNKNOWN_KEY；网络仅 5×`POST /api/proxy 401` | PASS（预期哨兵拒绝面） |
| ②真实密钥生成成功 | 未测（禁写/禁使用生产密钥；哨兵必 401） | 未测·如实登记，不冒称 |
| ③Retry | error 态按钮可见、5 次点击均 rc=0 重发进 streaming、新 request id | PASS |
| ③Stop | streaming 态按钮多轮在窗；延迟同回合点击达 `genPanel=stopped`/`已停止生成（部分文本已保存到会话）`（附空转窗时序注记见 seg2）；真实模型长生成中途部分文本 Stop 未测 | PASS（哨兵面）/ 长生成未测登记 |
| ④console/errors/network | console 0 B、errors 0 B；network 无 ERR，唯一 4xx 为上述哨兵 401×5（字面非空、成因预期，分栏不计页面故障） | PASS（附注） |
| ④PLAN 已删入口 | 仓/tree/src 静态 0 命中；生产 DOM 六项全 false、`search-overlay` 不存在 | PASS |
| ④截图入 Drive | 写前 about rc=0→copy 18 PNG+sha256 至 `gdrive:oa-vault-obs1-prod-rerun2-20261206/`→lsl 回读大小全对位 | PASS |

边界与残留（不冒称）：只测不修、未改源码/测试、未部署、未写生产密钥（vault 口令与 provider key 均为随机哨兵串、仅存 600 临时文件、报告未记原值、`localHasSentinelKey=false`）；真实生成成功与真实模型长流 Stop 部分文本为未测项，须另行以真实凭据按分工执行；证据截图不进 git。

OA-VAULT-OBS1-PROD-PASS
