# OA-VERIFY47-DONE — one-agent beta 复验（复制反馈：消息 / 代码卡）

- **Task**: `fix/oa-verify47-20261222` · marker `OA-VERIFY47-DONE` · repo `one-agent`
- **Branch**: `fix/oa-verify47-20261222`（从 `origin/beta` @ `630ccd9` 切出；只推本分支，未写 `beta`/`main`）
- **Isolated checkout**: `/work/one-agent/.worktrees/oa-v47-wt113004`（唯一后缀 worktree；非共享 checkout）
- **Session tmp**: `/tmp/oa-v47-wt113004/`（npm cache、wrangler state、Playwright 浏览器、脚本与日志）
- **Host**: `fc7f381feb06`（12 位 hex 名称**不**单独作沙箱证明；下表的 `/work`、磁盘、broker remote/insteadOf 均为正面核对）
- **Beta head（本轮基线/收尾）**: `630ccd9eb622422662e787e0daf3276356fec54c`（前后一致）
- **main（对照，未触碰）**: 会话早前 `23ff809`；结算时 `0fda30a1cb7b9006dc293ed9d6f2a6477e92c9b7`（由其他 lane 推进，本 lane 只读）
- **性质**: 小缺陷修复 + 真 Worker/真 Chromium 冒烟；checkpoint `51b1373`，报告为分支后续提交。

> 环境说明：本轮两次遇到会话迁移（旧租约传输中断）。迁移快照不保留隔离目录的 `.git`，/work 下的临时 clone 被清空；已按已推送的 checkpoint `51b1373` 在租约仓的独立 worktree 中重建并重跑全部验证。没有已提交工作丢失。

## 0. Gate0

**PASS。** 未触发 blocked，没有零写入停止。

| 检查 | 实际结果 | 判定 |
| --- | --- | --- |
| hostname | `fc7f381feb06`（12 位 hex，不单独作沙箱证明） | N/A |
| `/work/one-agent` | 存在且 `git rev-parse --is-inside-work-tree` = `true` | PASS |
| remote | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| insteadOf | `https://github.com/`、`git@github.com:` → `https://code.stickland.top/v1/cred/v1/git/git/github/`（另有 cnb） | PASS |
| 磁盘 | `df -h .`：overlay 108G，可用 **102G**（≥20G） | PASS |
| 隔离 | 独立 worktree + 会话专属 `/tmp/oa-v47-wt113004`；未共享 checkout | PASS |
| 凭据 | 由 capability broker 注入；未读取/回显/写入日志或报告 | PASS |

## 1. Beta head（拉前与收尾）

```console
$ git ls-remote origin refs/heads/beta refs/heads/main
630ccd9eb622422662e787e0daf3276356fec54c	refs/heads/beta
0fda30a1cb7b9006dc293ed9d6f2a6477e92c9b7	refs/heads/main
```

- 拉前 beta 已是 `630ccd9`（7911 已合 7824+7869），收尾未变；本轮未改 `main`/`beta`。
- 7919 的 `fix/oa-verify46-stale-entry-20261222` 在飞，本轮避开其 live-entry 陈旧面（见 §5）。

## 2. 去重与选面

先看 `origin/beta` 上已推送的 `reports/oa-beta-verify*` 与在飞 verify 分支的报告，不重复其结论。已覆盖过的主要面包括：关键页/接口、窄屏、抽屉/浮层、搜索标注、未命名会话、会话树、JSONL 导入导出、日志台、MCP 服务器、Cron、主题、思考级别、审批/预算/终端基础操作、金库入口、删除确认/撤销、模型目录来源、未配置 key 提示。

去重检索：

```console
$ rg -il 'message-copy|code-copy|clipboard|剪贴板' reports/oa-beta-verify*.md
（无命中；复制反馈未在 verify 系列报告中登记）
```

**本轮选面**：`复制`（clipboard）反馈链路 ——

- 消息行的「复制」按钮：成功/失败反馈是否与实际写入一致；
- 代码卡的「复制代码」按钮：同一机制；
- Clipboard API 可用、写入被拒绝、API 不存在三种情况。

选面理由：这是真实用户可见的失败语义，且此前 verify 系列没有覆盖过。

## 3. 先失败夹具，再修

新增：

- `tests/oa_verify47_clipboard_20261222.test.tsx`：真 `Wave3App` + jsdom，真点击消息/代码卡复制按钮；分别注入可用、reject、缺失的 `navigator.clipboard`。
- `tests/run_oa_verify47_clipboard_20261222.sh`：`tsc` 到会话 tmp → `node --test`。

**修复前（红）**：

```console
$ bash tests/run_oa_verify47_clipboard_20261222.sh
not ok 1 - copy feedback tells the truth for message and code-card copy
  failureType: 'unhandledRejection'
  error: 'clipboard denied'
# tests 1
# pass 0
# fail 1
（rc=1）
```

根因：消息复制直接 `void navigator.clipboard?.writeText(text)` 后无条件 `setCopiedId`，所以写入 reject 或 API 缺失时仍显示「✓ 已复制」，reject 还成为未处理 rejection。

**修复（`51b1373`）**：

- 新增 `src/app/clipboard.ts`：`copyText(text): Promise<boolean>`，无 API 返回 false，reject 被捕获返回 false。
- `src/app/wave3-app.tsx`：消息复制按真实结果渲染 `✓ 已复制` / `复制失败`；代码卡复用同一 helper。
- 不改持久化、不改导入导出、不改其他交互。

**修复后（绿）**：

```console
$ bash tests/run_oa_verify47_clipboard_20261222.sh
ok 1 - copy feedback tells the truth for message and code-card copy
# tests 1
# pass 1
# fail 0
（rc=0）
```

## 4. 登记面清单（registry / env / 双写 / schema / 冲突面）

- **registry**: 无变更；`package.json` / `package-lock.json` 未改。
- **env**: 无 committed `.env`/`.dev.vars`；配置仍在 `wrangler.toml [vars]`；secrets 由 broker 注入，未读取/回显。
- **双写**: 复制反馈只是组件内存状态（1.6s 后复位），不落 localStorage、不写 durable history；剪贴板由浏览器持有。
- **schema**: 无 D1 变更；未改 `schema.sql`。
- **冲突面（与 7919 `fix/oa-verify46-stale-entry-20261222` 逐项）**：

| 面 | 7919 | 本 lane | 结论 |
| --- | --- | --- | --- |
| `public/index.html` + `public/assets/wave3-app-*.js` | 其修复对象（committed live entry 陈旧） | 仅本地冒烟时临时构建切换，冒烟后 `git checkout` + `git clean` 还原，未提交 | 无提交冲突；不认领其面 |
| `src/app/wave3-app.tsx` | 其分支报告称无产品代码改动（commit 为 docs，`no product change`） | 改消息复制反馈与代码卡 helper 调用 | 同文件不同面；无 hunk 重叠 |
| `tests/` | 无新增 | 新增 `oa_verify47_clipboard_20261222.test.tsx` + runner | 无冲突 |
| `reports/` | `reports/oa-verify46-stale-entry-20261222/` | `reports/oa-verify47-clipboard-20261222/` | 目录不同 |
| `beta` / `main` ref | 未写 | 未写 | 一致 |

## 5. 验证与冒烟节（模块 / 确切命令 / 结果原文）

| 模块/路径 | 确切命令 | 结果（脱敏） |
| --- | --- | --- |
| 复制反馈（红） | `bash tests/run_oa_verify47_clipboard_20261222.sh`（pre-fix source） | rc=1；`# pass 0 # fail 1`；`unhandledRejection: 'clipboard denied'` |
| 复制反馈（绿） | `bash tests/run_oa_verify47_clipboard_20261222.sh` | rc=0；`# pass 1 # fail 0` |
| 类型检查 | `npm run typecheck:app` | rc=0（无输出） |
| App shell 回归 | `bash tests/run_oa_wave3_app_backtest.sh` | rc=0；7/7 pass |
| 真 Worker 启动 | `wrangler dev --local --ip 127.0.0.1 --port 8857 --persist-to /tmp/oa-v47-wt113004/wrangler-state` | `Ready on http://127.0.0.1:8857`；`GET / HTTP 200 bytes=3249` |
| 真 Chromium 冒烟 | `BASE=http://127.0.0.1:8857 OUT=…/evidence node copy-smoke.mjs`（Playwright chromium headless shell 161.0.8219.4） | **rc=0**（见下） |
| 整树测试 | `OUT=/tmp/oa-v47-wt113004/full-build bash tests/run_oa_wave3_full_suite.sh` | rc=0；`# tests 704 # pass 703 # fail 0 # skipped 1` |

真浏览器冒烟先经真实文件输入导入会话，再真点击按钮；结果原文（`evidence/browser-smoke.out.json`）：

```text
load {"status":200,"title":"one-agent"}
import {"copyButtons":1,"codeCards":1}
message-copy-ok {"feedback":"✓ 已复制","clipboard":"SMOKE-COPY-需要复制的原文"}
code-copy-ok {"feedback":"✓ 已复制","clipboard":"console.log(47)"}
message-copy-reject {"feedback":"复制失败"}
code-copy-reject {"feedback":"复制失败"}
message-copy-unavailable {"feedback":"复制失败"}
consoleErrors [] pageErrors [] unhandledRejections []
```

冒烟用的 bundle 由修复后源码临时构建并经 wrangler 提供；冒烟后 `public/` 已还原，工作树只剩本 lane 的报告与测试改动。

## 6. 推送范围与自核

| 项 | 实际 |
| --- | --- |
| 推送范围 | 只推 `fix/oa-verify47-20261222`（checkpoint `51b1373`，报告提交随后） |
| `beta` / `main` | 本 lane 未写；`ls-remote` 复核 `beta=630ccd9` |
| 删除分支 | 无 |
| 部署 | 无 |
| 自核 | 结算前 `git ls-remote origin refs/heads/fix/oa-verify47-20261222` 复核实际头 |

## 7. 新问题

**无未解决的新问题。** 本 lane 发现的复制反馈缺陷已在本分支修复并有红→绿夹具。

环境观察（非产品问题）：两次会话迁移会清空隔离目录的 `.git` 与会话 `/tmp`；已从已推送 checkpoint 重建并重跑，未丢已提交工作。

**OA-VERIFY47-DONE**
