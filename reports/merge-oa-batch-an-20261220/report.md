# one-agent merge 批 AN 结算报告

- lane：`fix/merge-oa-batch-an-20261220` `MERGE-OA-AN-DONE`
- 日期：2026-12-19（UTC）
- 隔离目录：`/work/oa-an-20261220-170449-44607`（唯一后缀）；会话临时目录：`/tmp/oa-an-20261220-170449-44607`（clone/merge/build/wrangler/push 日志）
- 本批范围：核 `6760` merge-AM 结算分支头与冒烟节，合入 `beta`。源支：`fix/merge-oa-batch-am-20261220`。
- 性质：只合 `beta`，不部署、不推 `main`；`beta` 只成功推一次。
- 结算状态：已结算，已合入 `beta`（合后头 `83b931f`）。

## 0. Gate0（正面条件逐项核验）

| 项 | 实测 | 判定 |
|---|---|---|
| 租约宿主 | `BRIDGE_CRED_LEASE` 已注入（值不回显） | PASS |
| 宿主 | `d807077cba3a`（12 位 hex；仅记录，不单独作为沙箱证明） | 记录 |
| `/work/one-agent` 为 git 仓 | `git rev-parse --is-inside-work-tree` → `true` | PASS |
| remote 指向 broker | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| insteadOf 注入 | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/`（另有 `git@github.com:`、cnb） | PASS |
| 磁盘 | `/work` 所在 overlay 可用 102G ≥ 20G | PASS |

隔离 clone 由 broker remote 直接克隆（未匿名直连 github.com）；未记录或回显任何凭据。未使用 `--no-filter`/`--unshallow`/`--find-object`。

## 1. 合前核头 / 冒烟节 / 祖先 / 冲突预判

远端 `ls-remote`（rc=0）实取头：`beta=54c64f98baea`、`main=3a8c24422b27`、源支 `fix/merge-oa-batch-am-20261220=4994fc853649`。

| 项 | 实测 | 判定 |
|---|---|---|
| 源支头 | `4994fc853649469be9f2663fa9964c3b2dc4de83` | 一致 |
| 源支结算报告冒烟节 | `reports/merge-oa-batch-am-20261220/report.md` 第 3 节含 build + wrangler 真启动 + HTTP 判定 | **存在，可合** |
| 祖先关系 | `git merge-base --is-ancestor origin/beta 4994fc8` → rc=0（`beta` 是源支祖先） | PASS |
| 独有提交 / 改动 | 1 个提交，仅 `reports/merge-oa-batch-am-20261220/report.md`（+84） | 纯报告 |
| 冲突预判 | `beta` 中同路径文件数 0，无同路径改动 | 无冲突 |

## 2. 合并结果

```text
$ git checkout -B fix/merge-oa-batch-an-20261220 origin/beta            # 54c64f9
$ git merge --no-ff 4994fc853649469be9f2663fa9964c3b2dc4de83 \
    -m "merge: fix/merge-oa-batch-am-20261220 (batch-AM settlement report, smoke present) into beta [MERGE-OA-AN]"
Merge made by the 'ort' strategy.
 reports/merge-oa-batch-am-20261220/report.md | 84 ++++++++++++++++++++++++++++
 1 file changed, 84 insertions(+)
```

提交者身份仅在本隔离 clone 内设置（`user.name`/`user.email`）。合后头：`83b931f0c6db52aceadcf86033468dfaff6095b6`。祖先复核：`git merge-base --is-ancestor 4994fc8 HEAD` → rc=0；`origin/beta` 亦为 HEAD 祖先（rc=0）。无冲突、未跳过可合支。

## 3. 合后构建与冒烟（真启动 + HTTP 判定）

| 模块 | 确切命令 | 结果（原文脱敏） | rc |
|---|---|---|---|
| 依赖 | `npm ci` | 完成；仅 install-scripts 未执行警告（esbuild/workerd/protobufjs） | 0 |
| 前端构建 | `npm run build:wave3`（vite 5） | `✓ built in 19.34s` | 0 |
| Worker 真启动 | `./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 18960` | wrangler 4.162.0；`[wrangler:info] Ready on http://127.0.0.1:18960`（4s 内就绪） | 0 |
| HTTP `/` | `curl -sS -D - -o root.html http://127.0.0.1:18960/` | `HTTP/1.1 200 OK`；`Content-Type: text/html; charset=utf-8`；标题 `one-agent` | 0 |
| HTTP `/index.html` | `curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:18960/index.html` | `200` | 0 |
| HTTP `/health` | `curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:18960/health` | `404`（无该路由，记录） | 0 |
| 停止复核 | 进程组 TERM/KILL 后 `curl .../` | `http_after_stop=000`，连接失败；端口 18960 已释放；无残留 wrangler/workerd 进程 | 7 |

判定：**PASS**。本批仅报告/文档变更，未改运行时代码；仓库 `test` 为占位脚本，故以 build + wrangler 真启动 HTTP 冒烟为验收。

## 4. 推送与回读（beta 只成功推一次）

| 步骤 | 结果 |
|---|---|
| 推前复核 | `beta=54c64f98baea`；`main=3a8c24422b27`；源支 `4994fc853649` |
| `git push origin HEAD:beta` | **rc=0，一次成功**：`54c64f9..83b931f  HEAD -> beta` |
| 回读 `ls-remote` | `beta=83b931f0c6db`；`main=3a8c24422b27`（未动） |

无 force push、未部署、未推 `main`。

## 5. 源支删除尝试清单

| 源支 | 命令 | 结果 |
|---|---|---|
| `fix/merge-oa-batch-am-20261220`（本批 merge-AM 结算支） | `git push origin --delete fix/merge-oa-batch-am-20261220` | **rc=0**：`- [deleted]`；回读无 ref |

## 6. 前端守则

无前端代码改动（仅合入/新增 `reports/*.md`），未加副标题/说明标签。

## 7. 新问题

无。
