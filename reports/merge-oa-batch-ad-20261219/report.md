# one-agent merge 批 AD 结算报告

fix/merge-oa-batch-ad-20261219 MERGE-OA-AD-DONE

- 仓库：`one-agent`
- marker：`MERGE-OA-AD-DONE`
- 隔离目录：`/work/oa-merge-ad-2003`（唯一后缀 `2003`）
- 会话临时目录：`/tmp/oa-merge-ad-2003`（会话专属，含 `tmp/`、wrangler 日志与 HTTP 取证）
- 性质：只合 `beta`，不部署、不推 `main`；`beta` 只成功推一次；本报告另推 `fix/merge-oa-batch-ad-20261219`。
- 结算状态：已结算待合（报告支待合）；`beta` 已推进并回读。

## 0. Gate0

**PASS**

| 项 | 现场值 |
|---|---|
| hostname | `b0f0ce00f784`（12 位 hex，仅记录，不作为沙箱证据） |
| `/work` | 存在；`df -h /work` → `overlay 108G 3.9G 104G 4% /`（可用 104G ≥ 20G） |
| 目标仓 | `git -C /work/one-agent rev-parse --show-toplevel` → `/work/one-agent`（正面核验为 git 仓） |
| remote | `origin` → `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` |
| insteadOf | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof` → `https://github.com/`、`git@github.com:`；另有 `cnb.cool` 两条 |
| 磁盘 | 104G 可用（≥20G，通过） |

未出现 `/work` 缺失或 checkout 缺失，因此未触发 insteadOf 手动注入/隔离 clone 验证分支；clone 走 broker remote，未匿名直连 `github.com` 私仓，未读取、记录或回显任何凭据。hostname 仅记录，沙箱落点由上述正面条件核验。

## 1. 合前逐支核头 / 祖先 / 独有 / 冲突预判

合前 `git ls-remote origin` 相关原文：

```text
367b1f56459c4f33c0e5c639a524b11f3befb83b	refs/heads/beta
53d73f709869bb49b8491b81ae1206152a4c8fc6	refs/heads/fix/merge-oa-batch-ac-20261219
3a8c24422b27be5cdafda9020de4a05da7d85845	refs/heads/main
ls_remote_rc=0
```

（`fix/merge-oa-batch-ab-20261219` 与 `fix/oa-beta-verify4-20261219` 的 `ls-remote` 无输出：远端 ref 已不存在。）

| 项 | 结果 |
|---|---|
| 源支 1（6624 merge-AC） | `fix/merge-oa-batch-ac-20261219` @ `53d73f7` |
| 源支 2（6619 AB） | 远端 ref 不存在；其头 `367b1f5` 即合前 `beta` 头 |
| 源支 3（6616 verify4） | 远端 ref 不存在；其报告提交 `5d9d7f0` 已在 `beta` 历史中 |
| 合前 beta 头 | `367b1f5` |
| 源支 1 祖先关系 | `git merge-base --is-ancestor origin/beta origin/fix/merge-oa-batch-ac-20261219` → **rc=0（beta 是源支祖先，可 FF）**；反向 → rc=1（非 no-op） |
| merge-base | `367b1f56459c4f33c0e5c639a524b11f3befb83b` |
| 源支 1 独有 | 1 个提交：`53d73f7 docs(report): merge batch AC - 6619 ab report FF into beta, 6613 aa branch missing UNKNOWN, beta pushed once, build+smoke PASS [MERGE-OA-AC-DONE]` |
| 独有内容 | `reports/merge-oa-batch-ac-20261219/report.md`，1 file changed, 141 insertions(+) |
| 冲突预判 | `git merge-tree --write-tree origin/beta origin/fix/merge-oa-batch-ac-20261219` → rc=0，树 `c5956fedc3a6dd68483f62c9d4ca727eddc8b4f7`，无冲突 |
| 源支 2 祖先复核 | `git merge-base --is-ancestor 367b1f5 origin/beta` → rc=0（已在 beta） |
| 源支 3 祖先复核 | `git merge-base --is-ancestor 5d9d7f0 origin/beta` → rc=0（已在 beta） |

源支 2/3 无可合内容：已并入 `beta`，按“未合 beta 者”筛选后跳过。

## 2. 合并结果

```text
$ git checkout -B fix/merge-oa-batch-ad-20261219 origin/beta
$ git merge --ff-only origin/fix/merge-oa-batch-ac-20261219
Updating 367b1f5..53d73f7
Fast-forward
 reports/merge-oa-batch-ac-20261219/report.md | 141 +++++++++++++++++++++++++++
 1 file changed, 141 insertions(+)
 create mode 100644 reports/merge-oa-batch-ac-20261219/report.md
merge_rc=0
```

- 合后头：`53d73f709869bb49b8491b81ae1206152a4c8fc6`（FF，等于源支 1 头；合后树与 merge-tree 预判一致）。
- 相对合前 beta：`git rev-list --left-right --count origin/beta...HEAD` → `0	1`（beta 无独有，新增 1 个报告提交）。
- 改动面仅 `reports/merge-oa-batch-ac-20261219/report.md`；无 `src/`、`public/`、UI 改动，前端守则不适用（未加副标题/说明/辅助标签）。

## 3. 合后构建与冒烟（真启动 + curl 判定 PASS）

| 检查 | 命令 | 结果 | 判定 |
|---|---|---|---|
| 依赖 | `npm ci --no-audit --no-fund` | `added 271 packages in 20s`，rc=0（install-scripts 警告见 §7） | PASS |
| 构建 | `npm run build:wave3` | `✓ built in 17.86s`，rc=0 | PASS |
| Worker 真启动 | `./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 18934` | 绑定就绪，端口 18934 监听 | PASS |
| HTTP `/` | `curl -s -o root.html -w 'http=%{http_code} size=%{size_download}' --max-time 30 http://127.0.0.1:18934/` | **http=200**（size=3249），curl rc=0；响应含 `<title>one-agent</title>` | PASS |
| HTTP 入口资产 | `curl ... http://127.0.0.1:18934/assets/wave3-app-DqWKKpuX.js` | **http=200**（size=6726971），curl rc=0 | PASS |
| 停止复核 | 端口定向终止进程后再 curl | http=`000`，curl rc=7（连接失败）；端口 18934 已释放，无 workerd 残留 | PASS |

原文摘录（脱敏）：

```text
$ npm ci --no-audit --no-fund
added 271 packages in 20s
npm_ci_rc=0

$ npm run build:wave3
public/assets/wave3-app-DqWKKpuX.js   6,719.67 kB │ gzip: 2,815.97 kB
✓ built in 17.86s
build_rc=0

$ ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 18934
⛅️ wrangler 4.162.0
[wrangler:info] Ready on http://127.0.0.1:18934

$ curl -s -o root.html -w 'http=%{http_code} size=%{size_download}\n' --max-time 30 http://127.0.0.1:18934/
http=200 size=3249
curl_root_rc=0

$ curl -s -o /dev/null -w 'http=%{http_code} size=%{size_download}\n' --max-time 60 http://127.0.0.1:18934/assets/wave3-app-DqWKKpuX.js
http=200 size=6726971
curl_asset_rc=0

（端口定向终止后）
http=000
curl_after_stop_rc=7
port 18934 released
no workerd residue
```

判定：**PASS**（模块：Worker 入口/静态资产服务；确切命令如上；结果原文已脱敏，无凭据）。本批仅报告文件变更，未改运行时代码；仓库 `package.json` 的 `test` 为占位脚本，故以 build + wrangler 真启动 HTTP 冒烟为验收。

## 4. 推送与回读（beta 只成功推一次）

| 步骤 | 结果 |
|---|---|
| 推前复核 `git ls-remote origin refs/heads/beta refs/heads/main` | `367b1f5...\trefs/heads/beta`；`3a8c244...\trefs/heads/main` |
| `git push origin HEAD:beta` | **rc=0**：`367b1f5..53d73f7  HEAD -> beta` |
| 回读 `git ls-remote origin refs/heads/beta refs/heads/main` | `53d73f7...\trefs/heads/beta`；`3a8c244...\trefs/heads/main`（未动） |

`beta` 仅一次成功推送，无 force push；`main` 未推、未改；未部署。

## 5. 源支删除与复核

| 支 | 尝试 | 结果 |
|---|---|---|
| `fix/merge-oa-batch-ac-20261219` | `git push origin --delete` | **rc=0**：`- [deleted] fix/merge-oa-batch-ac-20261219` |
| `fix/merge-oa-batch-ab-20261219` | 同上 | **rc=1**：`error: unable to delete '...': remote ref does not exist` |
| `fix/oa-beta-verify4-20261219` | 同上 | **rc=1**：`error: unable to delete '...': remote ref does not exist` |
| 复核 | `git ls-remote origin refs/heads/<支>` ×3 | rc=0，均无输出（三支均已不存在） |

无 403；**403 清单为空**。AB/verify4 在合前已被删除，删除尝试仅回报 ref 不存在。

## 6. 报告支推送

本报告提交在 `fix/merge-oa-batch-ad-20261219`（基于合后 `beta`=`53d73f7`），随后推送该支；推送后以 `git ls-remote origin refs/heads/fix/merge-oa-batch-ad-20261219` 自核头。`beta` 不再二次推送。

## 7. 新问题

- **无**（未发现阻碍性新问题或不一致项）。
- 非阻断记录：`npm ci` 对 `esbuild`/`protobufjs`/`workerd` 给出 install-scripts 未执行警告；本次 build 与 wrangler 真启动均正常。首次终止冒烟进程时进程组未命中，改用端口定向终止后复核端口释放、无残留；不影响结论。
