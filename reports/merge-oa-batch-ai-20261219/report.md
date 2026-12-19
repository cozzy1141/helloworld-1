# one-agent merge 批 AI 结算报告

- lane：`fix/merge-oa-batch-ai-20261219` `MERGE-OA-AI-DONE`
- 日期：2026-12-19
- 隔离目录：`/work/oa-merge-ai-2218`（唯一后缀）；会话临时目录：`/tmp/oa-merge-ai-2218`（clone/build/wrangler/push 日志）
- 本批范围：`6687` batch-ah 报告（`fix/merge-oa-batch-ah-20261219`）；`6672` oa-verify6 报告（远端无对应分支 → UNKNOWN）；`6694` oa-cleanup6 在飞，不收集。
- 性质：只合 `beta`，不部署、不推 `main`；`beta` 只成功推一次。
- 结算状态：已结算，已合入 `beta`（合后头 `6f703f2`）。

## 0. Gate0（正面条件逐项核验）

| 项 | 实测 | 判定 |
|---|---|---|
| 宿主 | `830486f7760f`（12 位 hex；仅记录，不单独作为沙箱证明） | 记录 |
| `/work/one-agent` 为 git 仓 | `git rev-parse --show-toplevel` → `/work/one-agent` | PASS |
| remote 指向 broker | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| insteadOf 注入 | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/`（另有 `git@github.com:`、cnb） | PASS |
| 磁盘 | `/work` 所在 overlay 可用 105G ≥ 20G | PASS |

隔离 clone 直接使用 broker remote，未匿名直连 github.com；凭据未入日志/报告。

## 1. 合前逐支核头 / 祖先 / 独有 / 冲突预判

远端 `ls-remote` 实取头：

| 源支 | 远端头 | 相对 beta 祖先关系 | 独有提交 | 改动 | 判定 |
|---|---|---|---|---|---|
| `6687` batch-ah 报告 `fix/merge-oa-batch-ah-20261219` | `d8e7ea8130db` | `beta`（`f667ec9`）是其祖先，可 FF | 1 | 仅 `reports/merge-oa-batch-ah-20261219/report.md`（+93） | 收取 |
| `6672` oa-verify6 报告 | 无 ref（`ls-remote 'refs/heads/*verify6*'` 为空；beta 与全部 ref 中无 verify6 报告路径） | 无法判定 | 0 | 无 | **UNKNOWN，跳过** |
| `6694` oa-cleanup6 `fix/oa-cleanup6-20261219` | `3bc73c93c3db` | 在飞 | — | — | 不收集 |

`6687` 为纯报告支，与 `beta` 无路径重叠，无冲突；`6672` 无分支可合，不构成冲突。

## 2. 合并结果

```text
$ git checkout -B fix/merge-oa-batch-ai-20261219 origin/beta   # f667ec9
$ git merge --no-ff origin/fix/merge-oa-batch-ah-20261219 -m "merge: fix/merge-oa-batch-ah-20261219 (batch-ah report) into beta [MERGE-OA-AI]"
Merge made by the 'ort' strategy.
```

合后头：`6f703f2fdaf2dfd1930a6815c922fca081dc50f3`（父 `f667ec9` + `d8e7ea8`）。未跳过已存在的分支，无冲突。

## 3. 合后构建与冒烟（真启动 + HTTP 判定）

| 模块 | 确切命令 | 结果（原文脱敏） | rc |
|---|---|---|---|
| 依赖 | `npm ci` | 完成；仅 install-scripts 未执行警告（esbuild/workerd/protobufjs） | 0 |
| 前端构建 | `npm run build:wave3`（vite 5） | `✓ built in 22.78s` | 0 |
| Worker 真启动 | `./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 18948` | wrangler 4.162.0；`[wrangler:info] Ready on http://127.0.0.1:18948` | 0 |
| HTTP `/` | `curl -sS -D - -o root.html http://127.0.0.1:18948/` | `HTTP/1.1 200 OK`；`Content-Type: text/html; charset=utf-8`；含 `Content-Security-Policy`；标题 `one-agent` | 0 |
| HTTP `/index.html` | `curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:18948/index.html` | `200` | 0 |
| HTTP `/health` | `curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:18948/health` | `404`（无该路由，记录） | 0 |
| 停止复核 | 终止 wrangler/workerd 后 `curl .../` | `http=000`，连接失败；端口 18948 已释放；无残留 wrangler/workerd 进程 | 7 |

判定：**PASS**。本批仅报告/文档变更，未改运行时代码；仓库 `test` 为占位脚本，故以 build + wrangler 真启动 HTTP 冒烟为验收。

非阻断观察：npm 提示 workerd/esbuild install scripts 未执行，与实际 build/worker 启动成功一致，不影响本批。

## 4. 推送与回读（beta 只成功推一次）

| 步骤 | 结果 |
|---|---|
| 推前复核 | `beta=f667ec9b0f49`；`main=3a8c24422b27` |
| `git push origin HEAD:beta` | **rc=0，一次成功**：`f667ec9..6f703f2  HEAD -> beta` |
| 回读 `ls-remote` | `beta=6f703f2fdaf2`；`main=3a8c24422b27`（未动） |

无 force push、未部署、未推 `main`。

## 5. 源支删除尝试清单

| 源支 | 命令 | 结果 |
|---|---|---|
| `fix/merge-oa-batch-ah-20261219`（6687） | `git push origin --delete fix/merge-oa-batch-ah-20261219` | **rc=0**：`- [deleted]` |
| `6672` oa-verify6 | — | 远端无该分支，无可删 |
| `6694` oa-cleanup6 | 未执行（在飞，不收集） | 排除 |

## 6. 前端守则

无前端代码改动（仅新增 `reports/*.md`），未加副标题/说明标签。

## 7. 新问题

无。（`6672` oa-verify6 分支缺失沿用既有 `verify6 UNKNOWN` 记录，非本批新增。）

## 8. 结算

- `beta`：`f667ec9` → `6f703f2`（一次推送，回读一致）。
- 源支 `6687`：已删除（回读外确认删除输出）；`6672`：UNKNOWN 跳过；`6694`：在飞排除。
- 本 lane 报告支 `fix/merge-oa-batch-ai-20261219`：提交本报告后推送，并以 `git ls-remote` 自核头。
- marker：`MERGE-OA-AI-DONE`。
