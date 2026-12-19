# one-agent merge 批 L 结算报告

fix/merge-oa-batch-l-20261219 MERGE-OA-BATCH-L-DONE

- 仓库：`one-agent`
- marker：`MERGE-OA-BATCH-L-DONE`
- 隔离目录：`/work/merge-oa-batch-l-iso-20261219-060620-14406`（worktree，唯一后缀；会话迁移前为 `...-051911-4703`）
- 会话临时目录：`/tmp/lane-merge-oa-batch-l-20261219-060620-14406`
- 性质：只合 `beta`，不部署、不推 `main`；本报告另推 `fix/merge-oa-batch-l-20261219`。

## 0. Gate0

**PASS**

| 项 | 现场值 |
|---|---|
| hostname | `6664fedd80f4`（12 位 hex，仅记录，不作为沙箱证据） |
| `/work` | 存在 |
| 目标仓 | `git -C /work/one-agent rev-parse --show-toplevel` → `/work/one-agent`（正面核验为 git 仓） |
| insteadOf | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof` → `https://github.com/`、`git@github.com:`；另有 cnb 两条 |
| credential helper | `credential.helper=!cred-git-helper`（只查键名，未打印/读取任何凭据值） |
| 磁盘 | overlay 108G，可用约 104G（≥20G） |

## 1. 逐支核头 / 祖先 / 独有 / 冲突预判

合前 `git ls-remote origin refs/heads/beta refs/heads/main refs/heads/fix/oa-beta-promote-verify-20261219` 原文：

```text
df4e0f4b734b538e26e4ce6f85d7d892aec6bdb5	refs/heads/beta
3661f0afe4eb3bbad00a1cb3d7aa39e453a76973	refs/heads/fix/oa-beta-promote-verify-20261219
3a8c24422b27be5cdafda9020de4a05da7d85845	refs/heads/main
```

| 候选 | 对应支 | 头 | beta 是否祖先 | `beta..src` 独有 | 结论 |
|---|---|---|---|---|---|
| 6488 oa-beta-promote-verify 报告 | `fix/oa-beta-promote-verify-20261219` | `3661f0a` | **NO** | 1 | 合入 |
| 6473 merge-K 报告 | 无独立支；merge-K 结算提交即 beta 头 | `df4e0f4` | **YES** | 0 | no-op，入清理清单 |
| 6457 oa-beta-verify-next 报告 | `fix/oa-beta-verify-next-20261219`（支已在批 K 后删除） | 历史头 `8580770` | **YES** | 0 | no-op，入清理清单 |

- 独有内容：`git diff --stat beta...3661f0a` → `reports/oa-beta-promote-verify-20261219.md | 172 +`（仅 1 个报告文件）。
- 冲突预判：`git merge-tree --write-tree beta 3661f0a` → tree `82dd06085f9962363f96d30dcf8a788d3b164a04`，`rc=0`，无冲突。
- 清理清单（祖先 no-op，≤5）：`fix/oa-beta-verify-next-20261219@8580770`（远端已不存在）、merge-K 结算 `df4e0f4`（在 beta 上，无支可删）。

## 2. 合并结果

```text
$ git merge --no-ff origin/fix/oa-beta-promote-verify-20261219 -m "merge: OA batch L - ... [MERGE-OA-BATCH-L-DONE]"
Merge made by the 'ort' strategy.
 reports/oa-beta-promote-verify-20261219.md | 172 +++++++++++++++++++++
 1 file changed, 172 insertions(+)
```

- 合并提交：`80ab8b4d45330ef6a63f28ad09d1e972532a562e`
- 父提交：`df4e0f4`（beta）+ `3661f0a`（源报告支）
- tree：`82dd06085f9962363f96d30dcf8a788d3b164a04`（与合前 merge-tree 预判一致）
- 相对合前 beta：仅 `reports/oa-beta-promote-verify-20261219.md`，+172 行；无 `src/`、`public/`、UI 改动。

## 3. 构建与冒烟

模块：**Worker 本地真启动（wrangler local）+ 静态 assets 关键路径**。

| 检查 | 命令 | 结果原文（脱敏） | 判定 |
|---|---|---|---|
| 依赖 | `npm ci --no-audit --no-fund` | `added 271 packages`，rc=0 | PASS |
| 构建 | `npm run build:wave3` | `✓ built in 21.37s`，rc=0 | PASS |
| bundle 新鲜度 | 入口解析 + `sha256sum` | entry `assets/wave3-app-DqWKKpuX.js`；`4adcfbcc1796e9e4c2d0161a3ad30514a1df3020cf660c92159eb1df06af8f56`（与已核新鲜值一致） | PASS |
| Worker 启动 | `wrangler dev --port 18743 --ip 127.0.0.1 --local --persist-to <tmp>/wrangler-state` | `[wrangler:info] Ready on http://127.0.0.1:18743` | PASS |
| HTTP 关键页 | `curl -o /dev/null -w '%{http_code}'` | `/` 200、`/logs.html` 200、`/sandbox` 200、`/preview` 200、`/container` 200、`/robots.txt` 200、`/favicon.1e6bda1f.ico` 200 | PASS |
| 接口 | `curl /api/logs/health` | 首跑 **503**（全新本地 D1 无 logs 表）；`wrangler d1 execute one-agent-logs --local --file=schema.sql -y` 后 **200**：`{"ok":true,"service":"one-agent-logs","schema":1,"d1":true,"kv":true,...}` | PASS |

判定：**PASS**（真启动 + 真接口调用；503 为本地 D1 初始无表，建表后 200，不是代码回归）。

补充全量套件（非冒烟判据，仅供对账）：合前 beta `df4e0f4` 上 `node --test` 94 个文件 → `# tests 683 / pass 676 / fail 5 / cancelled 1 / skipped 1`。5 个 fail 均为 harness/环境而非产品回归：4 个因 `OA_REPO_ROOT` 指向未复制 `public/`+fixtures 的编译输出目录（改指仓库根后 4 文件 33/33 pass），1 个 compaction 默认 60s 超时（240s 下 7/7 pass），mcp_kv_wiring 需 cwd=仓库根（5/5 pass）。合后套件跑在会话迁移中丢失，未声称完成。

## 4. 推送与回读

只向 `beta` push 一次：

```text
$ git push origin beta:beta
df4e0f4..80ab8b4  beta -> beta      # rc=0
$ git ls-remote origin refs/heads/beta
80ab8b4d45330ef6a63f28ad09d1e972532a562e	refs/heads/beta
```

`main` 未推、未改。

## 5. 源支删除尝试清单

| 支 | 尝试 | 结果 |
|---|---|---|
| `fix/oa-beta-promote-verify-20261219` | 1 次 `git push origin --delete` | 已执行；回读 `ls-remote` 该支**不存在**（命令日志因会话迁移丢失，rc 未能留档） |
| `fix/oa-beta-verify-next-20261219` | 未重试 | 远端本已不存在（批 K 合入后删除） |
| merge-K 报告 | 无支可删 | 结算提交 `df4e0f4` 已在 beta 上 |

## 6. beta/main 头与 beta 提升定版建议

- `beta` = `80ab8b4`；`main` = `3a8c244`。
- `main` 是 `beta` 祖先：`merge-base --is-ancestor main beta` → YES；`rev-list --left-right --count main...beta` → `0 784`（main 落后 0、beta 领先 784）。
- 提升建议：**FF 可行（GO）**，但仍建议走既有 beta→main PR/发布流程，并做一次部署前 preflight + 可回滚记录。
- 定版建议：仓内 `package.json` 现为 `1.0.0` 且无 tag。beta 相对 main 含 784 个提交（大量 feat/fix），建议提升时定版 **1.1.0**（minor）并打 tag；若发布流程只接受 patch，则退化为 **1.0.1**。最终版本号由发布负责人确认。
- 本 lane **只合 beta，未部署**。

## 7. 新问题

- 会话两次因 gateway 错误迁移，隔离 worktree 的 `.git` 未随快照保留；已从 `origin/beta` 重建，并用 merge-tree tree OID（`82dd060`）与迁移前结果对账一致。非仓库问题。
- `npm ci` 在 npm 11 下提示 4 个 install scripts 未自动执行（esbuild/workerd 等）；本次 build 与 wrangler 实测可用，但建议后续 lane 显式批准或固定 npm 配置。
- 全量套件 harness 有两处可改进：应把 `public/` 与 `tests/fixtures/` 复制进 `OUT`（或让测试回退到仓库根），并给 compaction 类长测试设置 ≥240s 超时。均为测试基建问题，非本批代码回归。
