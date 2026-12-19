# one-agent merge 批 AO 结算报告

- lane：`fix/merge-oa-batch-ao-20261220` `MERGE-OA-AO-DONE`
- 日期：2026-12-19（UTC）
- 隔离目录：`/work/oa-ao-fcf248b4`（唯一后缀 `fcf248b4`）；会话临时目录：`/tmp/oa-ao-fcf248b4`（clone/merge/build/wrangler/push 日志）
- 本批范围：核 `6761` `oa-cleanup8` 结算分支头与冒烟节，合入 `beta`。源支：`fix/oa-cleanup8-20261220`。
- 性质：只合 `beta`，不部署、不推 `main`；`beta` 只成功推一次。
- 结算状态：已结算，已合入 `beta`（合后头 `1e199fb`）。

## 0. Gate0（正面条件逐项核验）

| 项 | 实测 | 判定 |
|---|---|---|
| 租约宿主 | `BRIDGE_CRED_LEASE` 已注入（值不回显） | PASS |
| 宿主 | `ade2293a8574`（12 位 hex；仅记录，不单独作为沙箱证明） | 记录 |
| `/work/one-agent` 为 git 仓 | `git rev-parse --is-inside-work-tree` → `true` | PASS |
| remote 指向 broker | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| insteadOf 注入 | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/`（另有 `git@github.com:`、cnb） | PASS |
| 磁盘 | `/work` 所在 overlay 可用 102G ≥ 20G | PASS |

隔离 clone 由 broker remote 直接克隆（未匿名直连 github.com）；未记录或回显任何凭据。未使用 `--no-filter`/`--unshallow`/`--find-object`。

环境注记：全局 `http.https://code.stickland.top.extraheader` 为陈旧值，首次 `ls-remote` 返回 HTTP 403；仅在隔离仓本地将该 header 覆盖为空值后，broker credential helper 正常（未修改全局配置，未记录 header 值）。

## 1. 合前核头 / 冒烟节 / 祖先 / 冲突预判

远端 `ls-remote --heads`（rc=0）实取头：`beta=83b931f0c6db`、`main=3a8c24422b27`、源支 `fix/oa-cleanup8-20261220=dca486c97b98`。

| 项 | 实测 | 判定 |
|---|---|---|
| 源支头 | `dca486c97b98a0547bd77c83fac6940af7ff0280`（与远端一致） | 一致 |
| 源支结算报告冒烟节 | `reports/oa-cleanup8-20261220.md` §7「冒烟（纯报告 lane：真跑相关 CLI 并记录 rc）」含 `ls-remote` rc=0、祖先判定 rc=0、`push --delete` rc=1（403）、删除后复核 rc=0；§9 结算 `OA-CLEANUP8-DONE` | **存在，可合** |
| 祖先关系 | `git merge-base HEAD 源支` = `3a8c24422b27`（main）；`merge-base --is-ancestor 源支 HEAD` → rc=1；`merge-base --is-ancestor HEAD 源支` → rc=1 | 非祖先，按可合路径检查 |
| 独有提交 / 改动 | 2 个提交（`f78b030`、`dca486c`），仅 `reports/oa-cleanup8-20261220.md`（+151） | 纯报告 |
| 冲突预判 | `git merge-tree --write-tree HEAD 源支` → rc=0，tree `5139d75dd959`，无冲突文件 | 无冲突 |

## 2. 合并结果

```text
$ git checkout -B fix/merge-oa-batch-ao-20261220 origin/beta            # 83b931f
$ git merge --no-ff origin/fix/oa-cleanup8-20261220 \
    -m "merge: fix/oa-cleanup8-20261220 (cleanup 8 settlement report, smoke present) into beta [MERGE-OA-AO]"
Merge made by the 'ort' strategy.
 reports/oa-cleanup8-20261220.md | 151 ++++++++++++++++++++++++++++++++++++++++
 1 file changed, 151 insertions(+)
 create mode 100644 reports/oa-cleanup8-20261220.md
```

合后头：`1e199fb2d1deef82085b765971caeee743fc473a`。祖先复核：`git merge-base --is-ancestor 源支 HEAD` → rc=0。无冲突，未跳过任何源支。

## 3. 合后构建与冒烟（真启动 + HTTP 判定）

| 模块 | 确切命令 | 结果（原文脱敏） | rc |
|---|---|---|---:|
| 依赖 | `npm ci` | 完成；仅 install-scripts 未执行警告（esbuild/workerd/protobufjs） | 0 |
| 前端构建 | `npm run build:wave3`（vite 5） | `✓ built in 35.17s` | 0 |
| Worker 真启动 | `./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 18955` | wrangler 4.162.0；`[wrangler:info] Ready on http://127.0.0.1:18955` | 0 |
| HTTP `/` | `curl -sS -D - -o root.html http://127.0.0.1:18955/` | `HTTP/1.1 200 OK`；`Content-Type: text/html; charset=utf-8`；标题 `one-agent` | 0 |
| HTTP `/index.html` | `curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:18955/index.html` | `200` | 0 |
| HTTP `/health` | `curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:18955/health` | `404`（无该路由，记录） | 0 |
| 停止复核 | 显式终止 wrangler/workerd 后 `curl .../` | `http_after_stop=000`，连接失败；端口 18955 已释放；无残留进程 | 7 |

判定：**PASS**。本批合入的是纯报告变更，未改运行时代码；仓库 `test` 为占位脚本，故以 build + wrangler 真启动 HTTP 冒烟为验收。

## 4. 推送与回读（beta 只成功推一次）

| 步骤 | 结果 |
|---|---|
| 推前复核 | `beta=83b931f0c6db`；`main=3a8c24422b27`；源支 `dca486c97b98` |
| `git push origin HEAD:beta` | **rc=0，一次成功**：`83b931f..1e199fb  HEAD -> beta` |
| 回读 `ls-remote` | `beta=1e199fb2d1de`；`main=3a8c24422b27`（未动） |

无 force push、未部署、未推 `main`。

## 5. 源支删除尝试清单

| 源支 | 命令 | 结果 |
|---|---|---|
| `fix/oa-cleanup8-20261220`（本批合入的结算支） | `git push origin --delete fix/oa-cleanup8-20261220` | **rc=0**：`- [deleted]`；回读无 ref |

## 6. 前端守则

无前端代码改动（仅合入/新增 `reports/*.md`），未加副标题/说明标签。

## 7. 新问题

无新增问题。§0 的陈旧全局 extraheader 已在隔离仓本地覆盖且未阻塞任何写入。
