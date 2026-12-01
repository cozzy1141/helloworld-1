# OA 决策项 D · 切入口（真实全局搜索合入 + 入口重建 + 旧 bundle prune）

- 日期：2026-12-01
- 分支：`oa-decision-d-entry-20261201`（worktree `/work/one-agent/d-entry`）
- 基线：`main` = `0198d281daff735029d434b2d50cf78073ef3fb3`（未移动）
- 合入源：`oa-globalsearch-real-20261201` = `14a34a8162204f5ef7ac355b84ae8846a1951976`（1584 分支）
- 合并提交：`0463e791cdf5ef9ba555732ed99f17cc36f47899`（`--no-ff`，父 = `0198d28` + `14a34a8`）
- 产物/入口提交：`b0ef2fe`；证据提交：`02e9582`
- 性质：**只切仓库内入口**。未部署、未移动 `main`、未改 CSP、未改任何 `src/**` 逻辑（本次唯一 `src/**` 变化来自被合入分支）。

---

## 0. 结论（先说结果）

1. **合并完成**：`oa-globalsearch-real-20261201 @14a34a81` 以 `--no-ff` 合入 `main` 基线，5 个文件（`+src/app/globalSearch.ts`、`+src/ui/GlobalSearch.tsx`、`+tests/global_search.test.ts`、`wave3-app.tsx +92/-1`、报告），**零冲突**。
2. **入口已重建并切换**：`npm run build:wave3` 产出新入口 `assets/wave3-app-CcLfw5ci.js`（956,977 B），`public/index.html:42` 由 `bIZorxZJ` 切到该文件；CSS 仍为 `index-7282b95bd7.css`（本次构建不产出 CSS，故不动）。
3. **旧 bundle 已 prune**：`git rm` **88 个**不在新入口静态闭包内的 `wave3-app-*.js`（11,431,122 B = **10.90 MiB**），含旧入口 `bIZorxZJ`、旧 shell `QkvulHNa`、以及 74 个更早的死块；构建新增 14 个文件（1,738,098 B）。净 **-74 文件 / -9,693,024 B**。删除后 `public/assets` 里 `wave3-app-*.js` 恰好 = 新闭包 18 个，**残留引用 0**。
4. **门禁全绿**：`tsc -p tsconfig.app.json` rc=0；`tests/run_oa_wave3_full_suite.sh` **299/299 pass / 0 fail**（147.8 s）；`npm run build:wave3` rc=0。
5. **真浏览器冒烟 12/12 PASS**（agent-browser 0.45.0，headless Chrome，本地 `wrangler dev` 跑**真实 Worker + 真实 `ASSET_CSP`**）：新入口加载、旧入口 404、搜索入口按钮/⌘K、空查询 0 条、无匹配诚实空态、真实会话命中 1 条并高亮、Enter 打开真实会话、刷新后仍命中、**Pyodide 在 CSP 下跑出 `10 py-ok`**、0 console / 0 pageerror / 19 请求全 2xx / **0 条旧 bundle 请求**。
6. **CSP 未改**：`ASSET_CSP` 已含 `'wasm-unsafe-eval'`（`src/index.js:617`，来自更早的 main 合并 `0198d28`）。本 lane `git diff 0198d28..HEAD -- src/index.js` = **0 文件**。任务书所说「CSP 改动未获批」在本轮不需要执行，Pyodide 也**没有**被 CSP 挡（实测 5/5 资源 200 + wasm 实例化成功）。
7. **未出现 `Retrying (attempt 3/3)`**，无 BLOCKED。

---

## 1. 取数与前置（遵守硬约束）

- **未 clone、未 fetch**：直接使用既有 sparse worktree `/work/one-agent/d-entry`（`core.sparseCheckout=true`，`git status` 报 “100% of tracked files present”），merging ref `origin/oa-globalsearch-real-20261201` 的**对象已在本地**（`git cat-file -t 14a34a8` = commit）。全程没有 `git clone`、`git fetch`、`--filter=blob:none`。
- `node_modules` 缺失 → 软链 `/work/one-agent/gs-real/node_modules`（该目录是本项目 devDeps 的既有安装，`vite 5.4.21` 可执行）。
- 网关预检（方法已换的判据，本次直接取证）：

```
$ curl -sS -m 10 -o /dev/null -w 'live HTTP=%{http_code} time=%{time_total}\n' https://agent.stickland.top/
live HTTP=200 time=0.377433
$ curl -sS -m 10 -o /dev/null -w 'gateway HTTP=%{http_code} time=%{time_total}\n' https://gptload.stickland.top/v1/models
gateway HTTP=401 time=0.484154        # 无 key 的 401 = 网关可达，非网络失败
```

- 本地 served 端口：**8899**。原因如实登记：`8787/8799` 已被**另一个并发 lane**（`/home/collin/newapi` 的 wrangler，本会话无权也不应干扰）占用；我第一次起在 8787 时与对方 `workerd` 端口冲突、进程在 esbuild 阶段崩掉（日志可见 goroutine panic），**未触碰其进程**，改起 8899 后一次成功。

```
$ ./node_modules/.bin/wrangler dev --port 8899 --ip 127.0.0.1 --persist-to /tmp/d-entry-wrangler
[wrangler:info] Ready on http://127.0.0.1:8899
$ curl -sD- -o /dev/null http://127.0.0.1:8899/
Content-Security-Policy: default-src 'none'; script-src 'self' 'wasm-unsafe-eval' 'sha256-wzQpP…' 'sha256-ufxZ…'; …
Cache-Control: public, max-age=30, stale-while-revalidate=86400
```

（本地 D1 已按 `schema.sql` 初始化，`/api/logs/ingest` 实测 200，故冒烟期 0 条非 2xx；这是 harness 侧准备，不是代码改动。）

---

## 2. 合并原文

```
$ git merge --no-ff origin/oa-globalsearch-real-20261201 \
    -m "merge real global search branch oa-globalsearch-real-20261201 @14a34a81 (src-only; entry rebuilt in following commits)"
Merge made by the 'ort' strategy.
 reports/oa-globalsearch-real-20261201.md | 289 ++++++++++++++++++
 src/app/globalSearch.ts                  | 279 ++++++++++++++++++
 src/app/wave3-app.tsx                    |  93 ++++-
 src/ui/GlobalSearch.tsx                  | 251 ++++++++++++++++++++
 tests/global_search.test.ts              | 357 +++++++++++++++++++++++++++++++
 5 files changed, 1268 insertions(+), 1 deletion(-)
$ git log --oneline -1
0463e79 merge real global search branch oa-globalsearch-real-20261201 @14a34a81 (src-only; entry rebuilt in following commits)
```

合并前 `git status` 干净（`working tree clean`），合并后**无冲突、无手工解冲突**。

---

## 3. 入口重建（build → switch）

### 3.1 构建

```
$ npm run build:wave3
public/assets/wave3-app-CcLfw5ci.js                     953.22 kB │ gzip: 195.12 kB   ← 新入口
public/assets/wave3-app-anthropic-messages-DOn_LLlJ.js  217.83 kB
public/assets/wave3-app-client-TztknZZ0.js              395.87 kB   ← 与旧闭包同名（内容相同，hash 不变）
public/assets/wave3-app-google-generative-ai-nIgV4Rj3.js 478.01 kB
…（共 14 个新文件）
✓ built in 32.67s
```

`emptyOutDir:false`（`vite.config.ts:15`）保证只新增、不覆盖旧块；旧块由下一步显式 prune。

### 3.2 新入口内容机检（证明「真搜索进来了，假表面没回来」）

`grep -o <token> 新入口 | wc -l`：

| token | 命中 | 含义 |
|---|---:|---|
| `global-search-open` | 1 | 顶栏真入口按钮（`data-testid`） |
| `全局搜索` | 3 | 按钮 aria-label / 面板文案 |
| `⌘K` | 2 | 快捷键提示 |
| `wb-gsearch` | 32 | 新搜索组件 CSS/类名 |
| `search-overlay` | 0 | 旧装饰性 overlay 未回归 |
| `sidebar-search` | 0 | 旧死按钮未回归 |
| `斐波那契数` | 0 | 旧 5 条硬编码 demo 未回归 |

### 3.3 入口切换（`public/index.html`，1 行）

```diff
-    <script type="module" crossorigin src="/assets/wave3-app-anthropic-messages-bIZorxZJ.js"></script>
+    <script type="module" crossorigin src="/assets/wave3-app-CcLfw5ci.js"></script>
```

- `grep -c "wave3-app-CcLfw5ci" public/index.html` = **1**；`grep 'wave3-app-' public/index.html` 只剩这一行。
- `assets/index-7282b95bd7.css` **未动**（本构建无 CSS 产出；该文件是既有样式入口，禁删清单 F4）。
- 另同步了 2 个 **eval harness 默认值**（它们原本指向已被 prune 的块，保持可跑）：
  `eval/e2e/acceptance.e2e.mjs:27`（`CIgYGLr8` → `CcLfw5ci`）、`eval/e2e/generation.e2e.mjs:25`（`CGF5bi3W` → `CcLfw5ci`；该旧默认值在本仓库里本来就已不存在）。两处都保留 `OA_E2E_BUNDLE` 覆盖能力。

---

## 4. 旧 bundle prune（按「入口静态闭包」而不是按文件名猜）

### 4.1 判据

从**新入口**出发做静态引用闭包（正则取 `assets/**.js|css|json|ico` 与 `"./x.js"`，递归到不动点）：

```
closure size 18
assets/wave3-app-CcLfw5ci.js               956,977
assets/wave3-app-anthropic-messages-DOn_LLlJ.js 217,841
assets/wave3-app-client-TztknZZ0.js        395,873
assets/wave3-app-google-generative-ai-nIgV4Rj3.js 478,007
…（余 14 个，合计 2,134,822 B = 2.04 MiB）
```

`public/assets` 里 `wave3-app-*.js` 共 106 个 → 死块 = **88 个**（含 `bIZorxZJ` 旧入口、`QkvulHNa` 旧 shell）。4 个旧名字因**内容未变**被新入口继续引用（`client-TztknZZ0`、`openai-prompt-cache-h_V5PL7P`、`openrouter-cost-Dn0t07DV`、`sanitize-unicode-cmozpu7l`），**保留**。

### 4.2 执行与校验

```
$ git rm -q <88 files>
deleted 88 files
$ ls public/assets/wave3-app-*.js | wc -l
18
$ # 对每个被删文件名，在剩余 assets + index.html + logs.html 里反查引用
residual=0
$ git cat-file 累计被删字节 = 11,431,122 B (10.90 MiB)
$ 新增 14 文件 = 1,738,098 B (1.66 MiB)
```

- **闭包外但本 lane 刻意不删的白名单**（沿用 `oa-oldbundle-removal-plan-20261201` 的 §3.4 规则，避免半删状态）：35 个 `index-*.js` 旧补丁链产物、`catalog-data-v3.js`（被旧 `index-*` 引用的手工版本号资源，须与旧链同批决策）、`pi-tiktoken.js`、`providers/compat/*.json`、`logs.html` + `pi-log-viewer.js`、`favicon*`、`robots.txt`。
- 旧入口本地实测 404（证明 prune 真实生效，非只改 HTML）：

```
GET /assets/wave3-app-anthropic-messages-bIZorxZJ.js -> 404
GET /assets/wave3-app-anthropic-messages-DOn_LLlJ.js -> 200 217841
GET /assets/index-7282b95bd7.css                     -> 200 55547
```

- 已知影响（如实登记）：`eval/acceptance-evidence/*.json`、`reports/oa-wave*` 等**历史证据文件**里出现的旧 hash 现在无法再从仓库回放（证据快照保留，产物不再保留）；`scripts/patch_p1_events_compat_usage.py` 里的 `wave3-app-CIgYGLr8.js` 字符串是历史补丁脚本的锚点枚举，不参与运行，未改。

---

## 5. 门禁原文

```
$ ./node_modules/.bin/tsc -p tsconfig.app.json ; echo rc=$?
rc=0

$ bash tests/run_oa_wave3_full_suite.sh
1..299
# tests 299
# suites 0
# pass 299
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 147845.6

$ npm run build:wave3 ; echo rc=$?
✓ built in 32.67s
rc=0
```

`+12` 个用例即被合入分支的 `tests/global_search.test.ts`（合入报告 §5 已单跑 12/12）；本次在**合并后**的整树上复跑仍 299/299，说明与 main 的 Pyodide 接线无回归。

---

## 6. 真浏览器冒烟（agent-browser，Colab 租约内）

- 工具：`agent-browser 0.45.0`，headless Chrome，`--session oa-decision-d`，viewport 1440×900；**只在本机 `wrangler dev`（真实 Worker 代码，含 `ASSET_CSP` 注入）**上跑，未触碰线上部署。
- 证据：`reports/oa-decision-d-entry-20261201/evidence.json`（逐条 observed 原文）+ 4 张截图（均 ≤200 KB）。

| # | 检查 | 实测 | 判定 |
|---|---|---|---|
| S1 | 新入口生效 | `scripts=[pi-logger-c5fd8d090d.js, wave3-app-CcLfw5ci.js]`；`#app` 有子节点；`#boot` 已移除 | PASS |
| S2 | 旧入口消失 | `/assets/wave3-app-anthropic-messages-bIZorxZJ.js` → **404** | PASS |
| S3 | 搜索入口按钮 | `[data-testid=global-search-open]` 存在，`aria-label="全局搜索（⌘K）"` | PASS |
| S4 | 空查询诚实 | 点开后 `role=dialog`、`data-phase=idle`、提示「输入关键词后搜索本机会话…」、`0 条`、`z-index=100`；页面无 `斐波那契数` / `search-overlay` | PASS |
| S5 | 无匹配诚实 | 输入 `斐波那契` → `data-phase=done`、`[data-testid=global-search-empty]`、`0 行`、文案「无匹配：本机会话里没有包含“斐波那契”的标题或消息。」、无 loading | PASS |
| S6 | `Ctrl+K` | `press Control+k` → dialog 打开 | PASS |
| S7 | `Esc` | `press Escape` → dialog 移除 | PASS |
| S8 | 真实命中 + 高亮 | 新建会话发一条 `oa-decision-d smoke probe 4242 检索验证`；搜 `4242` → **1 条**，`<mark>4242</mark>`，`data-session-id=02c36dff-…` | PASS |
| S9 | Enter 打开真实会话 | dialog 关闭，`message-list` 显示探针文本 + 无 key 的诚实提示（未伪造回复） | PASS |
| S10 | 刷新后仍可检索 | `reload` 后入口仍是新 bundle；`Ctrl+K` + `4242` → **1 条**、同一 session id（`localStorage` 持久化生效） | PASS |
| S11 | Pyodide × CSP | 终端运行 `print(sum(range(5)), "py-ok")` → `10 py-ok`、`exit 0 · 109ms`；`/proxy/pyodide/**` 5/5 资源 200（`pyodide.mjs`/`pyodide-lock.json`/`python_stdlib.zip`/`pyodide.asm.wasm`/`pyodide.asm.mjs`） | PASS |
| S12 | 无旧块请求 | 全程 19 条请求，**0** 条含 `bIZorxZJ/QkvulHNa/3XCRJ12Y/LylrnWbN/Cvq9KQYX/CIgYGLr8`；`console` 空、`errors` 空、非 2xx = 0 | PASS |

截图（`reports/oa-decision-d-entry-20261201/`）：`01-search-hit.png`（命中+高亮）、`02-opened-session.png`（Enter 打开真实会话）、`03-pyodide-python.png`（`10 py-ok`）、`04-after-reload-search.png`（刷新后仍命中）。

**诚实备注（不粉饰）**：Pyodide 第一次我用 `python -c "print(1+1)"` 直接填进终端，得到 `SyntaxError: invalid syntax` —— 因为该终端本身已把输入当 Python 执行，等于拼成 `python -c python -c …`。这反而证明 **WASM 已实例化、Python 已真实执行**（否则不会有 Python 语法错误）。改用 `print(sum(range(5)), "py-ok")` 后得到 `10 py-ok`。

---

## 7. CSP 现状（本轮只登记，不改）

```
src/index.js:617  "script-src 'self' 'wasm-unsafe-eval' 'sha256-…' 'sha256-…'"
```

- 该 token 来自更早的 `0198d28`（Pyodide 接线合并），**不是本 lane 加的**：`git diff --name-only 0198d28..HEAD -- src/index.js` = 空。
- 因此任务书「CSP 未获批 → 只切入口」在本轮的执行含义是：**不动 CSP**（已遵守），且实测 Pyodide **未被 CSP 挡住**。若用户仍未批准该 token 上线，则部署时应把它拿掉——本分支不含任何 CSP 改动，所以回退面与 main 完全一致。

---

## 8. 未做项 / 边界

1. **未部署**：`agent.stickland.top` 线上入口仍是 `bIZorxZJ`（本 lane 只改仓库 `public/`）；`main` ref 未移动（仍 `0198d28`），交付物是新分支。
2. **未做边缘缓存清理**：旧块被删后，此前被请求过的 URL 在边缘/浏览器仍可能按一年期 `immutable` 缓存存活（该缺陷已在 `oa-oldbundle-removal-plan-20261201 §5` 登记，本 lane 不改缓存头规则）。
3. **未 prune 旧 `index-*.js` 链（35 个）**与 `catalog-data-v3.js`：与搜索入口无关，且存在跨文件依赖，须同批决策（同上报告 §3.4 白名单）。
4. **未改** vault / MCP 鉴权 / `/api/proxy` / Worker 路由 / `wrangler.toml`。
5. 检索范围仍 = 本机 `localStorage` 会话标题 + 消息正文（合入分支的既有边界；跨设备/工作区文件不在本轮）。

---

## 9. push 自证（原文）

首次 push（08:41:14Z，早于 18:00 截止线）：

```
$ git push -u origin oa-decision-d-entry-20261201
To https://github.com/stickland1101/one-agent.git
 * [new branch]      oa-decision-d-entry-20261201 -> oa-decision-d-entry-20261201
branch 'oa-decision-d-entry-20261201' set up to track 'origin/oa-decision-d-entry-20261201'.
```

推送后回读（代码+证据提交 `02e9582`；随后本报告以 docs-only 提交在同一分支快进追加，代码内容不变，最终头以文末 `ls-remote` 为准）：

```
$ git rev-parse HEAD
02e958200f588ea325fac1bbaaf87a28c7394efe
$ git ls-remote origin refs/heads/oa-decision-d-entry-20261201 refs/heads/main refs/heads/oa-globalsearch-real-20261201
0198d281daff735029d434b2d50cf78073ef3fb3	refs/heads/main                        # main 未被本刀移动
02e958200f588ea325fac1bbaaf87a28c7394efe	refs/heads/oa-decision-d-entry-20261201
14a34a8162204f5ef7ac355b84ae8846a1951976	refs/heads/oa-globalsearch-real-20261201
$ git push origin oa-decision-d-entry-20261201
Everything up-to-date
```

---

## 10. 阶段 checkpoint（落盘位置，供断点续跑）

- `/work/one-agent/decision-d-cp/00-baseline.md`
- `/work/one-agent/decision-d-cp/01-merge-build-prune.md`
- `/work/one-agent/decision-d-cp/02-smoke.md`
- `/work/one-agent/decision-d-cp/03-report-push.md`

---

OA-DECISION-D-DONE
