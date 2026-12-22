# one-agent merge 批 AP 结算报告

- lane：`fix/merge-oa-batch-ap-20261220` `MERGE-OA-AP-DONE`
- 日期：2026-12-19（UTC）
- 隔离目录：`/work/oa-ap-20261219-173542-4602`（唯一后缀）；会话临时目录：`/tmp/oa-ap-20261219-173542-4602`（clone/merge/build/wrangler/push 日志）
- 本批范围：核 `6775`；合并对象 merge-AO（`6769`）、merge-AN（`6760`）。merge-AM（`6761`）与 `oa-cleanup8` 的结算头已分别经 AN/AO 合入 `beta` 历史，对应报告冒烟节已核。源支：`fix/merge-oa-batch-ao-20261220`、`fix/merge-oa-batch-an-20261220`。
- 性质：只合 `beta`，不部署、不推 `main`；`beta` 只成功推一次。
- 结算状态：已结算，已合入 `beta`（合后头 `63429df`）；本结算支待后续批次合入。

## 0. Gate0（正面条件逐项核验）

| 项 | 实测 | 判定 |
|---|---|---|
| 租约宿主 | `BRIDGE_CRED_LEASE` 已注入（值不回显） | PASS |
| 宿主 | `0b14f1f52179`（12 位 hex；仅记录，不单独作为沙箱证明） | 记录 |
| `/work/one-agent` 为 git 仓 | `git rev-parse --show-toplevel` → `/work/one-agent` | PASS |
| remote 指向 broker | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| insteadOf 注入 | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/`（另有 `git@github.com:`、cnb） | PASS |
| 磁盘 | `/work` 所在 overlay 可用 107G ≥ 20G | PASS |

隔离 clone 自 `/work/one-agent` 本地仓建立（未匿名直连 github.com），随后在隔离仓内从 broker remote `git fetch` 成功。未记录或回显任何凭据。未使用 `--no-filter`/`--unshallow`/`--find-object`。

## 1. 合前核头 / 冒烟节 / 祖先 / 冲突预判

远端 `ls-remote --heads`（rc=0）实取头：`beta=1e199fb2d1de`、`main=3a8c24422b27`、`AO=6bcd8ffe790e`、`AN=1ffb94dc2abf`；`merge-AM` 与 `oa-cleanup8` 已无 ref。

| 项 | 实测 | 判定 |
|---|---|---|
| 源支头 | AO `6bcd8ffe790eb55b2b86d1fb454a3b83ebee9291`；AN `1ffb94dc2abfbf4c0660b1aab042c9e1b28abe44` | 与 fetch 一致 |
| 源支结算报告冒烟节 | AO `reports/merge-oa-batch-ao-20261220/report.md` §3；AN `reports/merge-oa-batch-an-20261220/report.md` §3；历史中的 AM §3、cleanup8 §7 | **均存在，可合** |
| 祖先关系 | `merge-base --is-ancestor origin/beta AO` → rc=0；`origin/beta AN` → rc=1（`origin/main AN` → rc=0） | AO 含 beta；AN 非 beta 祖先，按可合路径检查 |
| 独有改动 | AO：1 提交，报告 +87；AN：1 提交，报告 +84；合后 `beta..HEAD` 仅 2 个报告文件（+171） | 纯报告 |
| 冲突预判 | `git merge-tree --write-tree HEAD AO` → rc=0；`HEAD AN` → rc=0 | 无冲突 |

## 2. 合并结果

```text
$ git checkout -B fix/merge-oa-batch-ap-20261220 origin/beta            # 1e199fb
$ git merge --no-ff origin/fix/merge-oa-batch-ao-20261220 \
    -m "merge: fix/merge-oa-batch-ao-20261220 (batch-AO settlement report, smoke present) into beta [MERGE-OA-AP]"
Merge made by the 'ort' strategy.
 reports/merge-oa-batch-ao-20261220/report.md | 87 ++++++++++++++++++++++++++++++
 1 file changed, 87 insertions(+)
$ git merge --no-ff origin/fix/merge-oa-batch-an-20261220 \
    -m "merge: fix/merge-oa-batch-an-20261220 (batch-AN settlement report, smoke present) into beta [MERGE-OA-AP]"
Merge made by the 'ort' strategy.
 reports/merge-oa-batch-an-20261220/report.md | 84 ++++++++++++++++++++++++++++++
 1 file changed, 84 insertions(+)
```

合并提交：AO `00643fc`、AN `63429df`（最终合后头 `63429dfb3cd2b6a3e03c31a4d3a8b72b01dd2e8f`）。祖先复核：AO/AN 均 `merge-base --is-ancestor` → rc=0。无冲突，未跳过任何源支。

## 3. 合后构建与冒烟（真启动 + HTTP 判定）

| 模块 | 确切命令 | 结果（原文脱敏） | rc |
|---|---|---|---:|
| 依赖 | `npm ci` | 完成；仅 install-scripts 未执行警告（esbuild/workerd/protobufjs） | 0 |
| 前端构建 | `npm run build:wave3`（vite 5） | `✓ built in 16.98s` | 0 |
| Worker 真启动 | `./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 18965` | wrangler 4.162.0；`[wrangler:info] Ready on http://127.0.0.1:18965` | 0 |
| HTTP `/` | `curl -sS -D - -o root.html http://127.0.0.1:18965/` | `HTTP/1.1 200 OK`；`Content-Type: text/html; charset=utf-8`；标题 `one-agent` | 0 |
| HTTP `/index.html` | `curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:18965/index.html` | `200` | 0 |
| HTTP `/health` | `curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:18965/health` | `404`（无该路由，记录） | 0 |
| 停止复核 | 进程组 TERM 后 `curl .../` | `http_after_stop=000`；端口 18965 已释放；无残留 wrangler/workerd 进程 | 7 |

判定：**PASS**。本批仅合入 `reports/*.md`，未改运行时代码；仓库 `test` 为占位脚本，故以 build + wrangler 真启动 HTTP 冒烟为验收。

## 4. 推送与回读（beta 只成功推一次）

| 步骤 | 结果 |
|---|---|
| 推前复核 | `beta=1e199fb2d1de`；`main=3a8c24422b27` |
| `git push origin HEAD:beta` | **rc=0，一次成功**：`1e199fb..63429df  HEAD -> beta` |
| 回读 `ls-remote` | `beta=63429dfb3cd2`；`main=3a8c24422b27`（未动） |

无 force push、未部署、未推 `main`。

## 5. 源支删除尝试清单

| 源支 | 命令 | 结果 |
|---|---|---|
| `fix/merge-oa-batch-ao-20261220` | `git push origin --delete fix/merge-oa-batch-ao-20261220` | **rc=0**：`- [deleted]`；回读无 ref |
| `fix/merge-oa-batch-an-20261220` | `git push origin --delete fix/merge-oa-batch-an-20261220` | **rc=0**：`- [deleted]`；回读无 ref |
| `fix/merge-oa-batch-am-20261220` | 未重复删除 | 合前已无 ref（此前由 AN 合入并删除） |
| `fix/oa-cleanup8-20261220` | 未重复删除 | 合前已无 ref（此前由 AO 合入并删除） |

## 6. 前端守则

无前端代码改动（仅合入/新增 `reports/*.md`），未加副标题/说明标签。

## 7. 新问题

无新增问题。冒烟日志中本地 D1 写入告警 `D1_ERROR: no such table: logs` 属本地未初始化 schema，HTTP 仍为 200/200/404，不影响判定，非本批引入。

## 8. 结算

`MERGE-OA-AP-DONE` | 源支 AO/AN 已合入并删除 | `beta=63429df`（只推一次） | build+wrangler HTTP 冒烟 PASS | 新问题：无 | lane 分支头以推送后 `ls-remote` 自核为准。
