# one-agent merge 批 AV 结算报告

- lane：`fix/merge-oa-batch-av-20261220` `MERGE-OA-AV-DONE`
- 日期：2026-12-19（UTC）
- 隔离目录：`/work/oa-av-20261220-iso1`（唯一后缀 `iso1`）；会话临时目录：`/tmp/lane-oa-av-20261220-iso1`（clone/merge/build/wrangler/push/delete 日志）
- 本批范围：核 `6846` oa-cleanup10d 报告支及 `6844` merge-oa-AU 报告支（≤5）：`fix/oa-cleanup10d-20261220`（`8af7ecf`，`OA-CLEANUP10D-DONE`）、`fix/merge-oa-batch-au-20261220`（`fd3411f`，`MERGE-OA-AU-DONE`，已结算其报告支一并合）。
- 性质：只合 `beta`，不部署、不推 `main`；`beta` 只成功推一次。
- 结算状态：已结算，已合入 `beta`（合后头 `d2b553dce7eba5df9f200bc37ea265c883d50904`）；本结算支待后续批次合入。

## 0. Gate0（正面条件逐项核验）

| 项 | 实测 | 判定 |
|---|---|---|
| 宿主 | `ef216e68a7f1`（12 位 hex；仅记录，不单独作为沙箱证明） | 记录 |
| `/work/one-agent` 为 git 仓 | `git rev-parse --is-inside-work-tree` → `true` | PASS |
| remote 指向 broker | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| insteadOf 注入 | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/`（另有 `git@github.com:`、cnb） | PASS |
| 磁盘 | `df -h /work` → overlay 可用 `101G` ≥ 20G | PASS |

隔离 clone 直接用 `/work/one-agent` 的 broker remote URL 克隆到唯一目录，未匿名直连 github.com。未记录或回显任何凭据。未使用 `--no-filter`/`--unshallow`/`--find-object`。

## 1. 合前核头 / 祖先 / 冒烟节 / 冲突预判

远端 `ls-remote --heads` 实取头：`beta=d2b553dce7eba5df9f200bc37ea265c883d50904`、`main=3a8c24422b27be5cdafda9020de4a05da7d85845`。

| 源支 | 支头 | 相对 beta 祖先 | 独有提交/改动 | 报告冒烟节 | 冲突预判 | 判定 |
|---|---|---|---|---|---|---|
| `fix/oa-cleanup10d-20261220`（6846） | `8af7ecfc349a5f3b762fbab443c8b668d05df302` | `main` 为 merge-base，非 beta 祖先 | 1 提交，仅 `reports/oa-cleanup10d-20261220.md` +120 | §3 build+wrangler HTTP 冒烟 PASS | `merge-tree` rc=0 | **可合** |
| `fix/merge-oa-batch-au-20261220`（6844，merge-oa-AU） | `fd3411fb4ddf5536be1fef3f54f9f3c23db5494e` | beta 为祖先（`merge-base=1c25b90`） | 其内已含 AR/AS2/cleanup7 三合 + AU DONE 报告 | §3 build+wrangler HTTP 冒烟 PASS | `merge-tree` rc=0（快进式） | **已结算，合** |

排除说明：
- `main`/`beta`/`backup`/`live`/在飞/PR 均为保护支，未触碰；未推 `main`；未部署。
- `fix/one-agent-assets-stale-cleanup-20261219`、`fix/one-agent-bundle-stale-audit-202618` 等更早支不在本批窗口（≤5），未合。

## 2. 合并结果

```text
$ git checkout -B fix/merge-oa-batch-av-20261220 origin/beta            # d2b553d
$ git merge --no-ff origin/fix/oa-cleanup10d-20261220 \
    -m "merge: fix/oa-cleanup10d-20261220 (cleanup 10d settlement report, smoke present) into beta [MERGE-OA-AV]"
Merge made by the 'ort' strategy.
 reports/oa-cleanup10d-20261220.md | 120 +++++
$ git merge --no-ff origin/fix/merge-oa-batch-au-20261220 \
    -m "merge: fix/merge-oa-batch-au-20261220 (merge batch AU - AR/AS2/cleanup7 settlement reports merged into beta [MERGE-OA-AU-DONE]"
Merge made by the 'ort' strategy.
 reports/merge-oa-batch-au-20261220/report.md | 109 +++++
```

| 步骤 | 合并提交 | 父提交 |
|---|---|---|
| 合 oa-cleanup10d | `c269419f61b25d3941d1d4437baf21c75d913281` | `1c25b90` + `8af7ecf` |
| 合 merge-oa-batch-au | `d2b553dce7eba5df9f200bc37ea265c883d50904` | `c269419` + `fd3411f` |

祖先复核：两个源支均非 beta 祖先（按可合路径）。合后 `git merge-base --is-ancestor <src> HEAD` → rc=0。无冲突，未跳过任何源支；`beta..HEAD` 仅新增 2 个报告文件。

## 3. 冒烟（模块 + 确切命令 + 结果原文脱敏含 rc）

| 模块 | 确切命令 | 结果（原文脱敏） | rc |
|---|---|---|---:|
| 依赖安装 | `TMPDIR=/tmp/lane-oa-av-20261220-iso1/tmp npm ci` | 完成；`added 271 packages`；install-scripts 未执行警告（esbuild/workerd/protobufjs） | 0 |
| 前端构建 | `TMPDIR=/tmp/lane-oa-av-20261220-iso1/tmp npx vite build --config vite.config.ts` | `✓ built in 28.52s`；`wave3-app-DqWKKpuX.js` 入口已输出 | 0 |
| Worker 真启动 | `TMPDIR=/tmp/lane-oa-av-20261220-iso1/tmp ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 18974` | `⛅️ wrangler 4.162.0`；`[wrangler:info] Ready on http://localhost:18974` | 0 |
| HTTP `/` | `curl -sS -o /dev/null -w 'http_code=%{http_code}\n' http://127.0.0.1:18974/` | `http_code=200`；`[wrangler:info] GET / 200 OK` | 0 |
| HTTP `/index.html` | `curl -sS -o /dev/null -w 'index_http=%{http_code}\n' http://127.0.0.1:18974/index.html` | `index_http=200`；`[wrangler:info] GET /index.html 200 OK` | 0 |
| HTTP `/health` | `curl -sS -o /dev/null -w 'health_http=%{http_code}\n' http://127.0.0.1:18974/health` | `health_http=404`（无该路由，记录） | 0 |
| 停止复核 | `kill -TERM <wrangler_pid>` 后 `curl --max-time 3 http://127.0.0.1:18974/` | 服务器已停止；`curl_rc=7` | 7 |

判定：**PASS**。本批仅合入 `reports/*.md`（纯报告，无运行时代码改动）；仍按规约真跑 `npm ci` + `build:wave3` + wrangler 本地真启动并真调用 `/`、`/index.html`、`/health`。

## 4. 推送与回读（beta 只成功推一次）

| 步骤 | 结果 |
|---|---|
| 推前复核 `ls-remote` | `beta=d2b553dce7eba5df9f200bc37ea265c883d50904`；`main=3a8c24422b27be5cdafda9020de4a05da7d85845`（与 fetch 一致） |
| `git push origin HEAD:beta` | **rc=0，一次成功**：`1c25b90..d2b553d  HEAD -> beta` |
| 回读 `ls-remote` | `beta=d2b553dce7eba5df9f200bc37ea265c883d50904`；`main=3a8c24422b27be5cdafda9020de4a05da7d85845`（未动） |

无 force push、未部署、未推 `main`。

## 5. 源支删除尝试与 403 清单

| 源支 | 命令 | 结果 |
|---|---|---|
| `fix/oa-cleanup10d-20261220` | `git push origin --delete fix/oa-cleanup10d-20261220` | **rc≠0**：HTTP 403；删除被拒绝 |
| `fix/merge-oa-batch-au-20261220` | `git push origin --delete fix/merge-oa-batch-au-20261220` | **rc≠0**：HTTP 403；删除被拒绝 |

回读 `git ls-remote origin 'refs/heads/*'` rc=0：两个源支均仍存在（未删除）；**403 清单：`fix/oa-cleanup10d-20261220`、`fix/merge-oa-batch-au-20261220`**。`main`/`beta` 为保护支，未尝试删除。

## 6. 前端守则

无前端代码改动（仅合入/新增 `reports/*.md`），未新增副标题/说明标签。

## 7. 新问题

无。

## 8. 结算

`MERGE-OA-AV-DONE` | 已合 `fix/oa-cleanup10d-20261220`（6846）与 `fix/merge-oa-batch-au-20261220`（6844，AU 已结算其报告支一并合）并单次推 `beta=d2b553d` | 源支删除均返回 403（已列清单） | npm ci + build + wrangler HTTP 冒烟 PASS | 新问题：无 | lane 分支头以推送后 `ls-remote` 自核为准。
