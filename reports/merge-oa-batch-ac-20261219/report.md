# one-agent merge 批 AC 结算报告

fix/merge-oa-batch-ac-20261219 MERGE-OA-AC-DONE

- 仓库：`one-agent`
- marker：`MERGE-OA-AC-DONE`
- 隔离目录：`/work/oa-merge-ac-1933-20261219-114147-15966`（唯一后缀 `20261219-114147-15966`）
- 会话临时目录：`/tmp/oa-merge-ac-1933.85NRfb`（会话专属）
- 性质：只合 `beta`，不部署、不推 `main`；`beta` 只成功推一次；本报告另推 `fix/merge-oa-batch-ac-20261219`。
- 结算状态：已结算待合（报告支待合）；`beta` 已推进并回读。

## 0. Gate0

**PASS**

| 项 | 现场值 |
|---|---|
| hostname | `252ee50ef3e3`（12 位 hex，仅记录，不作为沙箱证据） |
| `/work` | 存在（当前目录 `/work/one-agent`） |
| 目标仓 | `git -C /work/one-agent rev-parse --is-inside-work-tree` → `true`（正面核验为 git 仓） |
| remote | `origin` → `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` |
| insteadOf | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof` → `https://github.com/`、`git@github.com:`；另有 `cnb.cool` 两条 |
| 磁盘 | `overlay 108G ... Avail 106G`（≥20G） |

未出现 `/work` 缺失或 checkout 缺失，因此未触发 insteadOf 手动注入/隔离 clone 验证分支；clone 走 broker remote，未匿名直连 `github.com` 私仓，未读取或记录凭据。

## 1. 合前逐支核头 / 祖先 / 独有 / 冲突预判

合前 `git ls-remote origin` 相关原文：

```text
c4b479b07310b3ab089a4a04f4b9cc8a22528135	refs/heads/beta
367b1f56459c4f33c0e5c639a524b11f3befb83b	refs/heads/fix/merge-oa-batch-ab-20261219
3a8c24422b27be5cdafda9020de4a05da7d85845	refs/heads/main
```

| 项 | 结果 |
|---|---|
| 源支 1（6619） | `fix/merge-oa-batch-ab-20261219` @ `367b1f5` |
| 源支 2（6613） | `fix/merge-oa-batch-aa-20261219` **不存在于远端**（`ls-remote` 无该 ref，`refs/pull/6613/*` 也为空）→ **UNKNOWN** |
| 合前 beta 头 | `c4b479b` |
| 源支 1 祖先关系（no-op/FF 判定） | **beta 是源支祖先，可 FF**：`git merge-base --is-ancestor origin/beta origin/fix/merge-oa-batch-ab-20261219` → rc=0；反向 `... origin/fix/merge-oa-batch-ab-20261219 origin/beta` → rc=1（非 no-op） |
| merge-base | `c4b479b07310b3ab089a4a04f4b9cc8a22528135` |
| `beta..src1` 独有 | 1 个提交：`367b1f5 docs(report): merge batch AB - 6616 beta-verify4 report merged into beta, beta pushed once, build+smoke PASS [MERGE-OA-AB-DONE]` |
| `src1..beta` 独有 | 0 个提交 |
| 独有内容 | `git diff --stat c4b479b origin/fix/merge-oa-batch-ab-20261219` → `reports/merge-oa-batch-ab-20261219/report.md | 128 +`，1 file changed, 128 insertions(+) |
| 冲突预判 | `git merge-tree --write-tree origin/beta origin/fix/merge-oa-batch-ab-20261219` → rc=0，树 `c69e3d0529a521231e215bf76d16960f474e8155`，无冲突 |

源支 2 无可核对象，未做祖先/独有/冲突判定；不以猜测内容代替。

## 2. 合并结果

```text
$ git checkout -B fix/merge-oa-batch-ac-20261219 origin/beta
Switched to a new branch 'fix/merge-oa-batch-ac-20261219'

$ git merge --ff-only origin/fix/merge-oa-batch-ab-20261219
Updating c4b479b..367b1f5
Fast-forward
 reports/merge-oa-batch-ab-20261219/report.md | 128 +++++++++++++++++++++++++++
 1 file changed, 128 insertions(+)
 create mode 100644 reports/merge-oa-batch-ab-20261219/report.md
merge_rc=0
```

- 合后头：`367b1f56459c4f33c0e5c639a524b11f3befb83b`（FF，等于源支 1 头；合后树 `c69e3d0` 与 merge-tree 预判一致）。
- 相对合前 beta：`0 1`（beta 无独有，源支新增 1 个报告提交）。
- 改动面仅 `reports/merge-oa-batch-ab-20261219/report.md`；无 `src/`、`public/`、UI 改动，前端守则不适用（未加副标题/说明/辅助标签）。
- 源支 2 缺失，未合入任何内容。

## 3. 合后构建与冒烟（真启动 + curl 判定 PASS）

| 检查 | 命令 | 结果 | 判定 |
|---|---|---|---|
| 依赖 | `npm ci --no-audit --no-fund` | `added 271 packages in 2m`，rc=0（install-scripts 警告见 §7） | PASS |
| 构建 | `npm run build:wave3` | `✓ built in 1m 19s`，rc=0 | PASS |
| Worker 真启动 | `./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 18933` | `[wrangler:info] Ready on http://127.0.0.1:18933` | PASS |
| HTTP `/` | `curl -s -o root.html -w 'http=%{http_code} size=%{size_download}' --max-time 30 http://127.0.0.1:18933/` | **http=200**（size=3249），curl rc=0 | PASS |
| HTTP 入口资产 | `curl ... http://127.0.0.1:18933/assets/wave3-app-DqWKKpuX.js` | **http=200**（size=6726971），curl rc=0 | PASS |
| 停止复核 | 终止进程组后再 curl | http=`000`，curl rc=7（连接失败）；端口 18933 已释放，无 workerd 残留 | PASS |

原文摘录（脱敏）：

```text
$ npm ci --no-audit --no-fund
added 271 packages in 2m
npm_ci_rc=0

$ npm run build:wave3
✓ built in 1m 19s
build_rc=0

$ ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 18933
[wrangler:info] Ready on http://127.0.0.1:18933

$ curl -s -o root.html -w 'http=%{http_code} size=%{size_download}' --max-time 30 http://127.0.0.1:18933/
http=200 size=3249 curl_root_rc=0

$ curl -s -o /dev/null -w 'http=%{http_code} size=%{size_download}' --max-time 30 http://127.0.0.1:18933/assets/wave3-app-DqWKKpuX.js
http=200 size=6726971 curl_asset_rc=0

（停止后）
http=000
curl_after_stop_rc=7
port 18933 released
no wrangler/workerd residue
```

判定：**PASS**（模块：Worker 入口/静态资产服务；确切命令如上；结果原文已脱敏，无凭据）。仓库 `package.json` 的 `test` 为占位脚本（`Error: no test specified && exit 1`），本批仅报告文件变更，未新增可跑单测；以 build + 真启动冒烟为验收。

## 4. 推送与回读（beta 只成功推一次）

| 步骤 | 结果 |
|---|---|
| 推前复核 `git ls-remote origin refs/heads/beta refs/heads/main` | `c4b479b...\trefs/heads/beta`；`3a8c244...\trefs/heads/main` |
| `git push origin HEAD:beta` | **rc=0**：`c4b479b..367b1f5  HEAD -> beta` |
| 回读 `git ls-remote origin refs/heads/beta refs/heads/main` | `367b1f5...\trefs/heads/beta`；`3a8c244...\trefs/heads/main`（未动） |

`beta` 仅一次成功推送，无 force push；`main` 未推、未改；未部署。

## 5. 源支删除与复核

| 支 | 尝试 | 结果 |
|---|---|---|
| `fix/merge-oa-batch-ab-20261219` | 第 1 次 `git push origin --delete` | **rc=128**：`fatal: unable to access ...: The requested URL returned error: 522` |
| 同上 | 5xx 退避 10s 后重试 1 次 | **rc=0**；输出 `- [deleted] fix/merge-oa-batch-ab-20261219` |
| 复核 | `git ls-remote origin refs/heads/fix/merge-oa-batch-ab-20261219` | rc=0，无输出（支已不存在） |
| `fix/merge-oa-batch-aa-20261219` | 1 次 `git push origin --delete` | **rc=1**：`error: unable to delete 'fix/merge-oa-batch-aa-20261219': remote ref does not exist` |
| 复核 | `git ls-remote origin refs/heads/fix/merge-oa-batch-aa-20261219` | rc=0，无输出 |

无 403；403 清单为空。

## 6. 报告支推送

本报告提交在 `fix/merge-oa-batch-ac-20261219`（基于 `beta`=`367b1f5`），随后推送该支；推送后以 `ls-remote` 自核头。`beta` 不再二次推送。

## 7. 新问题

- **源支 2 缺失（UNKNOWN）**：`fix/merge-oa-batch-aa-20261219`（6613）在 broker 远端不存在，`refs/pull/6613/*` 也为空，无法核祖先/独有/内容，本批未合。影响：6613 的报告内容未进入 `beta`。建议 executor：若该支仍需合，先恢复/重建并推送，再由后续 lane 合入；本批不伪造内容。
- broker 删除源支 1 首次返回瞬时 **HTTP 522**；按 5xx 退避重试 1 次后成功，远端未出现半写（复核无该 ref）。非仓内问题，不阻塞。
- `npm ci` 对 `esbuild`、`protobufjs`、`workerd` 给出 install-scripts 警告（脚本未执行）；本次 `build:wave3` 与 `wrangler dev --local` 均正常，非本批阻断项。
