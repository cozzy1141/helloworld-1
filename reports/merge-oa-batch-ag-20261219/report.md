# one-agent merge 批 AG 结算报告

fix/merge-oa-batch-ag-20261219 MERGE-OA-AG-DONE

- 仓库：`one-agent`
- marker：`MERGE-OA-AG-DONE`
- 隔离目录：`/work/oa-merge-ag-2133`（唯一后缀 `2133`，全新 clone，非共享 checkout）
- 会话临时目录：`/tmp/oa-merge-ag-2133-sess`（会话专属，含 clone/merge/build/wrangler/curl/push 日志）
- 本批范围：`6668` batch-af 报告（`fix/merge-oa-batch-af-20261219`）；`6672` oa-verify6 报告。
- 性质：只合 `beta`，不部署、不推 `main`；`beta` 只成功推一次；本报告另推 `fix/merge-oa-batch-ag-20261219`。
- 结算状态：已结算待合（报告支待合）；`beta` 已推进并回读。

## 0. Gate0

**PASS**

| 项 | 现场值 | 判定 |
|---|---|---|
| 租约 | `BRIDGE_CRED_LEASE=lease-cred-one-agent-20261216`（仅记录租约名，不记录 token） | PASS |
| hostname | `d3fe4c708024`（12 位 hex，仅记录，**不作为沙箱证据**） | 记录 |
| `/work` | 存在 | PASS |
| 目标仓 | `git -C /work/one-agent rev-parse --show-toplevel` → `/work/one-agent`（正面核验为 git 仓） | PASS |
| remote | `origin` → `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| insteadOf | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof` → `https://github.com/`、`git@github.com:`；另有 `cnb.cool` 两条 | PASS |
| 磁盘 | `df -h /work` → `overlay 108G 1.6G 107G 2% /`（可用 107G ≥ 20G） | PASS |

`/work` 与 checkout 均存在，未触发 insteadOf 手动注入分支；隔离 clone 经现有 rewrite 从 broker remote 拉取，未匿名直连 `github.com` 私仓，未读取、记录或回显任何凭据。clone 使用 `--filter=blob:none`，未使用 `--no-filter`/`--unshallow`/`--find-object`。

## 1. 合前逐支核头 / 祖先 / 独有 / 冲突预判

合前 `git ls-remote --heads origin` 相关原文（脱敏，无凭据）：

```text
7502488cec05ab47d5d8998b73441839ff2399ca	refs/heads/beta
a72026a0dff9d6a69b61ab5669af2e6d231746b8	refs/heads/fix/merge-oa-batch-af-20261219
3a8c24422b27be5cdafda9020de4a05da7d85845	refs/heads/main
ls_remote_heads_rc=0
```

| 源支 | 远端头 | 相对 beta 祖先关系 | 独有提交 | 冲突预判 |
|---|---|---|---|---|
| `6668` batch-af 报告 `fix/merge-oa-batch-af-20261219` | `a72026a` | beta 是其祖先（可 FF） | 1 | `merge-tree` 干净（rc=0） |
| `6672` oa-verify6 报告 | **UNKNOWN** | 无 ref 可核 | — | 无法预判 |

`6672` 的现场证据：`git ls-remote --heads origin` 的 36 个 heads 中无 `verify6` 相关分支；本地 refs 无对应分支；`origin/beta` 树中无 `oa-verify6` 报告路径。未据此伪造分支或报告，按 UNKNOWN 记录并继续本批可合部分。

祖先/独有计数：

```text
$ git merge-base origin/beta origin/fix/merge-oa-batch-af-20261219
7502488cec05ab47d5d8998b73441839ff2399ca
$ git rev-list --left-right --count origin/beta...origin/fix/merge-oa-batch-af-20261219
0	1
```

## 2. 合并结果

```text
$ git checkout -B fix/merge-oa-batch-ag-20261219 origin/beta
$ git merge --ff-only origin/fix/merge-oa-batch-af-20261219
Updating 7502488..a72026a
Fast-forward
 reports/merge-oa-batch-af-20261219/report.md | 171 +++++++++++++++++++++++++++
 1 file changed, 171 insertions(+)
 create mode 100644 reports/merge-oa-batch-af-20261219/report.md
merge_af_rc=0
```

- 合后头：`a72026a0dff9d6a69b61ab5669af2e6d231746b8`。
- 净改动面：`1 file changed, 171 insertions(+)`，仅 `reports/merge-oa-batch-af-20261219/report.md`；无 `src/`、`public/`、UI 改动。
- 前端守则：本批无前端改动，未加副标题/说明/辅助标签；守则不适用。
- `6672` 未合：源不可得（见 §1、§7）。

## 3. 合后构建与冒烟（真启动 + curl 判定 PASS）

| 检查 | 命令 | 结果 | 判定 |
|---|---|---|---|
| 依赖 | `npm ci --no-audit --no-fund` | `added 271 packages in 18s`，rc=0（install-scripts 警告见 §7） | PASS |
| 构建 | `npm run build:wave3` | `✓ built in 16.92s`，rc=0 | PASS |
| Worker 真启动 | `./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 18937` | wrangler 4.162.0，`Ready on http://127.0.0.1:18937` | PASS |
| HTTP `/` | `curl -s -o root.html -w 'root http=%{http_code} size=%{size_download}' --max-time 30 http://127.0.0.1:18937/` | **http=200**，size=3249，rc=0；响应含 `<title>one-agent</title>` | PASS |
| HTTP 入口资产 | `curl -s -o /dev/null -w 'asset http=%{http_code} size=%{size_download}' --max-time 60 http://127.0.0.1:18937/assets/wave3-app-DqWKKpuX.js` | **http=200**，size=6726971，rc=0 | PASS |
| 停止复核 | 终止 wrangler/workerd 后再 curl | http=`000`，rc=7（连接失败）；端口 18937 已释放，无残留进程 | PASS |

原文摘录（脱敏）：

```text
$ npm ci --no-audit --no-fund
added 271 packages in 18s
npm_ci_rc=0

$ npm run build:wave3
public/assets/wave3-app-DqWKKpuX.js   6,719.67 kB │ gzip: 2,815.97 kB
✓ built in 16.92s
build_rc=0

$ ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 18937
⛅️ wrangler 4.162.0
[wrangler:info] Ready on http://127.0.0.1:18937

root http=200 size=3249
asset http=200 size=6726971

（终止后）
after_stop http=000
curl_after_stop_rc=7
port_18937_released
```

判定：**PASS**（模块：Worker 入口/静态资产服务；确切命令如上；结果原文已脱敏，无凭据）。本批仅报告/文档变更，未改运行时代码；仓库 `test` 为占位脚本，故以 build + wrangler 真启动 HTTP 冒烟为验收。

## 4. 推送与回读（beta 只成功推一次）

| 步骤 | 结果 |
|---|---|
| 推前复核 `git ls-remote origin refs/heads/beta refs/heads/main` | `7502488...	refs/heads/beta`；`3a8c244...	refs/heads/main` |
| `git push origin HEAD:beta` | **rc=0，一次成功**：`7502488..a72026a  HEAD -> beta` |
| 回读 `git ls-remote origin refs/heads/beta refs/heads/main` | `a72026a...	refs/heads/beta`；`3a8c244...	refs/heads/main`（未动） |

`beta` 仅一次成功推送，无 force push；`main` 未推、未改；未部署。

## 5. 源支删除与复核

| 支 | 尝试 | 结果 |
|---|---|---|
| `fix/merge-oa-batch-af-20261219`（`6668` batch-af 报告） | `git push origin --delete` | **rc=0**：`- [deleted]` |
| `6672` oa-verify6 报告支 | 无分支可删 | 远端无该 ref，未尝试删除 |

复核：删除后 `git ls-remote --heads origin` 无 `batch-af`/`verify6` 相关输出。

## 6. 报告支推送

合后先在 `a72026a` 推送一次 checkpoint 到 `fix/merge-oa-batch-ag-20261219`（rc=0，`ls-remote` 回读同头）。本报告提交在 checkpoint 之上，随后再次推送该支；推送后以 `git ls-remote origin refs/heads/fix/merge-oa-batch-ag-20261219` 自核头。`beta` 不再二次推送。

## 7. 新问题

- **`6672` oa-verify6 报告源不可得（UNKNOWN）**：36 个远端 heads、本地 refs、`origin/beta` 报告树均未找到 `verify6` 对应分支/报告。影响：该报告本批未合入、未冒烟；`beta` 已含 `6668` batch-af 报告。建议：由 executor 确认 `6672` 的准确分支名并在其推送后再安排合并。
- **非阻断记录**：`npm ci` 对 `esbuild`/`workerd`/`protobufjs` 给出 install-scripts 未执行警告；build 与 wrangler 真启动均正常。wrangler 本地日志出现 `d1 write failed ... no such table: logs`，原因是本地 D1 未执行 `schema.sql` 初始化，不是本批改动引入；HTTP `/` 与入口资产均 200，判定不受影响。
- 本批 `ls-remote`/fetch/push 未出现 broker 5xx，无需重试。

## 8. 结算

`MERGE-OA-AG-DONE` | `beta` 单次推送 `7502488..a72026a` 并回读 | 合并 `6668` batch-af 报告 1 支（FF） | `6672` oa-verify6 报告 UNKNOWN 未合 | 源支删除 1 成功 / 1 无可删 | 构建 rc=0、wrangler HTTP 冒烟 PASS | 新问题：`6672` 源不可得（见 §7）
