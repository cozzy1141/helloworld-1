# vault 真修第 6 步 · 独立复验（agent-browser 真机双侧对照）

- 分支：`oa-vault-failfix2-verify-20261202`（从被测分支 `2ee5818` 切出，**只加复验报告与证据，不改 src**）
- 被测分支：`oa-vault-failfix2-20261201 @ 2ee5818e3859fdda66bfe0990114614e5ffadece`（marker `OA-VAULT-FAILFIX2-DONE`）
- `main`：`4ca1a8d92b29b2fe1b9281b821b438175bd0c71c`
- lane 性质：**独立测试 lane**，不替实现 lane 修代码；判定只做「真浏览器 + 真配额」这一项 1691 自述 `CANNOT-TELL` 的补测
- 独占目录：取树 `/work/one-agent/vault-verify-20261202/tree`，main 对照 `/work/one-agent/vault-verify-20261202/main-tree`，构建 `/work/one-agent/vault-verify-20261202/{build-full-tested,build-full-main,build-scratch-red}`、静态服务 `/work/one-agent/vault-verify-20261202/{serve-main,serve-tested}`（**两侧构建产物、服务目录、端口互不共用**：8821 / 8822；未用任何共享 `/tmp` 构建目录）
- 凭据纪律：全程只用假占位 key `TESTKEY-VAULTVERIFY-NOT-A-REAL-KEY-0001`；未 `cat .git/config`，未写任何密钥进报告 / 证据 / commit

## 0. 开工基线复核（`git ls-remote`，与任务书逐字比对）

```
$ git ls-remote https://github.com/stickland1101/one-agent.git refs/heads/main refs/heads/oa-vault-failfix2-20261201
4ca1a8d92b29b2fe1b9281b821b438175bd0c71c	refs/heads/main
2ee5818e3859fdda66bfe0990114614e5ffadece	refs/heads/oa-vault-failfix2-20261201
```

与任务书基线一致（`main` 入口 `wave3-app-MkWnIZ9R.js` 亦实测一致，见 §2.2）→ **基线成立，未停报 PARTIAL**。
开工自证已先 push：`reports/oa-vault-failfix2-verify-20261202/ckpt.md`（commit `244795f`，UTC 时间 + 双侧 sha）。

## 1. 判定方法：同一脚本、同一假密钥、同一操作序列

两侧跑**同一个驱动脚本**，唯一变量 = 服务端口（`run-side.sh <port> <label> <out>`，证据见
`evidence/scripts/run-side.sh` + `evidence/scripts/*.js`）。序列：

| 阶段 | 操作 |
| --- | --- |
| S0 | 打开页面 → 清空 localStorage / sessionStorage / 全部 IndexedDB → reload |
| S1 | 真实点击 `data-testid="right-toggle"` 打开右侧面板（以**可见性**为门，非「DOM 存在即认为已开」） |
| S2 | **真配额**：向 localStorage 逐级追加分片（256K→32K→4K→1K→256B→64B）直到浏览器自身抛 `QuotaExceededError` → 512 字节对照写入验证已饱和 → 在「网关 Base URL」输入框**真实键入**一个 2022 字符的新值（使载荷**增长**）→ 断言保存失败面 |
| S3 | 清除存储 → 注入**旧版明文载荷**（`oa-wave3-settings-v1` 内含 `apiKey`）→ reload 触发迁移 → 读 DOM 属性面 → 真实键入 key → 再读 DOM 属性面 + 全量 dump localStorage/sessionStorage/IndexedDB |
| S4 | reload，按 SecretSink 新契约判定刷新恢复 |
| S5 | 已删入口面（页面文本 + 静态 grep） |
| S6 | console / uncaught errors / network |

### 1.1 为什么必须先修我的第一版取证（如实登记）

首轮（未修）双侧都「无通知」，**但那是假阴性**，不是被测分支的问题：

1. 右侧面板是 `display:none`（`src/app/wave3-app.tsx:1380`），DOM 里**始终存在**，我最初用「DOM 存在」判断面板已开 → `fill` 报 `not_editable`（`✗ focusing it does not move focus`），**输入框根本没被填**。改为按**可见性**门控 + `fill` 后回读 `el.value` 断言（`fill_checked`），不一致即记 `FILL-VERIFY-FAILED`。
2. 首版配额只灌到 4.98MB 就遇到「单片 256KB 超限」，实际仍有 **64KB 余量**（对照写入 64KB 成功）；而设置载荷比原值**更小**时覆盖写会复用被释放的空间而**成功** → 写盘没失败，通知自然不该出现。改为**逐级收紧到 <512 字节**（对照：512 字节写入抛 `QuotaExceededError`）+ 让载荷**增长**后才构成真失败。

两处修正后两侧都重跑；下表所有数字均来自修正后的运行。

## 2. 双侧对照表（核心）

### 2.1 判定口径（沿用 1626 的判定定义，未改写）

- **V12b（FAIL-1）**：`setItem` 抛错时 (a) 回合不阻断（V12a fail-open 保持），(b) 页面**可见文本**命中 `/QuotaExceeded|写入失败|保存失败|StorageError|无法保存/`。
- **V13（FAIL-2）**：`input[aria-label="API key"]` **不得有 `value` 属性**，`document.documentElement.outerHTML` **不得含明文 key**。

### 2.2 构建身份（先证明两侧跑的是各自 src 的新鲜产物）

| | main 树 | 被测树 |
| --- | --- | --- |
| 源码 | `4ca1a8d` | `2ee5818` |
| 由 src 现场 `vite build` 出的 entry | `/assets/wave3-app-MkWnIZ9R.js`（955,772 B） | `/assets/wave3-app-D5zThB-8.js`（960,269 B） |
| 与仓库内已提交 bundle 关系 | hash **一致** → main 的已提交 bundle 就是当前 src | hash **不同** → 被测分支提交里的 `wave3-app-hVufMcJj.js` **不含本次修复**，必须现场构建 |
| 该 bundle 文本含 `settings-save-error` / `保存失败` / `STORAGE_WRITE_FAILED` | **false / false / false** | **true / true / true** |

> 证据：`evidence/{main,tested}/02b-bundle-identity.json`（浏览器内 `fetch(entryBundle)` 后逐串比对，不是本地 grep）。
> 这一条很关键：被测分支的 `public/` 里**没有**修复后的 bundle，任何「直接 serve 分支 public/」的复验都会测到旧代码。

### 2.3 V12b —— 真配额写失败面的可见性

| 观测项 | main（4ca1a8d） | 被测（2ee5818） |
| --- | --- | --- |
| 真配额是否由浏览器自身抛出 | ✅ `QuotaExceededError` / code 22 | ✅ `QuotaExceededError` / code 22 |
| 灌满总量 / 收紧粒度 | 5,242,432 B，末轮 64 B 分片仍抛 | 同（同脚本同机器，逐字节一致） |
| 512 B 对照写入是否也失败（=确已饱和） | ✅ 抛 `QuotaExceededError` | ✅ 抛 `QuotaExceededError` |
| 设置**是否真的没写进** localStorage | ✅ `settingsPersisted=false`（`oa-wave3-settings-v1` 不存在） | ✅ `settingsPersisted=false` |
| 内存态是否仍生效（V12a fail-open） | ✅ 输入框显示新值 | ✅ 输入框显示新值 |
| `data-testid="settings-save-error"` 存在 | ❌ **false** | ✅ **true** |
| 可见（rect 非零 / display / visibility / opacity） | — | ✅ 可见 |
| `role=alert` / `aria-live=assertive` | 无（`alertCount=0`） | ✅ `alert` / `assertive` |
| `data-code` | 无 | ✅ `STORAGE_WRITE_FAILED` |
| 文案 | 无 | ✅ 「保存失败：浏览器本地存储不可写（配额已满或隐私模式）。本次修改仅在当前会话内存中生效，刷新后会丢失。」 |
| 页面可见文本命中 1626 可见性正则 | ❌ **false** | ✅ **true** |
| 通知在应用根节点内、**不在**可折叠 `aside` 内 | — | ✅ `insideAppRoot=true` / `insideAside=false` |
| 应用是否仍存活 | ✅ | ✅ |

**判定：main 侧 FAIL 复现成立（保存失败对用户完全静默）；被测侧 PASS。**

### 2.4 V13 —— 明文是否进 DOM 可序列化面

注入旧版明文载荷 → reload（触发 `loadSettings()` 迁移）→ 观察：

| 观测项 | main | 被测 |
| --- | --- | --- |
| `input[aria-label="API key"]` 有 `value` 属性 | ❌ **true** | ✅ **false** |
| `getAttribute("value")` | `TESTKEY-VAULTVERIFY-NOT-A-REAL-KEY-0001`（明文） | `null` |
| 属性名清单 | `data-testid, autocomplete, aria-label, type, **value**, style` | `data-testid, autocomplete, aria-label, type, style`（无 `value`） |
| `documentElement.outerHTML` 含明文 | ❌ **true**（迁移前/键入后均 true） | ✅ **false**（迁移前/键入后均 false） |
| 键入后 `input.value`（IDL，不序列化）是否仍持有明文（功能未坏） | true | ✅ true |
| 全量 dump（localStorage + sessionStorage + 所有 IDB）含明文 | false | ✅ false |

**判定：main 侧 FAIL 复现成立（明文进 `value` 属性 → 进 `outerHTML`）；被测侧 PASS**
（`domValuePropertyIsPlaintext=true` 是**预期**：判定面是属性/序列化面，IDL 属性持有明文才能正常使用）。

### 2.5 「通知可见」的加强取证（1691 的 CANNOT-TELL 之二）

不只靠截图，逐项量化（`evidence/tested/{22,23}-*.json`、`geom-02-notice.json`）：

| 观测 | 结果 |
| --- | --- |
| 在视口内 | ✅ `inViewport=true` |
| `elementFromPoint(中心)` 命中通知自身（**未被遮挡**） | ✅ `topmostAtCenter=true` |
| 计算样式 | `display:block` / `visibility:visible` / `opacity:1`，`rgb(185,28,28)` on `rgb(254,242,242)` |
| 位于应用根节点内 | ✅ `insideAppRoot=true` |
| **收起右侧面板后仍可见** | ✅ 仍 `noticeExists/inViewport/topmostAtCenter = true`（截图 `21-tested-notice-panel-collapsed.png`） |

> main 侧同脚本同位置：`{"noticeExists": false}`（`evidence/main/geom-02-notice.json`）——不是「量不到」，是确实没有。

### 2.6 布局观察（如实登记，**不计入** V12b 判定）

通知挂在 `.wb-app`（`display:flex; flex-direction:row`）下、位于 `aside.wb-sidebar` **之前**，因此被渲染成
**左起第一列**（1280×577 视口下 `312×577`，收起右面板后 `497×577`），把侧边栏/主区整体右推。
`bodyScrollWidth == innerWidth == 1280`，**无横向溢出**，功能与可见性不受影响。
1626 的 V12b 判定只要求「不得静默 / 用户可见」，故**判 PASS**；上述为观感/布局问题，属**新发现**，交实现 lane 决定是否改（本 lane 不改代码）。

## 3. 回归项

| # | 项 | 结果 | 证据 |
| --- | --- | --- | --- |
| R1 | 刷新恢复按 **SecretSink 新契约**判定（刷新后 `apiKey === ""` 是**预期 PASS**） | **PASS**：reload 后输入框为空串、且**无** `value` 属性；localStorage 载荷 `storedHasApiKeyField=false`、`storedContainsPlaintext=false`；`baseUrl` 正常恢复 | `evidence/tested/10-refresh-recovery.json` |
| R2 | vault 套件计数对照 1691 声称值 | **PASS，逐项一致**：`run_oa_vault_write_contract` 12/12、`run_oa_secret_vault_wiring` 10/10、`run_oa_secret_vault_14c2` 10/10、`run_oa_vault_failfix2` 3/3（rc=0） | `evidence/suites/suite-tested-*.log` |
| R3 | 全量套件计数对照 | **PASS**：被测树 **314 tests / 314 pass / 0 fail**（rc=0），与 1691 声称的 314/314/0 **完全一致**；`main` 现为 **321/321/0** | `evidence/suites/suite-full-{tested,main}.log` |
| R4 | typecheck | **PASS**：两侧 `tsc -p tsconfig.app.json` 均 **rc=0**（无输出） | `evidence/suites/tsc-{tested,main}.log` |
| R5 | 修复在 **src** 而非测试里（补齐 1691 的 3-red 算术） | **PASS**：`main src + 被测分支的新测试`（scratch 目录，src 两文件替换为 main 版本）→ **3/3 全红**，失败者**恰为**那 3 条新测试 | `evidence/suites/scratch-mainsrc-red.log` |
| R6 | 已删入口不存在（邀请/专家中心/技能/连接器/资料库/全局搜索假 overlay） | **PASS**：页面可见文本 6 项全 false；两侧 `src/` 静态 grep `search-overlay`/`斐波那契`/邀请/专家中心/技能/连接器/资料库 命中数**全为 0**（`src/ui/GlobalSearch.tsx` 是**真实**检索面板，非 1626 描述的假 overlay） | `evidence/{main,tested}/11-deleted-entries.json` |
| R7 | console / uncaught errors | **PASS**：两侧 console **0 行**、`errors` **0 行** | `evidence/{main,tested}/{12-console,13-errors}.txt` |
| R8 | network 零报错 | **PASS（带说明）**：应用自身请求全 2xx；唯一非 2xx 是 `POST /api/logs/ingest → 501`，因为**静态文件服务器**（`python3 -m http.server`）不实现该接口，**两侧完全同样**，属环境而非应用代码报错 | `evidence/{main,tested}/14-network.txt` |

### 3.1 全量计数的口径澄清（重要，不是矛盾）

1691 §3.1 的「main 侧 314 tests / 311 pass / 3 fail」是在**旧 main（`cec0078b`）**上测的。当前 `main` 已是 `4ca1a8d`
（1676 合入 MCP-B），故现在直接测 `main` 得 **321/321**。算术闭合：

```
main (4ca1a8d) 321  −  MCP-B 新增 oa_mcp_auth_b_failopen_20261201.test.ts 的 10 条  = 311
311 + 被测分支新增 3 条（V12b×2 + V13×1）                                        = 314   ← 与 1691 一致
```

两侧测试文件数同为 41；文件级差异**只有两条**：main 多 `oa_mcp_auth_b_failopen_20261201.test.ts`，被测分支多 `oa_vault_failfix2.test.tsx`。
即：**被测分支位于 MCP-B 合并之前（未 rebase），其 314/314 与当前 main 的 321/321 都是各自树上的全绿，不构成退化**。

## 4. 逐项判定

| 判定项 | 结论 | 依据 |
| --- | --- | --- |
| **V12b（真浏览器 + 真配额，main 侧 FAIL 复现）** | **PASS（基线成立）** | §2.3：真 `QuotaExceededError`、写入确未落地、页面无任何提示、`alertCount=0`、可见性正则 false |
| **V12b（被测侧修复生效）** | **PASS** | §2.3：根节点 `data-testid=settings-save-error`、`role=alert`、`aria-live=assertive`、文案命中正则、`topmostAtCenter=true`、收起右面板仍可见、app 存活、内存态生效 |
| **V13（main 侧 FAIL 复现）** | **PASS（基线成立）** | §2.4：`hasAttribute("value")=true`、属性值即明文、`outerHTML` 含明文 |
| **V13（被测侧修复生效）** | **PASS** | §2.4：无 `value` 属性、`outerHTML` 不含明文、键入后仍干净、IDL 属性仍持有明文（功能未坏） |
| 存储面全量 dump 无明文 | **PASS**（IDB 面见 CANNOT-TELL-1） | `evidence/{main,tested}/09-storage-dump.json` |
| 刷新恢复（新契约） | **PASS** | §3 R1 |
| vault 套件 12/10/10/3 | **PASS** | §3 R2 |
| 全量 314/314/0；main 321/321/0 | **PASS** | §3 R3、§3.1 |
| typecheck rc=0 | **PASS** | §3 R4 |
| 修复落在 src（3 条新测试在 main src 上必红） | **PASS** | §3 R5 |
| 已删入口不存在 | **PASS** | §3 R6 |
| console / uncaught errors 零 | **PASS** | §3 R7 |
| network 零报错 | **PASS（环境性 501 已说明）** | §3 R8 |

**无 FAIL。** 无 BLOCKED。下表两条 CANNOT-TELL 不影响上述任何判定。

## 5. CANNOT-TELL（不猜）

1. **IDB「写入路径不含明文」未做真实写入验证**：本轮操作序列下应用**没有创建任何 IndexedDB 数据库**
   （`indexedDB.databases()` 两侧均为 `[]`；已单独证明该浏览器/该 origin 的 IDB 可用：探测库可创建并被列出）。
   因此 `09-storage-dump.json` 里「IDB 无明文」是**真空成立**（无 IDB 数据可含明文），**不等于**「验过 IDB 写入路径」。
   静态面可补强：`src/providers/settings.ts` 只走 `localStorage`，`SecretSink` 是纯内存 `Map`，settings/secret **无任何 IDB 代码路径**。
   要真验 IDB 面，需跑一次真实生成（真实 key + 可达网关），**本 lane 不做**（不碰真凭据）。
2. **真「隐私模式 / 用户禁用存储」路径未验**：本轮触发的是**真配额**（真实 `QuotaExceededError`），
   `STORAGE_UNAVAILABLE`（`browserStorage()` 返回 undefined）与 `SECRET_BLOCKED` 两条分支未在真浏览器触发（代码面存在，未实测）。

> 说明：1691 自述的两条 `CANNOT-TELL`（真浏览器/真配额、右面板收起时通知可见）**本 lane 均已补测并给出结论**，不是 CANNOT-TELL 状态。

## 6. 证据清单

`reports/oa-vault-failfix2-verify-20261202/evidence/`（共 1.4 MB，含 `MANIFEST.sha256`）

```
main/    02b-bundle-identity.json  03-quota-fill.json  03b-write-control.json  04-save-failure.json
         07/08-v13-*.json  09-storage-dump.json  10-refresh-recovery.json  11-deleted-entries.json
         12-console.txt  13-errors.txt  14-network.txt  00-trace.txt  geom-01/02-*.json
         10-main-quota-save-failure.png  11-main-api-key-dom.png  20-main-notice-geometry.png
tested/  同上全套（10/11/20/21/22/23 号）：
         10-tested-quota-save-failure.png  11-tested-api-key-dom.png  20-tested-notice-geometry.png
         21-tested-notice-panel-collapsed.png  22-notice-layout-panel-collapsed.json
         23-notice-geometry-panel-collapsed.json
scripts/ run-side.sh（双侧同一驱动） run-geom.sh 00..09/0A 探针 JS 全文
suites/  suite-tested-{vault-write,wiring,14c2,failfix2}.log  suite-full-{tested,main}.log
         tsc-{tested,main}.log  scratch-mainsrc-red.log  run-{main,tested}.out
```

截图仅作辅助：**可见性结论以几何/遮挡/计算样式探针为准**（见 §2.5），不依赖人眼看图。

## 7. 我做了什么 / 没做什么

- **做**：独立克隆（tree:0 + sparse，禁 blob:none）、两侧各自现场构建与独立服务端口、真浏览器真配额双侧同脚本对照、
  vault/全量/typecheck 复跑、3-red 算术补齐、已删入口与 console/network 检查、证据落盘 + sha256 清单。
- **没做**：未改任何 `src`（`git diff main..HEAD -- src` 对被测分支保持 2 个文件不变；本 lane 提交只含 `reports/`）：
  未合 main、未 rebase、未修代码、未用真凭据、未 `cat .git/config`、未用共享 `/tmp` 构建目录。
- 被测分支的两处缺陷（通知布局成左列、IDB/隐私模式面未验）**只登记不修**，交实现 lane / 后续切片。

`OA-VAULT-FAILFIX2-VERIFY-DONE`
