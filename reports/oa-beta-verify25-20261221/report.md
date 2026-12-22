# OA-BETA-VERIFY25 — one-agent beta 复验第 25 轮（2026-12-21）

- **Task**: `fix/oa-beta-verify25-20261221` · marker `OA-BETA-VERIFY25-DONE` · repo `one-agent`
- **Report branch**: `fix/oa-beta-verify25-20261221`（纯报告；基线为远端 `beta`，不写 `main`/`beta`）
- **Isolated checkout**: `/work/one-agent-verify25-20261221`（带本分支唯一后缀；从租约 provision 的 `/work/one-agent` 复制后在隔离目录内经 broker fetch，非共享 checkout）
- **Session tmp**: `/tmp/lane-oa-beta-verify25-20261221/`（npm cache、wrangler state、Playwright 浏览器、脚本与日志均在其下）
- **Host**: `1da10b127e75`（12 位 hex 名称**不**单独作沙箱证明；`/work`、目标仓 checkout、broker remote、insteadOf、凭据通路均已正面核对）
- **Verified beta head**: `9805abe29ee16422041de06068a23cda15596217`（`git ls-remote origin refs/heads/beta`）
- **main（对照）**: `3a8c24422b27be5cdafda9020de4a05da7d85845`
- **性质**: 纯报告，不改业务源码；只推本分支。

## 0. Gate0

**PASS。**

| 检查 | 结果 |
| --- | --- |
| hostname | `1da10b127e75`，非 `hcss-ecs-47d5`；12 位 hex 仅作现场记录，不作沙箱证明 |
| `/work` | 存在（`drwxr-xr-x`）；`/work/one-agent` 为 git checkout（`.git` 存在，`git status` 可用） |
| 隔离 | 目标 `/work/one-agent-verify25-20261221`；会话 tmp `/tmp/lane-oa-beta-verify25-20261221/` |
| 磁盘 | overlay 108G，`df -h /work` 可用 **107G** ≥ 20G |
| insteadOf | broker rewrite 已存在：`https://github.com/`、`git@github.com:` → `code.stickland.top`（另有 cnb）；未改动 |
| Remote | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` |
| 凭据 | `credential.helper=!cred-git-helper`；未读取、未记录、未回显凭据值 |
| clone 合规 | 先复制租约 checkout 到隔离目录，再经 broker fetch；未匿名克隆私仓，未直连 GitHub 认证重试 |

## 1. Beta head（ls-remote）

```console
$ git ls-remote origin refs/heads/beta refs/heads/main
9805abe29ee16422041de06068a23cda15596217	refs/heads/beta
3a8c24422b27be5cdafda9020de4a05da7d85845	refs/heads/main
```

## 2. beta 头与 verify21/22/24 的包含关系

判定用祖先检查 + 报告 marker + 产品代码差异；不把“报告分支未合入”等同于“产品代码缺失”。

```console
$ git merge-base --is-ancestor eff4a01 HEAD; echo rc=$?
rc=0        # verify21 merge 已在 beta

$ git merge-base --is-ancestor 672c102 HEAD; echo rc=$?
rc=1        # verify22 报告提交不在 beta

$ git merge-base --is-ancestor 892d141 HEAD; echo rc=$?
rc=1        # verify24 报告提交不在 beta
```

| 轮次 | 证据 | 判定 |
| --- | --- | --- |
| verify21 | `eff4a01` 是 beta 祖先 rc=0；`reports/oa-beta-verify21-20261221.md` 在 beta 树且含 `OA-BETA-VERIFY21-DONE` | **报告已合入 beta** |
| verify22 | `672c102` 非 beta 祖先 rc=1；纯报告分支。其基线 `2fe872b` 是 beta 祖先，且 `git diff --name-only 2fe872b HEAD \| grep -Ev '^reports/'` 为空（17 files / 1939 insertions 全在 reports/ 与 evidence 图） | **产品代码等价；报告分支已结算但未合入 beta** |
| verify24 | `892d141` 非 beta 祖先 rc=1；纯报告分支（仅 `reports/oa-beta-verify24-20261221/report.md` 93 行）。其报告记录的 Verified beta head 即 `9805abe`，与当前 beta 头一致 | **报告所述产品状态与 beta 头一致；报告分支已结算但未合入 beta** |

结论：beta 头 `9805abe` **包含 verify21 的报告与三者所验证的产品代码状态**；verify22/24 为纯报告分支，其提交本身未合入 beta（与任务“已结算”一致），不构成产品回归。

## 3. 关键页真打开冒烟（本地真启动）

安装与启动：

```console
$ npm install --no-audit --no-fund --cache /tmp/lane-oa-beta-verify25-20261221/npm-cache   # rc=0
$ ./node_modules/.bin/wrangler d1 execute one-agent-logs --local \
    --persist-to /tmp/lane-oa-beta-verify25-20261221/wrangler-state --file schema.sql -y      # rc=0
$ setsid nohup ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 8831 \
    --persist-to /tmp/lane-oa-beta-verify25-20261221/wrangler-state &
[wrangler:info] Ready on http://127.0.0.1:8831
$ for p in / /logs.html /assets/wave3-app-oImO4-4a.js /assets/pi-logger-c5fd8d090d.js \
           /assets/catalog-data-v3.js /favicon.1e6bda1f.ico /robots.txt \
           /api/mcp/_servers /api/logs/health /api/logs/query /api/definitely-not-a-route; do
    curl -sS -o /dev/null -w 'HTTP %{http_code} bytes=%{size_download}\n' "http://127.0.0.1:8831$p"; done
```

```text
/                                        HTTP 200 bytes=3249
/logs.html                               HTTP 200 bytes=4550
/assets/wave3-app-oImO4-4a.js             HTTP 200 bytes=6728798
/assets/pi-logger-c5fd8d090d.js          HTTP 200 bytes=7778
/assets/catalog-data-v3.js               HTTP 200 bytes=140285
/favicon.1e6bda1f.ico                    HTTP 200 bytes=139538
/robots.txt                              HTTP 200 bytes=1248
/api/mcp/_servers                        HTTP 200 bytes=36
/api/logs/health                         HTTP 200 bytes=229
/api/logs/query                          HTTP 200 bytes=967
/api/definitely-not-a-route              HTTP 404 bytes=33
```

线上只读对照（未部署、未改动）：

```text
/                                        HTTP 200 bytes=3249
/logs.html                               HTTP 200 bytes=4550
/assets/wave3-app-DqWKKpuX.js            HTTP 200 bytes=6726971
/assets/pi-logger-c5fd8d090d.js          HTTP 200 bytes=7778
/assets/catalog-data-v3.js               HTTP 200 bytes=140285
/favicon.1e6bda1f.ico                    HTTP 200 bytes=139538
/api/logs/health                         HTTP 200 bytes=232
/api/mcp/_servers                        HTTP 200 bytes=31
```

## 4. 真浏览器冒烟（Playwright Chromium headless）

安装与确切命令：

```console
$ cd /tmp/lane-oa-beta-verify25-20261221/browser-tools
$ npm install playwright --no-audit --no-fund --cache /tmp/lane-oa-beta-verify25-20261221/npm-cache   # rc=0
$ PLAYWRIGHT_BROWSERS_PATH=/tmp/lane-oa-beta-verify25-20261221/ms-playwright \
    npx playwright install chromium-headless-shell                                      # rc=0
$ PLAYWRIGHT_BROWSERS_PATH=/tmp/lane-oa-beta-verify25-20261221/ms-playwright node smoke.mjs      # rc=0
$ PLAYWRIGHT_BROWSERS_PATH=/tmp/lane-oa-beta-verify25-20261221/ms-playwright node interact.mjs   # rc=0
```

| 模块 | 真调用结果（原文摘录） |
| --- | --- |
| 应用壳 / 未配 key 提示 | `title=one-agent`；`placeholder="输入任务"`；`disabled=true`；`reasonText="未配置网关地址和 API key · 去配置"`；`vaultHits=[]` |
| 「去配置」焦点 | `activeTestId="api-key"`，`activeTag=INPUT`，`activeType=password`，`attentionClass="oa-field-attention"` |
| 填写网关 + key 后 | `placeholder="输入任务，Enter 发送，Shift+Enter 换行"`，`disabled=false`，原因行消失 |
| 删除二次确认 | 行数 1 → 打开菜单 → 取消 → 行数 1、菜单关闭；再打开 → 确认删除 → 行数 0，toast `已删除会话「未命名会话」` |
| 窄屏 390 / 320 | 关闭与打开抽屉均 `hOverflow=0`；抽屉 open `x=0 w=320`（390）、`x=0 w=268.796875`（320） |
| logs.html | HTTP 200，`title="one agent · 日志台"`，日志筛选/查询控件真实渲染 |
| 控制台 | 本地三轮 `consoleErrors=[]`；资源请求 host 仅 `127.0.0.1:8831`（无 models.dev 外呼） |
| 线上入口（只读） | HTTP 200；入口仍为 main 的 `wave3-app-DqWKKpuX.js`，composer 旧文案「未配置网关地址和 API key」（verify19/22 已报，非新增）；CSP 拦截 cloudflare insights beacon 亦为 verify19 已报 |

## 5. 回归与构建

```console
$ node eval/runner.mjs --mode reference
mode=reference  total=50  pass=50  fail=0
Tier A: 10/10   Tier B: 40/40
regression gate (Tier A 10/10 + Tier B 40/40): PASS

$ bash scripts/build-wave3-release.sh --check
wave3 bundle fresh: /assets/wave3-app-oImO4-4a.js
wave3 bundle sha256: a1740502ed0f4d75cba522d7153c6eb34c8c341b013ce248d7a8d94301c5a4d3   # rc=0

$ npm run typecheck:app
> tsc -p tsconfig.app.json                                                          # rc=0
```

## 6. 新问题

**无。** 本轮未发现新的产品阻断或回归；未触发 `lane_notify` blocked/milestone。

非新增、已记录项（不在本轮范围展开）：搜索模糊高亮错位、同名未命名会话不可区分、窄屏撤销 toast 遮挡、线上入口仍为 main 而 beta 未部署、线上 third-party beacon CSP 报错（verify19 已报）、verify22/24 纯报告分支未合入 beta（已结算，非产品缺陷）。

## 7. 结算节（附冒烟节）

| 模块 | 确切命令 | 结果原文脱敏 |
| --- | --- | --- |
| 本地 Worker 真启动 | `wrangler dev --local --ip 127.0.0.1 --port 8831 --persist-to /tmp/lane-oa-beta-verify25-20261221/wrangler-state` | `Ready on http://127.0.0.1:8831`；关键页/API 全符合，未知路由 404 |
| Web UI 真浏览器 | `PLAYWRIGHT_BROWSERS_PATH=... node /tmp/lane-oa-beta-verify25-20261221/browser-tools/smoke.mjs` | rc=0；320/390 hOverflow=0，console error 0，vault 0 命中 |
| 配置/删除交互 | `PLAYWRIGHT_BROWSERS_PATH=... node /tmp/lane-oa-beta-verify25-20261221/browser-tools/interact.mjs` | rc=0；填写后 composer 启用；删除取消保留、确认删除+toast |
| 评测回归 | `node eval/runner.mjs --mode reference` | `total=50 pass=50 fail=0`，Tier A 10/10，Tier B 40/40，gate PASS |
| Bundle 新鲜度 | `bash scripts/build-wave3-release.sh --check` | rc=0；`wave3 bundle fresh: /assets/wave3-app-oImO4-4a.js`；sha256 `a1740502…a4d3` |
| 类型检查 | `npm run typecheck:app` | `tsc -p tsconfig.app.json` rc=0 |
| 新问题节 | - | **无** |

## 8. 结论

- **Gate0**: PASS（`/work` 与 checkout 正面存在；hostname 仅记录）。
- **Beta head**: PASS（`9805abe29ee16422041de06068a23cda15596217`）。
- **verify21/22/24**: verify21 报告已合入 beta；verify22/24 为已结算纯报告分支，未合入 beta，但产品代码状态与 beta 头等价/一致（§2）。
- **关键页与真浏览器冒烟**: PASS。
- **回归**: eval 50/50、bundle fresh、typecheck 均 PASS。
- **新问题**: 无。
- **改动**: 纯验证报告，无业务源码改动；只推本分支，不直推 `main`/`beta`。

OA-BETA-VERIFY25-DONE
