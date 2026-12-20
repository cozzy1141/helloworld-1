# one-agent merge 批 BH 结算报告

- lane：`fix/merge-oa-batch-bh-20261220` `MERGE-OA-BH-DONE`
- repo：`one-agent`
- 日期：2026-12-20（任务标记；UTC 实际时钟）
- 隔离目录：`/work/one-agent-lane-merge-oa-batch-bh-20261220`（唯一后缀，独立 clone）
- 会话临时目录：`/tmp/lane-merge-oa-batch-bh-20261220/`（build/wrangler 日志与 dry-run 输出）
- 本批范围：合 `6963 merge-BG` 报告支 `fix/merge-oa-batch-bg-20261220` 到 `beta`；合后 build + wrangler 冒烟。
- 性质：只合 `beta`，不部署、不推 `main`；`beta` 只成功推一次。

## 0. Gate0（正面条件逐项核验）

| 项 | 实测 | 判定 |
|---|---|---|
| 宿主 | `4200640a3a51`（12 位 hex；仅记录，不单独作为沙箱证明） | 记录 |
| `/work` 存在 | `ls -ld /work` → `drwxr-xr-x 32 root root 4096 Dec 20 04:43 /work` | PASS |
| `/work/one-agent` 为 git 仓 | 含 `.git` 与完整工作区 | PASS |
| remote 指向 broker | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| insteadOf 注入 | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/`（另有 `git@github.com:`、cnb 两条） | PASS |
| 凭据 helper | `credential.helper=!cred-git-helper` | PASS |
| 磁盘 | `df -h /work` → overlay 可用 `98G`（≥20G） | PASS |

`insteadOf` 与 credential helper 均已存在，无需手动补 rewrite；未匿名直连 `github.com` 私仓，未读/回显任何真实密钥。

## 1. 合前核头 / 祖先 / 独有 / 冒烟节 / 冲突预判

`git ls-remote --heads origin` 实取：**`fix/merge-oa-batch-bg-20261220` 在 origin 不存在**（全部 18 个 heads 中无该支；亦无其它 `batch-bg`/`batch-bh` 支）。

| 源支 | 头（ls-remote） | 是否 beta 祖先 | 相对 beta 独有 | 冒烟节 | 冲突预判 |
|---|---|---|---:|---|---|
| `fix/merge-oa-batch-bg-20261220`（6963） | 不存在 | 末次已知头 `64585617ad2a09cd7497fae6017b38b287ffb436`：是（`git merge-base --is-ancestor` rc=0） | 0（`git rev-list --count origin/beta..6458561` = 0） | 有（`reports/merge-oa-batch-bg-20261220/report.md` §3：build + wrangler dry-run PASS） | 无合并面，无冲突 |

- `beta` 合前头：`68a41a356c0b408975ab1cb458d7134180893779`（含 `68a41a3`：`MERGE-OA-BG-DONE` 报告）。
- `main` 合前头：`3a8c24422b27be5cdafda9020de4a05da7d85845`（未触碰）。
- 结论：BG 支已被合入并删除，末次已知头已完全含于 `beta`；本批为 no-op，无新提交可合，不缺冒烟节。

## 2. 合并结果

**未执行合并**：源支不存在，且其末次已知头 `6458561` 已是 `beta` 祖先（no-op）。未强解任何冲突，未合任何冲突支。

## 3. 冒烟（模块 + 确切命令 + 结果原文脱敏含 rc）

隔离目录 `/work/one-agent-lane-merge-oa-batch-bh-20261220`，临时输出写 `/tmp/lane-merge-oa-batch-bh-20261220/`。本批无代码改动（纯 no-op + 报告），仍按要求真跑 build + wrangler。

| 模块 | 确切命令 | 结果（原文脱敏） | rc |
|---|---|---|---:|
| 依赖安装 | `npm ci` | 完成；`npm warn install-scripts`（esbuild/workerd/protobufjs 等 postinstall 未批准警告） | 0 |
| wave3 前端构建 | `npm run build:wave3`（`vite build --config vite.config.ts`） | `✓ built in 1m 13s`；入口 `public/assets/wave3-app-DqWKKpuX.js`；仅有 chunk >500kB 警告 | 0 |
| wrangler 版本 | `npx wrangler --version` | `4.162.0` | 0 |
| Worker 打包冒烟 | `npx wrangler deploy --dry-run --outdir /tmp/lane-merge-oa-batch-bh-20261220/wrangler-dryrun` | `Read 164 files from the assets directory`；`Total Upload: 176.01 KiB / gzip: 50.14 KiB`；KV/D1/ASSETS/环境变量绑定全部解析；`--dry-run: exiting now.` | 0 |

判定：**PASS**。非仅 unit/build：wrangler 实际读取 `wrangler.toml`、打包 Worker 与静态资产并解析全部绑定（dry-run，不上传、不部署）。

## 4. 推送（beta 只成功推一次）

| 步骤 | 结果 |
|---|---|
| 推前复核 `ls-remote` | `beta=68a41a356c0b408975ab1cb458d7134180893779`；`main=3a8c24422b27be5cdafda9020de4a05da7d85845` |
| 推送命令 | `git push origin HEAD:beta`（本批唯一一次 push；fast-forward，含本报告提交） |
| 回读 | 推送后 `git ls-remote --heads origin beta main` 自核；`main` 不变 |

无 force push、未部署、未推 `main`。

## 5. 源支删除尝试与结果

| 源支 | 命令 | 结果 |
|---|---|---|
| `fix/merge-oa-batch-bg-20261220` | `git push --force-with-lease=refs/heads/fix/merge-oa-batch-bg-20261220:6458561… origin --delete fix/merge-oa-batch-bg-20261220` | **rc=1**：`error: unable to delete 'fix/merge-oa-batch-bg-20261220': remote ref does not exist`；即已被删除，无需保留 |

**本轮 403 清单：无。** `main`/`beta` 为保护支，未尝试删除。

## 6. 新问题

无。（源支已不存在属合并完成后的正常删除；末次已知头已为 `beta` 祖先，未发现遗漏提交。）

## 7. 结算

`MERGE-OA-BH-DONE` | `fix/merge-oa-batch-bg-20261220` 不存在，末次已知头 `6458561` 已为 `beta` 祖先（no-op） | `beta`@`68a41a3` | build + wrangler dry-run 冒烟 PASS | 源支已删（删除尝试 rc=1 remote ref does not exist） | 新问题：无

MERGE-OA-BH-DONE
