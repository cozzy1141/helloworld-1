# one-agent merge batch BU 结算报告

- lane：`fix/merge-oa-batch-bu-20261220`；本报告 marker：`MERGE-OA-BU-DONE`
- 仓库：`one-agent`（broker：`code.stickland.top`）
- 隔离目录：`/work/oa-merge-bu-1748`（独立 clone，未共用共享 checkout）
- 会话临时目录：`/tmp/lane-merge-oa-bu/`
- 本批范围：核并合入已结算报告支 `fix/merge-oa-batch-bt-20261220`（lane7059 报告）到 `beta`；合后冒烟；源支删除尝试。
- 结论：`fix/merge-oa-batch-bt-20261220@3450a48` 已合入 `beta`，`beta` 由 `c574dcc` 前进到 `fe85b3f` 并**只推一次**；源支删除成功；合并后冒烟 **PASS**。

## 0. Gate0（正面条件逐项核验）

| 项 | 实测 | 判定 |
|---|---|---|
| 落点 hostname | 执行机 `hostname` → `39f07d766136`（12 位 hex，**不单独**作为沙箱证明；迁移前为 `9eb9af12bf0f`） | 仅记录 |
| 控制面主机 | `workspace_info.control_host` → `hcss-ecs-47d5`；执行机 hostname 不是该主机 | PASS |
| `/work` 存在 | `/work` 存在且可写（`test -w /work` 成功；隔离目录创建成功） | PASS |
| remote 指向 broker | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git`（fetch/push 同） | PASS |
| insteadOf 注入 | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/`；`…insteadof git@github.com:`；另有 cnb 两条 | PASS |
| credential helper | `credential.helper` = `!cred-git-helper`（值不打印） | PASS |
| 磁盘 | `df -h /work` → `overlay 108G 5.8G 102G 6% /`（可用 102G ≥ 20G） | PASS |
| 隔离 clone | `git clone https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git /work/oa-merge-bu-1748` → rc=0 | PASS |

判定：以上正面条件同时满足，Gate0 **PASS**。clone 走 broker 通路，未匿名直连 `github.com` 私仓；凭据未入日志/报告。

## 1. 合前核头 / 祖先 / 冒烟节 / 冲突预判

```console
$ git ls-remote origin refs/heads/beta refs/heads/main refs/heads/fix/merge-oa-batch-bt-20261220 refs/heads/fix/merge-oa-batch-bu-20261220
c574dccbe24e5ae0e0790239e92a3595e4d662c7	refs/heads/beta
3450a48208e2bfd682d2bf58a2e49b81a19c1219	refs/heads/fix/merge-oa-batch-bt-20261220
3a8c24422b27be5cdafda9020de4a05da7d85845	refs/heads/main
$ git merge-base --is-ancestor origin/fix/merge-oa-batch-bt-20261220 origin/beta; echo rc=$?
rc=1
$ git merge-base --is-ancestor origin/beta origin/fix/merge-oa-batch-bt-20261220; echo rc=$?
rc=0
$ git rev-list --count --left-right origin/beta...origin/fix/merge-oa-batch-bt-20261220
0	1
$ git diff --name-status origin/beta...origin/fix/merge-oa-batch-bt-20261220
A	reports/merge-oa-batch-bt-20261220/report.md
$ git merge-tree --write-tree --name-only origin/beta origin/fix/merge-oa-batch-bt-20261220; echo rc=$?
73ed2e4e7bb6426a210ac72d6fa3bee24d5234e0
rc=0
```

| 源支 | 头（ls-remote） | 是否 beta 祖先 | 相对 beta 独有 | 冒烟节 | 冲突预判 |
|---|---|---|---:|---|---|
| `fix/merge-oa-batch-bt-20261220`（lane7059） | `3450a48208e2bfd682d2bf58a2e49b81a19c1219` | 否（rc=1；反向 beta→源支 rc=0） | 1（仅新增 `reports/merge-oa-batch-bt-20261220/report.md`，+100 行） | 有：源报告 §3 冒烟 **PASS**（build + wrangler 真启动 HTTP） | 无（`merge-tree` rc=0，单一 tree，无冲突项；仅新增独立报告文件） |

- `beta` 合前头：`c574dccbe24e5ae0e0790239e92a3595e4d662c7`；`main` 未动（`3a8c244`）。
- `fix/merge-oa-batch-bu-20261220` 远端起始不存在（本 lane 创建）。
- 结论：源支在 origin 存在、头可核、独有 1 提交、冒烟节已查收、无冲突 → 满足合入条件，继续。

## 2. 合并结果

- `git merge --no-ff --no-edit origin/fix/merge-oa-batch-bt-20261220` → rc=0，`Merge made by the 'ort' strategy.`
- 合并提交：`fe85b3f0a0d9b42c086860bdc0135347b8d8bcb3`（父：`c574dcc` + `3450a48`）；仅 `reports/merge-oa-batch-bt-20261220/report.md` +100 行。
- 冲突：**0**；因冲突跳过：**0**。
- `main`：未推送、未 force、未部署。

## 3. 冒烟（模块 + 确切命令 + 结果原文脱敏含 rc）

环境：隔离目录 `/work/oa-merge-bu-1748`（合并后 `fe85b3f`）；`TMPDIR=/tmp/lane-merge-oa-bu/`；端口 `22021`。

| 模块 | 确切命令 | 结果（原文脱敏） | rc |
|---|---|---|---:|
| 依赖安装 | `TMPDIR=<tmp> npm ci` | 完成；`npm warn install-scripts` 4 包未批准（esbuild@0.28.2、protobufjs@7.6.6、esbuild@0.21.5、workerd@1.20261113.1） | 0 |
| wave3 前端构建 | `TMPDIR=<tmp> npm run build:wave3`（`vite build --config vite.config.ts`） | `✓ built in 2m 55s`；入口 `public/assets/wave3-app-DqWKKpuX.js`（6,719.67 kB）；仅 chunk >500kB 警告 | 0 |
| wrangler 版本 | `./node_modules/.bin/wrangler --version` | `4.162.0` | 0 |
| Worker 真启动 | `TMPDIR=<tmp> setsid ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 22021` | `[wrangler:info] Ready on http://127.0.0.1:22021`（35s 内就绪） | 0 |
| HTTP `/` | `curl -sS -o /dev/null -w 'http_code=%{http_code}' http://127.0.0.1:22021/` | `http_code=200` | 0 |
| HTTP `/index.html` | 同上，路径 `/index.html` | `http_code=200` | 0 |
| 停止复核 | 停止 wrangler/workerd 后 `curl --max-time 3 http://127.0.0.1:22021/` | `curl: (7) Failed to connect to 127.0.0.1 port 22021 … Couldn't connect to server`；`after_stop_http_code=000`；`ss` 无 `:22021` 监听 | 7 |

判定：**PASS**（真构建 + Worker 真启动 + HTTP 关键页真调用，非仅 unit/build）。本批为纯报告改动，无运行时代码模块变更；仍按合后冒烟要求执行 build + wrangler 真启动验收。前端守则：本 lane 无前端改动。

## 4. 推送与回读

| 操作 | 结果 |
|---|---|
| `git push origin HEAD:beta` | **1 次**：`c574dcc..fe85b3f  HEAD -> beta`，rc=0 |
| `git ls-remote origin refs/heads/beta` 回读 | `fe85b3f0a0d9b42c086860bdc0135347b8d8bcb3\trefs/heads/beta` |
| `main` / 备份 / live | 未推送、未 force、未部署 |

- 无 force push；`beta` 仅推一次。

## 5. 源支删除结果

| 源支 | 命令 | 结果 |
|---|---|---|
| `fix/merge-oa-batch-bt-20261220` | `git push origin --delete fix/merge-oa-batch-bt-20261220` | rc=0，`- [deleted]  fix/merge-oa-batch-bt-20261220`；回读空输出 |

**本轮 403 清单：无**（未出现 403；`main`/`beta`/备份/live 未尝试删除）。

## 6. 新问题

仓库层面新问题：**无**。

（环境事件，非仓库问题：上一 turn 因网关错误发生会话迁移，隔离 clone 的 `.git` 丢失；按迁移提示以磁盘现状为准，重新 broker clone 恢复，未强 apply。原 `.bridge-preserve` 包已移至 `/work/oa-merge-bu-1748-preserve-98ef20cf` 保留，其中 `work.patch` 均为 0 字节，无已写内容丢失。）

## 7. 结算

| 项 | 结果 |
|---|---|
| marker | `MERGE-OA-BU-DONE` |
| 合入 | `fix/merge-oa-batch-bt-20261220@3450a48` → `beta`，merge `fe85b3f` |
| 冲突 | 0 冲突，0 跳过 |
| 冒烟 | build + wrangler 真启动 HTTP **PASS** |
| beta 推送 | 1 次，`c574dcc..fe85b3f`，回读一致 |
| 源支删除 | 成功（rc=0）；403 清单无 |
| 保护支 | `main`/`beta` 未 force；`main` 未推送 |
