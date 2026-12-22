# OA-BETA-VERIFY29 — one-agent beta 复验（窄屏 / 金库入口 / 删除二次确认 / eval 冒烟）

- **Task**: `fix/oa-beta-verify29-20261221` · marker `OA-BETA-VERIFY29-DONE` · repo `one-agent`
- **Report branch**: `fix/oa-beta-verify29-20261221`（纯报告，不改产品代码；基线为远端 `beta`，不写 `main`）
- **Isolated worktree**: `/tmp/oa-v29-20261220-220200-16973`（唯一后缀 `v29-20261220-220200-16973`；由 `/work/one-agent` 的已有对象库 `git worktree add`，非共享 checkout）
- **Session tmp**: `/tmp/lane-oa-beta-verify29-220346-1626/`（npm cache、wrangler state、Playwright 浏览器与日志均在其下）
- **Host**: `20dd7c6f3aca`（12 位 hex 名称**不**单独作沙箱证明；`/work` 存在、broker remote、insteadOf、凭据通路均已正面核对）
- **Verified beta head**: `9805abe29ee16422041de06068a23cda15596217`（`git ls-remote origin refs/heads/beta`）
- **main for comparison**: `3a8c24422b27be5cdafda9020de4a05da7d85845`（`main` 是 `beta` 的祖先，`git rev-list --left-right --count main...beta` = `0 991`）

## 0. Gate0

**PASS。**

| Item | Observed | Verdict |
|---|---|---|
| `/work` | exists and writable | PASS |
| Target checkout | `git rev-parse --show-toplevel` = `/tmp/oa-v29-20261220-220200-16973`（worktree） | PASS |
| Remote | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| insteadOf | 全局与仓库级均有 `https://github.com/` / `git@github.com:` → `code.stickland.top` broker rewrite（另有 cnb rewrite） | PASS |
| Credentials | 走 broker capability；凭据值未读取、未记录、未回显 | PASS |
| Disk | `df -h /work /tmp`: overlay 108G，**107G available**（≥20G） | PASS |
| hostname | `20dd7c6f3aca`；仅作现场记录，不作沙箱证明 | N/A |

无阻塞门禁，未触发零写停止。

## 1. Beta head

```console
$ git ls-remote origin refs/heads/beta refs/heads/main
9805abe29ee16422041de06068a23cda15596217	refs/heads/beta
3a8c24422b27be5cdafda9020de4a05da7d85845	refs/heads/main
```

- 本轮 worktree 从 `origin/beta` = `9805abe` 切出（`9805abe Merge branch 'fix/cleanup-oa18-20261221' into beta`）。
- beta 的 live 入口为 `public/index.html` → `/assets/wave3-app-oImO4-4a.js`。

## 2. 本轮选面

按任务书对 beta 头做四项真实验证：

1. **关键页**：真启动本地 Worker，对关键页面/资产/API 发真实 HTTP 请求。
2. **窄屏**：Playwright Chromium headless，视口 **390×844**（`isMobile=true`、`hasTouch=true`），真开侧栏抽屉、行菜单、设置面板、侧栏溢出菜单。
3. **金库入口**：所有可达 UI 状态文本 + live bundle/源码静态守卫。
4. **删除二次确认**：首次点击只出确认步、取消保留、确认删除并出反馈。
5. **eval 冒烟**：`eval/runner.mjs --mode reference` 全量真跑。

## 3. 环境与真启动

```console
$ git worktree add -b fix/oa-beta-verify29-20261221 /tmp/oa-v29-20261220-220200-16973 origin/beta
$ npm ci --no-audit --no-fund --cache /tmp/lane-oa-beta-verify29-220346-1626/npm-cache
(rc=0)

$ ./node_modules/.bin/wrangler d1 execute one-agent-logs --local \
    --persist-to /tmp/lane-oa-beta-verify29-220346-1626/wrangler-state --file schema.sql -y
(rc=0)

$ ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 8797 \
    --persist-to /tmp/lane-oa-beta-verify29-220346-1626/wrangler-state
[wrangler:info] Ready on http://127.0.0.1:8797

$ cd /tmp/lane-oa-beta-verify29-220346-1626/browser-tools && npm i playwright@1.66.1
$ PLAYWRIGHT_BROWSERS_PATH=/tmp/lane-oa-beta-verify29-220346-1626/ms-playwright npx playwright install chromium
Chrome Headless Shell 161.0.8219.4 (playwright chromium-headless-shell v1260) downloaded
```

**模块**: `one-agent` Wave3 Web 应用（beta 已提交的 `public/` live assets）+ 真实本地 Worker（wrangler dev + 本地 D1/KV）+ Playwright Chromium headless。

## 4. 冒烟与实测（确切命令 + 结果原文脱敏）

本任务为**纯报告**，未修改任何产品模块；按任务要求仍执行了真启动、关键路径和真实接口调用。

### 4.1 关键页 / 接口（HTTP 真请求）

```console
$ ENTRY=wave3-app-oImO4-4a.js
$ for p in / "/assets/$ENTRY" /logs.html /robots.txt /api/mcp/_servers /api/logs/health /api/definitely-not-a-route; do
    curl -sS -o /dev/null -w 'HTTP %{http_code} bytes=%{size_download}\n' "http://127.0.0.1:8797$p"; done
```

| 路径 | 结果 |
|---|---|
| `/` | HTTP 200 bytes=3249 |
| `/assets/wave3-app-oImO4-4a.js`（beta live 主入口） | HTTP 200 bytes=6728798 |
| `/assets/pi-logger-c5fd8d090d.js` | HTTP 200 bytes=7778 |
| `/logs.html` | HTTP 200 bytes=4550 |
| `/robots.txt` | HTTP 200 bytes=1248 |
| `/api/mcp/_servers` | HTTP 200 `{"serverCount":0,"origin":"default"}` |
| `/api/logs/health` | HTTP 200 `{"ok":true,"service":"one-agent-logs","schema":1,...,"d1":true,"kv":true,...}` |
| `/api/definitely-not-a-route` | HTTP 404 `{"error":{"message":"not found"}}` |

### 4.2 窄屏 390×844（真实浏览器关键操作）

```console
$ cd /tmp/lane-oa-beta-verify29-220346-1626/browser-tools
$ OUT=/tmp/lane-oa-beta-verify29-220346-1626/evidence \
  PLAYWRIGHT_BROWSERS_PATH=/tmp/lane-oa-beta-verify29-220346-1626/ms-playwright \
  node verify29.mjs
(rc=0)  errors=[]  overflowSteps=[]  stepCount=9
```

每个状态都回读 `innerWidth / documentElement.clientWidth / scrollWidth / body.scrollWidth`：**9 个状态全部为 390 / 390 / 390 / 390，无横向溢出**；`pageerror`/console error 均为空。

| 状态 | 关键量测 / 结果 |
|---|---|
| 01 初始 | 390×844；1 条最近会话；composer 显示「未配置网关地址和 API key · 去配置」 |
| 02 侧栏抽屉 | 点 header 汉堡后 `.oa-sidebar` = `0,0 320×844`，完全在视口内；行 ⋯ 从 x=-39 移到 x=281 |
| 03 行 ⋯ 菜单 | menu `117,178.8 188×47`，`clientW=scrollW=186`，未被裁切；文本仅「删除会话」 |
| 04 首次点删除 | 出现 `recent-delete-confirm-0` 与 `recent-delete-cancel-0`；菜单文本「确认删除 \| 取消」；确认按钮 `123,184.8 176×35`；**会话仍在**（`data-session-id` 未变） |
| 05 取消 | 确认步消失；会话仍在（同一 `data-session-id`） |
| 06 确认删除 | 会话行消失（ids `[]`）；toast `112,776 166×48`，文本「已删除会话「未命名会话」 / 撤销」 |
| 07 设置面板 | 点 `right-toggle` 后 `generation-settings` = `16,472.3 358×292.7`（right=374 < 390）；面板文本含模型/网关/API key/思考/开发者模式，**无金库字样** |
| 08 侧栏溢出菜单 | 菜单文本仅「导入会话 JSONL」 |

### 4.3 金库入口（应为已移除）

- 上述 9 个状态的 `document.body.innerText` 均匹配 `/金库|vault|解锁/gi`：**全部为 `[]`**（主界面、抽屉、行菜单、确认步、设置面板、溢出菜单）。
- 全量套件中的静态守卫 3 项均通过（见 4.4）：金库模块文件不存在、`src/**` 无金库 UI 文案/`VAULT_LOCKED` 运行时分支、live 入口唯一且 bundle 无金库残留。

### 4.4 TypeScript 全量套件

```console
$ OUT=/tmp/lane-oa-beta-verify29-220346-1626/oa-full-build \
  bash tests/run_oa_wave3_full_suite.sh
(rc=0)
# tests 693
# pass 692
# fail 0
# cancelled 0
# skipped 1
# todo 0
```

- 相关用例原文：`ok 197 - DOM: row delete asks first; cancel keeps the session; confirm deletes with feedback`；`ok 560 - 金库相关模块文件已从源码删除`；`ok 561 - src 源码不含金库 UI 文案或运行时 VAULT_LOCKED 分支`；`ok 562 - live 入口存在、唯一且 bundle 不含金库残留`。
- 唯一 skip 为 `ok 658 - rejected command is skipped`（既有 skip，与本轮面无关）。

### 4.5 eval 冒烟

```console
$ TMPDIR=/tmp/lane-oa-beta-verify29-220346-1626/tmp node eval/runner.mjs --mode reference
(rc=0)
repo report: not written (default; pass --write to update eval/*.json)
mode=reference  total=50  pass=50  fail=0
Tier A: 10/10   Tier B: 40/40
regression gate (Tier A 10/10 + Tier B 40/40): PASS
```

报告原文：`reports/oa-beta-verify29-20261221/eval-reference-report.json`（从 runner 的临时输出复制）。

## 5. 新问题

**本轮未发现新问题**，未触发 `lane_notify(blocked)`。

已知问题沿用此前窄屏复验报告 `reports/oa-narrow-verify-20261221/report.md` 的 P1–P6（未命名会话不可区分、390px 模型菜单遮挡 composer、toast 与模型按钮重叠、触控目标偏小、模型标签省略、标题第二行无省略号），本轮未重复上报，也未在本任务中修改。

## 6. 证据

`reports/oa-beta-verify29-20261221/`（sha256 前 12 位）：

| 文件 | sha256 前缀 | 内容 |
|---|---|---|
| 01-initial-390.png | `8fc7e02f4b6e` | 初始窄屏 |
| 02-drawer-390.png | `abc6c6485dac` | 侧栏抽屉 |
| 03-row-menu-390.png | `437facd2a390` | 行 ⋯ 菜单 |
| 04-confirm-step-390.png | `e1594fe7dbae` | 删除二次确认 |
| 05-after-cancel-390.png | `abc6c6485dac` | 取消后（会话保留） |
| 06-after-delete-390.png | `da2dc3c5e0de` | 确认删除 + toast/撤销 |
| 07-right-panel-390.png | `56ae9246a93d` | 设置面板 |
| 08-sidebar-overflow-390.png | `f21c274d0619` | 侧栏溢出菜单 |
| verify29.json | `e063deae3426` | 全部 DOM 量测、文本、错误与溢出判定原始值 |
| eval-reference-report.json | `833c2e2fd136` | eval reference 50/50 报告 |

## 7. 分支头

- 本报告与证据提交在 `fix/oa-beta-verify29-20261221`；分支头以远端为准：
  `git ls-remote origin refs/heads/fix/oa-beta-verify29-20261221`
- 只推本分支并合入 `beta`；未直推 `main`。
