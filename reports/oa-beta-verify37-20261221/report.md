# OA-BETA-VERIFY37 — one-agent beta 复验（思考级别：选择器 / 请求信封 / 分支恢复）

- **Task**: `fix/oa-beta-verify37-20261221` · marker `OA-BETA-VERIFY37-DONE` · repo `one-agent`
- **Branch**: `fix/oa-beta-verify37-20261221`（从 `origin/beta` 切出；只推本分支，不写 `main`/`beta`）
- **Isolated checkout**: `/work/oa-verify37-1048`（brief 指定目录，经 broker `insteadOf` 克隆）
- **Session tmp**: `/tmp/lane-verify37-1048/`（npm cache、wrangler state、Playwright 浏览器、脚本与日志）
- **Host**: `89140bf74f25`（12 位 hex 名称**不**单独作沙箱证明；下表的 `/work`、磁盘、broker remote 均为正面核对）
- **Beta head（本轮基线/收尾）**: `f278911f0fa80df0e64ff0cb28aae44e4f66be8f`
- **main（对照，未触碰）**: `3a8c24422b27be5cdafda9020de4a05da7d85845`
- **性质**: 小缺陷修复 + 真浏览器冒烟；修复提交 `7e0a62b`，报告提交为分支 tip。

> 会话中断说明：本轮中途遇到一次网关传输错误。隔离目录按 broker 重建；控制面恢复包的 `work.patch` 与 `untracked.txt` 均为 0 字节，没有已提交工作丢失。重建后重新执行了冒烟，本文所有输出均来自重建后的实测。

## 0. Gate0

**PASS。**

| 检查 | 结果 | 判定 |
| --- | --- | --- |
| hostname | `89140bf74f25`，非 `hcss-ecs-47d5` | N/A（不单独作证明） |
| `/work` | 存在且可写；隔离目录 `/work/oa-verify37-1048` | PASS |
| 磁盘 | `df -h /work`：overlay 108G，可用 **104G**（≥20G） | PASS |
| insteadOf | `https://github.com/`、`git@github.com:` → `code.stickland.top`（另有 cnb）已存在 | PASS |
| Remote | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| 隔离 | 独立 clone，非共享 checkout；会话文件全在 `/tmp/lane-verify37-1048` | PASS |

未触发 blocked；没有零写入停止。

## 1. Beta head

```console
$ git ls-remote origin refs/heads/beta refs/heads/main
f278911f0fa80df0e64ff0cb28aae44e4f66be8f	refs/heads/beta
3a8c24422b27be5cdafda9020de4a05da7d85845	refs/heads/main
```

- 起点与收尾均为 `f278911`；本轮未改 `main`/`beta`。

## 2. 去重与选面

先读 `origin/beta` 上 verify4–verify35 的已推送报告（`reports/oa-beta-verify*.md`），不重复其结论。已覆盖过的面包括：

- 关键页/接口、金库入口移除、删除二次确认+撤销、未配 key 提示、模型目录来源；
- 窄屏 320/360/390/768、抽屉/浮层/提示条遮挡、搜索模糊标注、未命名会话区分；
- 会话树、JSONL 导入导出、日志台与日志 API；
- 已配置 MCP 服务器、Cron 面板、主题持久化/系统偏好跟随、高级调试面板的审批/预算/终端基础操作。

**本轮选面**：`思考`（thinking level）整条链路的真浏览器面——

- 设置面板 `thinking-level-select` 的选项随模型 `reasoning` 能力变化；
- 选择后写入 `oa-wave3-settings-v1`、追加 `thinking_level_change` 会话条目、跨 reload 保持；
- 非 reasoning 模型只显示 `off`，但不抹掉已保存的偏好；
- 切回 reasoning 模型后偏好恢复；
- **会话树跳转后的分支级别恢复**（本轮发现缺陷的地方）；
- 下一回合 `/api/proxy` 请求信封里的 `reasoning_effort` / `thinking`。

此前 verify 系列没有覆盖 thinking（`git grep -il thinking origin/beta -- reports/oa-beta-verify*` 无命中）。

## 3. 环境与真启动

```console
$ cd /work/oa-verify37-1048
$ npm ci --no-audit --no-fund --cache /tmp/lane-verify37-1048/npm-cache
（rc=0）
$ ./node_modules/.bin/wrangler d1 execute one-agent-logs --local \
    --persist-to /tmp/lane-verify37-1048/wrangler-state --file schema.sql -y
（rc=0）
$ ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 8837 \
    --persist-to /tmp/lane-verify37-1048/wrangler-state
[wrangler:info] Ready on http://127.0.0.1:8837
$ curl -sS -o /dev/null -w 'GET / HTTP %{http_code} bytes=%{size_download}\n' http://127.0.0.1:8837/
GET / HTTP 200 bytes=3249
$ cd /tmp/lane-verify37-1048/browser-tools && npm i playwright
$ PLAYWRIGHT_BROWSERS_PATH=/tmp/lane-verify37-1048/ms-playwright \
    ./node_modules/.bin/playwright install chromium
（rc=0；chromium headless shell 161.0.8219.4）
```

浏览器冒烟使用**本轮从修复后源码构建的 bundle**（仓库里已提交的 live 入口是 verify34 记录的保留状态，未部署、未在本轮改动）：

```console
$ npm run build:wave3 -- --outDir /tmp/lane-verify37-1048/wave3-build
（rc=0）
$ python3 scripts/wave3_entry.py select --dir /tmp/lane-verify37-1048/wave3-build/assets
wave3-app-YeuVCotF.js
```

临时把构建产物放进 `public/assets` 并把 `public/index.html` 指向它跑冒烟；冒烟后已恢复：

```console
$ git checkout -- public/index.html && git clean -fdq public/assets
$ git status --short public
（空）
```

## 4. 缺陷与修复

**现象（修复前实测）**：在会话树里跳转到一个较早的分支后，活动叶是该分支上的 `thinking_level_change=high`，但设置面板仍显示 `low`，下一回合的 `/api/proxy` 信封仍带 `reasoning_effort=low`。原因是选择器读全局保存的 `settings.thinkingLevel`，而分支条目只写进 `SessionManager`，UI 与生成路径没有使用 `manager.currentThinkingLevel()`。

**修复（`7e0a62b`）**：

- `src/session/sessionActions.ts`：新增 `branchThinkingLevel(manager, saved)` —— 活动分支有 `thinking_level_change` 时返回分支级别，否则原样返回保存的偏好（全新会话不会被清成 `off`）。
- `src/app/wave3-app.tsx`：`handleTreeNavigate` / `handleTreeFork` 成功后用该值同步设置（不追加新条目）。
- `tests/oa_gap_q5_thinking.test.ts`：新增分支恢复回归用例（跳转前 low → 跳到 high 条目 → UI 值应为 high；无分支条目时保留 max）。

## 5. Smoke（确切命令 + rc + 关键输出）

### 5.1 修复前复现

命令（脚本 `/tmp/lane-verify37-1048/browser-tools/thinking-envelope.mjs`：真页面操作 + Playwright 在 `/api/proxy` 边界注入 SSE，UI/流解析/会话落库均为真实代码路径）：

```console
$ PLAYWRIGHT_BROWSERS_PATH=/tmp/lane-verify37-1048/ms-playwright node thinking-envelope.mjs
（rc=0）
```

关键输出（修复前）：

```json
{ "selBeforeNavigate": "low",
  "selAfterNavigate": "low",
  "capturedReasoningEffort": "low",
  "capturedThinking": { "type": "enabled" },
  "treeAfterNavigate": [
    { "type": "thinking_level_change", "active": "true", "leaf": "true" },
    { "type": "thinking_level_change", "active": "false", "leaf": "false" } ] }
```

叶在 high 条目，选择器和请求信封却仍是 low。

### 5.2 修复后（同一脚本、同一命令）

```console
$ PLAYWRIGHT_BROWSERS_PATH=/tmp/lane-verify37-1048/ms-playwright node thinking-envelope.mjs
（rc=0）
```

关键输出：

```json
{ "selBeforeNavigate": "low",
  "selAfterNavigate": "high",
  "capturedReasoningEffort": "high",
  "capturedThinking": { "type": "enabled" },
  "capturedModel": "deepseek-flash",
  "consoleErrors": [] }
```

### 5.3 思考面完整冒烟

命令（脚本 `thinking-smoke.mjs`：选择/high 持久化/reload/非 reasoning 模型夹取/切回/两次改动/会话树跳转/reload）：

```console
$ PLAYWRIGHT_BROWSERS_PATH=/tmp/lane-verify37-1048/ms-playwright node thinking-smoke.mjs
（rc=0）
```

关键输出（节选）：

```text
selInitial:          value=off, options=[off,minimal,low,medium,high,xhigh,max]
selAfterHigh:        value=high
selAfterReload:      value=high
settingsAfterReload: { modelId: "deepseek-flash", thinkingLevel: "high" }
selNonReasoning:     value=off, options=[off]          # GPT-4o
settingsNonReasoning:{ modelId: "gpt-4o", thinkingLevel: "high" }  # 偏好未被抹掉
selBackReasoning:    value=high                        # 切回 reasoning 模型恢复
selAfterLow:         value=low
selAfterNavigate:    value=high                        # 跳到 high 分支后恢复
selAfterNavigateReload: value=high
treeAfterNavigate:   leaf=high 条目, active=true
consoleErrors:       []
```

### 5.4 类型检查与全量 TS 套件

```console
$ npm run typecheck:app
（rc=0）

$ OUT=/tmp/lane-verify37-1048/full-build bash tests/run_oa_wave3_full_suite.sh
（rc=0）
```

套件汇总原文：

```text
# tests 695
# pass 694
# fail 0
# cancelled 0
# skipped 1
# todo 0
```

唯一 skip 为既有跳过项，与本轮面无关。

## 6. 新问题

**无。** 本轮唯一发现（分支跳转后思考级别不恢复）已在本分支修复并有浏览器冒烟 + 回归用例。未触发 `lane_notify(blocked)`。

既有、非本轮新增的记录不重复展开：搜索模糊高亮错位、同名未命名会话不可区分、窄屏提示条遮挡（verify19 等已报）；API key 出现在 `value`/outerHTML、「去配置」总聚焦 API key（verify17/18/20 已报）；已提交 live 入口与源码构建不一致（verify34 按任务要求保留）。

## 7. 结算

| 项 | 结果 |
| --- | --- |
| 选面 | 思考级别整链路（此前 verify 系列未覆盖） |
| 真冒烟 | 真 Worker + Playwright 真页面；修复前 low/low 复现，修复后 high/high；`thinking-smoke` 全项通过，console error 0 |
| 缺陷修复 | 1 个（分支跳转/ fork 后思考级别未恢复）→ `7e0a62b` |
| 回归 | `typecheck:app` rc=0；全量 TS 套件 695/694 pass/0 fail/1 skip |
| 推送范围 | 只推 `fix/oa-beta-verify37-20261221`；未推 `main`/`beta`，未部署 |
| 前端守则 | 未新增任何副标题/说明标签；沿用现有布局与文案 |

OA-BETA-VERIFY37-DONE
