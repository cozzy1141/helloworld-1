# one-agent merge 批 N 结算报告

fix/merge-oa-batch-n-20261219 MERGE-OA-BATCH-N-DONE

- 仓库：`one-agent`
- marker：`MERGE-OA-BATCH-N-DONE`
- 隔离目录：`/work/oa-merge-ny121907021217060`（唯一后缀 `ny121907021217060`）
- 会话临时目录：`/tmp/oa-merge-ny121907021217060`
- 性质：只合 `beta`，不部署、不推 `main`；本报告另推 `fix/merge-oa-batch-n-20261219`。

## 0. Gate0

**PASS**

| 项 | 现场值 |
|---|---|
| hostname | `30fde9a6bf81`（12 位 hex，仅记录，不作为沙箱证据） |
| 控制面核验 | 非 `hcss-ecs-47d5`；`/work` 存在（workspace_info 显示控制面 `hcss-ecs-47d5`、执行面 `/work/one-agent`） |
| 目标仓 | `git -C /work/one-agent rev-parse --show-toplevel` → `/work/one-agent`（正面核验为 git 仓） |
| remote | `origin` → `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` |
| insteadOf | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof` → `https://github.com/`、`git@github.com:`；另有 cnb 两条 |
| 租约 | `BRIDGE_CRED_LEASE=lease-cred-one-agent-20261216`，lane `f70e1f7f`（环境变量键值，未读取凭据） |
| 磁盘 | overlay 108G，可用约 104G（≥20G） |

## 1. 合前逐支核头 / 祖先 / 独有 / 冲突预判

合前 `git ls-remote --heads origin` 相关原文：

```text
836683b5d8ca6cf984cb8e4df7336d762132d39e	refs/heads/beta
b9842440274777cd505a78b4de664327a3cd3805	refs/heads/fix/merge-oa-batch-m-20261219
```

| 候选 | 头 | 与任务指定 | beta 是否祖先 | `beta..src` 独有 | 结论 |
|---|---|---|---|---|---|
| batch M 结算报告 | `fix/merge-oa-batch-m-20261219` @ `b984244` | **一致**（任务指定 @b984244） | **YES**（`beta`→`src`） | 1 个提交 | FF 合入 |

- 方向核验：`merge-base --is-ancestor origin/beta origin/fix/merge-oa-batch-m-20261219` → **YES**；反向（src→beta）→ **NO**。
- 独有内容：`git rev-list --left-right --count beta...src` → `0 1`；`git diff --stat beta...src` → `reports/merge-oa-batch-m-20261219/report.md | 104 +`，`1 file changed, 104 insertions(+)`；`--name-status` 仅 `A reports/merge-oa-batch-m-20261219/report.md`。
- 源报告冒烟节核验：`reports/merge-oa-batch-m-20261219/report.md` §3 存在，含 `npm run build:wave3`、`wrangler dev --local` 真启动、`curl` 关键页（`/` 200）。**未缺冒烟节，不触发“缺冒烟退回不合”。**
- 冲突预判：beta 是源支祖先，属 FF，无冲突面；实际 `git merge --ff-only` 成功（见 §2）。

## 2. 合并结果

```text
$ git worktree add -b beta /work/oa-merge-ny121907021217060 origin/beta
$ git merge --ff-only b9842440274777cd505a78b4de664327a3cd3805
Updating 836683b..b984244
Fast-forward
 reports/merge-oa-batch-m-20261219/report.md | 104 ++++++++++++++++++++++++++++
 1 file changed, 104 insertions(+)
 create mode 100644 reports/merge-oa-batch-m-20261219/report.md
```

- 合后 `beta` 头：`b9842440274777cd505a78b4de664327a3cd3805`（Fast-forward，无合并提交）。
- 相对合前 beta 仅新增 1 个报告文件；无 `src/`、`public/`、UI 改动，前端守则不适用（未加副标题/说明标签）。

## 3. 合后构建与冒烟

| 检查 | 命令 | 结果 | 判定 |
|---|---|---|---|
| 依赖 | `npm ci --no-audit --no-fund` | `added 271 packages in 15s`，rc=0 | PASS |
| 构建 | `npm run build:wave3` | `✓ built in 21.25s`，rc=0 | PASS |
| Worker 真启动 | `./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 8793`（wrangler 4.162.0） | `[wrangler:info] Ready on http://127.0.0.1:8793` | PASS |
| HTTP `/` | `curl -s -o root.html -w '%{http_code}' http://127.0.0.1:8793/` | **HTTP 200**（3249B） | PASS |

判定：**PASS**。冒烟后已终止本地 worker；再请求返回 `000`（连接失败），确认进程已停。

## 4. 推送与回读（beta 只推一次）

```text
$ git push origin beta:beta
   836683b..b984244  beta -> beta      # rc=0
$ git ls-remote origin refs/heads/beta
b9842440274777cd505a78b4de664327a3cd3805	refs/heads/beta
```

`beta` 仅推送一次；`main` 未推、未改。

## 5. 源支删除尝试与复核

| 支 | 尝试 | 结果 |
|---|---|---|
| `fix/merge-oa-batch-m-20261219` | 1 次 `git push origin --delete` | **rc=0**；输出 `- [deleted] fix/merge-oa-batch-m-20261219` |
| 复核 | `git ls-remote origin refs/heads/fix/merge-oa-batch-m-20261219` | 无输出（支已不存在） |

## 6. 报告支推送三态

判定规则：

- **态 1（新建）**：推送前远端不存在，推送创建成功。
- **态 2（FF 更新）**：推送前远端已存在且为本地祖先，快进更新成功（不 force）。
- **态 3（异头拒绝）**：推送前远端已存在且异头，不 force，保留远端并报告。

现场（如实记录）：首次推送前远端不存在，本应为态 1；但该次提交因本机未配置 git identity 而失败，推送却在提交失败后执行，于是远端先被建为 base `b984244`（不含本报告）。随后配置仓内 identity、提交本报告，再推送为 `b984244..本报告提交` 快进更新。最终判定：**态 2（FF 更新，未 force）**；最终远端头含本报告与 marker `MERGE-OA-BATCH-N-DONE`。

## 7. beta/main 头与提升建议（不执行）

- `beta` = `b9842440274777cd505a78b4de664327a3cd3805`
- `main` = `3a8c24422b27be5cdafda9020de4a05da7d85845`
- `main` 是 `beta` 祖先：`merge-base --is-ancestor main beta` → YES。
- 注：当前 checkout 为 shallow 仓（`rev-parse --is-shallow-repository` → `true`），`rev-list --left-right --count main...beta` 现场为 `0 786`，计数受浅边界影响，仅记录；不执行提升。
- 提升建议：**仅建议**，应走既有 beta→main 流程；本 lane 不执行、不部署。

## 8. 新问题

无。
