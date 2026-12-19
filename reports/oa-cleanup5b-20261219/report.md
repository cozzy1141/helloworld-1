# one-agent 远端分支清理 5b（2026-12-19）

- 分支：`fix/oa-cleanup5b-20261219`
- Marker：`OA-CLEANUP5B-DONE`
- 仓库：`one-agent`；隔离 clone：`/work/oa-cleanup5b-2133`；会话临时目录：`/tmp/oa-cleanup5b-2133`
- 基线：`main=3a8c24422b27`、`beta=7502488cec05`（均为远端实取头）
- 性质：只读分类 + 删除已合远端支 + 本支报告；不改 `src/`、不改 UI。
- 结算状态：已结算待合（只推本 fix 分支，不推 `main`/`beta`）。

## 0. Gate0（本机正向核验）

| 检查 | 实测 | 判定 |
|---|---|---|
| 租约 | `BRIDGE_CRED_LEASE=lease-cred-one-agent-20261216` 已注入 | PASS |
| 目标仓 | `/work/one-agent` → `git status` 正常，`main...origin/main` | PASS |
| remote | `origin https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| insteadOf | `https://github.com/`、`git@github.com:` → `https://code.stickland.top/v1/cred/v1/git/git/github/` | PASS |
| 磁盘 | `df -h /work` → overlay 108G，可用 107G（≥20G） | PASS |
| 隔离 clone | `git clone --filter=blob:none --no-checkout <broker remote> /work/oa-cleanup5b-2133`，完整提交图 863 commits | PASS |

hostname=`830486f7760f` 仅记录，12 位 hex 不作为沙箱证据；以上正向条件（租约、git 仓、broker remote/insteadOf、磁盘）为 Gate0 依据。未匿名直连 `github.com`，未记录或回显任何凭据。clone 使用 `--filter=blob:none`，未使用 `--no-filter`/`--unshallow`/`--find-object`。

## 1. 方法与分类口径

在隔离 clone 上取全部 heads 与 `refs/pull/*`（blob 过滤，仅元数据），用 `git merge-base --is-ancestor` 判定每个远端支相对 `main`、`beta` 的祖先关系，并用 `git rev-list --count` 统计独有提交：

- 保护支：`main`、`beta`，永不删除。
- 已合祖先：支头是 `main` 或 `beta` 的祖先。
- 在飞：最近仍在活动（本快照中为 2026-12-18/19 的支）。
- 供 PR 者：与现存 `refs/pull/*/head` 对应的支。当前快照无任何支头精确等于 PR head；`gh` 未登录、无 GitHub API 凭据，无法进一步判定 open/closed，因此对“已合祖先”支按是否已被合并批次消费来判断。
- 独有：相对 `main` 与 `beta` 均非祖先，保留并列清单。

## 2. 分类结果（ls-remote 快照）

`git ls-remote --heads origin`（删除尝试前，rc=0；无凭据）：

```text
7502488cec05ab47d5d8998b73441839ff2399ca	refs/heads/beta
a72026a0dff9d6a69b61ab5669af2e6d231746b8	refs/heads/fix/merge-oa-batch-af-20261219
885c3725015092be50b4311266fecea55c87e947	refs/heads/fix/one-agent-assets-stale-cleanup-20261219
798d61653b1e7425e3d00383aab818b3fdae36a1	refs/heads/fix/one-agent-bundle-backfill-20261215
2bc22a5c4556e879b4cd10869033c293d7186cff	refs/heads/fix/one-agent-bundle-stale-audit-20261218
26d103981c6205909c98196b231271a2656e9979	refs/heads/fix/one-agent-eval-nowrite-20261215
08b57acc83ead8d253e7a88e99f206cad9318ce4	refs/heads/fix/one-agent-integration-20261215
06e08ae80188ecf5fa4b7aaae93940ed9c9979d1	refs/heads/fix/one-agent-integration2-20261215
f08231ff7fc70b3e1da3c4cea426e9665d1b657f	refs/heads/fix/one-agent-integration3-20261215
cda0c4e8f510d4dd3352b48690fcf1003d1aad34	refs/heads/fix/one-agent-narrow-20261215
892878b700e3cc96864a000ae3e2880d20ea9664	refs/heads/fix/one-agent-pi-ai-browser-20261215
c56592c3f5201390f62651828de537b2608e5559	refs/heads/fix/one-agent-stale-bundle-cleanup-20261215
f5684726bbeb124e4d54acf8c91f720ab8b7d68e	refs/heads/fix/one-agent-wave3-entry-20261215
2c4f93869f1de0a08b63202a2c8cdea9b6444026	refs/heads/investigate/one-agent-beta-ready-20261215
2e71e54bf07db9c0c929e24f3c4f6c200316cd75	refs/heads/investigate/one-agent-beta-ready-22a7974-20261215
3a8c24422b27be5cdafda9020de4a05da7d85845	refs/heads/main
fa511754e76ddbf9996704cda98ad6036c37c96f	refs/heads/report/oa-beta-ready-20261214
```

逐支（`ahead_main`/`ahead_beta` 为相对该支的独有提交数）：

| 支 | 支头 | 关系 | ahead_main | ahead_beta | 末提交日 |
|---|---|---|---:|---:|---|
| `fix/merge-oa-batch-af-20261219` | `a72026a0dff9` | 独有（在飞） | 80 | 1 | 2026-12-19 |
| `fix/one-agent-assets-stale-cleanup-20261219` | `885c37250150` | 独有（在飞） | 2 | 2 | 2026-12-18 |
| `fix/one-agent-bundle-backfill-20261215` | `798d61653b1e` | 独有 | 2 | 2 | 2026-12-15 |
| `fix/one-agent-bundle-stale-audit-20261218` | `2bc22a5c4556` | 独有 | 2 | 2 | 2026-12-18 |
| `fix/one-agent-eval-nowrite-20261215` | `26d103981c62` | 独有 | 8 | 8 | 2026-12-15 |
| `fix/one-agent-integration-20261215` | `08b57acc83ea` | 独有 | 4 | 4 | 2026-12-15 |
| `fix/one-agent-integration2-20261215` | `06e08ae80188` | 独有 | 7 | 7 | 2026-12-15 |
| `fix/one-agent-integration3-20261215` | `f08231ff7fc7` | 独有 | 9 | 9 | 2026-12-15 |
| `fix/one-agent-narrow-20261215` | `cda0c4e8f510` | 独有 | 1 | 1 | 2026-12-15 |
| `fix/one-agent-pi-ai-browser-20261215` | `892878b700e3` | 独有 | 1 | 1 | 2026-12-15 |
| `fix/one-agent-stale-bundle-cleanup-20261215` | `c56592c3f520` | 独有 | 5 | 5 | 2026-12-15 |
| `fix/one-agent-wave3-entry-20261215` | `f5684726bbeb` | 独有 | 1 | 1 | 2026-12-15 |
| `investigate/one-agent-beta-ready-20261215` | `2c4f93869f1d` | 已合祖先（beta） | 1 | 0 | 2026-12-15 |
| `investigate/one-agent-beta-ready-22a7974-20261215` | `2e71e54bf07d` | 已合祖先（beta） | 1 | 0 | 2026-12-15 |
| `report/oa-beta-ready-20261214` | `fa511754e76d` | 已合祖先（beta） | 1 | 0 | 2026-12-14 |

## 3. 删除尝试与复核

候选（已合祖先、非保护、非在飞；且已被 merge 批 AF 合入 beta）3 个：

```text
investigate/one-agent-beta-ready-20261215            2c4f93869f1d
investigate/one-agent-beta-ready-22a7974-20261215    2e71e54bf07d
report/oa-beta-ready-20261214                        fa511754e76d
```

实际命令与结果（逐个执行，原文脱敏）：

```text
$ git push origin --delete investigate/one-agent-beta-ready-20261215
error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403
send-pack: unexpected disconnect while reading sideband packet
fatal: the remote end hung up unexpectedly
Everything up-to-date
rc=1
（另两支输出相同，rc=1）
```

复核（删除尝试后立即 `git ls-remote --heads origin`，rc=0）仍返回这 3 个支头，与删除前完全一致：

```text
2c4f93869f1de0a08b63202a2c8cdea9b6444026	refs/heads/investigate/one-agent-beta-ready-20261215
2e71e54bf07db9c0c929e24f3c4f6c200316cd75	refs/heads/investigate/one-agent-beta-ready-22a7974-20261215
fa511754e76ddbf9996704cda98ad6036c37c96f	refs/heads/report/oa-beta-ready-20261214
```

**结论：删除 0 个。** broker 凭证对该 push 返回 403，未删除任何远端支；分类结果不受影响。

## 4. 独有保留清单（12 个）

`fix/merge-oa-batch-af-20261219`、`fix/one-agent-assets-stale-cleanup-20261219`、`fix/one-agent-bundle-backfill-20261215`、`fix/one-agent-bundle-stale-audit-20261218`、`fix/one-agent-eval-nowrite-20261215`、`fix/one-agent-integration-20261215`、`fix/one-agent-integration2-20261215`、`fix/one-agent-integration3-20261215`、`fix/one-agent-narrow-20261215`、`fix/one-agent-pi-ai-browser-20261215`、`fix/one-agent-stale-bundle-cleanup-20261215`、`fix/one-agent-wave3-entry-20261215`。

其中 `fix/merge-oa-batch-af-20261219`、`fix/one-agent-assets-stale-cleanup-20261219` 为在飞支；其余为历史独有支。均不在本支删除范围。

## 5. 新问题

**N1：broker 凭证拒绝删除远端分支（HTTP 403）**

- 现象：对 3 个已合 beta 的非保护支执行 `git push origin --delete`，全部返回 `HTTP 403`，远端支未变。
- 证据：§3 的命令原文与删除前后 `ls-remote` 对比（17 行不变）；`ls-remote` 读操作 rc=0，说明不是网络或认证整体失效。
- 影响：5b 的删除步骤无法完成；这 3 个已合支继续占用远端 refs。分类、保留清单、报告与 build 冒烟不受影响。
- 建议 executor：若需要实际删除，请给本 lane 的凭证增加这些支的 delete 权限，或由具备 delete 权限的 executor/人工执行 §3 的 3 条命令；本支不重复重试（403 非瞬时 5xx）。

## 6. 构建与冒烟

在隔离 clone `/work/oa-cleanup5b-2133`（本 fix 分支）上真跑：安装依赖、真实 vite 构建、真实启动 wrangler/workerd 并 curl 关键路径。

| 模块 | 确切命令 | 结果（原文脱敏） | rc |
|---|---|---|---|
| 依赖安装 | `npm ci --no-audit --no-fund` | `added 271 packages in 20s` | 0 |
| 构建 | `npm run build:wave3` | `✓ built in 16.75s`；入口 `wave3-app-DqWKKpuX.js 6,719.67 kB` | 0 |
| Worker 真启动 | `./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 18937` | `Ready on http://127.0.0.1:18937`（4s 内可访问） | 0 |
| HTTP `/` | `curl -s -o root.html -w 'http=%{http_code} size=%{size_download}' http://127.0.0.1:18937/` | `http=200 size=3249`；含 `<title>one-agent</title>` | 0 |
| HTTP 入口资产 | `curl -s -o /dev/null -w 'http=%{http_code} size=%{size_download}' http://127.0.0.1:18937/assets/wave3-app-DqWKKpuX.js` | `http=200 size=6726971` | 0 |
| 停止复核 | 终止 wrangler/workerd 进程组后再 curl | `http=000`（连接失败），端口 18937 已释放，无残留进程 | 7 |

```text
$ npm ci --no-audit --no-fund
added 271 packages in 20s
npm_ci_rc=0
（npm warn install-scripts：esbuild/workerd/protobufjs postinstall 未放行；本环境二进制仍可用，构建与启动均成功）

$ npm run build:wave3
public/assets/wave3-app-DqWKKpuX.js   6,719.67 kB │ gzip: 2,815.97 kB
✓ built in 16.75s
build_rc=0

$ ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 18937
[wrangler:info] Ready on http://127.0.0.1:18937

$ curl -s -o root.html -w 'http=%{http_code} size=%{size_download}' --max-time 30 http://127.0.0.1:18937/
http=200 size=3249

$ curl -s -o /dev/null -w 'http=%{http_code} size=%{size_download}' --max-time 60 http://127.0.0.1:18937/assets/wave3-app-DqWKKpuX.js
http=200 size=6726971

$ # kill wrangler/workerd 进程组后
$ curl -s -o /dev/null -w 'http=%{http_code}' --max-time 5 http://127.0.0.1:18937/
http=000
curl_rc=7
```

观察（本地 dev 环境，不影响判定）：请求期间 wrangler 日志出现一条 `{"pi_log":1,"level":"error","kind":"system","msg":"d1 write failed","err":{"name":"D1Error","message":"D1_ERROR: no such table: logs: SQLITE_ERROR"}}`；本地 D1 未应用 schema 所致，HTTP 响应仍为 200。

**冒烟判定：PASS**（build rc=0；真启动 + `/` 与入口资产均 200；停止后端口释放）。

## 7. 前端守则

本支只新增 `reports/` 报告，不改前端，不适用“不加副标题/说明标签、布局自明”的 UI 约束。
