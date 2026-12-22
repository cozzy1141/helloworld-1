# one-agent merge 批 AE 结算报告

fix/merge-oa-batch-ae-20261219 MERGE-OA-AE-DONE

- 仓库：`one-agent`
- marker：`MERGE-OA-AE-DONE`
- 隔离目录：`/work/oa-merge-ae-2033`（唯一后缀 `2033`）
- 会话临时目录：`/tmp/oa-merge-ae-2033.uqvirW`（会话专属，含 clone 日志、wrangler 日志与 HTTP 取证）
- 本批范围：AD 之后已结算的 OA 报告支，即 `fix/merge-oa-batch-ad-20261219`（6637 AD）、`fix/oa-cleanup3-20261219`（6640 cleanup3）、`fix/oa-beta-verify5-20261219`（6642 verify5）。
- 性质：只合 `beta`，不部署、不推 `main`；`beta` 只成功推一次；本报告另推 `fix/merge-oa-batch-ae-20261219`。
- 结算状态：已结算待合（报告支待合）；`beta` 已推进并回读。

## 0. Gate0

**PASS**

| 项 | 现场值 |
|---|---|
| hostname | `4d8bc25e14ba`（12 位 hex，仅记录，不作为沙箱证据） |
| `/work` | 存在；`df -h /work` → `overlay 108G 4.2G 104G 4% /`（可用 104G ≥ 20G） |
| 目标仓 | `git -C /work/one-agent rev-parse --is-inside-work-tree` → `true`（正面核验为 git 仓） |
| remote | `origin` → `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` |
| insteadOf | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof` → `https://github.com/`、`git@github.com:`；另有 `cnb.cool` 两条 |
| 磁盘 | 104G 可用（≥20G，通过） |

`/work` 与 checkout 均存在，未触发 insteadOf 手动注入分支；隔离 clone 经现有 rewrite 从 broker remote 拉取，未匿名直连 `github.com` 私仓，未读取、记录或回显任何凭据。hostname 仅记录，沙箱落点由上述正面条件核验。clone 为默认全量，未使用 `--no-filter`/`--unshallow`/`--find-object`。

## 1. 合前逐支核头 / 祖先 / 独有 / 冲突预判

合前 `git ls-remote origin` 相关原文（仅 heads，无凭据）：

```text
53d73f709869bb49b8491b81ae1206152a4c8fc6	refs/heads/beta
3d8916a7f36807b298528473e7fda14b2810f056	refs/heads/fix/merge-oa-batch-ad-20261219
112ec18c5a157c37e83e7d97a3686ce0465a0139	refs/heads/fix/oa-beta-verify5-20261219
c834a726cbb0640cfa1ea9cd88ff37dfeada8346	refs/heads/fix/oa-cleanup3-20261219
3a8c24422b27be5cdafda9020de4a05da7d85845	refs/heads/main
ls_remote_rc=0
```

| 源支 | 远端头 | 相对 beta 祖先关系 | 独有提交 | merge-base | 冲突预判 |
|---|---|---|---|---|---|
| AD `fix/merge-oa-batch-ad-20261219` | `3d8916a` | beta 是其祖先（`--is-ancestor beta AD` rc=0；反向 rc=1） | 1 | `53d73f7` | `merge-tree --write-tree` rc=0，树 `285f971` |
| verify5 `fix/oa-beta-verify5-20261219` | `112ec18` | 互非祖先（双向 rc=1） | 2 | `3a8c244` | `merge-tree --write-tree` rc=0，树 `fa60437` |
| cleanup3 `fix/oa-cleanup3-20261219` | `c834a72` | 互非祖先（双向 rc=1） | 2 | `3a8c244` | `merge-tree --write-tree` rc=0，树 `58d92ba` |

三支对 `beta` 的 `merge-tree` 预判均无冲突，故本批无跳过支。verify5 的 `083dfcf` 是“sync with origin/beta”提交，cleanup3 的 `2f899b2`/`c834a72` 是清理分类与结算报告；合并后净改动仅报告文件（见 §2）。

## 2. 合并结果

```text
$ git checkout -B fix/merge-oa-batch-ae-20261219 origin/beta
$ git merge --ff-only origin/fix/merge-oa-batch-ad-20261219
Updating 53d73f7..3d8916a
Fast-forward
 reports/merge-oa-batch-ad-20261219/report.md | 145 +++++++++++++++++++++++++++
merge_ad_rc=0

$ git merge --no-ff -m 'merge: fix/oa-beta-verify5-20261219 (report + beta sync) into beta [MERGE-OA-AE]' origin/fix/oa-beta-verify5-20261219
Merge made by the 'ort' strategy.
 reports/oa-beta-verify5-20261219/report.md | 58 ++++++++++++++++++++++++++++++
merge_verify5_rc=0

$ git merge --no-ff -m 'merge: fix/oa-cleanup3-20261219 (report only) into beta [MERGE-OA-AE]' origin/fix/oa-cleanup3-20261219
Merge made by the 'ort' strategy.
 cleanup-report.txt | 107 +++++++++++++++++++++++++++++++++++++++++++++++++++++
merge_cleanup3_rc=0
```

- 合后头：`38fcbebbfb838c50dc639dc1c4fea3086ca3dde0`。
- 相对合前 beta：`git rev-list --left-right --count origin/beta...HEAD` → `0\t7`（beta 无独有，新增 7 个提交：3 个源支提交 + 2 个报告提交 + 2 个 merge 提交）。
- 净改动面：`3 files changed, 310 insertions(+)`，仅 `cleanup-report.txt`、`reports/merge-oa-batch-ad-20261219/report.md`、`reports/oa-beta-verify5-20261219/report.md`。
- 无 `src/`、`public/`、UI 改动；前端守则不适用（未加副标题/说明/辅助标签）。

## 3. 合后构建与冒烟（真启动 + curl 判定 PASS）

| 检查 | 命令 | 结果 | 判定 |
|---|---|---|---|
| 依赖 | `npm ci --no-audit --no-fund` | rc=0（install-scripts 警告见 §7） | PASS |
| 构建 | `npm run build:wave3` | `✓ built in 19.84s`，rc=0 | PASS |
| Worker 真启动 | `./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 18935` | wrangler 4.162.0，`Ready on http://127.0.0.1:18935`（6s 内就绪） | PASS |
| HTTP `/` | `curl -s -o root.html -w 'http=%{http_code} size=%{size_download}' --max-time 30 http://127.0.0.1:18935/` | **http=200**（size=3249），rc=0；响应含 `<title>one-agent</title>` | PASS |
| HTTP 入口资产 | `curl -s -o /dev/null -w 'http=%{http_code} size=%{size_download}' --max-time 60 http://127.0.0.1:18935/assets/wave3-app-DqWKKpuX.js` | **http=200**（size=6726971），rc=0 | PASS |
| 停止复核 | 终止 wrangler 后再 curl | http=`000`，rc=7（连接失败）；端口 18935 已释放 | PASS |

原文摘录（脱敏）：

```text
$ npm ci --no-audit --no-fund
npm_ci_rc=0

$ npm run build:wave3
public/assets/wave3-app-DqWKKpuX.js   6,719.67 kB │ gzip: 2,815.97 kB
✓ built in 19.84s
build_rc=0

$ ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 18935
⛅️ wrangler 4.162.0
[wrangler:info] Ready on http://127.0.0.1:18935

$ curl ... http://127.0.0.1:18935/
root http=200 size=3249
curl_root_rc=0

$ curl ... http://127.0.0.1:18935/assets/wave3-app-DqWKKpuX.js
asset http=200 size=6726971
curl_asset_rc=0

（终止后）
after_stop http=000
curl_after_stop_rc=7
port 18935 released
```

判定：**PASS**（模块：Worker 入口/静态资产服务；确切命令如上；结果原文已脱敏，无凭据）。本批仅报告文件变更，未改运行时代码；仓库 `package.json` 的 `test` 为占位脚本，故以 build + wrangler 真启动 HTTP 冒烟为验收。

## 4. 推送与回读（beta 只成功推一次）

| 步骤 | 结果 |
|---|---|
| 推前复核 `git ls-remote origin refs/heads/beta refs/heads/main` | `53d73f7...\trefs/heads/beta`；`3a8c244...\trefs/heads/main` |
| `git push origin HEAD:beta` | **rc=0，一次成功**：`53d73f7..38fcbeb  HEAD -> beta` |
| 回读 `git ls-remote origin refs/heads/beta refs/heads/main` | `38fcbeb...\trefs/heads/beta`；`3a8c244...\trefs/heads/main`（未动） |

`beta` 仅一次成功推送，无 force push；`main` 未推、未改；未部署。

## 5. 源支删除与复核

| 支 | 尝试 | 结果 |
|---|---|---|
| `fix/merge-oa-batch-ad-20261219` | `git push origin --delete` | **rc=0**：`- [deleted]` |
| `fix/oa-beta-verify5-20261219` | 同上 | **rc=0**：`- [deleted]` |
| `fix/oa-cleanup3-20261219` | 同上 | **rc=0**：`- [deleted]` |
| 复核 | `git ls-remote origin` 三支 | rc=0，均无输出（三支均已不存在） |

无 403；**403 清单为空**。

## 6. 报告支推送

合后先在 `38fcbeb` 推送一次 checkpoint 到 `fix/merge-oa-batch-ae-20261219`（rc=0，`ls-remote` 回读同头）。本报告提交在 checkpoint 之上，随后再次推送该支；推送后以 `git ls-remote origin refs/heads/fix/merge-oa-batch-ae-20261219` 自核头。`beta` 不再二次推送。

## 7. 新问题

- **无**（未发现阻碍性新问题或不一致项）。
- 非阻断记录：`npm ci` 对 `esbuild`/`workerd` 给出 install-scripts 未执行警告；build 与 wrangler 真启动均正常。wrangler 本地日志出现一条 `d1 write failed ... no such table: logs`，原因是本地 D1 未执行 `schema.sql` 初始化，不是本批报告改动引入；HTTP `/` 与入口资产均 200，判定不受影响。
