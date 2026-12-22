MERGE-OA-Y-DONE

# One-Agent Merge Batch Y 结算报告

- 日期：2026-12-19（UTC）
- lane：`fix/merge-oa-batch-y-20261219`
- Marker：`MERGE-OA-Y-DONE`
- 目标：将已结算待合报告支逐个合入 `beta`，仅 push `beta` 一次，不推 `main`
- 隔离目录：`/tmp/lane-merge-oa-batch-y/one-agent-0d77710c`（唯一后缀 `0d77710c`）
- 会话临时目录：`/tmp/lane-merge-oa-batch-y/`（clone/日志/wrangler 本地状态）

## 1. Gate0

| 检查 | 结果 | 判定 |
|---|---|---|
| hostname | `5fe1d45b3776`（12 位 hex；本身不证明沙箱，也不据此判 BLOCKED） | 通过 |
| `/work/one-agent` | 存在且为 git 仓（`git rev-parse --show-toplevel` => `/work/one-agent`） | 通过 |
| insteadOf rewrite | 已存在 4 条：`.../git/github/` => `https://github.com/`、`git@github.com:`；`.../git/cnb/` => `https://cnb.cool/`、`git@cnb.cool:`（仅列键名/目标，未打印凭据） | 通过 |
| `hcss-ecs-47d5` 且无 `/work` | 不适用：`/work` 存在，故不落入控制面 BLOCKED 条件 | 通过 |
| 磁盘 | `overlay 108G 3.1G 105G 3% /`，可用 105G ≥ 20G | 通过 |
| 远端访问 | 经现有 rewrite 走 broker `code.stickland.top`，未匿名直连 github | 通过 |

## 2. 合前 ls-remote 核头

| ref | head | 结果 |
|---|---|---|
| `beta` | `974303c2a532d7443d8cefc7779fd818c7977109` | 存在 |
| `main` | `3a8c24422b27be5cdafda9020de4a05da7d85845` | 存在（仅核对，不推） |
| `fix/merge-oa-batch-w-20261219` | `c9efff2877b6478d2993e70f1aa51c92f5a9a6b4` | 存在 |
| `fix/merge-oa-batch-x-20261219` | —（无 ref） | **缺失** |
| `fix/oa-beta-promote-verify2-20261219` | `465d52ca4cf802219cc2c5c0ada28ff7a0a867ef` | 存在 |
| `fix/oa-stale-bundle-cleanup-20261219` | —（无 ref） | 缺失（在飞支，不动） |
| `fix/merge-oa-batch-y-20261219` | —（无 ref） | 缺失（本 lane 末创建并推报告） |

fetch 后 `rev-parse` 与 ls-remote 头一致（w `c9efff2`、promote-verify2 `465d52c`、beta `974303c`）。x 支 fetch 返回 `fatal: couldn't find remote ref fix/merge-oa-batch-x-20261219`（rc=128）。

## 3. 逐支祖先 / 独有 / 冲突预判（对 `beta@974303c`）

| branch | beta 祖先 | 独有提交（beta..branch） | merge-tree 冲突预判 |
|---|---|---|---|
| `fix/merge-oa-batch-w-20261219` | NO | 1：`c9efff2 docs(report): merge batch W ... [MERGE-OA-BATCH-W-DONE]` | 干净（rc=0） |
| `fix/merge-oa-batch-x-20261219` | **UNKNOWN** | **UNKNOWN**（远端无 ref，无法核验） | UNKNOWN |
| `fix/oa-beta-promote-verify2-20261219` | NO | 1：`465d52c docs(report): beta promote verify2 ... [OA-BETA-PROMOTE-VERIFY2-DONE]` | 干净（rc=0） |

已合未删清单（合前即 beta 祖先的支）：**无**。本批可核三支均非合前 beta 祖先；x 支缺失无法判定。

## 4. 合入执行（逐个合入，仅 push beta 一次）

| step | branch | 方式 | 结果 |
|---|---|---|---|
| 1 | `fix/merge-oa-batch-w-20261219` | fast-forward `974303c..c9efff2` | rc=0 |
| 2 | `fix/merge-oa-batch-x-20261219` | **跳过**（远端 ref 不存在） | 未执行 |
| 3 | `fix/oa-beta-promote-verify2-20261219` | merge commit `fa07ece`（`merge: OA batch Y - fix/oa-beta-promote-verify2-20261219 @ 465d52c into beta (report-only beta promote verify2) [MERGE-OA-Y]`） | rc=0，无冲突 |

- **beta 合后头**：`fa07ece164b591dc81888bcd2114a5835974791d`（相对合前 `974303c` 推进 3 提交：2 个报告提交 + 1 个合并提交）
- 合并内容仅为报告文件：`reports/merge-oa-batch-w-20261219/report.md`（124 行）、`reports/oa-beta-promote-verify2-20261219/report.md`（84 行），共 2 文件 208 行新增。
- **push beta 一次**：`git push origin beta:beta` => `974303c..fa07ece  beta -> beta`，rc=0。未 push `main`（`main` 仍为 `3a8c244`，且是 beta 祖先）。
- 冲突跳过：无（可合两支均无冲突）。

## 5. 合后冒烟（目标头 `fa07ece`，真构建 + wrangler 真启动 + curl 探活）

| 模块 | 确切命令 | 结果原文（脱敏） | 判定 |
|---|---|---|---|
| 依赖 | `npm ci --no-audit --no-fund` | `added 271 packages in 24s`，rc=0；`install-scripts` 警告：esbuild@0.28.2 / protobufjs@7.6.6 / esbuild@0.21.5 / workerd@1.20261113.1 的 postinstall 未执行 | PASS |
| 构建 | `npm run build:wave3` | `✓ built in 17.76s`，rc=0；仅有 chunk >500kB 提示 | PASS |
| Worker 真启动 | `setsid ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 18879 --persist-to /tmp/lane-merge-oa-batch-y/wrangler-state` | `[wrangler:info] Ready on http://127.0.0.1:18879`（8s 内 ready） | PASS |
| HTTP `/` | `curl -s -o root.html -w '%{http_code} %{size_download}' --max-time 20 http://127.0.0.1:18879/` | `http=200 bytes=3249`，curl rc=0 | PASS |
| 接口 `/api/proxy` | `curl -s -o proxy.txt -w '%{http_code} %{size_download}' --max-time 20 http://127.0.0.1:18879/api/proxy` | `http=400 bytes=36`，body `{"error":{"message":"invalid JSON"}}`，curl rc=0（无参数时预期拒绝，接口已响应） | PASS |
| 页面 `/vault` | `curl -s -o /dev/null -w '%{http_code}' --max-time 20 http://127.0.0.1:18879/vault` | `http=404`，curl rc=0（无金库入口，与 verify2 报告一致） | PASS |
| 停止复核 | 终止进程后再 curl；`ss`/`pgrep` 复核 | 后置 curl `http=000`、rc=7（连接失败）；端口 18879 已释放；无 wrangler/workerd 残留 | PASS |

冒烟综合判定：**PASS**。

观察（非阻塞）：本地 wrangler 日志出现 `d1 write failed` / `D1_ERROR: no such table: logs: SQLITE_ERROR`，因本地 persist 目录未灌 `schema.sql`；HTTP 响应均正常，属本地环境初始化问题（与此前批 W 记录相同），不影响判定。

## 6. 源支删除尝试 + 远端复核

| branch | 删除尝试 | 结果 |
|---|---|---|
| `fix/merge-oa-batch-w-20261219` | `git push origin --delete fix/merge-oa-batch-w-20261219` | `- [deleted]`，rc=0 |
| `fix/merge-oa-batch-x-20261219` | 未尝试（远端本就不存在） | N/A：无 ref |
| `fix/oa-beta-promote-verify2-20261219` | `git push origin --delete fix/oa-beta-promote-verify2-20261219` | `- [deleted]`，rc=0 |

删除后 `ls-remote` 复核：上述两支已不在远端；无 403/保护分支拒绝。

## 7. 在飞支

`fix/oa-stale-bundle-cleanup-20261219`：远端不存在（ls-remote 无 ref）。按要求**未 fetch、未合并、未删除、未改动**。

## 8. 新问题

1. **x 支缺失**：`fix/merge-oa-batch-x-20261219` 在 origin 无 ref（fetch rc=128），无法做祖先/独有/冲突核验，结果记 **UNKNOWN**。已 `lane_notify` blocked（seq 1，marker `MERGE-OA-Y-X-MISSING`）。
2. **y 支缺失**：`fix/merge-oa-batch-y-20261219` 合前远端不存在；本 lane 以合前 beta 头 `974303c` 为基点创建该支并推本报告。
3. **在飞支缺失**：`fix/oa-stale-bundle-cleanup-20261219` 远端无 ref；无可操作对象，保持不动。
4. 本地 wrangler D1 `no such table: logs`（非阻塞环境注记，见 §5）。
5. `npm ci` 的 `install-scripts` 警告（esbuild/protobufjs/workerd postinstall 未执行）；构建与真启动均通过，非阻塞，待后续统一处理。
