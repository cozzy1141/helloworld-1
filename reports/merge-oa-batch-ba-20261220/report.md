# one-agent merge 批 BA 结算报告

- lane：`fix/merge-oa-batch-ba-20261220` `MERGE-OA-BA-DONE`
- 日期：2026-12-20（任务标记；UTC 实际时钟 2026-12-20T00:0xZ）
- 隔离目录：`/work/merge-oa-ba-20261220-489f`（唯一后缀，git worktree）；会话临时目录：`/tmp/oa-merge-ba-dsp-20261220-489f802b1fdd`（wrangler 日志等）
- 本批范围：合已结算 `fix/merge-oa-batch-az-20261220`（lane6898 报告，头 `ca4e210`）入 `beta`。
- 性质：只合 `beta`，不部署、不推 `main`；`beta` 只成功推一次。

## 0. Gate0（正面条件逐项核验）

| 项 | 实测 | 判定 |
|---|---|---|
| 宿主 | `afbe9b6af194`（12 位 hex；仅记录，不单独作为沙箱证明） | 记录 |
| `/work` 存在 | `ls -la /work` 正常列出（`/` 根目录非 `/work`，按 `/work` 条件正面核验） | PASS |
| `/work/one-agent` 为 git 仓 | `git rev-parse --is-inside-work-tree` → `true` | PASS |
| remote 指向 broker | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| insteadOf 注入 | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/`（另有 `git@github.com:`、cnb） | PASS |
| 凭据 helper | `credential.helper=!cred-git-helper` | PASS |
| 磁盘 | `df -h /work` → overlay 可用 `101G` ≥ 20G | PASS |

`insteadOf` 已存在，无需手动补 rewrite；未匿名 clone 私仓，未读/回显任何真实密钥。

## 1. 合前核头 / 祖先 / 独有 / 冲突预判

以隔离工作树 `git fetch origin beta fix/merge-oa-batch-az-20261220` 实取：

| 项 | 实测 |
|---|---|
| `beta` 头 | `d41f39bdf635d16142e1c6f18e9bbf36fcbca09d` |
| 源支头 | `ca4e21068d6281307bfecd3bc472cb5d9e815c6d` |
| 源支是否已为 beta 祖先 | 否（`merge-base --is-ancestor` 非零）→ 需合并 |
| 源支独有提交 | 1（`ca4e210` docs(report) merge batch AZ ... [MERGE-OA-AZ-DONE]） |
| beta 独有提交（相对源支） | 0（merge-base == beta 头 `d41f39b`，可 fast-forward） |
| 源支改动 | 仅 `reports/merge-oa-batch-az-20261220/report.md` +96（报告支） |
| 报告冒烟节 | 有（AZ 报告 §3：npm ci + build + wrangler HTTP） |
| 冲突预判 | 单文件新增于 `reports/`，无交集 → 预期无冲突 |

## 2. 合并结果

```text
$ git merge --no-ff origin/fix/merge-oa-batch-az-20261220 \
    -m "merge: fix/merge-oa-batch-az-20261220 (merge batch AZ settlement report, report-only) into beta [MERGE-OA-BA]"
Merge made by the 'ort' strategy.
 reports/merge-oa-batch-az-20261220/report.md | 96 ++++++++++++++++++++++++++++
 1 file changed, 96 insertions(+)
 create mode 100644 reports/merge-oa-batch-az-20261220/report.md
```

合后 `beta` 头（推送前）：`01ad0237d0ec9342b470996b350e38bf6fc503a1`。无冲突。

## 3. 冒烟（模块 + 确切命令 + 结果原文脱敏含 rc）

`TMPDIR=/tmp/oa-merge-ba-dsp-20261220-489f802b1fdd`，隔离目录 `/work/merge-oa-ba-20261220-489f`。

| 模块 | 确切命令 | 结果（原文脱敏） | rc |
|---|---|---|---:|
| 依赖安装 | `npm ci` | 完成；`4 packages have install scripts not yet covered by allowScripts`（esbuild/workerd/protobufjs 警告） | 0 |
| 前端构建 | `npm run build:wave3`（`vite build --config vite.config.ts`） | `✓ built in 3m 30s`；入口 `public/assets/wave3-app-DqWKKpuX.js` 已输出 | 0 |
| Worker 真启动 | `./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 21950` | `⛅️ wrangler 4.162.0`；`[wrangler:info] Ready on http://127.0.0.1:21950` | 0 |
| HTTP `/` | `curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:21950/` | `http_code=200` | 0 |
| HTTP `/index.html` | 同上 `/index.html` | `http_code=200` | 0 |
| HTTP `/health` | 同上 `/health` | `http_code=404`（无该路由，记录） | 0 |
| 停止复核 | 对 wrapper `kill -TERM` 后仍 200（子进程存活）；再 `pkill -TERM` 全进程树（wrangler/workerd）后 `curl --max-time 3` | `curl: (7) Failed to connect`；`curl_after_kill_rc=7`，端口已无监听 | 7 |

判定：**PASS**（HTTP 功能）。本批仅新增 `reports/*.md`（纯报告，无运行时代码改动），仍按要求真跑安装 + 构建 + wrangler 真启动并真调用关键路径。

## 4. 推送与回读（beta 只成功推一次）

| 步骤 | 结果 |
|---|---|
| 推前 `ls-remote` | 首次遇 broker `522`（瞬时）；重试 rc=0：`beta=d41f39b...`；`main=3a8c244...`；源支 `ca4e210...` |
| `git push origin HEAD:beta` | **rc=0，一次成功**：`d41f39b..01ad023  HEAD -> beta` |
| 回读 `ls-remote` | `beta=01ad0237d0ec9342b470996b350e38bf6fc503a1`；`main=3a8c24422b27be5cdafda9020de4a05da7d85845`（未动） |

无 force push、未部署、未推 `main`。

## 5. 源支删除尝试与 403 清单

| 源支 | 命令 | 结果 |
|---|---|---|
| `fix/merge-oa-batch-az-20261220` | `git push --force-with-lease=refs/heads/fix/merge-oa-batch-az-20261220:ca4e210... origin --delete fix/merge-oa-batch-az-20261220` | **rc=0**：`- [deleted]  fix/merge-oa-batch-az-20261220` |

删除后回读：该支不存在。**本轮 403 清单：无。** 已知历史 403 三支沿用 `OA-CLEANUP11` 报告，未重试。`main`/`beta` 为保护支，未尝试删除。

## 6. 前端守则

无前端代码改动（仅合入 `reports/*.md`），未新增副标题/说明标签。

## 7. 新问题

- broker `ls-remote` 首次返回 HTTP `522`，同一命令重试即 rc=0；判为瞬时网关错误，无代码影响，记录备查。

## 8. 结算

`MERGE-OA-BA-DONE` | 已合 `fix/merge-oa-batch-az-20261220`（报告支，冒烟节齐备）并单次推 `beta=01ad023` | 源支删除 rc=0 | npm ci + build + wrangler HTTP 冒烟 PASS | 新问题：broker 瞬时 522（重试通过） | lane 分支头以推送后 `ls-remote` 自核为准。
