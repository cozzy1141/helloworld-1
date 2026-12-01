# S1 · vault 写侧合入 main（S0 串行序第一刀）

- 仓库：`stickland1101/one-agent`
- 工作分支：`oa-s1-vault-merge-20261202`（从 `main` 切出，`--no-ff` 合入 Y）
- 取树：`/work/one-agent/s1merge-20261202-r1`（`--filter=tree:0` + `--sparse`，**未用 `blob:none`**；所有 git 命令 `timeout` 包裹）
- 基线对照树：`/work/one-agent/s1merge-20261202-r1-main`（`git worktree` @ `4ca1a8d`，只用于 main 侧门禁重跑）
- 前置：1716（`oa-vault-failfix2-verify-20261202`）第 6 步真机复验 PASS —— 无 FAIL、无 BLOCKED，两条 CANNOT-TELL 如实带入本报告（§6）
- 性质：**合并 lane**。不改实现代码（`src` 一行未手改，仅由 merge 从 Y 带入）；通知布局副作用**只登记不修**（§7）

---

## 0. 开工自证（先 push，后干活）

```
UTC 2026-12-01T18:43:00Z · main 4ca1a8d92b29b2fe1b9281b821b438175bd0c71c · Y 2fb20f9f2bc52e5b17d90882fab74eb722ee1d6d
$ git push origin oa-s1-vault-merge-20261202      # commit c859dc9（首推，早于任何门禁/构建）
$ git ls-remote origin refs/heads/oa-s1-vault-merge-20261202 refs/heads/main
4ca1a8d92b29b2fe1b9281b821b438175bd0c71c	refs/heads/main
c859dc9cfe70c8dfff25cf5ef41ebd2f71f2632c	refs/heads/oa-s1-vault-merge-20261202
```

`main` 现头 `4ca1a8d` 与任务书给定一致（`ls-remote` 实测，未漂移）。

---

## 1. 被合分支认定（如实登记派发名与实际 ref 的差异）

任务书写「被合分支 `oa-vault-write-contract-v1`（Y，1557/1691 谱系）」。**远端不存在该 ref**（`git ls-remote | grep -i vault` 全量比对，见下）。按谱系与前置条件（1716 = 第 6 步真机复验）唯一对应到实际 ref：

| 环节 | 实际 ref | sha | 状态 |
|---|---|---|---|
| 1557 契约（写侧契约 v1，`reports/oa-vault-write-contract-v1.md`） | `oa-vault-write-contract-20261201` | `56fe342` | **已在 main**（merge `1c4975f`，见 `reports/merge-vault-write-contract-20261201.md`） |
| 1691 真修（V12b/V13） | `oa-vault-failfix2-20261201` | `2ee5818` | 合入 Y 的传递祖先 |
| 1716 第 6 步独立真机复验 | `oa-vault-failfix2-verify-20261202` | `2fb20f9` | **本刀 Y** |
| 其它 vault ref | `oa-vault-failfix-20261201`(`859b846`) / `oa-vault-merge-ckpt-20261201`(`cec0078`) / `oa-secret-vault-*` / `oa-vault-localstorage-trace-*` | — | 均非 1716 谱系头，不参与本刀 |

```
$ git ls-remote origin | grep -i vault
a3940d9… refs/heads/oa-secret-vault-14c2-20261130
3272568… refs/heads/oa-secret-vault-wiring-20261130
859b846… refs/heads/oa-vault-failfix-20261201
2ee5818… refs/heads/oa-vault-failfix2-20261201
2fb20f9… refs/heads/oa-vault-failfix2-verify-20261202
4fdcb10… refs/heads/oa-vault-localstorage-trace-20261201
cec0078… refs/heads/oa-vault-merge-ckpt-20261201
1f16e50… refs/heads/oa-vault-verify-20261201
56fe342… refs/heads/oa-vault-write-contract-20261201
```

判定：**Y = `oa-vault-failfix2-verify-20261202 @ 2fb20f9`**（= 1691 真修 `2ee5818` + 1716 复验报告与证据）。若只合 `2ee5818`，1716 的复验证据与 `OA-VAULT-FAILFIX2-VERIFY-DONE` 结论就不在 main 里，链路断档，故取谱系头。此认定已在开工提交前完成，未改派发意图。

Y 相对其基点 `cec0078` 的**代码面**只有两处（其余全是报告/证据）：

```
$ git diff --stat cec0078 Y
 src/app/wave3-app.tsx          | 31 +-
 src/providers/settings.ts      | 44 +-
 tests/oa_vault_failfix2.test.tsx | 248 +++
 tests/run_oa_vault_failfix2.sh   | 36 +
 (其余 81 个文件：reports/** 与 evidence/**)
```

---

## 2. merge-tree 干跑 + 真合（入口行处置）

### 2.1 干跑

```
$ git merge-tree --write-tree --name-only main 2fb20f9
2c401c80bdbcc5ee540793539e4ea481cd07e550      # rc=0，无 conflict 段
```

**零冲突**，因此**不存在需要「选边」的入口行**。原因可核对：main 自 `cec0078` 之后的推进是 MCP-B 合入（`113b40c` + bundle 重建 `41180f8`），其改动面与 Y 的改动面**不重叠**：

```
$ git diff --name-only cec0078 origin/main        # main 侧推进面
public/index.html, public/assets/**（14 个 bundle 改名）, src/mcp/client.ts,
worker/src/mcp.ts, tests/oa_mcp_auth_b_failopen_20261201.test.ts, tests/run_…sh, reports/**
$ git diff --name-only cec0078 Y                  # Y 侧改动面
src/app/wave3-app.tsx, src/providers/settings.ts, tests/oa_vault_*（新增）, reports/**
```

交集为空 → `public/index.html` 与 `public/assets/**` 全取 main 侧，Y 的旧 public（基点 `cec0078` 的 `wave3-app-hVufMcJj.js`）**不会回流**成第二入口。

### 2.2 真合

```
$ git merge --no-ff 2fb20f9 -m "merge: vault write-side failfix2 + step-6 real-browser verification (… @ 2fb20f9) into main 4ca1a8d"
dbedd4b  parents: c859dc9（本 lane 开工自证，树 = main） + 2fb20f9（Y）
```

- 冲突标记残留：`git grep -c '^<<<<<<<\|^>>>>>>>' -- src public tests worker` → **0**
- 实合树 vs 干跑树：`2c401c80…` vs `72ae7cb1…`，`git diff --name-status` 差异**只有** `A reports/oa-s1-vault-merge-20261202/ckpt.txt`（本 lane 自己的开工自证文件）。**除该文件外实合树 = 干跑树**，即干跑结论对真合成立。

### 2.3 入口候选盘点（合并树）

```
$ find . -name index.html -not -path ./node_modules/* -not -path ./reports/*
./public/index.html
$ grep -c '/assets/wave3-app-.*\.js' public/index.html
1                     # 修改前也仅 1 行（MkWnIZ9R），合并后仅 1 行（见 §3）
$ ls public/assets/wave3-app-*.js | wc -l
18                    # 全部为重建后的 live 集合，无残留候选
```

---

## 3. 从 src 重建 bundle + 剪枝（1716 的「分支 public/ 无修复 bundle」缺口）

1716 已证：Y 的 `public/` 里**没有**修复后的 bundle（`wave3-app-hVufMcJj.js` 不含 `settings-save-error`）。按任务要求，合入后**必须从合并后的 src 现场构建**，并以浏览器内 fetch 比对为证。

### 3.1 构建

```
$ npm ci                       # 275 packages（首次并发失误重跑，见 §9 备注）
$ npm run build:wave3          # vite build --config vite.config.ts，rc=0
public/assets/wave3-app-CBEuW9lN.js   956.38 kB │ gzip: 196.51 kB   ← 新 entry
（另生成 14 个 `wave3-app-<chunk>-<hash>.js`）
```

### 3.2 浏览器内 fetch 比对（不是本地 grep）

`evidence/02-bundle-identity.json`（真浏览器在 `http://127.0.0.1:8831` 上执行 `fetch('/index.html')` → 取 entry → `fetch(entry)` 后逐串计数）：

| 观测 | 结果 |
|---|---|
| index.html 里的 entry | `/assets/wave3-app-CBEuW9lN.js` |
| entry 请求状态 / 字节 | **200** / **956 382 B** |
| `settings-save-error` / `STORAGE_WRITE_FAILED` / `保存失败` 在 entry 文本中的出现次数 | **1 / 2 / 3** |
| 被剪掉的旧 entry `/assets/wave3-app-MkWnIZ9R.js` | **404** |
| index.html 中 `wave3-app-*.js` 行数 | **1**（单活入口） |

对照组（同一命令在旧 main entry 上的计数，合并前测得）：`settings-save-error=0 / STORAGE_WRITE_FAILED=0 / 保存失败=0`。即：**merged 树里 live 的字节确实含本次修复**，不是「分支 public/ 的旧字节」。

### 3.3 index.html 切换 + 剪枝

- `public/index.html`：`wave3-app-MkWnIZ9R.js` → `wave3-app-CBEuW9lN.js`（唯一一处，未动 pi-logger / css 行）
- 剪枝：按「index.html 为根的可达闭包」算出 live 集合（脚本逻辑：从 `index.html` 的 `src|href` 出发，逐文件扫出被引用的 `*.js|*.css|字体|图片` 文件名，取传递闭包）。删除**仅**旧 entry 及其 13 个专属 chunk = **14 个 wave3-app-*.js**（`git rm`，与历史 lane「prune 15 superseded bundles」同口径）。
- 剪枝后 `public/assets/` 内 `wave3-app-*.js` = **18**，与 live 闭包**完全相等**（无死 bundle）。历史遗留的 `index-*.js` / `pi-logger.js` 等**不属于本刀范围**，未动（下刀可清）。

提交：`47e095b build(wave3): rebuild bundle from merged src for S1 vault merge - entry -> wave3-app-CBEuW9lN.js, prune 14 superseded bundles`（已 push 到工作分支）。

---

## 4. 门禁

| 门禁 | merged 树（`47e095b`） | main 基线（`4ca1a8d`） | 判定 |
|---|---|---|---|
| 全量 TS 套件 `tests/run_oa_wave3_full_suite.sh` | **tests 324 / pass 324 / fail 0 / skipped 0**（696 s） | **tests 321 / pass 321 / fail 0 / skipped 0**（663 s） | **PASS** |
| 增量 | **+3**，恰为 Y 新增的 3 条（`ok 141 V12b…`、`ok 142 V12b…`、`ok 143 V13…`） | 基线 | 算术闭合，无退化 |
| `tsc -p tsconfig.app.json` | **rc=0**（无输出） | **rc=0** | **PASS** |
| 通知布局副作用是否挡门禁 | 否（§7） | — | 不阻断 |
| agent-browser 真机冒烟 | §5：**13/13 项 PASS** | — | **PASS** |

分套件复跑（merged 树，`OUT` 各独立）：

```
run_oa_vault_write_contract.sh   12/12 pass  rc=0
run_oa_vault_failfix2.sh          3/3  pass  rc=0   （V12b×2 + V13）
run_oa_secret_vault_14c2.sh      10/10 pass  rc=0
run_oa_secret_vault_wiring.sh    10/10 pass  rc=0
run_oa_mcp_auth_b_20261201.sh    10/10 pass  rc=0   （确认合入未破坏 main 侧 MCP-B）
```

计数口径说明（避免与 1716 的「314」冲突）：1716 的 314 是在旧 main `cec0078` 上测的；当前 main 已 +MCP-B 的 10 条 = 321；321 + Y 的 3 条 = 324。**与 1716 的算术完全一致**。

---

## 5. 真机冒烟（agent-browser，`http://127.0.0.1:8831`，preview 服务见 §9）

证据目录：`reports/oa-s1-vault-merge-20261202/evidence/`（探针 JS 全文 + JSON + 截图 3 张）

| # | 检查 | 结果 | 证据 |
|---|---|---|---|
| 1 | 首屏启动 | `bootGone=true`、`appRoot=true`、`appChildren=1`、composer 存在、`textLen=361` | `01-first-screen.json` / `01-first-screen.png` |
| 2 | 首屏无横向溢出 | `bodyScrollWidth == innerWidth == 1280` | `01` |
| 3 | 单活入口 + 新 bundle 字节含修复 | entry `200` / 956 382 B / 标记 1·2·3 命中 | `02-bundle-identity.json` |
| 4 | 被剪旧 entry 不可达 | `404` | `02` |
| 5 | 已删入口仍不存在（页面可见文本） | `邀请/专家中心/技能/连接器/资料库/斐波那契/PLAN.md` **全 false**，`search-overlay` DOM 不存在 | `03-deleted-entries.json` |
| 6 | 已删入口仍不存在（静态 grep） | `src/` 命中数全 0（邀请 0 / 专家中心 0 / 连接器 0 / 资料库 0 / 斐波那契 0 / search-overlay 0）；仓内无 `PLAN.md` | 本报告 §5 命令 |
| 7 | vault 写入路径（真键入假 key） | 写后 `localStorage` 仅 `oa-wave3-settings-v1`，载荷 = `{"provider":"deepseek","modelId":"deepseek-flash","baseUrl":"…"}`，**无 apiKey 字段** | `04-vault-state.json` |
| 8 | V13：明文不进 DOM 可序列化面 | `keyHasValueAttr=false`、属性表无 `value`、`outerHtmlHasPlaintext=false`、IDL `value` 仍持 key（功能未坏） | `04` |
| 9 | V12b：写失败可见（真 DOM 写失败注入） | `noticeExists=true`、`data-code=STORAGE_WRITE_FAILED`、`role=alert`、`aria-live=assertive`、文案「保存失败：浏览器本地存储不可写（配额已满或隐私模式）…」、`inViewport=true`、`topmostAtCenter=true`、`insideAppRoot=true`、内存态仍生效、app 存活 | `05-arm.json` / `06-write-failure.json` / `06-save-failure-notice.png` |
| 10 | 刷新语义（内存契约） | reload 后 key 输入框为空、`hasValueAttr=false`、`localStorage`/`outerHTML` 均无明文 | `08-post-reload.json` |
| 11 | console | **0 行** | `10-console.txt` |
| 12 | page errors / uncaught | **0 行** | `11-errors.txt` |
| 13 | network | 6 条请求全 200/204（document、pi-logger、新 entry、css、favicon、`POST /api/logs/ingest → 204`）**零报错** | `12-network.txt` |

冒烟用的 preview 服务（`evidence/../serve.mjs`，只在本 lane 使用，不属应用代码）：静态发 `public/`，并对 shell 启动时打的两个 Worker 端点给本地桩（`/api/mcp/_servers → 200 {"servers":[]}`、其它 `/api/*` → `204`），因此 network 面板能给出真正的「零非 2xx」。这与 1716 里 `python3 -m http.server` 造成的 501 不同——那条 501 是环境噪声，本次用桩消掉，且桩**不参与任何判定**（V12b 的写失败面是 `Storage.prototype.setItem` 注入的真 `QuotaExceededError`，与桩无关）。

---

## 6. CANNOT-TELL（从 1716 原样带入，**不宣称已验**）

1. **IDB 真写入未验**：1716 的操作序列下应用未创建任何 IndexedDB（`indexedDB.databases()` 两侧均为 `[]`），故「IDB 无明文」是**真空成立**。静态面可补强（`src/providers/settings.ts` 只走 `localStorage`，SecretSink 是纯内存 `Map`，无 IDB 代码路径），但**不等于验过 IDB 写入路径**。要真验需一次真实生成（真 key + 可达网关），本刀不做。
2. **隐私模式 / 用户禁用存储分支未触发**：真机冒烟触发的是**真 DOM 写失败（QuotaExceededError）**，`STORAGE_UNAVAILABLE`（`browserStorage()` 返回 undefined）与 `SECRET_BLOCKED` 两条分支**代码面存在、未实测**。合并 lane 不改变这两条的验证状态。

以上两条**不影响**本刀任何门禁判定，也未被本报告升级为「已验」。

---

## 7. 通知布局副作用（1716 登记项）：**只登记不修**

真机复现（`evidence/09-notice-layout.json`，1280×577）：

```
noticeRect = {x: 0,   w: 312.20, h: 577}
asideRect  = {x: 312.20, w: 280}
parentFlex = .wb-app (display:flex; flex-direction:row)
bodyScrollWidth = innerWidth = 1280   → 无横向溢出
```

即：`settings-save-error` 挂在 `.wb-app` 下、位于 `aside.wb-sidebar` **之前**，被 flex 排成**左起第一列**，把侧栏/主区整体右推。功能与可见性不受影响（§5 #9 全项 PASS），**不挡门禁**。按任务要求：**本刀不改**，登记交实现 lane。

---

## 8. 与其它 lane 的重叠面 / 未处理项（如实登记）

- main 自 Y 基点推进了 MCP-B（`src/mcp/client.ts`、`worker/src/mcp.ts`、`public/index.html`、bundle）→ 与 Y 改动面**零交集**，合并无冲突；合入后 `run_oa_mcp_auth_b_20261201.sh` 10/10 复跑确认未被破坏。
- Y 自述的两条 CANNOT-TELL（真浏览器/真配额、右面板收起时通知可见）已由 1716 补测为 PASS；**1691 遗留的两条**（IDB、隐私模式）仍在 §6。
- `public/assets/` 里历史遗留的 `index-*.js`（35 个）、`pi-logger.js`、`pi-log-viewer.js`、`pi-tiktoken.js`、`catalog-data-v3.js`、`providers/` 目录 = 既有死文件，**本刀未清**（不属 S1 范围，且无引用变化）。
- 派发名 `oa-vault-write-contract-v1` 远端不存在（§1），已按谱系认定 Y 并在开工前完成，未触发 PARTIAL。

---

## 9. 过程失误与自我更正（不隐藏）

1. 首次 `npm ci` 用 `nohup … &` 后台跑，工具调用结束后子进程仍在写 `node_modules`，我又在前台起了第二次 `npm ci` → 两次并发写同一目录，出现 `TAR_ENTRY_ERROR ENOENT`、`rc=217`、`node_modules/.bin` 缺失。**处理**：`pkill` 清干净 → `rm -rf node_modules` → 单次前台 `npm ci`（rc=0，0 条 TAR_ENTRY_ERROR）→ 之后构建/门禁全部基于这次干净的安装。
2. 真合前忘记本仓未配 `user.email`，`git merge` 因 `unable to auto-detect email` 中止（`rc=128`，**未产生任何半提交**）；补 `git config user.name/email`（仅本仓）后重跑，一次成功。
3. 干跑树与实合树差 1 个文件（本 lane 的 `ckpt.txt`），已核对并登记（§2.2），不是隐藏差异。

---

## 10. 交付

- 工作分支：`oa-s1-vault-merge-20261202`
  `c859dc9` 开工自证 → `dbedd4b` merge（no-ff）→ `47e095b` bundle 重建 + 剪枝 → 本报告提交
- main：**门禁全过后单次 push**（§11 给出 push 前后 `ls-remote` 复核）

```
$ git ls-remote origin refs/heads/main                    # push 前复核：未并发推进
4ca1a8d92b29b2fe1b9281b821b438175bd0c71c	refs/heads/main
```

---

## 11. push 自证

### 11.1 push 前复核（实测，非按派发值推断）

```
$ git ls-remote https://github.com/stickland1101/one-agent refs/heads/main
4ca1a8d92b29b2fe1b9281b821b438175bd0c71c	refs/heads/main      # 未被并发推进
```

### 11.2 push 方式（main 单次）

```
$ git push origin oa-s1-vault-merge-20261202 HEAD:main      # 分支 + main 同一次操作；无 force，未以相同树另起 merge
```

本报告随该次 push 一并进入 main。**main 只被 push 这一次**；push 之后的所有自证（`ls-remote` 逐字输出）记在**工作分支**同名报告的 §11.3，不再动 main：

```
$ git log oa-s1-vault-merge-20261202 --oneline -- reports/oa-s1-vault-merge-20261202.md
```

### 11.3 push 后复核

见工作分支 `oa-s1-vault-merge-20261202` 上本报告的最新提交（§11.3 段），内容为 push 返回后立即执行的 `git ls-remote refs/heads/main refs/heads/oa-s1-vault-merge-20261202` 原文。

OA-S1-VAULT-MERGE-DONE
