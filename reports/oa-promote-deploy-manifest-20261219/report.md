# one-agent 整提部署 manifest / 回滚清单复核（2026-12-19，纯报告）

- marker：`OA-PROMOTE-DEPLOY-MANIFEST-DONE`
- 分支：`fix/oa-promote-deploy-manifest-20261219`（从 `origin/main` = `3a8c244` 切出，只新增本报告）
- 会话目录：`/tmp/oa-manifest-0933/`
- 隔离 clone：`/work/oa-manifest-0933`（唯一后缀，未共用 `/work/one-agent` 的 checkout）
- 性质：**纯报告**；不改产品代码、**不合并 `main`、不部署**，只推本支。
- 基线（开工时 `ls-remote` 现场值）：`main=3a8c24422b27be5cdafda9020de4a05da7d85845`，`beta=4459321fd988224004aaaa1049df6858415802a6`。

## 0. Gate0

**PASS。**

```console
$ hostname
d487938ae0ea
$ ls -d /work
/work
$ df -h /work | tail -1
overlay         108G  3.6G  105G   4% /
$ cd /work/one-agent && git rev-parse --is-inside-work-tree
true
$ git -C /work/one-agent remote -v
origin  https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git (fetch)
origin  https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git (push)
$ git config --global --get-regexp insteadOf
url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/
url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof git@github.com:
url.https://code.stickland.top/v1/cred/v1/git/git/cnb/.insteadof https://cnb.cool/
url.https://code.stickland.top/v1/cred/v1/git/git/cnb/.insteadof git@cnb.cool:
```

- hostname 是 12 位 hex，**不作为沙箱证据**；正面结论来自 `/work` 存在、目标仓是 git 仓、remote 经 broker 重写、磁盘可用 105G（≥20G）。
- `insteadOf` 已在全局注入，无需手工补 rewrite；隔离 clone 直接经 broker remote 完成，未匿名直连 github.com 私仓。凭据由 capability broker 提供，本文不回显任何 token/密钥。

## 1. 双头、祖先关系与 beta 领先数

```console
$ git ls-remote origin refs/heads/main refs/heads/beta
4459321fd988224004aaaa1049df6858415802a6	refs/heads/beta
3a8c24422b27be5cdafda9020de4a05da7d85845	refs/heads/main

$ git merge-base origin/main origin/beta
e158376f8538e55df7c85e4b5a76ccac1ad6c445

$ git merge-base --is-ancestor origin/main origin/beta; echo $?
1
$ git merge-base --is-ancestor origin/beta origin/main; echo $?
1

$ git rev-list --left-right --count origin/main...origin/beta
1	7
```

- **祖先方向：双向都不成立。** `main` 独有 1 个 commit，`beta` 独有 7 个 commit。
- `main` 独有的是 `3a8c244`（PR #61 把 `beta@e158376` 合入 main 的 merge commit）；此后 beta 又前进 7 个 commit。
- `beta` 独有的 7 个 commit **全部是报告文档**：

```text
4459321 merge: OA batch H - fix/oa-beta-promote-preflight3-20261219 @ a2df93f into beta ... [MERGE-OA-BATCH-H-DONE]
a2df93f docs(report): OA beta promote preflight3 ... [OA-BETA-PROMOTE-PREFLIGHT3-DONE]
3ce8eef merge: OA batch G - fix/oa-assets-stale-audit-20261219 @ 7022db1 into beta ... [MERGE-OA-BATCH-G-DONE]
7022db1 docs(report): OA assets stale audit ... [OA-ASSETS-STALE-AUDIT-DONE]
a34a896 merge: OA batch F - fix/oa-beta-promote-preflight2-20261219 @ 5420f90 into beta ... [MERGE-OA-BATCH-F-DONE]
5420f90 docs(report): OA beta promote preflight2 ... [OA-BETA-PROMOTE-PREFLIGHT2-DONE]
6e5d666 docs(report): narrow/vault recheck ... [OA-NARROW-RECHECK-DONE]
```

- 内容差只有 4 份报告，`reports/` 之外为 0：

```console
$ git diff --stat origin/main origin/beta
 reports/oa-assets-stale-audit-20261219/report.md   | 170 ++++++++++++++++
 .../oa-beta-promote-preflight2-20261219/report.md  | 196 +++++++++++++++++++
 .../oa-beta-promote-preflight3-20261219/report.md  | 215 +++++++++++++++++++++
 reports/oa-narrow-recheck-20261219/report.md        | 177 +++++++++++++++++
 4 files changed, 758 insertions(+)
$ git diff --name-only origin/main origin/beta | rg -v '^reports/'
（无输出）
```

- 树与合并预演：

```console
$ git rev-parse origin/main^{tree} origin/beta^{tree} $(git merge-base origin/main origin/beta)^{tree}
7470046d60441351b5e586b1d065996c718ddb80
c4d9f32a98a5207c19fa1e901c72a721c728e653
7470046d60441351b5e586b1d065996c718ddb80
$ git merge-tree --write-tree origin/main origin/beta
c4d9f32a98a5207c19fa1e901c72a721c728e653
（rc=0）
```

- `main` 树 = merge-base 树（PR #61 的 merge 未改内容）；普通 merge 无冲突，结果树 = beta 树。
- **判定：FF 整提 NO-GO（main 不是 beta 祖先）；merge 方式整提 GO（干净、只带报告、无产品 delta）。**

## 2. 部署 manifest：五件套版本 / sha

**先说缺口：本仓没有 version=1 的部署 manifest schema，也没有“五件套”的权威定义（UNKNOWN）。** 下表是按实际部署面（`.github/workflows/deploy.yml`、`wrangler.toml`、`scripts/deploy-ci.sh`、`scripts/deploy.sh`）拆出的**操作定义**，用于本次核对，不是仓库契约。每件的“版本”字段若仓库没有，就写现场可证的标识；不能证实的写 `UNKNOWN`。

| # | 件 | 版本 / 标识 | sha256 / blob | 依据 |
|---|---|---|---|---|
| 1 | Worker 脚本 | `name=one-agent`，`main=src/index.js`，`compatibility_date=2025-06-01` | dry-run 产物 `index.js` 180234 B = `22b10626b46d73fd8b76a01f39701c2987aa2cef490a435b64beb969322e28ef`；9 文件源清单 = `e84ea76bd67f375f9ff95a6f8ba87daada0b3f6c2d1b117c5ce3890af54d89dd`；`src/index.js` blob `d0bd4934…`；`worker/` tree `c235ed73…` | `wrangler deploy --dry-run` rc=0；`git ls-tree` |
| 2 | 静态资源（ASSETS） | live 入口 `wave3-app-DqWKKpuX.js`；闭包 25/25；`wave3-app-*` 共 63（62 `.js` + 1 `.wasm`）= 现行 25 + 回滚 `CHuEiZOY` 25 + 回滚 `CQfSJAWS` 25（6 个三代共享） | live bundle `4adcfbcc1796e9e4c2d0161a3ad30514a1df3020cf660c92159eb1df06af8f56`；`public/index.html` `a5816c1042eca85fefb06dfb82ae07086c6664b2bdf6b2112bb0b4f9c1428c1b`；`public` 161 文件清单 `0521d48590d138b93a7d7acefb113d61e4689848fa1d1a9ef6ee0f7486c73578` | `build-wave3-release.sh --check` rc=0；闭包脚本 rc=0；`sha256sum` |
| 3 | D1 | binding `DB`，`database_name=one-agent-logs`，`database_id=52212a74-73cb-4e5a-b479-ff902477af38` | `schema.sql` blob `7508b9e8…`，sha256 `3c8bd5769a44565f73edcd20d98f34da38c390960a5bf1912450a081591e280e` | `wrangler.toml`；本地 `wrangler d1 execute … --local` rc=0 |
| 4 | KV | `LOG_KV` 与 `MCP_SERVERS_KV` 同指 namespace `ad6f37cf40f447e0ab95863a4d0dee5d`；种子键 `MCP_SERVERS` | `scripts/mcp-servers.json` sha256 `73eff52e52d52a0d64ef6fc21cd5616a795c58840bd156378553946cb3e32808`；KV 配置清单 `3f9ed91cab85f8e3969b89867548d4765731f06c43ba5c15e556015cee10d3a5` | `wrangler.toml`；`scripts/seed-mcp-kv.sh`；workflow 注释 |
| 5 | Secret | `LOG_QUERY_KEY`（`deploy.sh`/`deploy-ci.sh` 必需；不在 `wrangler.toml`） | `UNKNOWN`（按设计不落盘、不回显） | `scripts/deploy-ci.sh`；health `query_key_required=true` |

逐件 UNKNOWN：

- **1 Worker：** 线上已生效 Worker 的 `version_id` / deployment id / 流量百分比 `UNKNOWN`（本 lane 无 Cloudflare API token，也不读生产 secret）。
- **2 Assets：** 线上部署实际携带的 asset manifest/hash 列表 `UNKNOWN`；可确认的是入口、闭包和三代资产都在仓内且本地服务 200。
- **3 D1：** 远端库当前 schema/迁移版本 `UNKNOWN`；仓内只有 `schema.sql`，未见版本表或 down migration。
- **4 KV：** 线上 `MCP_SERVERS` 实际值、其它 `rl:*` 键、KV 版本 `UNKNOWN`；仓内只有 seed 源文件。
- **5 Secret：** `LOG_QUERY_KEY` 的当前值/版本 `UNKNOWN`（health 只证明“部署要求该 key”，不证明具体值）。
- **五件套本身：** 权威字段名/顺序/是否就是这五类 `UNKNOWN`。

## 3. known-good 与回滚清单

### 3.1 known-good（证据重建，不是权威 manifest）

- **线上现行前端（2026-12-19T01:39:45Z 只读观测）：**

```console
$ curl -sS -o /dev/null -w '%{http_code} %{size_download}\n' --max-time 30 https://agent.stickland.top/
200 3249
prod_entry=wave3-app-DqWKKpuX.js
$ curl -sS -o /dev/null -w '%{http_code} %{size_download}\n' https://agent.stickland.top/assets/wave3-app-DqWKKpuX.js
200 6726971
$ curl -sS https://agent.stickland.top/api/logs/health
HTTP 200 {"ok":true,"service":"one-agent-logs","schema":1,...,"d1":true,"kv":true,"query_key_required":true,...}
```

  线上入口与本次 beta/本地构建入口相同，均为 `wave3-app-DqWKKpuX.js`，sha256 `4adcfbcc…8f56`。
- **前端 known-good 代际（仓内均存在，闭包各 25/25）：** `DqWKKpuX` = `4adcfbcc…8f56`；上一回滚 `CHuEiZOY` = `46237ad1dd41805f6b48d74a849aa60415cfcfa184184624968dcfccfae06629`；更早回滚 `CQfSJAWS` = `4907f949cd158472bbe4fd4b334bb46f3f80e4245480f13aa8ddd35741d61e45`。
- **Worker known-good：`UNKNOWN`。** 没有 `.secrets/rollback-version.txt`，也没有 Cloudflare deployments API 凭据；只能确定 `scripts/deploy.sh`/`deploy-ci.sh` 会在部署前读取并打印当前 `version_id`。
- **仓库 known-good：** 当前 main `3a8c24422b27be5cdafda9020de4a05da7d85845`；候选整提 beta `4459321fd988224004aaaa1049df6858415802a6`。

### 3.2 回滚命令（仓内原文/路径）

| 场景 | 命令 | 状态 |
|---|---|---|
| 部署前记录回滚点 | `scripts/deploy.sh` 第 1 步：`curl …/workers/scripts/one-agent/deployments > .secrets/predeploy-deployments.json`，再写 `.secrets/rollback-version.txt` | 仓内脚本；本次未执行（不部署） |
| Worker 版本回滚 | `CLOUDFLARE_API_TOKEN=… CLOUDFLARE_ACCOUNT_ID=… bash scripts/rollback.sh` | 仓内脚本；依赖 `.secrets/rollback-version.txt`，缺失时脚本 `exit 1`（“未找到回滚版本，请用 API 列出 versions 后手工指定”） |
| 回滚底层 API | `POST https://api.cloudflare.com/client/v4/accounts/$ACC/workers/scripts/one-agent/deployments` body `{"strategy":"percentage","versions":[{"version_id":"$V","percentage":100}]}` | `scripts/rollback.sh` 原文 |
| 回滚后验证 | 脚本自动取首页、解析当前 `/assets/wave3-app-*.js`、再取该资产 | `scripts/rollback.sh` 原文 |
| CI 部署的回滚点 | `scripts/deploy-ci.sh` 只**打印**“回滚点版本”，不落盘 | 操作者需自行保存 version_id |
| 静态资源回滚 | 上一代 `CHuEiZOY` 已保留；可 `python3 scripts/wave3_entry.py switch --index public/index.html --entry wave3-app-CHuEiZOY.js` 后 `npx wrangler deploy` | **未执行的建议流程**；是否与 Worker 版本一起原子回滚 `UNKNOWN` |
| KV 回滚 | workflow 注释：删 KV 键 `MCP_SERVERS` 或用 workflow 重跑 seed 改写旧值 | 无独立脚本；确切命令 `UNKNOWN` |
| D1 回滚 | 无 down migration | `UNKNOWN` |
| Secret 回滚 | 旧值不在仓库 | `UNKNOWN` |

## 4. 部署后 canary 清单

| # | 区域 | 命令（本地/线上同形） | 期望 | 本次证据 |
|---|---|---|---|---|
| 1 | 入口 / 闭包 | 取 `/`，解析唯一 `type="module"` 入口，取 bundle；对入口跑 `audit_closure.py` | `/` 200；入口唯一；bundle 200；闭包 25/25 | 本地 `/` 200 3249；`/lab` 200 31578；bundle 200 6726971；闭包 rc=0，25/25，missing=[] |
| 2 | **金库入口 0** | 对 `/`、`/lab`、live bundle 搜 `金库`、`解锁金库`、`VaultUnlock`、`VAULT_LOCKED` | 全为 0，无解锁步骤 | live bundle：`VAULT_LOCKED=0`、`解锁金库=0`、`设置金库=0`、`VaultUnlock=0`；`public/*.html` 0；`src` 仅 `src/app/error-plain.ts` 历史注释 1 处，无运行时代码 |
| 3 | **删除二次确认** | 行菜单删除 → 首击 → 取消 → 再击 → 确认 → 撤销 | 首击只出 `确认删除`/`取消`；取消保留会话；确认删除并出 toast；撤销恢复 | 代码 `src/app/wave3-app.tsx:1530,2175-2210`；测试 `tests/oa_delete_confirm_20261218.test.tsx` 通过（见 §5） |
| 4 | **模型目录来源** | `curl /assets/catalog-data-v3.js`；看 `src/providers/_meta.json` | 200；来源可追溯；运行时不再请求 models.dev | 本地 200 140285 B，sha256 `149aa77d2cc9fc9ff658fd78622ff902e752edb2f8b2aa8bf473f9d26d32aca9`；`public/assets/catalog-data-v3.js` 由 `scripts/gen_catalog.py` 从 `https://models.dev/api.json` 生成；`src/providers/models.dev.json` sha256 `369472d0…2bc4`，`_meta.json`：`fetchedAt=2026-12-07T16:43:46.174Z`、`providerCount=5`、`modelCount=391`、`sha256=369472d0…2bc4`；运行时注释明确“vendored, never fetched at runtime” |
| 5 | 日志 health / 鉴权 | `GET /api/logs/health`；`GET /api/logs/query?limit=2` 无 key / 带 `x-log-key` | health 200 且 d1/kv true；401 / 200 | health 200 228 B `{"ok":true,…,"d1":true,"kv":true,"query_key_required":true,…}`；无 key 401 39 B `{"ok":false,"error":"log key required"}`；带 key 200 950 B |
| 6 | 回滚就绪 | 部署前保存 version_id；确认上一代 assets 仍在 | 可回滚 | version_id `UNKNOWN`（无凭据）；上一代 `CHuEiZOY`、`CQfSJAWS` 闭包均 25/25 在仓 |

补充：模型目录快照 `fetchedAt=2026-12-07`，距本次 12 天；是否仍满足业务新鲜度 `UNKNOWN`，不属于本次提升阻断（运行时读的是仓内快照，不联网）。

## 5. 冒烟节

模块：**Worker 真启动（wrangler local）+ 静态页/接口真 HTTP 调用**，另跑与 canary 相关的 TS 测试。均在隔离 clone 的 beta `4459321` 上执行，不是 unit/build 占位。

```console
$ npm ci --no-audit --no-fund
（rc=0）

$ bash scripts/build-wave3-release.sh --check
✓ built in 25.33s
wave3 bundle fresh: /assets/wave3-app-DqWKKpuX.js
wave3 bundle sha256: 4adcfbcc1796e9e4c2d0161a3ad30514a1df3020cf660c92159eb1df06af8f56
（rc=0）

$ ./node_modules/.bin/wrangler d1 execute one-agent-logs --local --file=schema.sql -y
"success": true
（rc=0）

$ ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 8795
[wrangler:info] Ready on http://127.0.0.1:8795

$ curl -sS -o /dev/null -w '<path> %{http_code} %{size_download}\n' http://127.0.0.1:8795<path>
/                                 200 3249    (rc=0)
/lab                              200 31578   (rc=0)
/assets/wave3-app-DqWKKpuX.js      200 6726971 (rc=0)
/assets/catalog-data-v3.js        200 140285  (rc=0)
/api/logs/health                  200 228     (rc=0)

$ curl … '/api/logs/query?limit=2'
no-key   401 39   {"ok":false,"error":"log key required"}
with-key 200 950  {"ok":true,...,"total":3,...}
```

- 服务已停止：`curl` 8795 → `000`/no-listener，无残留 `wrangler dev` 进程；`.dev.vars` 为 gitignore 文件，未入库。
- 相关测试（tsc 有仓库既有的 test-only 类型报错，退出 2，非本次改动；测试运行以 node 为准）：

```console
$ node --test …/oa_delete_confirm_20261218.test.js …/oneagent_vault_removal_regression_20261218.test.js …/providers_catalog.test.js
# tests 12
# pass 12
# fail 0
（node rc=0）

$ node --test …/oa_delete_confirm_20261218.test.js …/oneagent_vault_removal_regression_20261218.test.js
ok 1 - DOM: row delete asks first; cancel keeps the session; confirm deletes with feedback
ok 2 - 金库相关模块文件已从源码删除
ok 3 - src 源码不含金库 UI 文案或运行时 VAULT_LOCKED 分支
ok 4 - live 入口存在、唯一且 bundle 不含金库残留
# tests 4
# pass 4
# fail 0
（rc=0）
```

## 6. 缺口清单（逐条 UNKNOWN，不猜）

1. **五件套权威定义**：仓库没有 deploy manifest schema；本报告的五类是操作定义。
2. **Worker 线上 version_id / deployment id / 流量百分比**：无 Cloudflare 凭据。
3. **Assets 线上实际 manifest**：无法从仓库证明线上携带了哪 63 个文件中的哪些。
4. **D1 远端 schema / 迁移版本**：无版本表、无 down migration。
5. **KV 线上实际键值（`MCP_SERVERS`、`rl:*`）与版本**：无凭据、无读接口。
6. **`LOG_QUERY_KEY` 当前值与 secret 版本**：按设计不可见。
7. **Worker 版本回滚是否同时回滚静态资源**：脚本只做 Worker deployment 切换，未证明 assets 原子回滚。
8. **KV / D1 / Secret 的确切回滚命令**：仓库没有对应脚本或迁移。
9. **模型目录快照新鲜度**：`fetchedAt=2026-12-07`，是否满足当前业务要求未知。
10. **生产 canary 实跑结果**：本 lane 纯报告，未部署，故未在生产执行 §4。
11. **分支保护 / 合并审批路径**：不是 manifest 内容，但与“合并后才算完成”相关，未在本次核对。

## 7. 新问题

**无新增阻断问题。**

非阻断观察（均为既有/信息项，不是新缺陷）：

- `main` 与 `beta` 已永久分叉（`main-only=1 / beta-only=7`），后续整提必须 merge（或 cherry-pick），不能 FF；禁止 reset/强推 main。
- `wave3-app-*` 已积累 3 代 63 个文件；是否退役更早的 `CQfSJAWS` 代际取决于回滚保留策略，本 lane 未删除任何资产。
- `models.dev` 快照抓取于 2026-12-07；刷新 workflow 存在，但是否需要在本轮提升前刷新为业务判断。

## 8. 结论

- **FF 整提：NO-GO**（`main` 不是 `beta` 祖先；`beta` 领先 7、落后 1）。
- **Merge 整提：GO**（`merge-tree` rc=0，结果树 = beta 树，仅 4 份报告 +758 行，`reports/` 之外 0 变更）。
- **部署：产品内容无 delta。** beta 与 main 的产品树相同（main 树 = merge-base 树），当前线上入口也已是 `wave3-app-DqWKKpuX.js`（sha `4adcfbcc…8f56`）。合并后若部署，应视为“同一产品内容的重新发布”；仍必须先保存 Cloudflare `version_id`，再按 §4 canary 与 §3.2 回滚清单执行。
- **本 lane 未合并、未部署**；只推 `fix/oa-promote-deploy-manifest-20261219` 报告支。

## 9. 分支自核

报告首推后的现场复核（`76e89e6` 是含本报告正文的提交）：

```console
$ git ls-remote origin refs/heads/fix/oa-promote-deploy-manifest-20261219
76e89e6bfec86901942bf68cc9446b838cfc73c9	refs/heads/fix/oa-promote-deploy-manifest-20261219
$ git rev-parse HEAD
76e89e6bfec86901942bf68cc9446b838cfc73c9
```

本节回填提交（只改本行）的头由 lane done 事件附 `ls-remote` 输出自核；未推 main/beta，未删任何分支。
