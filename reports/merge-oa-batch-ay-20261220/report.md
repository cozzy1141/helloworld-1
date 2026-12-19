# one-agent merge 批 AY 结算报告

- lane：`fix/merge-oa-batch-ay-20261220` `MERGE-OA-AY-DONE`
- 日期：2026-12-19（UTC，任务标记 20261220）
- 隔离目录：`/work/oa-ay-20261219T231300Z-85237-18122`（唯一后缀）；会话临时目录：`/tmp/lane-oa-ay-20261219T231300Z-85237-18122`（clone/merge/build/wrangler/push/delete 日志）
- 本批范围：核 `6865` merge-oa-AX 与 `6877` oa-cleanup11 报告支（≤5）。
- 性质：只合 `beta`，不部署、不推 `main`；`beta` 只成功推一次。
- 结算状态：已结算，已合入 `beta`（合后头 `39ea0fc08da407366af1f6a40f8f57e3fefc2d08`）；本结算支待后续批次合入。

## 0. Gate0（正面条件逐项核验）

| 项 | 实测 | 判定 |
|---|---|---|
| 宿主 | `1e488991306d`（12 位 hex；仅记录，不单独作为沙箱证明） | 记录 |
| `/work/one-agent` 为 git 仓 | `git rev-parse --is-inside-work-tree` → `true` | PASS |
| remote 指向 broker | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| insteadOf 注入 | global：`url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/`（另有 `git@github.com:`、cnb），并存在反向 `url.https://github.com/.insteadof https://code.stickland.top/...` | PASS |
| 磁盘 | `df -h /work` → overlay 可用 `99G` ≥ 20G | PASS |

隔离 clone 在 `/tmp` 下执行 `git clone https://github.com/stickland1101/one-agent.git <隔离目录>`：GitHub URL 经正向 insteadOf rewrite 到 broker + 凭据 helper，未匿名直连 github.com 私仓。首次用 broker URL 在 `/work/one-agent` 内 clone 时被反向 rewrite 改回 github.com 导致鉴权失败；改在 `/tmp` 用 GitHub URL 后成功（即「手动补 GitHub→broker rewrite 后隔离 clone 验证」）。未记录或回显任何凭据。未使用 `--no-filter`/`--unshallow`/`--find-object`。

## 1. 合前核头 / 祖先 / 冒烟节 / 冲突预判

远端 `ls-remote --heads` 实取头：`beta=8c16869b6ae9f26f860bfe4cc52a8faf0d10632b`、`main=3a8c24422b27be5cdafda9020de4a05da7d85845`。`/work/one-agent` 的 `origin/beta` 跟踪引用是旧值 `d2b553d`，不作为依据；以隔离 clone 的 `ls-remote` 为准。

| 源支 | 支头 | 相对 beta 祖先 | 独有提交/改动 | 报告冒烟节 | 冲突预判 | 判定 |
|---|---|---|---|---|---|---|
| `fix/oa-cleanup11-20261220`（6877） | `0725a269b59c2506a8a0125108f52850e38f12ca` | 合前非祖先 | 2 提交，仅 `reports/oa-cleanup11-20261220.md` +112 | 有「冒烟」节（真跑 `ls-remote`、祖先判定、删除接口） | `merge-tree` rc=0 | **可合 → 合** |
| merge-oa-AX（6865）→ `fix/merge-oa-batch-av-20261220` | `d23437de90825c5f70f4e4588762d66e05e95572` | **beta 已含**：`beta=8c16869` 即 AX 对该支的合并提交 | 0（对 beta 无独有） | AV 报告 §3 build+wrangler 冒烟 PASS | 无需合并 | **已祖先 no-op，入清理清单，不算成果** |

排除说明：`main`/`beta` 为保护支，未触碰；未推 `main`；未部署。其余 11 支未证祖先、含独有提交，不在本批，保留。

## 2. 合并结果

```text
$ git checkout -B fix/merge-oa-batch-ay-20261220 origin/beta          # 8c16869
$ git merge --no-ff origin/fix/oa-cleanup11-20261220 \
    -m "merge: fix/oa-cleanup11-20261220 (cleanup 11 settlement report, smoke present) into beta [MERGE-OA-AY]"
Merge made by the 'ort' strategy.
 reports/oa-cleanup11-20261220.md | 112 ++++++++++++++++++++++++++++++++++++++
 1 file changed, 112 insertions(+)
```

| 步骤 | 合并提交 | 父提交 |
|---|---|---|
| 合 oa-cleanup11 | `39ea0fc08da407366af1f6a40f8f57e3fefc2d08` | `8c16869` + `0725a26` |

祖先复核：合后 `git merge-base --is-ancestor origin/fix/oa-cleanup11-20261220 HEAD` → rc=0。无冲突；AX 支为 no-op 未重复合并；`beta..HEAD` 仅新增 1 个报告文件。

## 3. 冒烟（模块 + 确切命令 + 结果原文脱敏含 rc）

| 模块 | 确切命令 | 结果（原文脱敏） | rc |
|---|---|---|---:|
| 依赖安装 | `TMPDIR=<tmp> npm ci` | `added 271 packages, and audited 272 packages in 2m`；install-scripts 未执行警告（esbuild/workerd/protobufjs） | 0 |
| 前端构建 | `TMPDIR=<tmp> npm run build:wave3`（即 `vite build --config vite.config.ts`） | `✓ built in 1m 55s`；入口 `wave3-app-DqWKKpuX.js` 已输出 | 0 |
| Worker 真启动 | `TMPDIR=<tmp> ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 21948` | `⛅️ wrangler 4.162.0`；`[wrangler:info] Ready on http://127.0.0.1:21948` | 0 |
| HTTP `/` | `curl -sS -o /dev/null -w 'http_code=%{http_code}' http://127.0.0.1:21948/` | `http_code=200`；`[wrangler:info] GET / 200 OK` | 0 |
| HTTP `/index.html` | `curl ... /index.html` | `http_code=200`；`GET /index.html 200 OK` | 0 |
| HTTP `/health` | `curl ... /health` | `http_code=404`（无该路由，记录） | 0 |
| 停止复核 | `kill -TERM <wrangler_pid>` 后 `curl --max-time 3 ...` | 服务器已停止；`curl: (7) Failed to connect`；`curl_after_kill_rc=7` | 7 |

判定：**PASS**（HTTP 功能）。关闭时 wrangler 日志出现 `fatal error: all goroutines are asleep - deadlock!`（workerd/esbuild 退出期伪影），关闭清洁度记 **UNKNOWN**，不影响上述请求结果。本地 D1 未初始化时请求日志出现 `D1_ERROR: no such table: logs`，属本地 dev 环境伪影，非本批改动引入。

本批仅新增 `reports/*.md`（纯报告，无运行时代码改动）；仍按规约真跑安装 + 构建 + wrangler 真启动并真调用关键路径，一次覆盖整批。

## 4. 推送与回读（beta 只成功推一次）

| 步骤 | 结果 |
|---|---|
| 推前复核 `ls-remote` | `beta=8c16869b6ae9f26f860bfe4cc52a8faf0d10632b`；`main=3a8c24422b27be5cdafda9020de4a05da7d85845` |
| `git push origin HEAD:beta` | **rc=0，一次成功**：`8c16869..39ea0fc  HEAD -> beta` |
| 回读 `ls-remote` | `beta=39ea0fc08da407366af1f6a40f8f57e3fefc2d08`；`main=3a8c24422b27be5cdafda9020de4a05da7d85845`（未动） |

无 force push、未部署、未推 `main`。

## 5. 源支删除尝试与 403 清单

| 源支 | 命令 | 结果 |
|---|---|---|
| `fix/oa-cleanup11-20261220` | `git push --force-with-lease=refs/heads/fix/oa-cleanup11-20261220:0725a26... origin --delete fix/oa-cleanup11-20261220` | **rc=0**：`- [deleted]         fix/oa-cleanup11-20261220` |
| `fix/merge-oa-batch-av-20261220`（AX 已祖先 no-op 支） | 同上（lease `d23437d...`） | **rc=1**：`error: unable to delete ...: remote ref does not exist`（已被先前 lane 删除；非 403，无需重试） |

删除后回读：两支均不存在。**本轮 403 清单：无。** 已知历史 403 三支（`investigate/one-agent-beta-ready-20261215`、`investigate/one-agent-beta-ready-22a7974-20261215`、`report/oa-beta-ready-20261214`）沿用 `OA-CLEANUP11` 报告，未重试。`main`/`beta` 为保护支，未尝试删除。

## 6. 前端守则

无前端代码改动（仅合入/新增 `reports/*.md`），未新增副标题/说明标签。

## 7. 新问题

无。

## 8. 结算

`MERGE-OA-AY-DONE` | 已合 `fix/oa-cleanup11-20261220`（6877）并单次推 `beta=39ea0fc` | merge-oa-AX（6865）已祖先 no-op，入清理清单不计成果 | 源支 cleanup11 删除 rc=0；AX 支已不存在 | npm ci + build + wrangler HTTP 冒烟 PASS（关闭清洁度 UNKNOWN） | 新问题：无 | lane 分支头以推送后 `ls-remote` 自核为准。
