# OA MCP 白名单 · 部署路线更正与 KV seed 落地 — 2026-12-05

- 分支: `chore/oa-mcp-kv-seed-20261205`
- 基线: `origin/main @ e47c6e3`（`Merge OA-MCP whitelist registration ... [skip ci]`）；合入时 main 已前进到
  `b690a4b`（3199 Pyodide 合入刀落地的最后一个提交），本分支已 rebase 到它
- 状态: **终稿 — 已合入 main 并完成生产验证（见段3/段4）**
- marker: `OA-MCP-KVDEPLOY-DONE`（末行）

本 lane 目标：把 3176 lane（`reports/oa-mcp-whitelist-20261204.md`）登记的 2 个 MCP 上游
（deepwiki / context7）真正弄上生产面，并留下可复验的判据与回滚路径。

## 段0 克隆 · 凭据门 · 串行门

- 凭据门（按协调员口径，不写明文、不打印凭据内容）：
  `mkdir -p ~/.config/git` → `cp /work/credstage/.config/git/credentials ~/.config/git/credentials`（0600，源文件存在）→
  `git config --global credential.helper store` → `git ls-remote origin` **rc=0** ✅
- 远端：`https://github.com/stickland1101/one-agent.git`（协调员指定，不从租约文件推断）
- 克隆：`/work/deploy-mcp-20261205`（depth 50），`git checkout -b chore/oa-mcp-kv-seed-20261205`
- 串行门：`git ls-remote origin refs/heads/main` = `e47c6e3…`，即 **Pyodide 合入刀 3199 尚未落地**
  ⇒ 本 lane 期间**不写 main**，只做段0/骨架/改动预备；3199 落地后再 rebase + 推 main（不带 `[skip ci]`）

## 段1 路线更正与关键缺口：`MCP_SERVERS_KV` 绑定在生产配置里根本不存在

协调员路线更正的两条事实，本段核实结论如下：

1. **`/work/wrangler-stage` 无有效鉴权** —— 接受，不再走本地 `wrangler deploy`；部署路线 = GitHub Actions
   （`deploy.yml`：push main 或 `workflow_dispatch` → CI → 部署 + 冒烟；CF token 在仓库 secrets）。
   `e47c6e3` commit 标题带 `[skip ci]` ⇒ 未触发部署，这解释了「登记已合入但生产未生效」。
2. **KV 键 `MCP_SERVERS` 优先于 env var、写入即生效无需 redeploy** —— 代码口径属实：
   `worker/src/mcp.ts:151` `MCP_SERVERS_KV_KEY = "MCP_SERVERS"`；`loadMcpServers` `:522-536`
   读取顺序 `env.MCP_SERVERS_KV` → `env.MCP_SERVERS` → 空；`_servers` 诊断面回显 `origin`。

**但**：KV 这条路在当前生产配置上是断的，属实测缺口（非猜测）：

| 证据 | 观测 |
| --- | --- |
| `wrangler.toml`（`e47c6e3`）`[[kv_namespaces]]` | 只有 `LOG_KV`（`ad6f37cf…`）；**没有 `MCP_SERVERS_KV`** |
| `env.MCP_SERVERS_KV` 全仓引用 | 仅 `worker/src/mcp.ts:74/820`，无任何 `src/`/worker 入口把它接上 `LOG_KV` |
| `[vars]` 段 | 未设 `MCP_SERVERS` |
| 生产探测 `GET https://agent.stickland.top/api/mcp/_servers`（2026-12-05） | `{"serverCount":0,"origin":"default"}` |
| 生产探测 `POST /api/mcp/deepwiki`（initialize） | `403 MCP_SERVER_NOT_ALLOWED`，`serverCount:0` |

结论：`wrangler kv key put MCP_SERVERS` 这类「纯 seed、不改代码」的动作在**当前**配置下不会生效——
Worker 侧的 `env.MCP_SERVERS_KV` 是 `undefined`，KV 根本没被读。因此本次改动必须**同时**包含：

- (a) `wrangler.toml` 新增 `[[kv_namespaces]] binding = "MCP_SERVERS_KV"`（绑定名必须是
  `MCP_SERVERS_KV`，key 名 `MCP_SERVERS`），随部署生效；
- (b) CI 的 `wrangler kv` seed 步骤（幂等写入 + 读回比对）；
- 顺序：**seed 先、部署后**（绑定随部署上线，seed 先落地则同一次运行即可拿到 `origin:"kv"`）。

命名空间选择：**复用 `LOG_KV` 的同一个命名空间 id**（`ad6f37cf40f447e0ab95863a4d0dee5d`）做第二个绑定。
理由：零新增命名空间/零新增 secret（本 lane 无 CF token，创建命名空间也只能经 Actions 且在
`wrangler.toml` 里必须先有 id，属鸡生蛋）；该命名空间目前只存 `rl:*` 限流计数
（`src/log-api.js:79`，TTL 90s）与本次的裸键 `MCP_SERVERS`，键面不重叠，全仓无枚举/清理逻辑会碰裸键名。
日后若要独立命名空间，**只换 id，binding 名不动**，脚本无需改。

## 段2 改动预备（未推 main）

改动 4 处，全部为「配置数据面 + CI 编排」，**Worker 代码零改动**（白名单判定/SSRF/鉴权口径不变）：

1. `wrangler.toml`：新增 `[[kv_namespaces]] binding = "MCP_SERVERS_KV"`（id 同上，附注释说明复用理由与
   `LOAD 顺序`）。这是「KV 优先于 env」能成立的前提。
2. `scripts/mcp-servers.json`：白名单值唯一真源
   `{"deepwiki":"https://mcp.deepwiki.com/mcp","context7":"https://mcp.context7.com/mcp"}`
   （= 3176 报告段4.1 的口径；纯 URL 字符串，不 attach 凭据）。
3. `scripts/seed-mcp-kv.sh`：幂等 seed，走 CF 控制面 REST（与 `scripts/deploy-ci.sh` 同风格，不用 wrangler CLI）：
   - 校验/规范化 JSON（必须是非空对象；值只能是 https URL 或 `{url,headers}`，与网关 SSRF 护栏同口径）；
   - 从 `wrangler.toml` **解析** `MCP_SERVERS_KV` 的命名空间 id（id 不在脚本里硬编码，单一真源）；
   - `PUT /accounts/{acc}/storage/kv/namespaces/{ns}/values/MCP_SERVERS`（覆盖写 = 幂等）；
   - 写完 `GET` 读回并逐字段比对，不一致即 `exit 1`（不让“看起来成功”溜过去）。
4. `.github/workflows/deploy.yml`：`deploy-production` 新增两步 ——
   「MCP 白名单 KV seed（幂等）」紧贴部署**之前**（注 `CLOUDFLARE_API_TOKEN`/`ACCOUNT_ID`）；
   「线上 MCP 白名单验证」在既有冒烟之后；同时新增 `scripts/verify_mcp_online.py`。

`scripts/verify_mcp_online.py` 判据（任一不过即红，各项 3 次重试吸收上游抖动）：
- `GET /api/mcp/_servers`（同源 Origin）→ 200，`serverCount == 2`，`origin != "default"`，同源 ids 含两 id；
- `POST /api/mcp/deepwiki` + `POST /api/mcp/context7` → `initialize` 200 且带 `serverInfo`，
  `tools/list` 200 且 tools 非空（响应可能是 JSON 也可能是 SSE，按宽松解析）；
- `GET /` → 200 且渲染骨架在位（首页冒烟）。

本地验证（本段，2026-12-05）：
- `wrangler.toml` 可解析，`kv_namespaces` 两项、含 `MCP_SERVERS_KV`；`deploy.yml` YAML 可解析，
  步骤序为 `… → MCP 白名单 KV seed（幂等） → 部署到 Cloudflare → 线上冒烟 → 线上 MCP 白名单验证` ✅
- `seed-mcp-kv.sh` 三路实测（curl 打桩）：正常路径 rc=0 且读回 `serverCount = 2`；KV 写 403 → rc=1；
  抹掉 `MCP_SERVERS_KV` 绑定 → 明确报「Worker 读不到 KV」rc=1 ✅
- `verify_mcp_online.py` 负向实测（当前生产）：`_servers`/两条上游探测全会红、首页绿，rc=1
  —— 证明脚本确实能识别「未生效」状态，不是空转 ✅

附带补一个**配置面回归**（`tests/mcp_kv_wiring_20261205.test.ts` + `tests/run_mcp_kv_wiring_20261205.sh`，
CI 里作独立步骤）：把「绑定必须在、seed 必须在部署前、部署后必须有验证」钉成静态断言 ——
3176 的缺口本质是「没人测过配置面」，这条测试就是补这个洞。负向实测：删绑定 → 红；
把 seed 移到部署之后 → 红；恢复 → 5/5 绿。

与串行门的冲突预检：`git merge-tree` 对 3199 当前分支（仅新增报告）rc=0 无冲突；
Pyodide 修复分支 `fix/oa-pyodide-fs-persist-20261204` 亦未触及 `wrangler.toml`
（其 `deploy.yml` 差异纯属「基于旧 main」，合入时 main 侧变更不成冲突面）。仍需在
3199 落地后以新 main 头 rebase + 复跑本段验证。

## 段3 合入（已完成，串行门按序通过）

- 串行门全程遵守：`e47c6e3` → 轮询期间**未写 main**；3199 的复验门先由 IN-PROGRESS 转
  `OA-PYODIDE-REVERIFY2-DONE`（`35e08a1`），再由 3199 本刀合入 main：`0e870b0`（修复合入） +
  `b690a4b`（块②全套件对账）。`git ls-remote` 确认 main = `b690a4b` 后才动 main。
- 等它的 CI 跑完再推：3199 那次 push 的 run `47456381528` 为 `completed success`（含部署+冒烟）
  之后才推本分支，避免 `concurrency.cancel-in-progress` 把串行写者的验证打断。
- rebase 后本地复跑全绿：
  - `bash tests/run_mcp_kv_wiring_20261205.sh` → 5/5
  - `tests/oa_mcp_whitelist_20261204.test.ts`（tsc 编译后 node --test）→ 9/9
  - `npx wrangler deploy --dry-run` → 绑定表含 `env.LOG_KV` 与 `env.MCP_SERVERS_KV`（同 id）
- 合入：`b690a4b..30aaf09` fast-forward 推 `HEAD:main`，**提交信息不带 `[skip ci]`** → push 即触发
  CI+部署。push 时 main 头：`30aaf09`。
- Actions（run `47457326429`，head `30aaf09`）：`ci` **success** → `deploy-production` **success**；
  关键步骤逐步全绿：
  - `ci` #11 `MCP 白名单配置面回归（KV 绑定/seed/验证三件套）` → success
  - `deploy-production` #5 `MCP 白名单 KV seed（幂等）` → success
  - #6 `部署到 Cloudflare（one-agent）` → success；#7 `线上冒烟验证` → success
  - #8 `线上 MCP 白名单验证` → success
- 日志摘录（部署 job，见 `oa-mcp-kv-deploy-20261205-evidence/ci-deploy-log-excerpt.txt`）：
  ```
  ==> [1/3] 目标 KV：binding=MCP_SERVERS_KV namespace=ad6f37cf40f447e0ab95863a4d0dee5d key=MCP_SERVERS
  KV seed 校验通过：serverCount = 2
  ==> MCP_SERVERS KV seed 完成（幂等；无需 redeploy 即生效）
  env.MCP_SERVERS_KV (ad6f37cf40f447e0ab95863a4d0dee5d)             KV Namespace
  ✅ _servers 装载: serverCount=2 origin=kv servers=['context7', 'deepwiki']
  ==> 验证通过：白名单 2 项已在生产面生效，上游可 initialize/tools-list，首页正常
  ```

## 段4 生产验证（独立复验，不采信 CI 自证）

验证时间 2026-12-05 00:59Z，证据目录 `reports/oa-mcp-kv-deploy-20261205-evidence/`：

1. `GET /api/mcp/_servers`（同源 `Origin: https://agent.stickland.top`）→ **200**
   `{"serverCount":2,"origin":"kv","servers":["context7","deepwiki"]}`（`servers-same-origin.json`）
   - 匿名口径 → `{"serverCount":2,"origin":"kv"}`，**不下发 ids**（`servers-anonymous.json`）
   - `origin:"kv"` 是「绑定上线 + KV key 写入」双双成功的直接证据（代码路径 KV > env；var 面仍为空）
   - 响应未发 `access-control-allow-origin`（`vary: origin` 依旧）⇒ 跨源口径未放宽（`servers-headers.txt`）
2. `POST /api/mcp/deepwiki`：`initialize` **200**（`text/event-stream`，`x-oa-mcp: worker`、
   `x-oa-mcp-server: deepwiki`）→ `serverInfo {name:"DeepWiki", version:"4.0.2"}`，protocolVersion
   `2025-03-26`，无 `mcp-session-id`（无状态）；`tools/list` **200** →
   `[ask_wiki_question, read_wiki_contents, read_wiki_structure]`
   （`deepwiki-initialize.txt` / `deepwiki-initialize-headers.txt` / `deepwiki-tools-list.txt`）
3. `POST /api/mcp/context7`：`initialize` **200** → `serverInfo {name:"Context7", version:"4.9.4"}`；
   `tools/list` **200** → `[resolve-library-id, query-docs]`（`context7-initialize.txt` / `context7-tools-list.txt`）
4. 未登记 id 仍拒：`POST /api/mcp/notion` → **403** `MCP_SERVER_NOT_ALLOWED` + `serverCount:2`
   （`not-allowed-403.json`）⇒ fail-closed 语义未变，只是白名单内容非空
5. 首页冒烟：`GET /` → **200**（3153 bytes，渲染骨架 `id="app"` 在位，`home.html`）
6. 脚本复验：`python3 scripts/verify_mcp_online.py https://agent.stickland.top` → **rc=0**，四项全绿

与登记前对照：同一 URL 在 2026-12-05 00:0xZ 实测为 `{"serverCount":0,"origin":"default"}` +
`POST /api/mcp/deepwiki → 403`；现为 `serverCount:2, origin:"kv"` + 两条上游可 initialize/tools-list。

## 段5 回滚

- 配置回滚：删 KV 键 `MCP_SERVERS`（或 seed 改写为空对象/旧值）→ 空白名单即全拒（fail-closed），
  网关回到登记前状态；**不需要回滚部署**（KV 优先于 env，且代码零改动）
- 绑定回滚：从 `wrangler.toml` 删 `MCP_SERVERS_KV` 块 → 下次部署生效；`LOG_KV` 绑定与日志面不受影响
- 值守判据：回滚后 `GET /api/mcp/_servers` 应回 `serverCount:0, origin:"default"`（或旧值），
  且 `POST /api/mcp/deepwiki` 回 403 `MCP_SERVER_NOT_ALLOWED`
- 不改代码的即时回滚演练（可选、无需部署）：用 `scripts/seed-mcp-kv.sh` 指向一个空对象文件
  （`MCP_SERVERS_FILE=/tmp/empty.json`，`{}` 会被脚本拒绝 —— 属有意设计：空白名单请走「删键」，
  避免把「配错成空」和「主动下线」混成同一个动作）

## 段6 遗留与提醒

- `MCP_SERVERS` 与 `LOG_KV` 共用同一命名空间（`ad6f37cf…`）：当前键面为 `rl:*`（限流，TTL 90s）
  与裸键 `MCP_SERVERS`，无重叠、无枚举清理逻辑。若要隔离，改 `wrangler.toml` 里
  `MCP_SERVERS_KV` 的 `id` 即可，脚本/CI/代码都不用动。
- 本 lane 未新增任何 secret、未改 Worker 代码；`MCP_SERVERS` 值是纯 URL，不 attach 上游凭据，
  S5=A 的 fail-open/attach-gate 口径不变。
- 后续若再加 MCP 上游：改 `scripts/mcp-servers.json` → 推 main（或单独跑 seed 步骤）即可生效；
  线上判据脚本的 `serverCount` 期望值需同步（当前硬编码 2）。

## 段7 收口补记（main 漂移与复跑）

- 推 docs 终稿时遇到 main 漂移：3199 刀在 `30aaf09` 之后又推了块⑤/⑥终稿 `52c9f3b`
  （`[OA-PYODIDE-MERGE-DONE]`，仅报告）。先等它的 run `47458226057` 绿，再 rebase 到
  `52c9f3b` 推 `8030236`（仍是纯文档提交，配置面零变化）。
- 该 docs 提交（无 `[skip ci]`）的 run `47459095389`：`ci` **success** → `deploy-production`
  **success**（`MCP 白名单 KV seed` / `部署` / `线上冒烟` / `线上 MCP 白名单验证` 四步全绿）
  ⇒ seed 步骤在真实 KV 上第二次执行仍幂等，`_servers` 复测仍 `serverCount=2, origin:"kv"`，
  `verify_mcp_online.py` rc=0（deepwiki 3 tools / context7 2 tools）。
- 本补记提交带 `[skip ci]`：纯文字补记，配置已由上面两次运行（`47457326429`、`47459095389`）
  验证过，再触发一次全量 CI+部署无收益；避免形成「文档提交→部署→再记 run id→再部署」的循环。
  配置面本身的合入（`30aaf09`）是无 `[skip ci]` 的，符合「push main 触发部署」的口径。

OA-MCP-KVDEPLOY-DONE
