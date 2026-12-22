# one-agent 远端分支清理 6（2026-12-19）

- 分支：`fix/oa-cleanup6-20261219`
- Marker：`OA-CLEANUP6-DONE`
- 仓库：`one-agent`；隔离 clone：`/work/oa-cleanup6-2201`（唯一后缀 `2201`）；会话临时目录：`/tmp/oa-cleanup6-2201.q6kmhR`
- 接续：lane 6682 的 cleanup5b（`fix/oa-cleanup5b-20261219`，报告已在 `origin/beta` 历史中）
- 基线：`main=3a8c24422b27`、`beta=f667ec9b0f49`（均为远端实取头）
- 性质：只读分类 + 删除已合远端支 + 本支报告；不改 `src/`、不改 UI。
- 结算状态：已结算待合（只推本 fix 分支，不推 `main`/`beta`）。

## 0. Gate0（本机正向核验）

| 检查 | 实测 | 判定 |
|---|---|---|
| 租约 | `BRIDGE_CRED_LEASE=lease-cred-one-agent-20261216` 已注入 | PASS |
| 目标仓 | `/work/one-agent` → `git rev-parse --show-toplevel` = `/work/one-agent` | PASS |
| remote | `origin https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| insteadOf | `https://github.com/`、`git@github.com:` → `https://code.stickland.top/v1/cred/v1/git/git/github/`（cnb 同形） | PASS |
| 磁盘 | `df -h /work` → overlay 108G，可用 104G（≥20G） | PASS |
| 隔离 | 唯一后缀 `2201`；会话专属 `/tmp/oa-cleanup6-2201.q6kmhR`；未复用其他 lane checkout | PASS |

hostname=`d3fe4c708024` 仅记录，12 位 hex 不单独作为沙箱证明；以上正向条件（租约、git 仓、broker remote/insteadOf、磁盘）为 Gate0 依据。未匿名直连 `github.com`，未记录或回显任何凭据。clone 为完整 clone，未使用 `--no-filter`/`--unshallow`/`--find-object`。

## 1. 方法与分类口径

在隔离 clone 上取全部 heads 与 `refs/pull/*/head` 元数据，用 `git merge-base --is-ancestor` 判定每个远端支相对 `main`、`beta` 的祖先关系，并用 `git rev-list --count` 统计独有提交：

- 保护支：`main`、`beta`，永不删除。
- 已合祖先：支头是 `main` 或 `beta` 的祖先。
- 在飞：最近仍在活动（2026-12-18/19）或当前合并批次的支。
- 供 PR 者：支头与现存 `refs/pull/*/head` 相同。`git ls-remote origin 'refs/pull/*/head'` rc=0，共 18 个 PR head；与 17 个 heads 的支头交集为 0。
- 独有：相对 `main` 与 `beta` 均非祖先，保留并列清单。

## 2. ls-remote 快照（删除尝试前，rc=0，17 heads）

```text
f667ec9b0f4990e247d2c312f32d7f38d37cdfca	refs/heads/beta
d8e7ea8130db8cdfccba1a7778d44c2ee203459c	refs/heads/fix/merge-oa-batch-ah-20261219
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

## 3. 分类与祖先复核（17 heads，每支 main/beta 各一次）

`rc=0` 表示已证祖先；`rc=1` 表示未证。

| branch | tip(12) | anc main rc | anc beta rc | ahead main | ahead beta | 末提交日 |
|---|---|---|---:|---:|---:|---:|---|
| `main` | `3a8c24422b27` | 0 | 0 | 0 | 0 | 2026-12-19 |
| `beta` | `f667ec9b0f49` | 1 | 0 | 85 | 0 | 2026-12-19 |
| `fix/merge-oa-batch-ah-20261219` | `d8e7ea8130db` | 1 | 1 | 86 | 1 | 2026-12-19 |
| `fix/one-agent-assets-stale-cleanup-20261219` | `885c37250150` | 1 | 1 | 2 | 2 | 2026-12-18 |
| `fix/one-agent-bundle-backfill-20261215` | `798d61653b1e` | 1 | 1 | 2 | 2 | 2026-12-15 |
| `fix/one-agent-bundle-stale-audit-20261218` | `2bc22a5c4556` | 1 | 1 | 2 | 2 | 2026-12-18 |
| `fix/one-agent-eval-nowrite-20261215` | `26d103981c62` | 1 | 1 | 8 | 8 | 2026-12-15 |
| `fix/one-agent-integration-20261215` | `08b57acc83ea` | 1 | 1 | 4 | 4 | 2026-12-15 |
| `fix/one-agent-integration2-20261215` | `06e08ae80188` | 1 | 1 | 7 | 7 | 2026-12-15 |
| `fix/one-agent-integration3-20261215` | `f08231ff7fc7` | 1 | 1 | 9 | 9 | 2026-12-15 |
| `fix/one-agent-narrow-20261215` | `cda0c4e8f510` | 1 | 1 | 1 | 1 | 2026-12-15 |
| `fix/one-agent-pi-ai-browser-20261215` | `892878b700e3` | 1 | 1 | 1 | 1 | 2026-12-15 |
| `fix/one-agent-stale-bundle-cleanup-20261215` | `c56592c3f520` | 1 | 1 | 5 | 5 | 2026-12-15 |
| `fix/one-agent-wave3-entry-20261215` | `f5684726bbeb` | 1 | 1 | 1 | 1 | 2026-12-15 |
| `investigate/one-agent-beta-ready-20261215` | `2c4f93869f1d` | 1 | 0 | 1 | 0 | 2026-12-15 |
| `investigate/one-agent-beta-ready-22a7974-20261215` | `2e71e54bf07d` | 1 | 0 | 1 | 0 | 2026-12-15 |
| `report/oa-beta-ready-20261214` | `fa511754e76d` | 1 | 0 | 1 | 0 | 2026-12-14 |

保护分支：`main`、`beta`、`fix/merge-oa-batch-ah-20261219`（在飞 merge-AH）。

## 4. 删除尝试与 ls-remote 复核

候选（已合祖先、非保护、非在飞、非供 PR）3 个，与 cleanup5b 的候选相同：

```text
investigate/one-agent-beta-ready-20261215            2c4f93869f1d
investigate/one-agent-beta-ready-22a7974-20261215    2e71e54bf07d
report/oa-beta-ready-20261214                        fa511754e76d
```

逐个执行（原文脱敏）：

```text
$ git push origin --delete investigate/one-agent-beta-ready-20261215
error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403
send-pack: unexpected disconnect while reading sideband packet
fatal: the remote end hung up unexpectedly
Everything up-to-date
push_delete_rc=1

$ git push origin --delete investigate/one-agent-beta-ready-22a7974-20261215
（同上 HTTP 403，push_delete_rc=1）

$ git push origin --delete report/oa-beta-ready-20261214
（同上 HTTP 403，push_delete_rc=1）
```

403 非瞬时错误，按规则不做 3 次退避重试（仅对 broker 瞬时 522/5xx 重试）。删除尝试后立即复核：

```text
$ git ls-remote --heads origin
lsremote_rc=0
（17 heads，与删除前完全一致；3 个候选支头未变）
2c4f93869f1de0a08b63202a2c8cdea9b6444026	refs/heads/investigate/one-agent-beta-ready-20261215
2e71e54bf07db9c0c929e24f3c4f6c200316cd75	refs/heads/investigate/one-agent-beta-ready-22a7974-20261215
fa511754e76ddbf9996704cda98ad6036c37c96f	refs/heads/report/oa-beta-ready-20261214
```

**结论：删除 0 个。** broker 凭证对分支删除返回 403，未删除任何远端支（与 cleanup5b 相同）。

## 5. 独有保留清单（12 个）

`fix/merge-oa-batch-ah-20261219`（在飞）、`fix/one-agent-assets-stale-cleanup-20261219`（在飞）、`fix/one-agent-bundle-backfill-20261215`、`fix/one-agent-bundle-stale-audit-20261218`、`fix/one-agent-eval-nowrite-20261215`、`fix/one-agent-integration-20261215`、`fix/one-agent-integration2-20261215`、`fix/one-agent-integration3-20261215`、`fix/one-agent-narrow-20261215`、`fix/one-agent-pi-ai-browser-20261215`、`fix/one-agent-stale-bundle-cleanup-20261215`、`fix/one-agent-wave3-entry-20261215`。

均为相对 `main` 与 `beta` 非祖先的独有支，不在本支删除范围。

## 6. 新问题

无新增问题。已知问题复现：cleanup5b N1（broker 凭证拒绝对已合远端支执行删除，HTTP 403）。本轮证据见 §4；未重复重试。若需实际删除，需要给本 lane 凭证增加 delete 权限，或由具备权限的 executor/人工执行 §4 的 3 条命令。

## 7. 构建与冒烟

在隔离 clone `/work/oa-cleanup6-2201`（本 fix 分支，基线 `origin/main`）上真跑：

| 模块 | 确切命令 | 结果原文（脱敏） | rc |
|---|---|---|---|
| 依赖安装 | `npm ci --no-audit --no-fund` | `added 271 packages in 29s` | 0 |
| 构建 | `npm run build:wave3` | `✓ built in 30.82s`；入口 `wave3-app-DqWKKpuX.js 6,719.67 kB │ gzip: 2,815.97 kB` | 0 |
| Worker 真启动 | `./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 18938` | `[wrangler:info] Ready on http://127.0.0.1:18938`（4s 内可访问） | 0 |
| HTTP `/` | `curl -s -o root.html -w 'http=%{http_code} size=%{size_download}' http://127.0.0.1:18938/` | `http=200 size=3249`；含 `<title>one-agent</title>` | 0 |
| HTTP 入口资产 | `curl -s -o /dev/null -w 'http=%{http_code} size=%{size_download}' http://127.0.0.1:18938/assets/wave3-app-DqWKKpuX.js` | `http=200 size=6726971` | 0 |
| 停止复核 | 终止 wrangler 进程组后复核；`workerd` 子进程仍在监听，显式终止该 PID 后再复核 | `port 18938 released`；`after_kill http=000`；`curl_rc=7`；无残留 `workerd`/`wrangler` | 7 |

```text
$ npm ci --no-audit --no-fund
added 271 packages in 29s
npm_ci_rc=0
（npm warn install-scripts：esbuild/workerd/protobufjs postinstall 未放行；本环境二进制仍可用，构建与启动均成功）

$ npm run build:wave3
public/assets/wave3-app-DqWKKpuX.js   6,719.67 kB │ gzip: 2,815.97 kB
✓ built in 30.82s
build_rc=0

$ ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 18938
[wrangler:info] Ready on http://127.0.0.1:18938

$ curl -s -o root.html -w 'http=%{http_code} size=%{size_download}' --max-time 30 http://127.0.0.1:18938/
http=200 size=3249

$ curl -s -o /dev/null -w 'http=%{http_code} size=%{size_download}' --max-time 60 http://127.0.0.1:18938/assets/wave3-app-DqWKKpuX.js
http=200 size=6726971

$ # 终止 wrangler 进程组后 workerd 仍在监听；显式终止 workerd PID
$ # 复核
port 18938 released
after_kill http=000
curl_rc=7
```

观察（本地 dev 环境，不影响判定）：请求期间 wrangler 日志出现一条 `D1_ERROR: no such table: logs: SQLITE_ERROR`；本地 D1 未应用 schema 所致，HTTP 响应仍为 200。

**冒烟判定：PASS**（build rc=0；真启动 + `/` 与入口资产均 200；停止后端口释放、无残留进程）。

## 8. 前端守则

本支只新增 `reports/` 报告，不改前端，不适用“不加副标题/说明标签、布局自明”的 UI 约束。

## 9. 结算

`OA-CLEANUP6-DONE` | `fix/oa-cleanup6-20261219`（头以推送后 ls-remote 自核为准） | 删除 0（3 个已合祖先候选均被 broker 403 拒绝） | 保护 `main`/`beta`/在飞 merge-AH | 独有保留 12 | 冒烟: npm ci rc=0 / build rc=0 / wrangler 真启动 + `/` 与入口资产 200 / 停止复核 curl rc=7 端口已释放 | 新问题: 无（cleanup5b N1 403 复现）
