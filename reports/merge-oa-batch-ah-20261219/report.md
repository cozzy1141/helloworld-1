# one-agent merge 批 AH 结算报告

- lane：`fix/merge-oa-batch-ah-20261219` `MERGE-OA-AH-DONE`
- 日期：2026-12-19
- 隔离目录：`/work/oa-merge-ah-2148`（唯一后缀）；会话临时目录：`/tmp/oa-merge-ah-2148`（clone/build/wrangler/push 日志）
- 本批范围：`6681` batch-ag 报告（`fix/merge-oa-batch-ag-20261219`）；`6682` oa-cleanup5b 报告（`fix/oa-cleanup5b-20261219`）
- 性质：只合 `beta`，不部署、不推 `main`；`beta` 只成功推一次。
- 结算状态：已结算，已合入 `beta`（合后头 `f667ec9`）。

## 0. Gate0（正面条件逐项核验）

| 项 | 实测 | 判定 |
|---|---|---|
| 宿主 | `e4224af68a42`（12 位 hex；仅记录，不单独作为沙箱证明） | 记录 |
| `/work/one-agent` 为 git 仓 | `git rev-parse --is-inside-work-tree` → `true` | PASS |
| remote 指向 broker | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| insteadOf 注入 | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/`（另有 `git@github.com:`、cnb） | PASS |
| 磁盘 | `/work` 所在 overlay 可用 107G ≥ 20G | PASS |

隔离 clone 由 broker remote 直接克隆（`--filter=blob:none`），未匿名直连 github.com；凭据未入日志/报告。

## 1. 合前逐支核头 / 祖先 / 独有 / 冲突预判

远端 `ls-remote` 实取头与本地 fetch 头一致：

| 源支 | 远端头 | 相对 beta 祖先关系 | 独有提交 | 改动 |
|---|---|---|---|---|
| `6681` batch-ag 报告 `fix/merge-oa-batch-ag-20261219` | `ea9740af1baf` | `beta` 是其祖先（可 FF） | 1 | 仅 `reports/merge-oa-batch-ag-20261219/report.md`（+143） |
| `6682` oa-cleanup5b 报告 `fix/oa-cleanup5b-20261219` | `f4a203bea75d` | `beta` 非祖先；merge-base `3a8c24422b27` | 2 | 仅 `reports/oa-cleanup5b-20261219/report.md`（+169） |

两支均为纯报告支，路径不重叠；实际合并无冲突（见 §2），未跳过任何一支。

## 2. 合并结果

```text
$ git checkout -B fix/merge-oa-batch-ah-20261219 origin/beta   # a72026a
$ git merge --no-ff origin/fix/merge-oa-batch-ag-20261219 -m "merge: ... [MERGE-OA-AH]"
Merge made by the 'ort' strategy.   （无冲突）
$ git merge --no-ff origin/fix/oa-cleanup5b-20261219 -m "merge: ... [MERGE-OA-AH]"
Merge made by the 'ort' strategy.   （无冲突）
```

合后头：`f667ec9b0f4990e247d2c312f32d7f38d37cdfca`（`e747e7c` batch-ag → `f667ec9` cleanup5b）。

## 3. 合后构建与冒烟（真启动 + HTTP 判定）

| 模块 | 确切命令 | 结果（原文脱敏） | rc |
|---|---|---|---|
| 依赖 | `npm ci` | 完成；仅 install-scripts 未执行警告（esbuild/workerd/protobufjs） | 0 |
| 前端构建 | `npm run build:wave3`（vite 5） | `✓ built in 31.21s` | 0 |
| Worker 真启动 | `./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 18947` | wrangler 4.162.0，`[wrangler:info] Ready on http://127.0.0.1:18947` | 0 |
| HTTP `/` | `curl -sI http://127.0.0.1:18947/` | `HTTP/1.1 200 OK`；`Content-Type: text/html`；含 `Content-Security-Policy`；标题 `one-agent` | 0 |
| HTTP `/index.html` | `curl -s -o /dev/null -w '%{http_code}' .../index.html` | `200` | 0 |
| HTTP `/health` | `curl .../health` | `404`（无该路由，记录） | 0 |
| 停止复核 | 终止 wrangler/workerd 后 `curl .../` | `http=000`，连接失败；端口 18947 已释放；无残留 wrangler/workerd 进程 | 7 |

判定：**PASS**。本批仅报告/文档变更，未改运行时代码；仓库 `test` 为占位脚本，故以 build + wrangler 真启动 HTTP 冒烟为验收。

非阻断观察：wrangler 本地日志出现 `d1 write failed ... no such table: logs`，因本地 D1 未应用 `schema.sql`，非本批引入；HTTP 响应仍 200。

## 4. 推送与回读（beta 只成功推一次）

| 步骤 | 结果 |
|---|---|
| 推前复核 | `beta=a72026a0dff9`；`main=3a8c24422b27` |
| `git push origin HEAD:beta` | **rc=0，一次成功**：`a72026a..f667ec9  HEAD -> beta` |
| 回读 `ls-remote` | `beta=f667ec9b0f49`；`main=3a8c24422b27`（未动） |

无 force push、未部署、未推 `main`。

## 5. 源支删除尝试清单

| 源支 | 命令 | 结果 |
|---|---|---|
| `fix/merge-oa-batch-ag-20261219` | `git push origin --delete ...` | **rc=0**：`- [deleted]` |
| `fix/oa-cleanup5b-20261219` | `git push origin --delete ...` | **rc=0**：`- [deleted]` |

复核：删除后 `ls-remote --heads origin` 已无这两个 ref（heads 18 → 16）。本 lane 凭证删除成功，与 `oa-cleanup5b` 报告记录的 403 不同，属凭证/权限差异，非新问题。

## 6. 前端守则

无前端代码改动（仅新增 `reports/*.md`），未加副标题/说明标签。

## 7. 新问题

无。

## 8. 结算

- `beta`：`a72026a` → `f667ec9`（一次推送，回读一致）。
- 源支 `6681`/`6682`：已删除（回读确认）。
- 本 lane 报告支 `fix/merge-oa-batch-ah-20261219`：提交本报告后推送，并以 `git ls-remote` 自核头。
- marker：`MERGE-OA-AH-DONE`。
