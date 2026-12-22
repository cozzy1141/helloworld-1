MERGE-OA-Z-DONE

# One-Agent Merge Batch Z 结算报告

- 日期：2026-12-19（UTC）
- lane：`fix/merge-oa-batch-z-20261219`
- Marker：`MERGE-OA-Z-DONE`
- 目标：将已结算待合支逐个合入 `beta`，仅 push `beta` 一次，不推 `main`
- 隔离目录：`/tmp/lane-merge-oa-batch-z/z-20261219T104743Z-c9434e75`（唯一后缀 `z-20261219T104743Z-c9434e75`）
- 会话临时目录：`/tmp/lane-merge-oa-batch-z/z-20261219T104743Z-c9434e75/logs/`（clone/构建/wrangler 日志）
- 结算状态：本批已结算并已合入 `beta`；不声称整条发布链路完成。

## 0. Gate0

| 检查 | 现场值 | 判定 |
|---|---|---|
| hostname | `5fe1d45b3776`（12 位 hex；本身不证明沙箱，不据此判 BLOCKED） | 记录 |
| `/work` | 存在 | 通过 |
| 目标仓 | `git -C /work/one-agent rev-parse --show-toplevel` → `/work/one-agent`（正面核验为 git 仓） | 通过 |
| insteadOf | 全局配置已有 `https://github.com/`、`git@github.com:` 及 cnb 两条 → `code.stickland.top` broker | 通过 |
| credential | `credential.helper` = `!cred-git-helper`（未读取凭据值） | 通过 |
| 磁盘 | `overlay 108G ... Avail 104G`（≥20G） | 通过 |

隔离 clone 走 broker insteadOf 通路，未匿名克隆私仓、未读真实密钥。

## 1. 合前核头（ls-remote）

| ref | head |
|---|---|
| `beta` | `4b4e099bfcc14b1132b89ec9d15686c8990c6b7b` |
| `main` | `3a8c24422b27be5cdafda9020de4a05da7d85845`（仅核对，不推） |
| `fix/merge-oa-batch-y-20261219` | `873a809096c2dfcdac835ccfaef9f8244bed512f` |
| `fix/merge-oa-batch-20261219b` | `08c14c5a1eee298e6639a44c105e31ca92bf7580` |
| `fix/oa-beta-promote-preflight-20261219` | `ea26f7d0765bc064d0ab6c1556948e1dc2c14972` |
| `fix/merge-oa-delete-confirm-20261218` | `e7f4e6ac6835121287de9f65b16e21f46fc67184` |
| `fix/merge-oa-batch-20261218` | `31f6446e2e4fd36be03b3a2530e8964a7360a4f9` |

fetch 后 `rev-parse` 与 ls-remote 一致。选择依据：5 支均为已结算（lane inbox 最新事件为 `done`）、未合 `beta`、对 `beta` merge-tree 干净的近端报告支。

派单提示 `6589 oa-stale-bundle`：对应远端 `fix/oa-stale-bundle-cleanup-20261219 @ 4b4e099`，合前即为 `beta` 头（祖先，no-op），按规则入清理清单，不凑数、未改动。

## 2. 逐支祖先 / 独有 / 冲突预判（对 `beta@4b4e099`）

| branch | beta 祖先 | 独有提交（beta..src） | merge-tree | 独有内容 |
|---|---|---|---|---|
| `fix/merge-oa-batch-y-20261219` | NO | 1 | 干净 rc=0 | `reports/merge-oa-batch-y-20261219/report.md` +96 |
| `fix/merge-oa-batch-20261219b` | NO | 1 | 干净 rc=0 | `reports/merge-oa-batch-20261219b/report.md` +79 |
| `fix/oa-beta-promote-preflight-20261219` | NO | 1 | 干净 rc=0 | `reports/one-agent-beta-promote-preflight-20261219/report.md` +182 |
| `fix/merge-oa-delete-confirm-20261218` | NO | 1 | 干净 rc=0 | `reports/merge-oa-delete-confirm-20261218.md` +73 |
| `fix/merge-oa-batch-20261218` | NO | 1 | 干净 rc=0 | `reports/merge-oa-batch-20261218/report.md` +43 |

5 支均只新增报告文件，无 `src/`、`public/`、UI 改动；前端守则不适用。无冲突跳过支。

## 3. 合入执行（逐个合入，仅 push beta 一次）

| step | branch | merge commit | 冲突 |
|---|---|---|---|
| 1 | `fix/merge-oa-batch-y-20261219` | `bd8e1c1` | 无 |
| 2 | `fix/merge-oa-batch-20261219b` | `0c0238b` | 无 |
| 3 | `fix/oa-beta-promote-preflight-20261219` | `a37815e` | 无 |
| 4 | `fix/merge-oa-delete-confirm-20261218` | `019969d` | 无 |
| 5 | `fix/merge-oa-batch-20261218` | `7fe4618` | 无 |

- 合后目标头：`7fe46187e11e5c042c45011c53201db49ad54795`（5 个合并提交，共 5 文件 473 行新增，均为 `reports/`）。
- push：`git push origin HEAD:refs/heads/beta` → `4b4e099..7fe4618  HEAD -> beta`，**rc=0，仅一次**；`main` 未推，仍为 `3a8c244`。

## 4. 合后构建 / 关键测试 / 冒烟（目标头 `7fe4618`）

| 模块 | 确切命令 | 结果原文（脱敏） | 判定 |
|---|---|---|---|
| 依赖 | `npm ci --no-audit --no-fund` | `added 271 packages in 19s`，rc=0；install-scripts 警告 4 包 postinstall 未执行 | PASS |
| 类型 | `npm run typecheck:app` | `tsc -p tsconfig.app.json` 无错误，rc=0 | PASS |
| 构建 | `npm run build:wave3` | `✓ built in 19.17s`，rc=0（仅 chunk>500kB 提示） | PASS |
| bundle 关键测试 | `npm run check:bundle-fresh` | `wave3 bundle fresh: /assets/wave3-app-DqWKKpuX.js`；`sha256: 4adcfbcc...8f56`，rc=0 | PASS |
| Worker 真启动 | `setsid ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 18889 --persist-to <sess>/wrangler-state` | `[wrangler:info] Ready on http://127.0.0.1:18889`（4s ready） | PASS |
| HTTP `/` | `curl -s -o root.html -w '%{http_code} %{size_download}' http://127.0.0.1:18889/` | `http=200 bytes=3249`，curl rc=0 | PASS |
| 接口 `/api/proxy` | `curl ... http://127.0.0.1:18889/api/proxy` | `http=400 bytes=36`，body `{"error":{"message":"invalid JSON"}}`，curl rc=0（无参数预期拒绝，接口已响应） | PASS |
| `/vault` | `curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:18889/vault` | `http=404`，curl rc=0 | PASS |
| 停止复核 | kill 后再 curl；`ss`/`pgrep` | `after_stop_http=000`，post curl rc=7；`port_18889_free`；`no_wrangler_workerd_residue` | PASS |

冒烟综合判定：**PASS**（非 FAIL / UNKNOWN）。本地 D1 日志出现 `no such table: logs`，属本地 persist 未灌 schema 的已知环境现象，HTTP 响应正常，非阻塞。

## 5. 源支删除尝试

| branch | 第一次 | 复核 |
|---|---|---|
| `fix/merge-oa-batch-y-20261219` | rc=0 `[deleted]` | 已无 ref |
| `fix/merge-oa-batch-20261219b` | rc=0 `[deleted]` | 已无 ref |
| `fix/oa-beta-promote-preflight-20261219` | rc=0 `[deleted]` | 已无 ref |
| `fix/merge-oa-delete-confirm-20261218` | rc=1：broker `HTTP 524` / remote hung up | 重试一次 rc=0 `[deleted]`，已无 ref |
| `fix/merge-oa-batch-20261218` | rc=0 `[deleted]` | 已无 ref |

无 403 拒绝；无残留源支。

## 6. 已合未删 / 清理清单（合前即为 beta 祖先的支，no-op，不计入本批）

共 20 支（head 7 位）：`fix/canary-{0fbf895,818c0e7,ade3cff,d61da98,f4a77cb}-one-agent-20261218@666b198`、`fix/ds-ctx-accounting-v2-20261218@e1cb99a`、`fix/oa-assets-stale-audit-20261219@7022db1`、`fix/oa-beta-promote-preflight2-20261219@5420f90`、`fix/oa-beta-promote-preflight3-20261219@a2df93f`、`fix/oa-promote-deploy-manifest-20261219@793be6d`、`fix/oa-stale-bundle-cleanup-20261219@4b4e099`（派单 `6589` 提示支）、`fix/one-agent-assets-wave3-cleanup-20261218@f340a7f`、`fix/one-agent-beta-preflight-20261218@89f1615`、`fix/one-agent-beta-preflight-recheck-20261218@bb2aadd`、`fix/one-agent-beta-promote-audit-20261218@84427c5`、`fix/one-agent-delete-confirm-20261218@fa06f09`、`fix/one-agent-eval-nowrite-20261218@9c2badd`、`fix/one-agent-release-entry-20261218@fbb914a`、`fix/one-agent-stale-bundle-cleanup-20261218@8c4d33a`、`fix/one-agent-wave3-assets-cleanup-20261218@645ab4a`。

未动任何在飞 lane 的支；以上均为已合入历史或 no-op 清理候选，本批未删除。

## 7. 新问题

- `fix/merge-oa-delete-confirm-20261218` 删除首试遇 broker `HTTP 524`（瞬时），重试一次成功；非 403、非权限问题。
- 本地 wrangler 冒烟出现 `d1 write failed: no such table: logs`（本地 persist 未灌 `schema.sql`），HTTP 正常，非阻塞。
- 遗留：`fix/merge-oa-batch-x-20261219` 在 origin 仍不存在（批 Y 已 blocked 记录），本批未涉及。
- 无其他新问题。

## 8. 头汇报

| ref | 头 |
|---|---|
| `beta` | `7fe46187e11e5c042c45011c53201db49ad54795` |
| `main` | `3a8c24422b27be5cdafda9020de4a05da7d85845`（未改动） |

只合 `beta`，不部署、不推 `main`。
