# one-agent merge 批 AQ 结算报告

- lane：`fix/merge-oa-batch-aq-20261220` `MERGE-OA-AQ-DONE`
- 日期：2026-12-19（UTC）
- 隔离目录：`/work/oa-aq-20261219T174905Z-1210`（唯一后缀）；会话临时目录：`/tmp/oa-aq-20261219T174905Z-1210`（clone/merge/build/wrangler/push 日志）
- 本批范围：核 `6783`；合并对象 merge-AP（`fix/merge-oa-batch-ap-20261220`，头 `73efc83`）。`6786` oa-cleanup9 在飞：远端存在 `fix/oa-cleanup9-20261220`（`3a8c244`，合前与 `main` 同头），本批**未触碰、未重复处理**。
- 性质：只合 `beta`，不部署、不推 `main`；`beta` 只成功推一次。
- 结算状态：已结算，已合入 `beta`（合后头 `f219020`）；本结算支待后续批次合入。

## 0. Gate0（正面条件逐项核验）

| 项 | 实测 | 判定 |
|---|---|---|
| 租约宿主 | `BRIDGE_CRED_LEASE` 已注入（值不回显） | PASS |
| 宿主 | `60dcc9055a6f`（12 位 hex；仅记录，不单独作为沙箱证明） | 记录 |
| `/work/one-agent` 为 git 仓 | `git rev-parse --is-inside-work-tree` → `true` | PASS |
| remote 指向 broker | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| insteadOf 注入 | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/`（另有 `git@github.com:`、cnb） | PASS |
| 磁盘 | `/work` 所在 overlay 可用 105G ≥ 20G | PASS |

隔离 clone 自 `/work/one-agent` 本地仓建立（未匿名直连 github.com），随后在隔离仓内将 `origin` 指向 broker URL 并 `git fetch` 成功。未记录或回显任何凭据。未使用 `--no-filter`/`--unshallow`/`--find-object`。

## 1. 合前核头 / 冒烟节 / 祖先 / 冲突预判

远端 `ls-remote --heads`（rc=0）实取头：`beta=63429dfb3cd2`、`main=3a8c24422b27`、`AP=73efc839118d`、`cleanup9=3a8c24422b27`（在飞，未动）。

| 项 | 实测 | 判定 |
|---|---|---|
| 源支头 | AP `73efc839118d713285130cf3ea21db5f1f57eeae` | 与本地 fetch 一致 |
| 源支结算报告冒烟节 | `reports/merge-oa-batch-ap-20261220/report.md` §3（build + wrangler HTTP 冒烟 PASS） | **存在，可合** |
| 祖先关系 | `git merge-base --is-ancestor origin/beta origin/fix/merge-oa-batch-ap-20261220` → rc=0 | beta 为 AP 祖先 |
| 独有改动 | `git diff --stat beta..AP` → 1 文件 `reports/merge-oa-batch-ap-20261220/report.md`（+96） | 纯报告 |
| 冲突预判 | `git merge-tree --write-tree HEAD AP` → rc=0 | 无冲突 |

## 2. 合并结果

```text
$ git checkout -B fix/merge-oa-batch-aq-20261220 origin/beta            # 63429df
$ git merge --no-ff origin/fix/merge-oa-batch-ap-20261220 \
    -m "merge: fix/merge-oa-batch-ap-20261220 (batch-AP settlement report, smoke present) into beta [MERGE-OA-AQ]"
Merge made by the 'ort' strategy.
 reports/merge-oa-batch-ap-20261220/report.md | 96 ++++++++++++++++++++++++++++
 1 file changed, 96 insertions(+)
 create mode 100644 reports/merge-oa-batch-ap-20261220/report.md
```

合并提交：`f2190200fc6551e8e35b0cfe3fe59d7163d58644`。合后复核：AP 为 HEAD 祖先（经上述合并），无冲突，未跳过任何源支。

## 3. 合后构建与冒烟（真启动 + HTTP 判定）

| 模块 | 确切命令 | 结果（原文脱敏） | rc |
|---|---|---|---:|
| 依赖 | `npm ci` | 完成；仅 install-scripts 未执行警告（esbuild/workerd/protobufjs） | 0 |
| 前端构建 | `npm run build:wave3`（vite 5） | `✓ built in 49.08s` | 0 |
| Worker 真启动 | `./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 18967` | wrangler 4.162.0；`[wrangler:info] Ready on http://127.0.0.1:18967` | 0 |
| HTTP `/` | `curl -sS -D - -o root.html http://127.0.0.1:18967/` | `HTTP/1.1 200 OK`；`Content-Type: text/html; charset=utf-8`；标题 `one-agent` | 0 |
| HTTP `/index.html` | `curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:18967/index.html` | `200` | 0 |
| HTTP `/health` | `curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:18967/health` | `404`（无该路由，记录） | 0 |
| 停止复核 | 进程组 TERM 后 `curl .../` | `http_after_stop=000`；端口 18967 已释放；无残留 wrangler/workerd 进程 | 7 |

判定：**PASS**。本批仅合入 `reports/*.md`，未改运行时代码；仓库 `test` 为占位脚本，故以 build + wrangler 真启动 HTTP 冒烟为验收。

## 4. 推送与回读（beta 只成功推一次）

| 步骤 | 结果 |
|---|---|
| 推前复核 | `beta=63429dfb3cd2`；`main=3a8c24422b27`；AP 未移动 |
| `git push origin HEAD:beta` | **rc=0，一次成功**：`63429df..f219020  HEAD -> beta` |
| 回读 `ls-remote` | `beta=f2190200fc65`；`main=3a8c24422b27`（未动） |

无 force push、未部署、未推 `main`。

## 5. 源支删除尝试清单

| 源支 | 命令 | 结果 |
|---|---|---|
| `fix/merge-oa-batch-ap-20261220` | `git push origin --delete fix/merge-oa-batch-ap-20261220`（首次） | **超时（120s），未生效**：ref 仍在，日志为空（broker 瞬时无响应） |
| `fix/merge-oa-batch-ap-20261220` | 同上（重试 1） | **rc=0**：`- [deleted]`；回读无 ref |
| `fix/oa-cleanup9-20261220` | 未删除 | `6786` 在飞分支，按指示不重复处理 |

## 6. 前端守则

无前端代码改动（仅合入/新增 `reports/*.md`），未加副标题/说明标签。

## 7. 新问题

无新增问题。删除源支首次推送超时、重试成功，属 broker 瞬时无响应，已在 §5 记录。

## 8. 结算

`MERGE-OA-AQ-DONE` | 源支 AP 已合入并删除 | `beta=f219020`（只推一次） | build+wrangler HTTP 冒烟 PASS | 新问题：无 | lane 分支头以推送后 `ls-remote` 自核为准。
