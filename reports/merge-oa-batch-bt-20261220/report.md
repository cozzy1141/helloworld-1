# one-agent merge batch BT 结算报告

- lane：`fix/merge-oa-batch-bt-20261220`；本报告 marker：`MERGE-OA-BT-DONE`
- 仓库：`one-agent`（broker：`code.stickland.top`）
- 隔离目录：`/work/oa-merge-bt-1718-r2`（唯一后缀；原 `/work/oa-merge-bt-1718` 在会话迁移后仅余恢复包，见 §2）
- 会话：`/tmp/lane-merge-oa-bt-1718`
- 结论：`fix/merge-oa-batch-bs-20261220@0b70dfb` 已合入 `beta`，`beta` 由 `f19107b` 前进到 `c574dcc` 并**只推一次**；源支删除成功；合并后冒烟 **PASS**。

## 0. Gate0（正面条件逐项核验）

| 项 | 证据 | 判定 |
|---|---|---|
| hostname | `04316bdee1fb`（12 位 hex，**不单独**作为沙箱证明，仅记录） | PASS（仅记录） |
| `/work` 存在 | `/work` 存在且可写；隔离目录创建成功 | PASS |
| `/work/one-agent` 为 git 仓 | `git -C /work/one-agent rev-parse --is-inside-work-tree` → `true` | PASS |
| remote 指向 broker | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git`（fetch/push 同） | PASS |
| insteadOf 注入 | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/`；`…insteadof git@github.com:`；另有 cnb 两条 | PASS |
| credential helper | `credential.helper !cred-git-helper`（值不打印） | PASS |
| 磁盘 | `df -h /work` → `overlay 108G 3.4G 105G 4% /`（可用 105G ≥ 20G） | PASS |

判定：以上正面条件同时满足，Gate0 **PASS**。未匿名直连 `github.com` 私仓；凭据未入日志/报告。

## 1. 合前核头 / 祖先 / 冒烟节 / 冲突预判

```console
$ git ls-remote origin refs/heads/beta refs/heads/fix/merge-oa-batch-bs-20261220
f19107b4f3655bd2b6331d2d38b3c89ce24aa2e4	refs/heads/beta
0b70dfb8ecb978c89d19e09ceef0edb2ff9ba79b	refs/heads/fix/merge-oa-batch-bs-20261220
```

| 源支 | 头 | 是否 beta 祖先 | 相对 beta 独有 | 冒烟节 | 冲突预判 |
|---|---|---|---:|---|---|
| `fix/merge-oa-batch-bs-20261220` | `0b70dfb` | 否 | 1（仅新增 `reports/merge-oa-batch-bs-20261220/report.md`） | 有：§3 冒烟 PASS（beta 基线 build + wrangler 真启动 HTTP） | 无（纯报告文件新增） |

结论：源支在 origin 存在、头可核、独有提交 1、报告冒烟节已查收 → 满足合入条件，继续。

## 2. 合并结果

- `git merge --no-ff --no-edit origin/fix/merge-oa-batch-bs-20261220` → rc=0，`Merge made by the 'ort' strategy.`
- 合并提交：`c574dcc`（父：`f19107b` + `0b70dfb`）；仅 `reports/merge-oa-batch-bs-20261220/report.md` +122 行。
- 冲突：**0**；因冲突跳过：**0**。
- `main`：未推送、未 force、未部署。

### 会话迁移与重建（如实记录）

- 迁移快照时间 `2026-12-20T09:31:09Z`；迁移后 `/work/oa-merge-bt-1718` 的 `.git` 丢失且工作树内容未恢复，manifest（`/work/oa-merge-bt-1718/.bridge-preserve/85d12ce9/manifest.json`）记录 `head=ff94a22…`、`branch=merge/oa-bt-1718`、`dirty=false`、`diff_bytes=0`。
- `/work/one-agent` 的对象库已回滚：`ff94a22`、`0b70dfb` 均 `Not a valid object name`；`origin/beta` 仍在 `f19107b`，源支远端未变。
- 处理：保留原恢复包不动；在 `/work/oa-merge-bt-1718-r2` 重新 fetch 后重建同样的 merge（内容与 `ff94a22` 一致，hash 因提交时间戳不同而为 `c574dcc`）。未重复推送 beta（此前从未推送过）。

## 3. 冒烟（模块 + 确切命令 + 结果原文脱敏含 rc）

环境：隔离目录 `/work/oa-merge-bt-1718-r2`（合并后 `c574dcc`）；`TMPDIR=/tmp/lane-merge-oa-bt-1718/`；端口 `21969`。

| 模块 | 确切命令 | 结果（原文脱敏） | rc |
|---|---|---|---:|
| 依赖安装 | `TMPDIR=<tmp> npm ci` | 完成；`npm warn install-scripts` 4 包未批准（esbuild@0.28.2、protobufjs@7.6.6、esbuild@0.21.5、workerd@1.20261113.1） | 0 |
| wave3 前端构建 | `TMPDIR=<tmp> npm run build:wave3`（`vite build --config vite.config.ts`） | `✓ built in 3m 24s`；入口 `public/assets/wave3-app-DqWKKpuX.js`；仅 chunk >500kB 警告 | 0 |
| wrangler 版本 | `./node_modules/.bin/wrangler --version` | `4.162.0` | 0 |
| Worker 真启动 | `TMPDIR=<tmp> setsid ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 21969` | `[wrangler:info] Ready on http://127.0.0.1:21969` | 0 |
| HTTP `/` | `curl -sS -o /dev/null -w 'http_code=%{http_code}' http://127.0.0.1:21969/` | `http_code=200` | 0 |
| HTTP `/index.html` | 同上，路径 `/index.html` | `http_code=200` | 0 |
| 停止复核 | 停止 wrangler/workerd 后 `curl --max-time 3 http://127.0.0.1:21969/` | `Failed to connect to 127.0.0.1 port 21969 … Couldn't connect to server`；`http_code=000`；`ss` 无 `:21969` 监听 | 7 |

判定：**PASS**（真构建 + Worker 真启动 + HTTP 关键页真调用，非仅 unit/build）。本批为纯报告改动，无运行时代码变更；`package.json` 的 `test` 为占位脚本，故以 build + wrangler 启动为验收证据。前端守则：本 lane 无前端改动。

## 4. 推送与回读

| 操作 | 结果 |
|---|---|
| `git push origin HEAD:beta` | **1 次**：`f19107b..c574dcc  HEAD -> beta`，rc=0 |
| `git ls-remote origin refs/heads/beta` 回读 | `c574dccbe24e5ae0e0790239e92a3595e4d662c7	refs/heads/beta` |
| `main` / 备份 / live | 未推送、未 force、未部署 |

- 无 force push；beta 仅推一次。

## 5. 源支删除结果

| 源支 | 命令 | 结果 |
|---|---|---|
| `fix/merge-oa-batch-bs-20261220` | `git push origin --delete fix/merge-oa-batch-bs-20261220` | rc=0，`- [deleted]  fix/merge-oa-batch-bs-20261220` |

**本轮 403 清单：无**（未出现 403；`main`/`beta`/备份/live 未尝试删除）。

## 6. 新问题

仓库层面新问题：**无**。

（迁移事件：隔离 worktree 的 `.git`/本地合并提交在会话迁移中丢失，已按 §2 重建；恢复包保留在 `/work/oa-merge-bt-1718/.bridge-preserve/85d12ce9`。）

## 7. 结算

| 项 | 结果 |
|---|---|
| marker | `MERGE-OA-BT-DONE` |
| 合入 | `fix/merge-oa-batch-bs-20261220@0b70dfb` → `beta`，merge `c574dcc` |
| 冲突 | 0 冲突，0 跳过 |
| 冒烟 | build + wrangler 真启动 HTTP **PASS** |
| beta 推送 | 1 次，`f19107b..c574dcc`，回读一致 |
| 源支删除 | 成功（rc=0）；403 清单无 |
| 保护支 | `main`/`beta` 未 force；`main` 未推送 |
