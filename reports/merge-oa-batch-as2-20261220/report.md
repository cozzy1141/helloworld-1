# one-agent merge 批 AS2 结算报告

- lane：`fix/merge-oa-batch-as2-20261220` `MERGE-OA-AS2-DONE`
- 日期：2026-12-19（UTC）
- 隔离目录：`/work/oa-as2-20261220-877af7a3`（唯一后缀）；会话临时目录：`/tmp/.pi/agent/sessions/tmp/oa-as2-877af7a3`（clone/merge/build/wrangler/push 日志）
- 本批范围：核 `6786` oa-cleanup9、`6783` merge-AP 结算头/冒烟；合并对象 `fix/oa-cleanup9-20261220`。`6800` merge-AR 在飞且已推 beta（`b5bac6c`，标记 `[MERGE-OA-AR]`），本批先 fetch 核祖先，不重复其内容；AR 结算支 `d4c47ca` 尚未合入 beta，未触碰。
- 性质：只合 `beta`，不部署、不推 `main`；`beta` 只成功推一次。
- 结算状态：已结算，已合入 `beta`（合后头 `5ac9450`）；本结算支待后续批次合入。

## 0. Gate0（正面条件逐项核验）

| 项 | 实测 | 判定 |
|---|---|---|
| 租约宿主 | `BRIDGE_CRED_LEASE` 已注入（值不回显） | PASS |
| 宿主 | `c3186ac57fe1`（12 位 hex；仅记录，不单独作为沙箱证明） | 记录 |
| `/work/one-agent` 为 git 仓 | `git rev-parse --is-inside-work-tree` → `true` | PASS |
| remote 指向 broker | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| insteadOf 注入 | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/`（另有 `git@github.com:`、cnb） | PASS |
| 磁盘 | `/work` 所在 overlay 可用 `103G` ≥ 20G | PASS |

隔离 clone 直接取自 broker remote（未匿名直连 github.com），随后 `git fetch --all --prune` 成功。未记录或回显任何凭据。未使用 `--no-filter`/`--unshallow`/`--find-object`。

## 1. 合前核头 / 冒烟节 / 祖先 / 冲突预判

远端 `ls-remote --heads`（rc=0）实取：`beta=b5bac6c7d262`、`main=3a8c24422b27`、cleanup9=`75ab5f0c25f6`；AR 支 `d4c47ca2523a`（在飞，未合）。

| 项 | 实测 | 判定 |
|---|---|---|
| 源支头 | cleanup9 `75ab5f0c25f69ccca7c4d7b245f35723f1b2d43f` | 与 fetch 一致 |
| 源支结算报告冒烟节 | cleanup9 报告含“冒烟测试：真启动 / 真调用关键路径 (`ls-remote` rc)”节；merge-AP 报告 §3 已在 beta 历史，冒烟 PASS | **均存在，可合** |
| 祖先关系 | `merge-base --is-ancestor origin/beta cleanup9` → rc=1；merge-base = `3a8c244`（main 线），按可合路径检查 | 非 beta 祖先 |
| 独有改动 | cleanup9：4 提交，仅 `oa-cleanup9-20261220.md` +50 | 纯报告 |
| 冲突预判 | 仅新增一个报告文件，路径在 beta 不存在 | 无冲突 |

## 2. 合并结果

```text
$ git checkout -B fix/merge-oa-batch-as2-20261220 origin/beta            # b5bac6c
$ git merge --no-ff origin/fix/oa-cleanup9-20261220 \
    -m "merge: fix/oa-cleanup9-20261220 (cleanup 9 settlement report, smoke present) into beta [MERGE-OA-AS2]"
Merge made by the 'ort' strategy.
 oa-cleanup9-20261220.md | 50 +++++++++++++++++++++++++++++++++++++++++++++++++
 1 file changed, 50 insertions(+)
 create mode 100644 oa-cleanup9-20261220.md
```

合并提交 `5ac9450cd284c39467f423f69465a1ccc62b0b69`。祖先复核：`merge-base --is-ancestor origin/fix/oa-cleanup9-20261220 HEAD` → rc=0。无冲突，未跳过任何源支。

## 3. 合后构建与冒烟（真启动 + HTTP 判定）

| 模块 | 确切命令 | 结果（原文脱敏） | rc |
|---|---|---|---:|
| 依赖 | `npm ci` | 完成；仅 install-scripts 未执行警告（esbuild/workerd/protobufjs） | 0 |
| 前端构建 | `npm run build:wave3`（vite 5） | `✓ built in 1m 8s` | 0 |
| Worker 真启动 | `./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 18971` | wrangler 4.162.0；`[wrangler:info] Ready on http://127.0.0.1:18971`（12s） | 0 |
| HTTP `/` | `curl -sS -D - -o root.html http://127.0.0.1:18971/` | `HTTP/1.1 200 OK`；`Content-Type: text/html; charset=utf-8`；标题 `one-agent` | 0 |
| HTTP `/index.html` | `curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:18971/index.html` | `200` | 0 |
| HTTP `/health` | `curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:18971/health` | `404`（无该路由，记录） | 0 |
| 停止复核 | 进程组 TERM 后 `curl .../` | `http_after_stop=000`；端口 18971 已释放；本 lane 无残留 wrangler/workerd 进程 | 7 |

判定：**PASS**。本批仅合入 `reports/*.md` 与 `oa-cleanup9-20261220.md`，未改运行时代码；仓库 `test` 为占位脚本，故以 build + wrangler 真启动 HTTP 冒烟为验收。

## 4. 推送与回读（beta 只成功推一次）

| 步骤 | 结果 |
|---|---|
| 推前复核 | `beta=b5bac6c7d262`；`main=3a8c24422b27` |
| `git push origin HEAD:beta` | **rc=0，一次成功**：`b5bac6c..5ac9450  HEAD -> beta` |
| 回读 `ls-remote` | `beta=5ac9450cd284`；`main=3a8c24422b27`（未动） |

无 force push、未部署、未推 `main`。AR 在飞期间 beta 未被并发改动，未触发拒绝/重试路径。

## 5. 源支删除尝试清单

| 源支 | 命令 | 结果 |
|---|---|---|
| `fix/oa-cleanup9-20261220` | `git push origin --delete fix/oa-cleanup9-20261220` | **rc=0**：`- [deleted]`；回读无 ref |

## 6. 前端守则

无前端代码改动（仅合入/新增报告文件），未加副标题/说明标签。

## 7. 新问题

无新增问题。

## 8. 结算

`MERGE-OA-AS2-DONE` | 源支 cleanup9 已合入并删除 | `beta=5ac9450`（只推一次） | build+wrangler HTTP 冒烟 PASS | 新问题：无 | lane 分支头以推送后 `ls-remote` 自核为准。
