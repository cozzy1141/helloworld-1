# SSRF R6 修复合入主头（1880 / e3652fa）—— 合入刀执行报告

- 日期：2026-12-02（UTC）
- 执行 lane：`/work/newapi/lane-r6merge-20261202T025510Z`（独占克隆，`--filter=tree:0 --no-checkout --sparse`）
- 交付分支：`migration/ssrf-r6-merge-20261202`
- 被合头（subject）：`migration/ssrf-r6-fix-20261202` @ `e3652fabd6e7e1d6f767cb556ea3b0815c85fd65`
- rebase 基底（= 开工实测主头）：`migration/colab-20261126` @ `98a54c7cd3f4781599022d7be6b32707a8f051b5`
- 前置：1862 残留修复已由 1898 落地（`f2a55c1a` → `98a54c7`，纯 FF）；R6 独立复验 1900 DONE
  （`migration/ssrf-r6-verify-20261202` @ `5752072f311f76059aee6f4487253f638902a2a4`，V1–V6 全 PASS）
- 本刀范围：rebase + 解 `package.json` 末段共存 + G1–G5 门禁 + 合入主头。
  **未改 `src/**` 语义**（除 rebase 冲突外的零人工改动），未碰 `src/index.js` 值域行，未修新问题。

---

## 0. 开工自证（90 秒检查点先行）

| 项 | 值 |
|---|---|
| 开工 UTC | `2026-12-02T02:56Z`（ls-remote 后立刻建分支+提交+push） |
| 开工主头（`git ls-remote --heads origin migration/colab-20261126`） | `98a54c7cd3f4781599022d7be6b32707a8f051b5` |
| 预期基底 `98a54c7`（1898 已落地） | **一致，无漂移** |
| subject（`migration/ssrf-r6-fix-20261202`） | `e3652fabd6e7e1d6f767cb556ea3b0815c85fd65` |
| 复验头（`migration/ssrf-r6-verify-20261202`） | `5752072f311f76059aee6f4487253f638902a2a4` |
| 自证 commit | `ff67e7d10765f82c615804b23d3b1a2734f828a6`（`chore(ckpt): SSRF R6 合入开工自证 2026-12-02T02:56Z base=98a54c7 subject=e3652fa`） |
| push + 复核 | `git push origin migration/ssrf-r6-merge-20261202` 成功；`ls-remote` 实测该分支 = `ff67e7d`（落地） |
| 自证文件 | `CKPT-ssrf-r6-merge-20261202.txt` |

**会话迁移登记（如实）**：自证 push 落地后本 lane 遭遇一次网关/租约传输中断（上一 turn 返回空结果）。
恢复后第一步即 `ls-remote` 复核：主头仍 `98a54c7`（未漂移）、工作分支已在远端 = `ff67e7d`（自证落地）。
随后在新租约独占克隆 `/work/newapi/lane-r6merge-20261202T025510Z`（同时间戳命名，目录不存在故未撞车）
以 `--depth=2` 取回该自证 commit（`ff67e7d^` = `98a54c7`，父子关系已复原），**未重做已完成的开工作业**，
未在共享克隆里拼任何 commit。

### 主头漂移双证

| 时点 | `refs/heads/migration/colab-20261126` | 判读 |
|---|---|---|
| 开工（2026-12-02T02:56Z） | `98a54c7cd3f4781599022d7be6b32707a8f051b5` | 与派单预期一致 |
| 收尾前复核（见文末推送回执） | 见回执段 | 全刀未产生外部漂移影响 |

---

## G1 谱系与预测树（merge-tree 干跑 vs 真树）

- `git merge-base 98a54c7 e3652fa` = **`6cfe43d25b3d061f72b8d92306410ec9835f7f8b`**
  （= 任务书给定的 1862 前基线；subject 确系自它切出，区间无第三支）。
  为让 merge-base 可解析，主头侧以 `--filter=tree:0 --deepen=400` 补历史（437 commits，非全量、非 blob:none）。

### 1. merge-tree 干跑（冲突逐项登记）

```
git merge-tree --write-tree --name-only --no-messages --merge-base=6cfe43d 98a54c7 e3652fa
→ rc=1
→ 冲突树（含冲突标记，不采用）: 11b7ff18728aab2eef2f94bee09b1a183b1e725e
→ 冲突路径清单: package.json          ← 唯一冲突
```

逐项登记：

| # | 路径 | 类型 | 判读 |
|---|---|---|---|
| 1 | `package.json` | 内容冲突（`UU`，`test:unit` 末段同一行） | 主头侧末段 `… && test_credential_scan_guard.mjs && test_ssrf_residual_fix.mjs`（143 段）↔ subject 侧末段 `… && test_ssrf_residual_fix.mjs && test_ssrf_r6_fix.mjs`（143 段，无守卫段） |
| — | `src/index.js` | 自动合并（+49/−9） | 零冲突，hunk 全在 probeChannel / queryChannelBalance / handleChannel 单条 400 处 |
| — | `tests/test_ssrf_r6_fix.mjs`（新增） | 自动合并 | 与 subject blob 逐位相同 |
| — | `tests/r6_red_baseline_probe.mjs`（新增） | 自动合并 | 同上 |
| — | `reports/newapi-ssrf-r6-fix-20261202.md`（新增） | 自动合并 | 同上 |

### 2. 预测树（机械并集，结构校验后生成）

冲突只有 `package.json` 一处，解 = **末段三段共存**（不二选一）：
守卫段 + ssrf-residual 段 + R6 段。**未做字符串拼接直推**，而是结构化解：

1. `json.loads` 双侧 blob，按 `" && "` 切段计数：主头 **143** 段（尾 `credential_scan_guard` → `ssrf_residual_fix`）、
   subject **143** 段（尾 `ssrf_residual_fix` → `ssrf_r6_fix`）、共同基底 8b2b259f **142** 段。
2. 取 subject 的新增末段（`node tests/test_ssrf_r6_fix.mjs`）**结构性地**追加到主头 `test:unit` 之尾，
   仅替换该 JSON 值（其余字节零改动），再 `json.loads` 回读校验：
   - 段数 **144**；`unique segments: True`；
   - 尾三段 = `test_credential_scan_guard.mjs` → `test_ssrf_residual_fix.mjs` → `test_ssrf_r6_fix.mjs`；
   - 除 `test:unit` 外**全部 JSON 字段与主头逐字段相同**（`other fields identical: True`）；
   - 独立脚本键 `"test:ssrf-residual"` 原样保留。
3. 在独立预测分支 `g1-predict`（`98a54c7` + `--no-ff` 真三方合并 `e3652fa`，**不提交**）上写入该并集，
   `git write-tree` 取预测树：

```
T_pred = 75ad2b5e6d7db56f0bac9c568c7d3f95484651c7
```

### 3. 真树（rebase 重放）与预测树对账

rebase：`git rebase --onto ff67e7d 8b2b259f e3652fa`（3 个 commit 重放，唯一冲突在 `f1e9cf7` 的 `package.json`，
用同一并集 blob 解），结果：

| subject commit | 重放后 commit | 说明 |
|---|---|---|
| `f1b8eb1` fix: 两入口解析后校验 + relayFetch | `da1ebc0` | 零冲突 |
| `f1e9cf7` test: R6 矩阵 + 红基线探针 | `b7c76f2` | `package.json` 一处冲突，按并集解 |
| `e3652fa` docs: R6 报告 | `db6a453` | 零冲突 |

真树 `db6a453^{tree}` = `d6ca14b8d9d7d6e2e315671e78a9f155de289374`。

| 对账项 | 结果 |
|---|---|
| `git diff --name-status T_pred d6ca14b8` | **仅 `A CKPT-ssrf-r6-merge-20261202.txt`**（本 lane 自证文件） |
| `package.json` blob | `8589772f003fc7d37929013814200bff987b942b`（预测树与真树**同一 blob**） |
| `src/index.js` blob | `b70ed037…`（真树 = subject blob，逐位相同） |
| `tests/test_ssrf_r6_fix.mjs` blob | `fe9a5dbc…`（= subject） |
| `tests/r6_red_baseline_probe.mjs` blob | `c9d8dc47…`（= subject） |
| `reports/newapi-ssrf-r6-fix-20261202.md` blob | `0af19e2a…`（= subject） |
| 代码面守恒 | `git diff 8b2b259f e3652fa -- src tests` 与 `git diff 98a54c7 db6a453 -- src tests` 的 sha256 **完全相同** = `5877c288176f041261bc67d086256c19ea76a625eab965f2687bde034b2fb0a3` |

结论：**预测树 == 真合并树（modulo 本 lane 自证文件）**，冲突集合与登记完全吻合，无隐藏冲突、无手工改码。

---

## G2 目标套件（合成树实跑）+ 消融反假绿

合成树 = `db6a453`（rebase 后工作分支头），独立进程实跑：

| # | 套件 | 命令 | 结果 | 判定 |
|---|---|---|---|---|
| 1 | R6 | `node tests/test_ssrf_r6_fix.mjs` | **19 passed / 0 failed**（rc=0） | PASS |
| 2 | SSRF 残留 | `npm run test:ssrf-residual`（= `node tests/test_ssrf_residual_fix.mjs`） | **16 passed / 0 failed**（rc=0） | PASS |
| 3 | gap020 | `node tests/test_gap020_security.mjs` | **27 passed / 0 failed**（rc=0） | PASS |
| 4 | base_url 回归（附） | `node tests/test_ssrf_baseurl_fix.mjs` | **9 passed / 0 failed**（rc=0） | PASS |

基底侧（`98a54c7`）R6 套件**不存在**（文件与 `test:unit` leg 均由 subject 引入，实测 `test_ssrf_r6_fix` 字串不存在），
故 R6 侧只有合成树单侧可跑；residual/gap020/baseurl 三套件在合成树全绿即满足"合并未破坏既有 SSRF 门"。

### 消融（去掉 probeChannel 解析后门）

单行消融（不 commit，仅工作树）：

```js
- const gate = await relayBaseUrlResolved(channel, env);
+ const gate = { ok: true }; // ABLATION
```

| 状态 | R6 套件 | 变红项 |
|---|---|---|
| 消融后 | **13 passed, 6 failed（rc=1）** | probe 私网域名(DoH→127.0.0.1) / probe 私网 IP 字面量 / probe 坏端口 `:9999` / probe `file://` / probe DoH 故障 / 「wiring: 两入口调用解析门」静态断言 |
| `git checkout -- src/index.js` 还原 | **19 passed, 0 failed（rc=0）** | 无（`git status` 干净，`git diff --stat` 空） |
| 还原后 gap020 复跑 | **27 passed / 0 failed** | 无 |

消融期仍绿者：balance 两入口全部（其门未被消融）、302→私网两入口（`relayFetch` 逐跳门独立生效）、
正向 6 条（公网 / `:8443` / `SSRF_ALLOW_PRIVATE_IP`）→ 证明套件非"恒绿"、也非"恒红"。

---

## G3 整链 `test:unit` 逐段 rc 双侧对照

配方：同一 runner 按 ` && ` 切段（`CI=1`、独立 `bash -c`、单段 400s 超时、`GAP_E2E_BASE` 未设），
基底 `98a54c7` 与合成树 `db6a453` 逐段各跑一遍，落 tsv 后按 **FAIL 集** 做集合 diff。

| 侧 | 段数 | rc=0 | rc≠0 | 总耗时 |
|---|---:|---:|---:|---:|
| 基底 `98a54c7` | **143** | 142 | 1 | 141.5s |
| 合成树 `db6a453` | **144** | 143 | 1 | 182.9s |

- **前缀一致性**：合成树前 143 段与基底 143 段**逐段同序完全相同**（`prefix identical: True`）；
  新增仅 1 段（第 144 段）`node tests/test_ssrf_r6_fix.mjs`，rc=**0**；无删除段、无重排。
- **逐段 rc 失配**：`0` 处（共享前缀上全部同 rc）。
- **FAIL 集 diff**：
  - `FAIL(基底)` = {`node tests/test_subscription_payment.mjs`（rc=2）}
  - `FAIL(合成树)` = {`node tests/test_subscription_payment.mjs`（rc=2）}
  - `FAIL(合成树) − FAIL(基底)` = **∅**；`FAIL(基底) − FAIL(合成树)` = **∅** → **零新增失败**。
- **唯一预存失败双侧实证**（环境性，与本刀无关）：
  两侧同款 —— `== target http://127.0.0.1:8787` → `FATAL :: TypeError: fetch failed`
  → `tests/test_subscription_payment.mjs:139:11` / `:216:18`，rc=2（本租约无 `wrangler dev` 常驻）。
- **守恒段实跑**：第 142 段 `node tests/test_credential_scan_guard.mjs` 在合成树上 rc=0（守卫段未被并集破坏）；
  第 143 段 `node tests/test_ssrf_residual_fix.mjs` rc=0；第 144 段 R6 rc=0 → **三段各自通过，共存成立**。

环境注记（如实登记）：首轮合成树跑时本 lane sparse 集未含 `tmp/`，`test_credential_scan_guard.mjs` 的
注入探针因 `git add -N tmp/…` 被 sparse 规则拒绝而报 `1 !== 0`（rc=1）。这是**我的 checkout 稀疏面缺陷，不是代码问题**；
`git sparse-checkout add tmp` 后双侧同配方实跑，上表为复跑结果（守卫段 rc=0）。

---

## G4 守恒（值域行 / 凭据守卫 / 结构面）

### 1. `src/index.js` 值域行（GAP-035 A/B 待签字面）逐位相同

| 侧 | 行号 | 行内容 | 行 sha256 |
|---|---:|---|---|
| 基底 `98a54c7` | **6149**（= `f2a55c1a` 的 6136，+13 漂移后） | `      return relayErr('user disabled', isMessages ? ERR.PERMISSION : '', 403);` | `63508b9cff43d11fafe7ec19da9d485c93dba0e4fa2264b693df2cc0b067e7e3` |
| 合成树 `db6a453` | **6189** | 同上（逐字节相同） | `63508b9cff43d11fafe7ec19da9d485c93dba0e4fa2264b693df2cc0b067e7e3` |

- ±5 上下文（基底 6144–6154 / 合成树 6184–6194）sha256 = `312971704521c9166cf2c427b340fab23ace355c472890d92f46c28e385e29a2`，**两侧逐位相同**。
- 行号漂移 **+40**（R6 在 2402–2569 与 3182/3229 区间的净增行），值域内容零触碰。
- 结构性证据：`git diff -U0 98a54c7 db6a453 -- src/index.js` 共 **14 个 hunk**，
  起点集合 `2403, 2435, 2437, 2441, 2443, 2457, 2498, 2516, 2518, 2520, 2545, 2552, 3221, 3269`，
  **6000–6400 区间零 hunk**（`hunks in 6000-6400: []`）。
- 与 1900 复验口径的关系：1900 记录值域行"sha256 前 16 = `2ff3c18049e826d9`"（其摘要基数含区间/规范化，与本刀不同）；
  本刀按其 1897 前置报告的基数（整行原文 + ±5 上下文）复算，与 1897 报告值 `63508b9c…` **完全一致**，
  "逐位相同"结论两侧一致，仅摘要基数不同，此处登记以免误读。

### 2. 凭据守卫（`tests/test_credential_scan_guard.mjs`）变红 / 还原复绿双证

| 状态 | 结果 |
|---|---|
| 常态（合成树） | **17 项断言全部通过**，rc=0 |
| 注入合成假凭据（`ghp_`+36 随机字符，随机生成、写 `GUARD-PROBE.tmp` 并 `git add`） | **rc=1**，15 项通过 / 2 项失败：`清理后真实树：已跟踪文件零真凭据形态`、`守卫自证 --self-test` —— `实得 2 / 扫描 702 文件` |
| `git rm --cached` + 删文件还原 | **17 项断言全部通过**，rc=0（`git status` 干净，探针零入仓） |

即：守卫对"再入仓"确实报警（非恒绿），且本刀合入后守卫段仍在链上、仍全绿。

---

## G5 披露与残余（原样带入，本刀未修、未降级）

**不得宣称"安全"或"与上游等价"**。以下逐项明示：

1. **DNS TOCTOU / rebinding = 平台残余，未关闭、不可关闭（本层）**。
   校验建立在 **DoH 应答**上，`fetch()` 建连时 Workers 运行时可能**再次解析**；攻击者控制的权威 DNS
   可"先答公网、连接时答私网"。Workers **无 dialer 钉 IP 能力**，本层无法消除，只能以
   短 TTL（仅缓存正结果）+ 逐跳复验 + 解析失败 fail-closed 缩小窗口。
   **明示：本刀不宣称与上游（LookupIP + 钉 IP + CheckRedirect）等价，不宣称 rebinding 已消除。**
2. **DoH 成为可用性依赖（fail-closed 400）**。门开启时 DoH 故障会**阻断全部域名渠道出站并返回 400**
   （含 `probeChannel` / `queryChannelBalance` 两条管理端入口）—— 这是**有意的安全姿态**，不是退化。
   新增外部依赖 `SSRF_DOH_ENDPOINT`（默认 `https://cloudflare-dns.com/dns-query`）、`SSRF_DNS_CACHE_TTL`（默认 30s）；
   自建无出网者须指向内网解析器。DoH 端点自身不经 SSRF 门（它是解析器而非目标）。
3. **逃生门必须留痕（运维强制项）**：
   - `SSRF_DNS_POST_RESOLVE=false` → 关闭 DNS 后校验半区，**直接回到 R6 暴露面**（管理端拨号可被 rebinding 打私网）；
   - `SSRF_ALLOW_PRIVATE_IP=1` → 关闭 IP 半区（私网字面量/私网解析答案放行）；
   - 两者全局、运行时静默（无日志行），任一即构成完整绕过。
   要求：置位必须在**变更单留痕**（部署模板中显式禁用），并在 boot 时打结构化日志（当前无日志行，属待补运维项）。
   未设置时 workerd 由正向探测（`navigator.userAgent`）默认开启，`nodejs_compat` 定义 `process` 也不会静默关闭。
4. **R2 / R3 运维保留项（不因本刀合入而消失）**：
   - 302 逐跳依赖 `Location` 可读：不可读则**不跟随**、调用方看到非 2xx（fail-closed）；
     1900 V4 已在 in-process 真实模块验证，真 workerd 边缘行为仍 **CANNOT-TELL**（本刀未重测，按 1900 引用）。
   - 跨 origin 跳转会删除 `authorization/cookie/proxy-authorization/x-api-key/x-goog-api-key/mj-api-secret/host`：
     依赖"跳转后仍带 key"的非标上游会失败 —— 安全上正确的取舍，需在渠道接入文档留痕。
   - 批量路由保持 HTTP 200 汇总，逐条结果带 `ssrf_rejected/http_status:400`（单渠道路由才 fail 400）。
   - 新增出站点**不会自动继承**本门：后续新增管理端拨号必须显式使用 `relayBaseUrlResolved` + `relayFetch`。
   - 真实 Cloudflare DoH / 真实 D1 落库 / 真 workerd 跳链细节：**CANNOT-TELL**（本租约无 wrangler/CF 凭据，
     测试用 in-process 桩 + `node:sqlite` fake D1）。不得外推为生产已验证。
5. **回滚预案（禁用整体 revert 历史清理刀）**：
   本刀为主头**纯 FF**（无 merge commit），回滚**只允许定向 revert R6 面**：

   ```bash
   # a) 首选：在工作分支上生成反向 commit（保留历史清理刀与 1862 门）
   git checkout migration/colab-20261126
   git revert --no-commit da1ebc0 b7c76f2        # R6 代码 + 套件；报告 commit 可单独保留
   git commit -m "revert(ssrf-r6): 撤回 probeChannel/queryChannelBalance 解析后门（回滚预案）"
   git push origin HEAD:refs/heads/migration/colab-20261126   # 普通 push，禁 force

   # b) 仅在事故级、且经批准时：把主头指回合入前（会同时丢掉本刀）
   git push --force-with-lease origin 98a54c7cd3f4781599022d7be6b32707a8f051b5:refs/heads/migration/colab-20261126
   ```

   **禁止** `git revert`/`git reset` 历史清理刀（`f2a55c1a` 起的清理历史与 `test_credential_scan_guard.mjs` 必须保留）。
   revert 副作用：`test:unit` 退回 143 段（丢 `test_ssrf_r6_fix.mjs` leg），两管理端入口回到 1880 之前的暴露面
   （DNS rebinding 可打私网并外发渠道密钥），`tests/test_ssrf_r6_fix.mjs` 与红基线探针文件保留但链上不再执行。

---

## 推送与合入回执（ls-remote 实测）

| 步骤 | 命令（均已 `timeout` 包裹，**无 force**） | 实测输出 |
|---|---|---|
| 1. 自证 push | `git push origin migration/ssrf-r6-merge-20261202` | `ff67e7d` 落地（`ls-remote` 复核 = `ff67e7d10765f…`） |
| 2. 报告 push（分支） | `git push origin migration/ssrf-r6-merge-20261202` | `ff67e7d..918d4a7  migration/ssrf-r6-merge-20261202 -> migration/ssrf-r6-merge-20261202`（**FF**） |
| 3. 可合入性 | `git merge-base --is-ancestor 98a54c7 HEAD` | rc=0 → `98a54c7 IS ancestor of HEAD (FF ok)` |
| 4. **合入主头** | `git push origin migration/ssrf-r6-merge-20261202:refs/heads/migration/colab-20261126` | `98a54c7..918d4a7  migration/ssrf-r6-merge-20261202 -> migration/colab-20261126`（**纯 FF，无 force**） |
| 5. 落地复核 | `git ls-remote --heads origin migration/colab-20261126 migration/ssrf-r6-merge-20261202` | 两个 ref **同为** `918d4a7c9612336e1de9ef3855535d135067e048` |

- 合入头 = 工作分支头 = 主头 = `918d4a7c9612336e1de9ef3855535d135067e048`
  （`docs(ssrf-r6-merge): 合入报告 …`，父 `db6a453` ← `b7c76f2` ← `da1ebc0` ← `ff67e7d` ← `98a54c7`）。
- `98a54c7..918d4a7` 共 **5 个 commit**（1 自证 + 3 rebase 重放 + 1 报告），**无 merge commit**（纯 FF 合入）。
- 本回执 commit 只追加本段文档，故落地后主头再前进 1 个 docs-only commit（FF），
  `src/**`、`tests/**`、`package.json` 与前一段完全一致（仅 `reports/` 差异），
  最终头以 `git rev-parse migration/colab-20261126` / `ls-remote` 实测为准（本 lane 日志已记录）。
- 本刀**不 push 任何其他分支**，未删除分支，未 force 主头。

### 纪律自查

- 独占克隆：`/work/newapi/lane-r6merge-20261202T025510Z`（`--filter=tree:0 --no-checkout --sparse`，
  补历史用 `--deepen=400`，**未用 `blob:none`、未裸 clone/fetch 全量**）；未复用他人目录。
- 所有 git/网络命令 `timeout` 包裹；未做全盘扫、未 `cat .git/config`、未用 `git show <ref>:<path>`（单文件读走 `cat-file`）。
- 报告 / commit / 输出**不含任何真实凭据值**（消融注入的假凭据为 `secrets` 随机生成、即刻 `git rm --cached` 删除、零入仓）。
- 值域行（现 L6149 / L6189）零触碰（G4-1）；守卫段在链上 rc=0 且注入/还原双证（G4-2）。
- 本刀不自测封板；第 6 步独立复验由下一轮 lane 执行。

NEWAPI-SSRF-R6-MERGE-DONE
