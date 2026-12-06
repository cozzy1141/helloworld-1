# OA vault keyfix 生产面第 6 步复验重跑（第 2 次）2026-12-06

- 分支（只测不修，branch-only）：`verify/oa-vault-prod-rerun2-20261206`
- 显式远端：`https://github.com/stickland1101/one-agent.git`（不从租约文件推断远端）
- 基线：`main@c0b5e223f5fa41a1e32bd139f5027963d6808572`（3683：K9 确定性 flake 根因修复 c0b5e22 直推 main、Actions run 47588485870 success、生产入口已切 `wave3-app-wVuegqX5.js`、Version 8f455325）
- 背景：3664 合入后复验 PARTIAL（代码面 K1-K9 9/9 PASS、生产 bundle 未切换，seg3 复现 `UNKNOWN_KEY`）；3683 部署切换 DONE。本 lane 重跑 3664 的 seg3 生产面。
- 纪律：只测不修、禁写 main、禁部署、禁写生产密钥；凭据值不打印；测试只用哨兵串；证据截图不进 git，哈希清单随报告。
- 方法切换：之前试过合入后复验法（3664 PARTIAL，生产未达），这次改部署后生产重跑法。
- 实际落点：hostname `fb4f7d79cbca`，独占克隆 `/work/oa-vault-prod-rerun2-20261206`，证据目录 `/tmp/vault-prod-rerun/`。

## Gate0（首段，bash 真实执行）

| 项 | 实测 | 判定 |
|---|---|---|
| 凭据配置 | `mkdir -p ~/.config/git` 后从 `/work/credstage/.git-credentials` 复制到 `~/.config/git/credentials`，`chmod 600`（`stat 600`），`git config --global credential.helper store` rc=0；文件非空，仅核大小/权限，值不打印 | PASS |
| `git ls-remote https://github.com/stickland1101/one-agent.git refs/heads/main` | rc=0，`c0b5e223f5fa41a1e32bd139f5027963d6808572 refs/heads/main`，与预期 c0b5e22 一致 | PASS |
| 取仓 | 独占目录 `/work/oa-vault-prod-rerun2-20261206`，`git clone --filter=tree:0 --sparse --no-checkout <显式URL>` + sparse-checkout cone（src/tests/reports/public/scripts/worker/.github/eslint-rules/prompts/skills/eval），checkout 分支于 origin/main@c0b5e22；promisor/tree:0 回读一致 | PASS |

## 复跑计划（逐段 push 回读）

- seg0（本段）：Gate0 + 骨架。
- seg1：agent-browser 安装（租约内 `npm i -g agent-browser && agent-browser install`，headless，`--session vault-prod-rerun`，先 `skills get core` 再 `dogfood`）+ 生产 bundle 静态复核（入口名/sha256 与 3683 预注册 `wave3-app-wVuegqX5.js` / `98bddeaf…a14c17` 一致、`VAULT_KEY_WRITE_FAILED` 标记）+ PLAN 已删入口静态面。
- seg2：生产站浏览器真测 seg3 链（哨兵 key 填入→vault index 回读→真发送→console/network 零错→PLAN 已删入口 DOM 不存在），截图留证与哈希清单。
- seg3：终报定稿（生产入口实测、逐项 verdict、落点 hostname、分支头、marker）。

状态：seg0 骨架已写，待 push 回读后续段。

## seg1 agent-browser + 生产 bundle 静态复核 + PLAN 已删入口（静态面）

- agent-browser：`npm i -g agent-browser` rc=0（`agent-browser 0.45.0`，位于 `$(npm prefix -g)/bin` 即 `/tools/node/bin`，需加 PATH）；`agent-browser install` rc=0，Chrome 158.0.8127.107 已安装（复用本 executor 既有浏览器）。只在 executor 租约 `fb4f7d79cbca` 独占目录跑，后续统一 `--session vault-prod-rerun`、headless。
- skills 顺序：先 `agent-browser skills get core` rc=0（272 行，存 `/tmp/vault-prod-rerun/skills-core.txt`），再 `agent-browser skills get dogfood` rc=0（224 行，存 `/tmp/vault-prod-rerun/skills-dogfood.txt`）。
- 生产入口 bundle 实测（curl，`2026-12-06T00:51:49Z`）：`GET https://agent.stickland.top/` HTTP 200（`cf-cache-status: HIT`，3263 B，etag `ba7d88f8…`），入口脚本 `assets/wave3-app-wVuegqX5.js`（+ `pi-logger-c5fd8d090d.js`），**已切换**（与 3683 部署切换 DONE 一致）。新 bundle 1,050,816 B，sha256 `98bddeaf6101bf58ff8ff86bf92344f141f11621e14ee134ea29c4ac13a14c17`，与 3683 预注册 `98bddeaf…a14c17` / 3637 候选构建逐字节一致；旧 `wave3-app-BuZOe9fO.js` HTTP 404。标记（python `str.count`）：`VAULT_KEY_WRITE_FAILED`=3、`金库未解锁或不可写`=1、`OA_PROVIDER_API_KEY`=2、`OA_VAULT_VERIFIER`=1、`credential resolution failed`=1、`UNKNOWN_KEY`=5。判定：新 bundle 写路径标记在，入口 sha 与预注册一致 PASS（功能面待 seg2 真测）。
- PLAN 已删入口（静态面）：`git ls-tree -r HEAD` 无 `PLAN.md`/`PLAN`；`src/` 内 `邀请/专家中心/连接器/资料库/斐波那契/search-overlay/PLAN.md` 命中文件数全 0。页面 DOM 面在 seg2 浏览器段复核。

状态：seg1 完成，seg2 生产浏览器真测待跑。

## seg2 生产站浏览器真测（agent-browser，哨兵串）+ K1-K9 旁证

- 会话：`agent-browser --session vault-prod-rerun`，headless，executor 租约 `fb4f7d79cbca` 独占目录内运行；首次 `open` 即成功（Chrome 系统库已由前期 `--with-deps` 补齐），结束 `close` rc=0。
- 入口/bundle（浏览器内实测，与 seg1 curl 一致）：脚本 `[pi-logger-c5fd8d090d.js, wave3-app-wVuegqX5.js, beacon]`，URL `https://agent.stickland.top/`，标题 `one agent · 浏览器里的智能体`；终检 `2026-12-06T00:54:28Z` 再 curl 仍为 `wave3-app-wVuegqX5.js`、sha256 `98bddeaf…a14c17`。
- 真任务链（仅哨兵值：vault 口令与 provider key 均为 sentinel 串，不记原值）：
  1. 初始快照见 `vault 解锁` 区 `解锁/首次设置`；点 `首次设置` → 填初始口令+确认 → 点 `创建 vault` → 区内变为 `立即锁定`（已解锁）。截图 `01-initial`、`02-vault-setup`、`03-vault-pass-filled`、`04-after-vault-create`。
  2. 落库基线（IndexedDB `one-agent-idb/kv`，仅条目名/索引键名）：创建后 kv 2 键，index `keys=["OA_VAULT_VERIFIER"]`，`localStorage` 空。此为 3664 旧链的同一起点。
  3. 点 `配置模型与网关` → `fill @e43 <哨兵 API key>`（password 框，默认网关 `https://jpn.cdn.moxuna.com/v1` 未改）→ 等待 2s 回读：**kv 3 键，index `keys=["OA_VAULT_VERIFIER","OA_PROVIDER_API_KEY"]`**（新增条目名 hex 解码即 `OA_PROVIDER_API_KEY`），`localStorage` 新增 `oa-wave3-settings-v1`。即新 bundle 的填 key→vault 落库写路径在生产已生效，与 3664「填后仍仅 verifier」截然不同。截图 `05-model-config`、`06-apikey-filled`、`07-after-apikey-fill`。
  4. 真发送：`fill @e15 "vault-prod-rerun sentinel task hello"` → Send 转可用 → 点击 Send。结果 UI 两处错误面均为网关哨兵拒绝而非解析失败：`模型请求失败（error）：401: {"message":"Invalid token ...","type":"new_api_error"}` 与 `生成失败：401: ...` + Retry；正文检 `UNKNOWN_KEY=false`、`gateway401=true`。即 3664 的 `credential resolution failed: UNKNOWN_KEY` 路径已消失，解析已从 vault 取到哨兵 key 并发出网关请求（哨兵 token 被网关 401 拒绝，属预期）。发送后回读 index 仍为 `[OA_VAULT_VERIFIER, OA_PROVIDER_API_KEY]`、kv 3 键。截图 `08-message-filled`、`09-before-send`（两图 sha256 相同，无视觉变化，不作独立证据）、`10-after-send`、`11-final`。
  5. 零报错面：`console` 与 `errors` 在初始/创建 vault 后/填 key 后/发送后/最终均为 **0 字节空输出**。`network requests`：文档/脚本/样式/provider 分片与 `POST /api/logs/ingest` 均为 200，无失败（ERR）条目；`--status 400-599` 仅一条 `POST https://agent.stickland.top/api/proxy (Fetch) 401`——即上述哨兵网关拒绝本身，是「解析成功→代理请求已发」的正面证据，不计为页面/network 故障（与 3664 无请求发出的 UNKNOWN_KEY 面相反）。证据文件 `network-after-send.txt`、`network-4xx5xx-final.txt`。
- PLAN 已删入口（页面 DOM 面）：`document.body.innerText` 含检 `邀请/专家中心/连接器/资料库/斐波那契/PLAN.md/search-overlay` 全 `false`，`search-overlay` DOM 不存在；叠加 seg1 静态面（仓内无 `PLAN.md`、`src/` 七项命中 0）。判定：已删入口仍不存在 PASS。
- 密钥面：发送后扫 `localStorage` 各值，未含哨兵 provider key 明文（`localHasSentinelKey=false`，仅检出公共设置/会话键名）；报告与证据文件不记 vault 口令/key 原值，截图均为 password 框掩码面。
- K1-K9 旁证（本 executor 独占克隆 @c0b5e22 新鲜复跑，不复用 3664/3683 自证）：`npm ci --no-audit --no-fund` rc=0（273 packages，未跑 `build:wave3`/未本地部署）；`OUT=/tmp/oa-vault-providerkey-write-rerun2 bash tests/run_oa_vault_providerkey_write.sh` rc=0，TAP 9 pass / 0 fail / 0 skipped；双 tsc `tsc -p tsconfig.json --noEmit` rc=0（空输出）、`tsc -p tsconfig.app.json --noEmit` rc=0（空输出）。日志存 `/tmp/vault-prod-rerun/k1k9.log`、`tsc-*.log`（不入 git）。
- 证据图：`01`–`11` 共 11 PNG（约 1.4 MB）存 executor `/tmp/vault-prod-rerun/screenshots/` 并拷至工作区证据夹 `evidence-oa-vault-prod-rerun2-20261206/screenshots/`（不进 git）；关键哈希：`01 5ec29423…`、`04 aa12579f…`、`07 2ce30a51…`、`10 8a7cdf78…`、`11 312a88d2…`，全量见证据夹 `screenshots.sha256`（`08`/`09` 同哈希 `ad880ddc…`）。

状态：seg2 完成——生产功能面：vault 写落库 PASS、真发送脱离 UNKNOWN_KEY 改走网关 401（哨兵预期拒绝）、console/errors 零输出、已删入口不存在；seg3 终报定稿。

## seg3 定稿（生产面复验重跑结论）

逐段推送回读（每段 `push` 后以显式 URL `ls-remote` 回读分支头一致，main 全程 `c0b5e22` 未动）：

- seg0 `9248a93dbdd0680dfe26a841e765e40c23ed079e` Gate0 骨架
- seg1 `ad4a9e4b31ba0acce8ef61c21e2003acdc5f9e47` agent-browser 安装/skills + 生产 bundle wVuegqX5 sha/标记与 3683 一致 + PLAN 静态面
- seg2 `0495b2d18013e738ef573708bb519784a854946e` 生产浏览器真测（填哨兵 key 落库、真发送 401 非 UNKNOWN_KEY、console/errors 零输出、已删入口 DOM 全 false）+ K1-K9 9/9 旁证
- seg3 本提交：终报定稿（本提交哈希以推送后 `ls-remote` 回读为准，见收尾消息）

实际落点：hostname `fb4f7d79cbca`，remote 后端（executor 租约容器）`/work/one-agent` 工作区、独占克隆 `/work/oa-vault-prod-rerun2-20261206`；证据夹 `/work/one-agent/evidence-oa-vault-prod-rerun2-20261206/`（local 同步面）。分支 `verify/oa-vault-prod-rerun2-20261206`，基线头 `c0b5e223f5fa41a1e32bd139f5027963d6808572`。

结论表（逐项 verdict）：

| 复验面 | 实测 | 判定 |
|---|---|---|
| Gate0 显式远端/main 回读 | 凭据 0600+helper=store（值未打印）；`ls-remote` rc=0，`main=c0b5e223…` 与预期 c0b5e22 一致；tree:0+sparse 独占克隆 | PASS |
| agent-browser 流程 | `npm i -g agent-browser` + `install` rc=0（0.45.0）；`skills get core`→`dogfood` 顺序完成；`--session vault-prod-rerun` headless 只在租约跑、用后 close rc=0 | PASS |
| 生产入口 bundle（与 3683 预注册一致） | `https://agent.stickland.top/` 入口 `wave3-app-wVuegqX5.js`（1,050,816 B，sha256 `98bddeaf6101bf58ff8ff86bf92344f141f11621e14ee134ea29c4ac13a14c17`），旧 `BuZOe9fO` 404；终检 `2026-12-06T00:54:28Z` 未变 | PASS |
| 生产 bundle 标记 | `VAULT_KEY_WRITE_FAILED`=3、`金库未解锁或不可写`=1、`OA_PROVIDER_API_KEY`=2、`OA_VAULT_VERIFIER`=1 | PASS（写路径标记在） |
| 哨兵 key 填入→vault index | 基线 index 仅 `[OA_VAULT_VERIFIER]`（kv 2）→填哨兵后 **kv 3、index `[OA_VAULT_VERIFIER, OA_PROVIDER_API_KEY]`**；发送后不变。任务链中「仅 verifier」为 3664 旧 bundle 观察，部署后已变化为应达成的双条目 | PASS |
| 真发送路径 | UI `模型请求失败/生成失败：401 Invalid token (new_api_error)` + Retry，`UNKNOWN_KEY=false`；3664 的 `credential resolution failed: UNKNOWN_KEY` 路径已消失，改走网关并以哨兵 token 被 401 拒绝（预期哨兵失败，非解析失败） | PASS（脱离 UNKNOWN_KEY） |
| K1-K9 + 双 tsc（旁证，@c0b5e22 新鲜复跑） | 定向套件 9 pass / 0 fail；`tsconfig.json`/`tsconfig.app.json` 均 rc=0 空输出 | PASS |
| console / errors | 初始/创建后/填 key 后/发送后/最终全程 0 字节 | PASS（零报错面） |
| network | 静态/provider 分片/`/api/logs/ingest` 全 200，无失败(ERR)条目；唯一 4xx 为 `POST /api/proxy 401`（哨兵网关拒绝本身，证明代理请求已发），不计为页面故障 | PASS（附注：严格按「400-599 空」字面则不为空，但该 401 为预期哨兵拒绝，见正文） |
| PLAN 已删入口 | 仓内无 `PLAN.md`、`src/` 七项命中 0；生产 DOM 六项全 `false`、`search-overlay` 不存在 | PASS（仍不存在） |

边界与残留（不冒称）：

- 本 lane 只测不修：未改任何源码/测试，未写 main（main 全程 `c0b5e22` 回读未变）、未部署、未写任何生产密钥（vault 口令与 provider key 均哨兵串，报告及证据文件未记原值，发送后 `localStorage` 未检出哨兵 key 明文 `localHasSentinelKey=false`；仅 `npm ci` 供测试与 `tsc --noEmit`，未跑 `build:wave3`）。
- 真实生成未验（也不应验）：哨兵 key 被网关 401 拒绝后即达预期终点，未使用任何真实密钥打通真生成；如需真生成验收须另行以真实凭据按分工执行，本报告不冒称。
- Actions run 47588485870 / Version 8f455325 系 3683 任务背景，本 lane 未直读 Actions，仅以生产入口/bundle 实测为准（sha 与预注册逐字节一致）。
- 证据图：11 PNG 存工作区证据夹 `evidence-oa-vault-prod-rerun2-20261206/screenshots/`（executor `/tmp/vault-prod-rerun/screenshots/` 副本 + `screenshots.sha256`），不进 git。

OA-VAULT-PROD-RERUN-PASS
