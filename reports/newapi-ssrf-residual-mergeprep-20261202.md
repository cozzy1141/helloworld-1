# SSRF 残留修复（1862 / 8b2b259f）合入准备 —— rebase + 门禁

- 日期：2026-12-02（UTC）
- 执行 lane：`/work/newapi/lane-ssrfmergeprep-20261202T015700Z`（独占克隆，`--filter=tree:0 --sparse`）
- 交付分支：`migration/ssrf-residual-mergeprep-20261202`
- 被合头（subject）：`migration/ssrf-residual-fix-20261202` @ `8b2b259f94a6094992b519c28bed1fbaf3af0c8c`
- rebase 基底（= 本轮实测主头）：`migration/colab-20261126` @ `f2a55c1a39b9fff2505aef1911ff02f8642c5e5b`
- 本刀范围：**只做合入准备**（rebase + 解 package.json 末段 + 全门禁 + 预测树）。
  未 push 主头，未改 `src/**` 语义，未碰 6136 值域，未修 R6。

---

## G1 基线自证（含主头漂移登记）

`git ls-remote` 双证，开工时（2026-12-02T01:57Z）与收尾时各取一次：

| 引用 | 开工 ls-remote | 收尾 ls-remote | 判读 |
|---|---|---|---|
| `refs/heads/migration/colab-20261126` | `f2a55c1a39b9…` | `f2a55c1a39b9…` | 本刀未触碰，段内无二次漂移 |
| `refs/heads/migration/history-cleanup-merge-20261202` | `f2a55c1a39b9…` | `f2a55c1a39b9…` | 1877 已落地 |
| `refs/heads/migration/ssrf-residual-fix-20261202` | `8b2b259f94a6…` | `8b2b259f94a6…` | subject 未变 |

### 漂移登记（相对任务书给的 6cfe43d2）

- 任务书给的基底 `6cfe43d2` **已被 1877 推进**：实测主头 = `f2a55c1a`。
  证据：1877 工作分支 `migration/history-cleanup-merge-20261202` 与主头同 sha（`f2a55c1a`），
  且 `6cfe43d2..f2a55c1a` 区间含 `docs(merge): 历史清理刀合入主头报告`、`docs(merge): 追加推送回执`。
- 按 G1 预案：**改用新主头 `f2a55c1a` 作为 rebase 基底**，并按"两侧 package.json 末段必须同时保留"重取门禁。
- `git merge-base f2a55c1a 8b2b259f` = `6cfe43d2`（subject 确系从旧主头切出，区间无第三支）。
- 漂移面（`6cfe43d2..f2a55c1a`，8 文件）：`.gitignore`、`package.json`、
  `tests/test_credential_scan_guard.mjs`、`tools/scan-credentials.mjs`、
  `reports/newapi-history-cleanup-20261202.md`、`reports/newapi-history-cleanup-merge-20261202.md`、
  删除 `reports/backtest-local.json`、`reports/backtest-online.json`。
  → 与 subject 的 20 文件面（`src/**` + `tests/test_ssrf_residual_fix.mjs` + `package.json` + 报告）
  **唯一交集是 `package.json`**，与 1877 预判一致，无 `src/**` 交叉。

---

## G2 rebase（单点机械冲突，已按"两条命令共存"解）

- `git checkout -b migration/ssrf-residual-mergeprep-20261202 8b2b259f && git rebase f2a55c1a`
- 6 个 commit 全部重放：`fe983ad`(ckpt) → `e2f1d39`(DNS 后校验门) → `ca3cb90`(manual redirect 逐跳)
  → `3c73e1e`(双侧套件) → `25d0e1c`(P1 报告) → `9005409`(workerd 正向探测)。
- **冲突只有一个**：`package.json`，发生在 `3c73e1e`，冲突块位于第 11–16 行（`scripts` 段末），
  即包书说的"sources 侧新增 `test:ssrf-residual` + 末段追加 leg" 与 "主头侧末段追加
  `test_credential_scan_guard.mjs` leg" 的同一行机械冲突。
- **`src/**` 零冲突**（`src/index.js`、`src/security/*`、`src/relay/*` 等全部自动合并）。
- 解法（= 共存，不二选一）：
  1. 保留主头侧 `test:unit` 全链（其末段为 `tests/test_credential_scan_guard.mjs`，历史清理守卫段不动）；
  2. 在其后追加 `&& node tests/test_ssrf_residual_fix.mjs`（ssrf-residual 段）；
  3. 同时保留 subject 新增的独立脚本 `"test:ssrf-residual": "node tests/test_ssrf_residual_fix.mjs"`。
- 口径核对（`test:unit` 按 ` && ` 切段）：

| 树 | 段数 | 说明 |
|---|---|---|
| `6cfe43d2`（旧主头） | 141 | 任务书"141+2=143"的 141 |
| `f2a55c1a`（新主头 / 基底） | 142 | +`test_credential_scan_guard.mjs` |
| `8b2b259f`（subject） | 142 | +`test_ssrf_residual_fix.mjs` |
| **rebase 后分支** | **143** | 两段共存，与任务书口径一致 |

- 共存校验：143 段**无重复 leg**；前 142 段与基底**逐段同序相同**（`prefix identical: True`），
  仅尾部新增 1 段（`test_ssrf_residual_fix.mjs`），末两段依次为
  `test_credential_scan_guard.mjs` → `test_ssrf_residual_fix.mjs`。
- 语义保持证明（排除包书/报告类文件）：`git diff 6cfe43d2 8b2b259f -- src tests` 与
  `git diff f2a55c1a <rebase后> -- src tests` 的 sha256 **完全一致**
  = `dece716071d5e46565419db736087a2e5e19d86be4140656b5e42f36994856a9`。
- rebase 前代码树：基底 tree `3564cd1d014e32f03bb3c51a40c84193c0411b31`；
  rebase 后代码树（`9005409`）：`80a1ba57d3a65501ca06d363ab6c5232dfd21e2f`。

---

## G3 门禁（rebase 后树上实跑，双侧同配方）

| # | 门禁 | 命令 | 基底 `f2a55c1a` | rebase 后分支 | 判定 |
|---|---|---|---|---|---|
| 1 | gap020 | `node tests/test_gap020_security.mjs` | 27 passed / 0 failed, rc=0 | 27 passed / 0 failed, rc=0 | **PASS** |
| 2 | ssrf-residual 套件 | `npm run test:ssrf-residual` | 脚本不存在（预料：由 subject 引入） | 16 passed / 0 failed, rc=0 | **PASS** |
| 3 | test:unit 整链 | 逐段跑 143/142 段，逐段记 rc | 142 段：141 pass / 1 fail | 143 段：142 pass / 1 fail | **PASS（零新增失败）** |
| 4 | 6136 值域 blob | 双侧取值域行/区间做 sha256 | 见下 | 见下 | **PASS（逐位相同）** |

### 3. test:unit 双侧对照明细

方法：同一份 runner 逐段执行 `package.json` 的 `test:unit` 链（每段 `bash -c`，独立进程，
900s 超时，`CI=1`），基底与 rebase 后各跑一遍，落 tsv 后按 **FAIL 集** 做人集合 diff。

- 基底 142 段：141 pass / 1 fail，总耗时 63.2s。
- rebase 后 143 段：142 pass / 1 fail，总耗时 69.4s。
- **FAIL 集**：
  - 基底：{`node tests/test_subscription_payment.mjs`}（rc=2）
  - rebase 后：{`node tests/test_subscription_payment.mjs`}（rc=2）
  - `FAIL(基底) − FAIL(rebase)` = ∅，`FAIL(rebase) − FAIL(基底)` = ∅ → **逐段 diff = 0**。
- 该 fail 是**环境型、与本刀无关**：`test_subscription_payment.mjs` 打到
  `http://127.0.0.1:8787`（需本地 `wrangler dev` 常驻），本租约未起服务，
  `TypeError: fetch failed`，两侧同一行号（`tests/test_subscription_payment.mjs:139`）同一报错。
  因此整链 `npm run test:unit` 两侧 rc 均非 0 —— **不是本刀引入**，不改变"零新增失败"结论。
- **新增段**：仅 `node tests/test_ssrf_residual_fix.mjs`（合并后第 143 段），rc=0；
  无删除段、无重排（前 142 段逐段同序相同）。
- 历史清理守卫段 `node tests/test_credential_scan_guard.mjs`（第 142 段）在 rebase 后树上 rc=0，
  即两条末段命令**共存且各自通过**。

### 4. `src/index.js` 6136 值域（GAP-035 A/B，等用户签字）

- 位置漂移：基底 6136 → rebase 后 **6149**（+13，来自 subject 的 import 区新增 +1/+2/+10），
  与 1872 复验实测一致。
- 值域行（token/user 禁用返回）：
  `      return relayErr('user disabled', isMessages ? ERR.PERMISSION : '', 403);`
  - 基底 6136 行 sha256 = `63508b9cff43d11fafe7ec19da9d485c93dba0e4fa2264b693df2cc0b067e7e3`
  - rebase 后 6149 行 sha256 = `63508b9cff43d11fafe7ec19da9d485c93dba0e4fa2264b693df2cc0b067e7e3` → **逐位相同**
- 上下文区间（±5 行）也逐位相同：基底 6130–6140 与 rebase 后 6143–6153
  均为 `967a13d195080d073819280553d5eef57dfdb11d4674e3044fdad8e44c0e4657`。
- 结构性证明：`git diff -U0 f2a55c1a <rebase后> -- src/index.js` 的 hunk 起点集合为
  `243, 349, 2215, 6562, 6565, 6566, 6585, 6586, 6838, 6941, 6945, 6967, 7020, 7100, 7150, 7157,
  7254, 7375, 7379, 7436, 7487, 7747, 7923, 7925, 8017, 8019`，
  **6000–6400 区间零 hunk** → 值域未被任何 commit 触碰。

---

## G4 预测树 / 下一轮合并刀路径 / 回滚

- 因 `f2a55c1a` 是本分支的祖先，合入为**纯 FF**：预测树 = 分支 HEAD 的 tree。
- `git merge-tree --write-tree f2a55c1a <rebase tip>` → 返回树 sha
  `80a1ba57d3a65501ca06d363ab6c5232dfd21e2f`，与 `9005409^{tree}` **相等**，
  无冲突、无额外合并 commit（最终分支头 tree 见文末推送回执，因本报告 commit 会改变 HEAD 树的 docs 部分）。

### 下一轮合并刀（1877 已落地，本刀之后即可串行合入）

1. 新开独占 lane，`git ls-remote origin refs/heads/migration/colab-20261126` 先确认主头。
   **若仍为 `f2a55c1a`**：直接 FF 合入，无需再解冲突。
   **若已再次漂移**：以新主头重取 G3（重点复核 `package.json` 末段两条命令仍在、143 段口径随新链重算），
   不得凭本报告结论直接推。
2. FF 路径（二选一，均不产生合并 commit）：
   - 主头工作树内：`git checkout migration/colab-20261126 && git merge --ff-only migration/ssrf-residual-mergeprep-20261202`
   - 或直接引用推：`git push origin <本分支最终 sha>:refs/heads/migration/colab-20261126`
     （祖先关系保证服务端 FF，非 FF 会被拒）
3. 落地后回执：`ls-remote` 取主头 sha + 分支 sha，双方一致即视为 FF 成功；
   并复跑 `node tests/test_gap020_security.mjs` 与 `npm run test:ssrf-residual` 于主头树。

### 回滚命令

```bash
# 分支侧（未合入主头时）—— 删除本分支
git push origin --delete migration/ssrf-residual-mergeprep-20261202

# 主头侧（若已 FF 落地且需回退）—— 回到合入前主头
git push --force-with-lease origin f2a55c1a39b9fff2505aef1911ff02f8642c5e5b:refs/heads/migration/colab-20261126
# 本地同步回退
git reset --hard f2a55c1a39b9fff2505aef1911ff02f8642c5e5b
```

回滚副作用：`test:unit` 会退回 142 段（丢 `test:ssrf_residual_fix.mjs` leg），
`test:ssrf-residual` 脚本消失；`src/**` 回退到历史清理基线（无 SSRF 残留修复）。

---

## G5 残余登记（原样带入，本刀未修、未降级）

以下按 subject 的 P1 报告与 1872 复验报告原文口径带入，**不得宣称"与上游等价"**：

1. **DNS TOCTOU / rebinding 不可关（平台残余）**：校验建立在 DoH 应答上，`fetch()` 连接时运行时
   会再次解析；Workers 无 dialer 钉 IP 能力，本层无法消除，只能以短 TTL（仅缓存正结果）+ 逐跳复验
   + 解析失败 fail-closed 缩小窗口。**禁止**把它写成"已消除"或"等价于钉 IP"。
2. **DoH 成为可用性依赖（fail-closed 400）**：门开时 DoH 故障会 **阻断全部域名渠道出站并返回 400**
   —— 这是有意的安全姿态，不是退化。新增外部依赖 `SSRF_DOH_ENDPOINT`
   （默认 `https://cloudflare-dns.com/dns-query`）；自建无出网者须指向内网解析器。
3. **逃生门须留痕**：`SSRF_DNS_POST_RESOLVE=false` 关闭 DNS 半区（回到审计①暴露面）、
   `SSRF_ALLOW_PRIVATE_IP=1` 关闭 IP 半区。两者全局、运行时静默（无日志行）、任一即完整绕过。
   建议：boot 时置位则打一条结构化日志，并在部署模板中禁用。变更单必须留痕。
4. **302 依赖 `Location` 可读**：若运行时把 manual 3xx 变 opaque（无 `Location`），实现选择
   **不跟随**并让调用方看到非 2xx（fail-closed），不静默放行。
   1872 复验 V4 已在真实 workerd 实测 **`redirect:'manual'` 的 `Location` 可读**，
   该项 **CANNOT-TELL 已关闭**；本刀不重测，按 1872 结论引用。
5. **降级重定向被跟随**（`https → http`）属既有 fetch 语义，跨 origin 剥密钥；是否硬拒为产品策略，
   留给 1862 决策，不在本刀。
6. **R6（1872 新发现，本刀不修，登记为后续独立刀）**：`probeChannel`
   （`src/index.js:2402`，管理端"测试渠道"）与 `queryChannelBalance`（`src/index.js:2481`）
   仍以裸 `fetch(channel.base_url, {redirect:'manual'})` **携带渠道密钥**出站，
   只有静态 URL 校验 + 不跟随重定向，**缺 DoH 后解析门**：DNS-rebinding 型 `base_url` 可让
   管理员触发的探活/余额请求打到私网。属既有问题（本 diff 对这 2 个函数 0 hunk，已核），
   与残留修复同类，应开独立刀（建议口径：接入 `validateChannelBaseUrlResolved` + 走 `relayFetch`）。
7. **未覆盖面**：`relayFetch` 之外的出站（未来新增 `connect()`/第三方 SDK）不会自动继承门，
   新增出站点必须显式使用 `relayFetch`（文件头注释已标注）。
8. **workerd 跳链细节仍 CANNOT-TELL**（跳数上限、307 body 保持、跨域剥密钥在真边缘的表现），
   现由 in-process 真实模块 + 1872 workerd 桩覆盖。

---

## 纪律自查

- 独占克隆：`/work/newapi/lane-ssrfmergeprep-20261202T015700Z`（`tree:0` + sparse）；未复用他人目录。
- 每 git 命令 `timeout` 包裹；未做全盘扫/无界列举；脚手架先 push（`bee706f`）后才跑长门禁。
- 凭据：未 `cat .git/config`；本报告与全部 commit 不含任何凭据值（只报文件与行数/段数）。
- `src/index.js:6136`（现 6149）值域**未触碰**（G3-4 逐位证据）。
- **未 push 主头** `migration/colab-20261126`：本刀只 push 分支 `migration/ssrf-residual-mergeprep-20261202`。


---

## 推送回执（ls-remote 实测）

- 分支 push #1：`bee706f..28154be → migration/ssrf-residual-mergeprep-20261202`（报告 commit `28154be`）
- 收尾 `git ls-remote`：
  - `refs/heads/migration/colab-20261126` = `f2a55c1a39b9fff2505aef1911ff02f8642c5e5b`（开工同值，**本刀未触碰**）
  - `refs/heads/migration/ssrf-residual-mergeprep-20261202` = `28154be…`
- FF 可合入性实测：`git merge-base --is-ancestor f2a55c1a HEAD` → 真；
  `f2a55c1a..HEAD` 共 8 个 commit（6 rebase 重放 + 2 本刀）。
- 预测合并树复测：`git merge-tree --write-tree f2a55c1a 28154be`
  = `e0ff3cec67f3b15e8efd60b7f0384b127884afef`，与 `28154be^{tree}` 相同（FF，无合并 commit）。
  本回执 commit 只追加本段文档，故**合入刀的预测树 = 本回执 commit 的 tree**，
  落地时以 `git rev-parse <分支头>^{tree}` 复核即可，无冲突风险。

NEWAPI-SSRF-RESIDUAL-MERGEPREP-DONE
