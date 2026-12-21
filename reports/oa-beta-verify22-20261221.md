# OA-BETA-VERIFY22 — one-agent beta 复验第 22 轮（2026-12-21）

- **Task**: `fix/oa-beta-verify22-20261221` · marker `OA-BETA-VERIFY22-DONE` · repo `one-agent`
- **Report branch**: `fix/oa-beta-verify22-20261221`（纯报告；不写 `main`/`beta`）
- **Isolated checkout**: `/work/one-agent-verify22-20261221`（带本分支唯一后缀；从租约 provision 的 `/work/one-agent` 复制，非共享 checkout）
- **Session tmp**: `/tmp/oa-beta-verify22-20261221/`（npm cache、wrangler state、Playwright 浏览器、脚本与日志均在其下）
- **Host**: `2211e8101c33`（12 位 hex **不**单独作沙箱证明；`/work`、目标仓 checkout、broker remote、insteadOf、credential helper 均已正面核对）
- **Beta head 复验开始时**: `2fe872b2af60fbc6fa49cbedfc2b6c7d9222d432`
- **Beta head 复验结束时**: `5a57160c117d352504a596bf2cc7c61a63226c01`（仅合入 verify18/19/20 报告，见 §1）
- **main（对照）**: `3a8c24422b27be5cdafda9020de4a05da7d85845`
- **性质**: 纯报告，无业务代码改动。

## 0. Gate0

**PASS。**

| Item | Observed | Verdict |
|---|---|---|
| `/work` | 存在；隔离目标 `/work/one-agent-verify22-20261221` | PASS |
| Target repo | `git rev-parse --show-toplevel` = 隔离目录（`.git` 存在） | PASS |
| Remote | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| insteadOf | `https://github.com/` / `git@github.com:` → broker；另有 cnb rewrite | PASS |
| Credentials | `credential.helper=!cred-git-helper`；未读取、未记录、未回显凭据 | PASS |
| Disk | `df -h /work`：overlay 108G，**101G available**（≥20G） | PASS |
| hostname | `2211e8101c33`；仅作现场记录，不作沙箱证明 | N/A |

## 1. Beta head

```console
$ git ls-remote origin refs/heads/beta refs/heads/main
5a57160c117d352504a596bf2cc7c61a63226c01	refs/heads/beta
3a8c24422b27be5cdafda9020de4a05da7d85845	refs/heads/main
```

- 本轮开始时 beta 为 `2fe872b`（与 verify19/20 记录一致）；结束时前进到 `5a57160`。
- `5a57160` 是 verify18/19/20 报告分支的合并：

```console
$ git log --oneline -5 origin/beta
5a57160 Merge branch 'fix/oa-beta-verify20-20261221' into beta
16ccf2f Merge branch 'fix/oa-beta-verify19-20261221' into beta
7ccf12c Merge branch 'fix/oa-beta-verify18-20261221' into beta
5324264 docs(report): OA beta verify19 ...[OA-BETA-VERIFY19-DONE]
5fe2af0 docs(report): OA beta verify20 ...[OA-BETA-VERIFY20-DONE]

$ git diff --stat 2fe872b origin/beta | tail -1
15 files changed, 1568 insertions(+)   # 全部在 reports/ 下，无 src/public/worker 改动
```

因此 §2–§4 的产品冒烟结论对 `5a57160` 同样成立（产品代码与 `2fe872b` 相同）。

## 2. verify19 结论复核（任务提到的 7258/7263 两轮之一）

方法：本地真启动 beta head（`public/` live assets + workerd），Playwright Chromium 真浏览器；预置 4 条本地会话（含 2 条同名「未命名会话」）。

| 项 | verify19 原结论 | 本轮实测 | 是否仍成立 |
|---|---|---|---|
| 窄屏布局 390/320 | PASS | `hOverflow=0`（closed/open drawer 均 0）；drawer open `x=0 w=269`（320）/`w=320`（390） | **成立** |
| 搜索模糊匹配标注 | FAIL（高亮错位/截断） | `"  quicksort   TYPESCRIPT "` → `<mark>TypeScrip</mark>`（9，少 1 字符）；`"usage budget"` → `<mark>budge</mark>`（5）；对照组 `"typescript quick"` → `TypeScript`（10） | **成立（同一 bug）** |
| 未命名会话区分 | FAIL（仅 DOM id 可区分） | 3 行同名会话：可见标签唯一值 **1**，`data-session-id` 唯一值 **3**，无障碍名唯一值 **1** | **成立** |
| 提示条遮挡 | PARTIAL | 320：toast 160×53.2，压模型选择器 **2912 px²**、原因行 **2750 px²**；390：180.4×48，压模型选择器 **2218.1 px²**、原因行 **2165.3 px²**；1280：0 | **成立（数值一致）** |
| 线上入口 vs beta head | 需确认 | 线上 index md5 `54901588…` = main；beta `c1166611…`。线上入口 `wave3-app-DqWKKpuX.js`，beta 入口 `wave3-app-oImO4-4a.js`；线上 composer 仍是旧文案「未配置网关地址和 API key」 | **成立（线上跑 main，beta 未部署）** |

- 顶部错误提示条与 header 重叠 6px（verify19 新问题 5）本轮未注入错误态，未重测；没有新证据推翻。
- 以上均为 verify19 已报问题，**不是新问题**，未重复 `lane_notify`。

## 3. verify20 结论复核（另一轮）

| 项 | verify20 原结论 | 本轮实测 | 是否仍成立 |
|---|---|---|---|
| Beta head | 未前进 | 开始时未前进（`2fe872b`），结束时因报告合并前进到 `5a57160`（§1） | 产品内容成立；头已前进 |
| 线上关键页 | 全 200 | §4.1 全 200 | **成立** |
| 本地 Worker 关键页/API | 全符合 | §4.1 全符合，未知路由 404 | **成立** |
| UI 冒烟 | PASS | §4.4：中性占位符、唯一提示、搜索、去配置焦点、320/390 无溢出、无 console error | **成立** |
| 评测回归 | 50/50 | `total=50 pass=50 fail=0`，Tier A 10/10，Tier B 40/40，gate PASS | **成立** |
| bundle 新鲜度 | PASS | `--check` rc=0，`a1740502…a4d3`（与 verify20 相同） | **成立** |

## 4. 指定项冒烟（确切命令 + 结果原文）

### 4.1 关键页

本地真启动：

```console
$ ./node_modules/.bin/wrangler d1 execute one-agent-logs --local \
    --persist-to /tmp/oa-beta-verify22-20261221/wrangler-state --file schema.sql -y   # rc=0
$ setsid nohup ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 8798 \
    --persist-to /tmp/oa-beta-verify22-20261221/wrangler-state &
[wrangler:info] Ready on http://127.0.0.1:8798
$ for p in / /logs.html /assets/wave3-app-oImO4-4a.js /assets/pi-logger-c5fd8d090d.js \
           /assets/catalog-data-v3.js /favicon.1e6bda1f.ico /robots.txt \
           /api/mcp/_servers /api/logs/health /api/logs/query /api/definitely-not-a-route; do
    curl -sS -o /dev/null -w 'HTTP %{http_code} bytes=%{size_download}\n' "http://127.0.0.1:8798$p"; done
```

```text
/                                        HTTP 200 bytes=3249
/logs.html                               HTTP 200 bytes=4550
/assets/wave3-app-oImO4-4a.js            HTTP 200 bytes=6728798
/assets/pi-logger-c5fd8d090d.js           HTTP 200 bytes=7778
/assets/catalog-data-v3.js               HTTP 200 bytes=140285
/favicon.1e6bda1f.ico                     HTTP 200 bytes=139538
/robots.txt                              HTTP 200 bytes=1248
/api/mcp/_servers                        HTTP 200 bytes=36
/api/logs/health                         HTTP 200 bytes=229
/api/logs/query                          HTTP 200 bytes=3043   # 动态事件数
/api/definitely-not-a-route              HTTP 404 bytes=33
```

线上（生产只读，未部署、未改动）：

```console
$ for p in / /logs.html /assets/wave3-app-DqWKKpuX.js /assets/pi-logger-c5fd8d090d.js \
           /assets/catalog-data-v3.js /favicon.1e6bda1f.ico /api/logs/health /api/mcp/_servers; do
    curl -sS -o /dev/null -w 'HTTP %{http_code} bytes=%{size_download}\n' "https://agent.stickland.top$p"; done
```

```text
/                                        HTTP 200 bytes=3249
/logs.html                               HTTP 200 bytes=4550
/assets/wave3-app-DqWKKpuX.js            HTTP 200 bytes=6726971
/assets/pi-logger-c5fd8d090d.js           HTTP 200 bytes=7778
/assets/catalog-data-v3.js               HTTP 200 bytes=140285
/favicon.1e6bda1f.ico                     HTTP 200 bytes=139538
/api/logs/health                         HTTP 200 bytes=232
/api/mcp/_servers                        HTTP 200 bytes=31
```

### 4.2 金库入口（已移除，入口不得回归）

- 真浏览器 DOM 扫描（本地 beta head 与线上）：文本/按钮/输入/`aria-label` 中 `金库|解锁金库|设置金库|VaultUnlock|secret-vault` 命中 **0**（`vaultHits: []`）。
- 静态回归守卫：

```console
$ cp tests/oneagent_vault_removal_regression_20261218.test.ts /tmp/oa-beta-verify22-20261221/vault-removal.test.mts
$ OA_REPO_ROOT=/work/one-agent-verify22-20261221 node --experimental-strip-types --test \
    /tmp/oa-beta-verify22-20261221/vault-removal.test.mts
ok 1 - 金库相关模块文件已从源码删除
ok 2 - src 源码不含金库 UI 文案或运行时 VAULT_LOCKED 分支
ok 3 - live 入口存在、唯一且 bundle 不含金库残留
# tests 3
# pass 3
# fail 0
```

（`package.json` 为 `type: commonjs`，直接跑 `.ts` 会被当 CJS；复制为 `.mts` 后按 ESM 执行，测试内容未改。）

### 4.3 删除确认（真浏览器，预置会话）

```text
取消路径: 行数 5 → ⋯ → 删除会话 → 菜单 open=1, confirm=visible, cancel=visible
           → 取消 → 行数仍 5，会话仍在，菜单已关闭
确认路径: 行数 5 → ⋯ → 删除会话 → 确认删除 → 行数 4，会话已不存在
           toast = 已删除会话「预算核对」 撤销
```

- 1280 下 toast 与模型选择器/原因行重叠 0（与 composer 重叠属底部停靠，非控件遮挡）。
- 320/390 下撤销 toast 遮挡模型选择器和原因行，见 §2 数值。

### 4.4 未配 key 提示（真浏览器）

```json
{"composerPlaceholder":"输入任务","composerDisabled":true,
 "reasonText":"未配置网关地址和 API key · 去配置",
 "unconfiguredTextNodesInShell":["未配置网关地址和 API key"],
 "hasApiKeyInput":1,"hasGatewayInput":1}
```

- 点击「去配置」：`activeTestId="api-key"`、`activeTag="INPUT"`、`attentionClass="oa-field-attention"`。
- 填入网关与 key 后：`placeholder="输入任务，Enter 发送，Shift+Enter 换行"`、`disabled=false`、原因行消失。
- 已知低危（verify20 已报，非本轮新增）：即使只缺网关，「去配置」也总聚焦 API key。

## 5. 新问题

**无。** 本轮未发现新的阻断或回归项；未触发 `lane_notify` blocked/milestone。

遗留（既有、非新增）：搜索高亮错位；未命名会话不可区分；窄屏撤销 toast 遮挡控件；线上入口=main 而 beta 未部署；顶部错误 toast 与 header 重叠 6px（本轮未重测）。

## 6. 冒烟节

| 模块 | 确切命令 | 结果（脱敏） |
|---|---|---|
| Wave3 Web + worker（真启动） | `wrangler dev --local --ip 127.0.0.1 --port 8798 --persist-to /tmp/oa-beta-verify22-20261221/wrangler-state` | `Ready on http://127.0.0.1:8798`；关键页/API 全符合，未知路由 404 |
| 浏览器 UI（真打开） | `cd /tmp/oa-beta-verify22-20261221/browser-tools && PLAYWRIGHT_BROWSERS_PATH=/tmp/oa-beta-verify22-20261221/ms-playwright node oa22.mjs` | `RC=0`；未配 key 提示、金库 0 命中、删除确认、搜索、未命名、320/390、toast 全部如上 |
| 评测回归 | `node eval/runner.mjs --mode reference` | `total=50 pass=50 fail=0`；Tier A 10/10，Tier B 40/40；`regression gate ... PASS` |
| 金库移除守卫 | `node --experimental-strip-types --test /tmp/oa-beta-verify22-20261221/vault-removal.test.mts` | `# pass 3` `# fail 0` |
| bundle 新鲜度 | `bash scripts/build-wave3-release.sh --check` | `PIPE_RC=0`；`wave3 bundle fresh: /assets/wave3-app-oImO4-4a.js`；sha256 `a1740502ed0f…a4d3` |
| 线上只读 | 上述 `curl` 循环 | 关键页/资产/日志健康/MCP 列表均 200 |

浏览器整轮资源请求 host 仅 `127.0.0.1:8798`（无 models.dev 外呼），console error 0。

## 7. 结论

- **Beta head**: PASS（`2fe872b` → 结束时 `5a57160`，仅报告合并；产品代码未变）。
- **verify19 结论**: 全部仍成立（窄屏 PASS；搜索标注、未命名会话、提示条遮挡、线上入口偏差仍存在）。
- **verify20 结论**: 全部仍成立（关键页、本地真启动、UI 冒烟、评测 50/50、bundle 新鲜度）。
- **指定项**: 关键页 PASS；金库入口 0 命中且守卫 3/3；删除确认 PASS（取消保留/确认删除+撤销）；未配 key 提示 PASS。
- **新问题**: 无。
- **改动**: 纯验证报告，无业务源码改动；只推本分支，不直推 `main`/`beta`。

OA-BETA-VERIFY22-DONE
