# one-agent merge 批 AK 结算报告

- lane：`fix/merge-oa-batch-ak-20261219` `MERGE-OA-AK-DONE`
- 日期：2026-12-19
- 隔离目录：`/work/oa-ak-20261219-160837-11170/repo`（唯一后缀）；会话临时目录：`/tmp/lane-oa-ak-20261219-160837-11170`（clone/build/wrangler/push 日志）
- 本批范围：`6705` merge-AJ、`6732` oa-cleanup7。两源支远端均无 ref（在飞），按规约“在飞则只合已结算报告”，本批只合已结算报告：`fix/merge-oa-batch-ai-20261219`（AI 报告）与 `fix/oa-cleanup6-20261219`（cleanup 6 报告）。
- 性质：只合 `beta`，不部署、不推 `main`；`beta` 只成功推一次。
- 结算状态：已结算，已合入 `beta`（合后头 `1c827b4`）。

## 0. Gate0（正面条件逐项核验）

| 项 | 实测 | 判定 |
|---|---|---|
| 租约宿主 | `BRIDGE_CRED_LEASE` 已注入（值不回显） | PASS |
| 宿主 | `868aaa08ad02`（12 位 hex；仅记录，不单独作为沙箱证明） | 记录 |
| `/work/one-agent` 为 git 仓 | `git rev-parse --is-inside-work-tree` → `true` | PASS |
| remote 指向 broker | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| insteadOf 注入 | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/`（另有 `git@github.com:`、cnb） | PASS |
| 磁盘 | `/work` 所在 overlay 可用 107G ≥ 20G | PASS |

隔离 clone 由 broker remote 直接克隆（`--filter=blob:none`），未匿名直连 github.com；未记录或回显任何凭据。未使用 `--no-filter`/`--unshallow`/`--find-object`。

## 1. 合前逐支核头 / 祖先 / 独有 / 冲突预判

远端 `ls-remote`（rc=0）实取头：`beta=6f703f2fdaf2`、`main=3a8c24422b27`。

| 源支 | 远端头 | 相对 beta 祖先关系 | 独有提交 | 改动 | 判定 |
|---|---|---|---|---|---|
| `6705` merge-AJ（`fix/merge-oa-batch-aj-*`） | 无 ref | 无法判定 | 0 | 无 | **在飞 / UNKNOWN，跳过** |
| `6732` oa-cleanup7（`fix/oa-cleanup7-*`） | 无 ref | 无法判定 | 0 | 无 | **在飞 / UNKNOWN，跳过** |
| 已结算 AI 报告 `fix/merge-oa-batch-ai-20261219` | `12f25076508d` | `beta` 是其祖先，可 FF | 1 | 仅 `reports/merge-oa-batch-ai-20261219/report.md`（+91） | 收取 |
| 已结算 cleanup 6 报告 `fix/oa-cleanup6-20261219` | `3bc73c93c3db` | `beta` 非祖先；merge-base `3a8c24422b27` | 1 | 仅 `reports/oa-cleanup6-20261219/report.md`（+182） | 收取 |

两支已结算支均为纯报告支，路径不重叠；实际合并无冲突，未跳过任何可合支。AJ/cleanup7 无分支可合，不构成冲突。

## 2. 合并结果

```text
$ git checkout -B fix/merge-oa-batch-ak-20261219 origin/beta   # 6f703f2
$ git merge --no-ff 12f2507 -m "merge: fix/merge-oa-batch-ai-20261219 (batch-ai report, settled) into beta [MERGE-OA-AK]"
Merge made by the 'ort' strategy.   1 file changed, 91 insertions(+)
$ git merge --no-ff 3bc73c9 -m "merge: fix/oa-cleanup6-20261219 (cleanup 6 report, settled) into beta [MERGE-OA-AK]"
Merge made by the 'ort' strategy.   1 file changed, 182 insertions(+)
```

合后头：`1c827b416aace6ab0a987dc9de1822f619897aec`（`c7347a4` AI → `1c827b4` cleanup 6）。

祖先复核：`git merge-base --is-ancestor <源支> HEAD` 对 12f2507、3bc73c9 均 `rc=0`。

## 3. 合后构建与冒烟（真启动 + HTTP 判定）

| 模块 | 确切命令 | 结果（原文脱敏） | rc |
|---|---|---|---|
| 依赖 | `npm ci` | 完成；仅 install-scripts 未执行警告（esbuild/workerd/protobufjs） | 0 |
| 前端构建 | `npm run build:wave3`（vite 5） | `✓ built in 44.38s` | 0 |
| Worker 真启动 | `./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 18949` | wrangler 4.162.0；`[wrangler:info] Ready on http://127.0.0.1:18949`（8s 就绪） | 0 |
| HTTP `/` | `curl -sS -D - -o root.html http://127.0.0.1:18949/` | `HTTP/1.1 200 OK`；`Content-Type: text/html; charset=utf-8`；含 `Content-Security-Policy`；标题 `one-agent` | 0 |
| HTTP `/index.html` | `curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:18949/index.html` | `200` | 0 |
| HTTP `/health` | `curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:18949/health` | `404`（无该路由，记录） | 0 |
| 停止复核 | 终止 wrangler/workerd 后 `curl .../` | `http_after_stop=000`，连接失败；端口 18949 已释放；无残留 wrangler/workerd 进程 | 7 |

判定：**PASS**。本批仅报告/文档变更，未改运行时代码；仓库 `test` 为占位脚本，故以 build + wrangler 真启动 HTTP 冒烟为验收。

## 4. 推送与回读（beta 只成功推一次）

| 步骤 | 结果 |
|---|---|
| 推前复核 | `beta=6f703f2fdaf2`；`main=3a8c24422b27` |
| `git push origin HEAD:beta` | **rc=0，一次成功**：`6f703f2..1c827b4  HEAD -> beta` |
| 回读 `ls-remote` | `beta=1c827b416aac`；`main=3a8c24422b27`（未动） |

无 force push、未部署、未推 `main`。

## 5. 源支删除尝试清单

| 源支 | 命令 | 结果 |
|---|---|---|
| `fix/merge-oa-batch-ai-20261219`（已结算 AI 报告） | `git push origin --delete fix/merge-oa-batch-ai-20261219` | **rc=0**：`- [deleted]` |
| `fix/oa-cleanup6-20261219`（已结算 cleanup 6 报告） | `git push origin --delete fix/oa-cleanup6-20261219` | **rc=0**：`- [deleted]` |
| `6705` merge-AJ / `6732` oa-cleanup7 | — | 远端无分支（在飞），无可删 |

## 6. 前端守则

无前端代码改动（仅新增/合入 `reports/*.md`），未加副标题/说明标签。

## 7. 新问题

无。
