# OA-BETA-VERIFY34 — one-agent beta 复验（关键页真实浏览器 + 390px 窄屏 + 金库/删除确认/未配 key）

- **Task / branch**: `fix/oa-beta-verify34-20261221` · marker `OA-BETA-VERIFY34-DONE` · repo `one-agent`
- **性质**: 只复验，无产品改动（纯报告分支）。未新增任何二级描述/标签。
- **Base / verified beta head**: `d5cd4fd`（`Merge branch 'fix/cleanup-oa20-20261221' into beta`；`git ls-remote origin refs/heads/beta` 仍为该值）
- **main（对照，未动）**: `3a8c244`
- **Isolated worktree**: `/work/one-agent-v34-r2`（本分支唯一后缀；从租约内 `/work/one-agent` 的 broker remote 取 beta 后新建 worktree）
- **Session tmp**: `/tmp/lane-OA-BETA-VERIFY34-DONE/`（Playwright 浏览器、构建产物、日志与证据均在此）
- **Host**: `bc0f764fe060`（12 位 hex 名称**不**单独作沙箱证明；另已核对 `/work` 存在、隔离 worktree、broker remote/insteadOf/credential helper）

## 0. Gate0

**PASS。**

| Item | Observed | Verdict |
|---|---|---|
| `/work` | 存在（`one-agent`、`one-agent-v34-r2` 等） | PASS |
| Target checkout | `/work/one-agent-v34-r2`，独立 worktree/分支 | PASS |
| Remote | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| insteadOf | `/tmp/.gitconfig` 已含 `https://github.com/` / `git@github.com:` → broker rewrite | PASS |
| Credentials | `credential.helper = !cred-git-helper`；凭据值未读取/未回显 | PASS |
| Disk | `df -h /work`：overlay 108G，**103G available**（≥20G） | PASS |
| hostname | `bc0f764fe060`；仅作现场记录 | N/A |

未触发零写停止。

## 1. 范围

按任务指定切片复验：关键页真实 Chromium 渲染（1280×800 与 390×844 窄屏）、金库入口/文案缺席、会话删除二次确认、未配置 key 提示；不重做 verify31/30 的 `public/index.html` 冲突，不改 `main`。

## 2. 环境与构建

```console
$ npm ci --no-audit --no-fund
(rc=0)
$ npm run typecheck:app
(rc=0)
$ npm run build:wave3 -- --outDir /tmp/lane-OA-BETA-VERIFY34-DONE/dist
(rc=0; entry wave3-app-BxlQfTNA.js)
```

真实浏览器：Playwright `1.65.1` + Chromium headless shell `159.0.8154.6`，本地静态服务 `http://127.0.0.1:8901/`（源码构建产物，含 `logs.html`）。

## 3. 复验结果

浏览器脚本共 **40 项断言，40 PASS / 0 FAIL**（原始值见 `verify-results.json`）：

| 面 | 结果 |
|---|---|
| 1280px / 390px 应用挂载（启动壳已移除） | PASS |
| 金库入口/文案缺席：`body.innerText` 与 `data-testid/aria-label/title/placeholder` 均无 `vault/金库` | PASS（两个宽度） |
| 未配 key 提示：空态入口、composer 阻塞原因、设置状态均显示「未配置…」 | PASS |
| 「去配置 / 填上网关与 API key」打开设置并把焦点落到 `API key` 输入框 | PASS |
| 删除二次确认：首次点击只出现 `确认删除/取消`；取消保留会话；确认后删除并出现可撤销 toast | PASS |
| 390px：无横向溢出（静止/设置打开），侧栏默认 off-canvas，汉堡抽屉打开后 `new-task` 可达 | PASS |
| 390px：删除确认按钮在视口内；设置面板与 API key 输入框在视口内 | PASS |
| 日志台 `logs.html`（1280/390）：渲染、key 输入可见、无横向溢出 | PASS |

补充交互探针（同一真实浏览器，rc=0）：只填网关 → 「未配置 API key」；只填 key → 「未配置网关地址」；两项都填 → composer 就绪并可回车发送提示；刷新后设置保留；删除后点「撤销」会话数恢复。

全量套件：

```console
$ OUT=/tmp/lane-OA-BETA-VERIFY34-DONE/full-build bash tests/run_oa_wave3_full_suite.sh
(rc=0: tests 694, pass 693, fail 0, skipped 1, duration 177s)
```

唯一 skip 为既有跳过项，与本轮面无关。

## 4. Smoke（模块 + 确切命令 + rc）

- **Module**: UI（`src/app` Wave3 应用壳，真实 Chromium 渲染）
- **Command**: `node /tmp/lane-OA-BETA-VERIFY34-DONE/verify.mjs`
- **Result**: `rc=0`（40/40 checks；关键路径：金库缺席、删除确认、未配 key 提示、390px 窄屏）
- **Build command**: `npm run build:wave3 -- --outDir /tmp/lane-OA-BETA-VERIFY34-DONE/dist` → `rc=0`
- **Full suite command**: `OUT=/tmp/lane-OA-BETA-VERIFY34-DONE/full-build bash tests/run_oa_wave3_full_suite.sh` → `rc=0`

## 5. 新问题

**无。** 未发现需要修复的小缺陷；无 BLOCKED。

已知保留状态（按任务要求**不重做**）：`public/index.html` 仍指向 `wave3-app-B76kEYzI.js`（verify31/30/32 冲突保留的结果），而 beta 源码构建为 `wave3-app-BxlQfTNA.js`，故 `bash scripts/build-wave3-release.sh --check` 报 `STALE committed bundle`（rc=1）。本轮未改该冲突行、未重建 live bundle。

## 6. 分支头

- 报告、证据提交在 `fix/oa-beta-verify34-20261221`。
- 分支头以远端为准：`git ls-remote origin refs/heads/fix/oa-beta-verify34-20261221`。
- 只推本分支；未直推 `main` 或 `beta`（合并目标为 `beta`，由 merge 批处理）。

## 7. 证据文件

| 文件 | 内容 |
|---|---|
| `verify-results.json` | 40 项断言的原始名称/结果/详情 |
| `desktop-1280.png` | 1280px 关键页 |
| `narrow-390.png` | 390px 窄屏 |
