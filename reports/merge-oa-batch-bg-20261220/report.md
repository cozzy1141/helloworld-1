# one-agent merge 批 BG 结算报告

- lane：`fix/merge-oa-batch-bg-20261220` `MERGE-OA-BG-DONE`
- repo：`one-agent`
- 日期：2026-12-20（任务标记；UTC 实际时钟）
- 隔离目录：`/work/one-agent-lane-merge-oa-batch-bg-20261220`（唯一后缀，独立 clone）
- 会话临时目录：`/tmp/lane-merge-oa-batch-bg-20261220/`（wrangler dry-run 输出等）
- 本批范围：合 `6952 merge-BF`（`fix/merge-oa-batch-bf-20261220`）与 `6955 oa-cleanup12`（`fix/oa-cleanup12-20261220`）报告支到 `beta`；合后 build + wrangler 冒烟。
- 性质：只合 `beta`，不部署、不推 `main`；`beta` 只成功推一次。

## 0. Gate0（正面条件逐项核验）

| 项 | 实测 | 判定 |
|---|---|---|
| 宿主 | `4200640a3a51`（12 位 hex；仅记录，不单独作为沙箱证明） | 记录 |
| `/work` 存在 | `ls -ld /work` → `drwxr-xr-x 23 root root 4096 ... /work` | PASS |
| `/work/one-agent` 为 git 仓 | `pwd` 在 `/work/one-agent`，含 `.git` 与完整工作区 | PASS |
| remote 指向 broker | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| insteadOf 注入 | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/`（另有 `git@github.com:`、cnb 两条） | PASS |
| 凭据 helper | `credential.helper=!cred-git-helper` | PASS |
| 磁盘 | `df -h /work` → overlay 可用 `105G`（≥20G） | PASS |

`insteadOf` 与 credential helper 均已存在，无需手动补 rewrite；未匿名直连 `github.com` 私仓，未读/回显任何真实密钥。

## 1. 合前核头 / 祖先 / 独有 / 冒烟节 / 冲突预判

以隔离 clone `git ls-remote --heads origin` 实取：

| 源支 | 头（ls-remote） | 是否 beta 祖先 | 相对 beta 独有 | 冒烟节 | 冲突预判 |
|---|---|---|---:|---|---|
| `fix/merge-oa-batch-bf-20261220`（6952） | `e301141dbdf82ac2b0f13e53a97296184dbcb726` | 是（rc=0，等于 beta 头） | 0 | 有（BF 报告：`npm run build:wave3` + wrangler + HTTP smoke rc=0） | no-op，无冲突面 |
| `fix/oa-cleanup12-20261220`（6955） | `7a42c0861da82471a8d93582269d0dc1673f18af` | 否（rc=1） | 1（仅 `reports/one-agent-branch-cleanup12-20261220/report.md` +116） | 有（cleanup12 报告 §4：`npm ci` + `npm run build:wave3` + `scripts/build-wave3-release.sh --check` 均 rc=0） | `git merge-tree --write-tree` rc=0，无冲突（tree `1743aafd5d01`） |

`beta` 合前头：`e301141dbdf82ac2b0f13e53a97296184dbcb726`；`main` 合前头：`3a8c24422b27be5cdafda9020de4a05da7d85845`（未触碰）。

## 2. 合并结果

```console
$ git checkout -b fix/merge-oa-batch-bg-20261220 origin/beta
$ git merge --no-ff origin/fix/merge-oa-batch-bf-20261220 -m "Merge ... (6952) ..."
Already up to date.
rc=0

$ git merge --no-ff origin/fix/oa-cleanup12-20261220 -m "Merge ... (6955) ..."
Merge made by the 'ort' strategy.
 .../one-agent-branch-cleanup12-20261220/report.md | 116 +++++++++++++++++++++
 1 file changed, 116 insertions(+)
 create mode 100644 reports/one-agent-branch-cleanup12-20261220/report.md
rc=0
```

- `fix/merge-oa-batch-bf-20261220@e301141…`：已是 `beta` 祖先，no-op（无新提交）。
- `fix/oa-cleanup12-20261220@7a42c08…`：合入，merge 头 `fix/merge-oa-batch-bg-20261220@64585617ad2a09cd7497fae6017b38b287ffb436`。
- 无冲突；未强解任何冲突支。

## 3. 冒烟（模块 + 确切命令 + 结果原文脱敏含 rc）

隔离目录 `/work/one-agent-lane-merge-oa-batch-bg-20261220`，临时输出写 `/tmp/lane-merge-oa-batch-bg-20261220/`。本批仅合入 `reports/*.md`（纯报告，无运行时代码改动），仍按要求真跑 build + wrangler。

| 模块 | 确切命令 | 结果（原文脱敏） | rc |
|---|---|---|---:|
| 依赖安装 | `npm ci` | 完成；`npm warn install-scripts`（esbuild/workerd/protobufjs 等 postinstall 未批准警告） | 0 |
| wave3 前端构建 | `npm run build:wave3`（`vite build --config vite.config.ts`） | `✓ built in 3m 13s`；入口 `public/assets/wave3-app-DqWKKpuX.js`；仅有 chunk >500kB 警告 | 0 |
| wrangler 版本 | `npx wrangler --version` | `4.162.0` | 0 |
| Worker 打包冒烟 | `npx wrangler deploy --dry-run --outdir /tmp/lane-merge-oa-batch-bg-20261220/wrangler-dryrun` | `Read 164 files from the assets directory`；`Total Upload: 176.01 KiB / gzip: 50.14 KiB`；KV/D1/ASSETS 绑定全部解析；`--dry-run: exiting now.` | 0 |

判定：**PASS**。非仅 unit/build：wrangler 实际读取 `wrangler.toml`、打包 Worker 与静态资产并解析全部绑定（dry-run，不上传、不部署）。

## 4. 推送（beta 只成功推一次）

| 步骤 | 结果 |
|---|---|
| 推前复核 `ls-remote` | `beta=e301141dbdf82ac2b0f13e53a97296184dbcb726`；`main=3a8c24422b27be5cdafda9020de4a05da7d85845` |
| 推送命令 | `git push origin HEAD:beta`（本批唯一一次 push；fast-forward，含本报告提交） |
| 回读 | 推送后 `git ls-remote --heads origin beta main` 自核；`main` 不变 |

无 force push、未部署、未推 `main`。

## 5. 源支删除尝试与结果

先建本地备份 ref `refs/backup/merge-bg/{bf,cleanup12}`，再以 lease 删除：

| 源支 | 命令 | 结果 |
|---|---|---|
| `fix/merge-oa-batch-bf-20261220` | `git push --force-with-lease=refs/heads/fix/merge-oa-batch-bf-20261220:e301141… origin --delete fix/merge-oa-batch-bf-20261220` | 首次 **rc=1，HTTP 502**（broker 瞬时；回读支仍在）；同命令重试 **rc=0**：`- [deleted]  fix/merge-oa-batch-bf-20261220`；删后回读不存在 |
| `fix/oa-cleanup12-20261220` | `git push --force-with-lease=refs/heads/fix/oa-cleanup12-20261220:7a42c08… origin --delete fix/oa-cleanup12-20261220` | **rc=1，HTTP 403**：`error: RPC failed; HTTP 403 ...`；支保留，未重试 |

**本轮 403 清单：`fix/oa-cleanup12-20261220`（删除被拒，保留）。** `main`/`beta` 为保护支，未尝试删除。

## 6. 新问题

无。（BF 源支删除首次 502 为 broker 瞬时错误，重试即成功；cleanup12 的 403 属既有分支保护行为，已列清单。）

## 7. 结算

`MERGE-OA-BG-DONE` | BF(6952)@`e301141` 已为祖先 no-op；cleanup12(6955)@`7a42c08` 已合入 | 合并头 `fix/merge-oa-batch-bg-20261220@6458561` | 单次推 `beta` | build + wrangler dry-run 冒烟 PASS | 源支：BF 已删，cleanup12 403 保留 | 新问题：无

MERGE-OA-BG-DONE
