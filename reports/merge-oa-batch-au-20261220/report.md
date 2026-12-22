# one-agent merge 批 AU 结算报告

- lane：`fix/merge-oa-batch-au-20261220` `MERGE-OA-AU-DONE`
- 日期：2026-12-19（UTC）
- 隔离目录：`/work/oa-merge-20261219-211634`（唯一后缀 `20261219-211634`）；会话临时目录：`/tmp/lane-oa-merge-20261219-211634`（clone/merge/build/wrangler/push/delete 日志）
- 本批范围：核 `6819` merge-oa-AT2 报告支及近端已结算 OA 报告支（≤5）：`fix/merge-oa-batch-ar-20261220`（`d4c47ca`，`MERGE-OA-AR-DONE`）、`fix/merge-oa-batch-as2-20261220`（`ab049df`，`MERGE-OA-AS2-DONE`）、`fix/oa-cleanup7-20261219`（`1a6ca6a`，`OA-CLEANUP7-DONE`）。AT2 见 §1（空/在飞，未合）。
- 性质：只合 `beta`，不部署、不推 `main`；`beta` 只成功推一次。
- 结算状态：已结算，已合入 `beta`（合后头 `1c25b90`）；本结算支待后续批次合入。

## 0. Gate0（正面条件逐项核验）

| 项 | 实测 | 判定 |
|---|---|---|
| 宿主 | `ef216e68a7f1`（12 位 hex；仅记录，不单独作为沙箱证明） | 记录 |
| `/work/one-agent` 为 git 仓 | `git rev-parse --is-inside-work-tree` → `true` | PASS |
| remote 指向 broker | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| insteadOf 注入 | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/`（另有 `git@github.com:`、cnb） | PASS |
| 磁盘 | `df -h /work` → overlay 可用 `105G` ≥ 20G | PASS |

隔离 clone 直接用 `/work/one-agent` 的 broker remote URL 克隆到唯一目录，未匿名直连 github.com。未记录或回显任何凭据。未使用 `--no-filter`/`--unshallow`/`--find-object`。

## 1. 合前核头 / 祖先 / 冒烟节 / 冲突预判

远端 `ls-remote --heads` 实取头：`beta=5ac9450cd284`、`main=3a8c24422b27`。

| 源支 | 支头 | 相对 beta 祖先 | 独有提交/改动 | 报告冒烟节 | 冲突预判 | 判定 |
|---|---|---|---|---|---|---|
| `fix/merge-oa-batch-ar-20261220` | `d4c47ca2523a182fde2b55dc67768f1a3c1c3b5d` | beta 为祖先（`merge-base=b5bac6c`） | 1 提交，仅 `reports/merge-oa-batch-ar-20261220/report.md` +88 | §3 build+wrangler HTTP 冒烟 PASS | `merge-tree` rc=0 | **可合** |
| `fix/merge-oa-batch-as2-20261220` | `ab049df1a3a9251272341f38e17563a9be3e47d4` | beta 为祖先（`merge-base=5ac9450`） | 1 提交，仅 `reports/merge-oa-batch-as2-20261220/report.md` +89 | §3 build+wrangler HTTP 冒烟 PASS | `merge-tree` rc=0 | **可合** |
| `fix/oa-cleanup7-20261219` | `1a6ca6a09f651fd9024d76301d36d4e21231fd75` | `main` 为 merge-base，非 beta 祖先（按可合路径） | 1 提交，仅 `reports/oa-cleanup7-20261219.md` +167 | §7 构建+Worker 真启动+HTTP 冒烟 PASS | `merge-tree` rc=0 | **可合** |
| `fix/merge-oa-batch-at2-20261220`（6819） | 初始 `3a8c24422b27`（=main）；后续远端已无该 ref | 初始为 beta 祖先（`ahead=0`） | 0 独有提交，无 AT2 结算报告 | 无报告可核 | — | **空/在飞，未合** |

排除说明：
- `fix/one-agent-assets-stale-cleanup-20261219`、`fix/one-agent-bundle-stale-audit-20261218` 的资产清理内容已在 beta 经 `OA-ASSETS-REBASE-DONE` 落地（`ed69d54` 等），对当前 beta `merge-tree` rc=1，属被替代旧支，未合。
- 更早 2026-12-15 独有支不在本批近端已结算 OA 报告支窗口（≤5）；`main`/`beta` 为保护支，未触碰。

## 2. 合并结果

```text
$ git checkout -B fix/merge-oa-batch-au-20261220 origin/beta            # 5ac9450
$ git merge --no-ff origin/fix/merge-oa-batch-ar-20261220 \
    -m "merge: fix/merge-oa-batch-ar-20261220 (batch-AR settlement report, smoke present) into beta [MERGE-OA-AU]"
Merge made by the 'ort' strategy.
 reports/merge-oa-batch-ar-20261220/report.md | 88 ++++++++++++++++++++++++++++
$ git merge --no-ff origin/fix/merge-oa-batch-as2-20261220 \
    -m "merge: fix/merge-oa-batch-as2-20261220 (batch-AS2 settlement report, smoke present) into beta [MERGE-OA-AU]"
Merge made by the 'ort' strategy.
 reports/merge-oa-batch-as2-20261220/report.md | 89 +++++++++++++++++++++++++++++
$ git merge --no-ff origin/fix/oa-cleanup7-20261219 \
    -m "merge: fix/oa-cleanup7-20261219 (cleanup 7 settlement report, smoke present) into beta [MERGE-OA-AU]"
Merge made by the 'ort' strategy.
 reports/oa-cleanup7-20261219.md | 167 ++++++++++++++++++++++++++++++++++++++++
```

| 步骤 | 合并提交 | 父提交 |
|---|---|---|
| 合 AR | `a83d32bd65cfdc71b13df0ebb65205199586cba4` | `5ac9450` + `d4c47ca` |
| 合 AS2 | `eec33eb30a1e8f4c979fa6fe216a6c90326ef89f` | `a83d32b` + `ab049df` |
| 合 cleanup7 | `1c25b90cf5f41235dd9e59198fa1b27e517602c7` | `eec33eb` + `1a6ca6a` |

祖先复核：三个源支对 `HEAD` 均 `git merge-base --is-ancestor <src> HEAD` → rc=0。无冲突，未跳过任何源支；`beta..HEAD` 仅新增 3 个报告文件。AT2 无提交/报告可合，未触碰。

## 3. 冒烟（模块 + 确切命令 + 结果原文脱敏含 rc）

| 模块 | 确切命令 | 结果（原文脱敏） | rc |
|---|---|---|---:|
| 依赖安装 | `TMPDIR=/tmp/lane-oa-merge-20261219-211634/tmp npm ci` | 完成；`added 271 packages, and audited 272 packages in 4m`；仅 install-scripts 未执行警告（esbuild/workerd/protobufjs） | 0 |
| 前端构建 | `TMPDIR=/tmp/lane-oa-merge-20261219-211634/tmp npm run build:wave3` | `✓ built in 2m 21s`；入口 `wave3-app-DqWKKpuX.js` | 0 |
| Worker 真启动 | `TMPDIR=/tmp/lane-oa-merge-20261219-211634/tmp ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 18973` | `⛅️ wrangler 4.162.0`；`[wrangler:info] Ready on http://127.0.0.1:18973` | 0 |
| HTTP `/` | `curl -sS -D root.headers -o root.html -w 'http_code=%{http_code}\n' http://127.0.0.1:18973/` | `http_code=200`；`HTTP/1.1 200 OK`；`Content-Type: text/html; charset=utf-8`；`<title>one-agent</title>`；wrangler 日志 `GET / 200 OK` | 0 |
| HTTP `/index.html` | `curl -sS -o /dev/null -w 'index_http=%{http_code}\n' http://127.0.0.1:18973/index.html` | `index_http=200` | 0 |
| 入口静态资产真取 | `curl -sS -o /dev/null -w 'entry_http=%{http_code} size=%{size_download}\n' http://127.0.0.1:18973/assets/pi-logger-c5fd8d090d.js` | `entry_http=200 size=7778` | 0 |
| HTTP `/health` | `curl -sS -o /dev/null -w 'health_http=%{http_code}\n' http://127.0.0.1:18973/health` | `health_http=404`（无该路由，记录） | 0 |
| 停止复核 | `kill -TERM -- -<wrangler_pgid>` 后 `curl --max-time 3 http://127.0.0.1:18973/` | `after_stop_http=000`；`after_stop_curl_rc=7`；`no_wrangler_workerd`；`port_18973_released` | 7 |

判定：**PASS**。本批仅合入 `reports/*.md`（纯报告，无运行时代码改动）；仍按规约真跑 `npm ci` + `build:wave3` + wrangler 本地真启动并真调用 `/`、`/index.html`、入口资产与 `/health`。

## 4. 推送与回读（beta 只成功推一次）

| 步骤 | 结果 |
|---|---|
| 推前复核 `ls-remote` | `beta=5ac9450cd284`；`main=3a8c24422b27`（与 fetch 一致） |
| `git push origin HEAD:beta` | **rc=0，一次成功**：`5ac9450..1c25b90  HEAD -> beta` |
| 回读 `ls-remote` | `beta=1c25b90cf5f41235dd9e59198fa1b27e517602c7`；`main=3a8c24422b27`（未动） |

无 force push、未部署、未推 `main`。

## 5. 源支删除尝试与 403 清单

| 源支 | 命令 | 结果 |
|---|---|---|
| `fix/merge-oa-batch-ar-20261220` | `git push origin --delete fix/merge-oa-batch-ar-20261220` | **rc=0**：`- [deleted]` |
| `fix/merge-oa-batch-as2-20261220` | `git push origin --delete fix/merge-oa-batch-as2-20261220` | **rc=0**：`- [deleted]` |
| `fix/oa-cleanup7-20261219` | `git push origin --delete fix/oa-cleanup7-20261219` | **rc=0**：`- [deleted]` |

回读 `git ls-remote origin 'refs/heads/*'` rc=0：三个已合源支均已不存在；**403 清单：无**。AT2 空/在飞支未合并、未尝试删除（复取远端时该 ref 已不在清单中）。

## 6. 前端守则

无前端代码改动（仅合入/新增 `reports/*.md`），未新增副标题/说明标签。

## 7. 新问题

1. **AT2 6819 报告支异常（未阻塞本批）**：初始 `ls-remote`（21:16 UTC）见 `fix/merge-oa-batch-at2-20261220=3a8c24422b27`（与 `main` 同头、`ahead beta=0`、无 AT2 结算报告）；21:19 UTC 复取远端 heads 时该 ref 已不存在（期间一次 broker 522，随即重试 rc=0）。影响：6819 merge-oa-AT2 无已结算内容可核/可合；本批未触碰，需 AT2 lane/主会话确认其在飞状态或重推报告。
2. **Broker 瞬态 522（记录，非阻塞）**：21:19 UTC 一次 `git ls-remote` 返回 HTTP 522，立即重试 rc=0；后续 clone/fetch/push/delete 均正常。

## 8. 结算

`MERGE-OA-AU-DONE` | 已合 AR/AS2/cleanup7 三个已结算报告支并单次推 `beta=1c25b90` | AT2(6819) 空/在飞未合 | 删源支 3 个 rc=0（403 清单无） | npm ci + build + wrangler HTTP 冒烟 PASS | 新问题：见 §7 | lane 分支头以推送后 `ls-remote` 自核为准。
