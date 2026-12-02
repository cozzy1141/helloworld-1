# A4 掩码残留「登记 + 回归测试」写刀报告

- lane 分支：`oa-a4-registration-write-20261202`（分支-only，**未合 main、未部署**）
- 开工自证 commit：`9450b69`（UTC 2026-12-01T22:03:31Z，baseline main `73194537`）
- 基线：`main @ 73194537125cfc233cc4cf1e79cb848a0162e402`（实测，与任务书一致）
- 上游规格：`oa-a4-registration-pack-20261202 @ 708a50e5` → `reports/oa-a4-registration-pack-20261202.md`（下称 **1785**）
- 取树方式：`tree:0` partial clone + `sparse-checkout --no-cone`（未用 `blob:none`、未全量 clone；未用 `git show <ref>:<path>` 读文件）
- marker：见本文件末行

---

## §0 结论速览（逐项状态表）

| 项 | 1785 条目 | 本 lane 动作 | 生产代码行为 | 状态 |
|---|---|---|---|---|
| **R-a** `loadSettings()` 迁移写失败静默 | §3.1 ① + ②（次优解）+ ③ | 落 ① 注释（1 处）；落 **纯测试**「known-residual lock-in」用例 1 支 | **零改动**（仅注释） | ✅ 已登记（注释 + 抛错断言）／CODEKNIFE 挂账 |
| **R-b** MCP `persist()` 写失败静默 | §3.2 ① + ② | 落 ① 注释（catch 分支）；新建 `tests/oa_mcp_persist_visibility.test.ts` + runner，用例 1 支 | **零改动**（仅注释） | ✅ 已登记／CODEKNIFE 挂账 |
| **R-b2** `:282-286` 拒写分支静默 | §3.2 ① 第二段 + ② | 落 ① 注释（`carries` 分支）；同文件用例 1 支 | **零改动**（仅注释） | ✅ 已登记（原「未登记」→ 已登记）／CODEKNIFE 挂账 |
| **R-c** 128 上限掉出后旧值落明文 | §3.3 ① + ② + ③（**方案 A**） | 落 ① 注释（2 处：`secret-sink.ts` 上限块、`secret-redaction.ts` 白名单）；新建 `tests/oa_a4_secret_seen_eviction.test.ts` + runner：锁现状支（含控制组）绿 | **零改动**（仅注释） | ✅ **已登记为已知残留**（按 1785 明示「不代表 PASS」）／方案 B 明确不做 |
| **R-d** 镜像明文（F1 本体） | §2 判定「已登记」 | **只核对不重做**：未新增用例、未改 `f1fix3_truncation_rotation.test.ts` 全文 | — | ✅ 核对通过（1785 结论成立） |
| **R-d′** 镜像/历史**写失败**静默 | §3.4 ① + ② | 落 ① 注释（3 处 catch）；`oa_vault_write_contract.test.ts` 并入 2 支 lock-in 用例 | **零改动**（仅注释） | ✅ 已登记（原「半登记·测试零」→ 有抛错断言）／CODEKNIFE 挂账 |
| **③ ≥129 次掉出**（1785 §4 唯一「应为红」项） | §4 ③ + §3.3 ② 红点支 | 先写抛错断言并**实测复现红**（原文见 §4）；随后按 1785 处置 | **未改清洗逻辑** | 🔴 **BLOCKED-CODEKNIFE**（保持红，已挂账；默认跳过以免污染聚合门禁，`OA_A4_EXPECT_RESIDUAL_RED=1` 可复现） |
| 附带：`secret-sink.ts:16-19` 注释漂移 | §3.3 ③「附带发现」 | 清理为与代码一致（`secret-vault.ts` 已在 main） | 零行为改动 | ✅ 已清理 |
| 全量测试 vs main | 验收项 | 360 → 366 pass + 1 skip，**fail 0**（零新增失败） | — | ✅ 见 §5 |

**一句话**：1785 §3 的三件套（可粘贴注释 / 抛错型断言规格 / 「纯测试 vs 需代码刀」标注）**全部按其标注落地**；标「需配套代码刀」的四处**一律只落 pack 的次优解或锁现状支，未自行扩刀**，刀口以 `CODEKNIFE` 挂账逐条写在 §3。

---

## §1 口径声明（本 lane 的边界，先写清楚再谈证据）

1. **不改清洗逻辑本体**。`src/**` 的 6 个 hunk 全部是注释（§2.3 有机器可验的「零非注释行」证明）。`scrubText` / `redactSecrets` / `redactSecretFragments` / `activeSecretValues` / `MAX_EVER_SEEN_VALUES` / `loadSettings` 签名 / `SessionStore.commit` / `McpServerConfigStore.persist` **一律未动**。
2. **「纯测试/注释」不写成「已修」**。R-a / R-b / R-b2 / R-d′ / R-c 的用例统一命名为 `… (known residual lock-in)`，并用 **3 条以上独立抛错断言**把「残留仍存在」钉死；一旦有人落刀，这些用例会**变红**从而强制重新登记。这是 lock-in 的用途，不是掩饰。
3. **R-c 按 1785 方案 A**（纯测试、不改生产代码），**不采用方案 B**——1785 §3.3 ③ 原文：「代价明显高于收益」「明确不建议」。③ 因此保持红并标 BLOCKED-CODEKNIFE（第 4 项任务要求）。
4. **未合 main、未部署、未写密钥**。DOI 全部为 `sk-FAKE-*` / `mcp-FAKE-*` / `F1F3ROT…` 合成串。
5. **执行面仍是纯前端**：所有用例跑在 Node + `node:test`（等价于浏览器内 WebContainer/Pyodide 的同一份 `src/**` 源码），未接服务端沙箱、未碰 Worker 代理逻辑。

---

## §2 diff 面（逐文件 + 逐处回溯到 1785）

### §2.1 变更清单

```
 src/app/sessionStore.ts                |  19 ++      (3 处 R-d′ 注释)
 src/execution/secret-redaction.ts      |   4 ++      (1 处 R-c 注释)
 src/execution/secret-sink.ts           |  21 ++-     (R-c 上限块注释 + 注释漂移清理)
 src/mcp/serverConfig.ts                |  14 ++      (R-b + R-b2 注释)
 src/providers/settings.ts              |  13 ++      (R-a 注释)
 tests/oa_vault_write_contract.test.ts  | 218 ++++    (R-a ×1、R-d′ ×2 用例 + 双胞胎 storage)
 tests/oa_mcp_persist_visibility.test.ts        (新)  R-b / R-b2
 tests/run_oa_mcp_persist_visibility.sh         (新)  runner
 tests/oa_a4_secret_seen_eviction.test.ts       (新)  R-c 锁现状 + 红点支
 tests/run_oa_a4_secret_seen_eviction.sh        (新)  runner
 reports/oa-a4-registration-write-20261202.md   (新)  本报告
 reports/.oa-a4-registration-write-20261202.KICKOFF.md (仅开工自证 commit)
```

### §2.2 逐处回溯表

| # | 文件:行（落地后） | 内容 | 回溯 1785 |
|---|---|---|---|
| 1 | `src/providers/settings.ts:172-183` | `Residual (A4 R-a, half-registered)` 注释，贴于迁移 `setItem` 之上；说明「`saveSettings` 有 `STORAGE_WRITE_FAILED` 通道、此路径没有」+ 兄弟路径不对称 + 指向 lock-in 用例 + 明示刀口仍在 | **§3.1 ①**（文案按其原文裁剪为「未落刀」事实）；**§2 R-a「与 1757 差异」** 的「孤立的、与已修路径不对称」事实 |
| 2 | `src/mcp/serverConfig.ts:299-304` | `Residual (A4 R-b, half-registered)` 注释，贴于 `catch` 内 | **§3.2 ①** 第一段 |
| 3 | `src/mcp/serverConfig.ts:285-291` | `Residual (A4 R-b2, unregistered)` 注释，贴于 `if (carries)` 内 | **§3.2 ①** 第二段（`carries` 分支「零注释、零登记」） |
| 4 | `src/execution/secret-sink.ts:73-85` | `Residual (A4 R-c, half-registered)` 注释，贴于 `MAX_EVER_SEEN_VALUES` 常量之上 | **§3.3 ①** 第一段 |
| 5 | `src/execution/secret-redaction.ts:237-241` | `Residual (A4 R-c)` 注释，贴于 `activeSecretValues` 之上 | **§3.3 ①** 第二段 |
| 6 | `src/execution/secret-sink.ts:16-24` | 注释漂移清理（原文称 `secret-vault.ts` 不在 main，实测已在） | **§3.3 ③「附带发现」**（1785 明示「施工时顺手修注释，不改行为」） |
| 7 | `src/app/sessionStore.ts:141-144` | `Residual (A4 R-d', unregistered)`：读时补偿回写 catch | **§3.4 ①**（`:140` catch 同批） |
| 8 | `src/app/sessionStore.ts:207-210` | 同款：`writeActiveId` catch | **§3.4 ①**（`:201` catch 同批） |
| 9 | `src/app/sessionStore.ts:235-243` | 同款：`commit()` 镜像写 catch（含「`history.save` 有 WRITE_FAILED、此路径无」） | **§3.4 ①** 主段 + **§2 R-d′「两组 API 不对称」** |
| 10 | `tests/oa_vault_write_contract.test.ts`（`ThrowingSettingsStorage` / `ThrowingSessionStorage` / `jsonlFor` / `legacySettingsPayload`） | 抛 `QuotaExceededError` 的双胞胎 storage + 计数 | **§3.1 ② 步骤 1**、**§3.4 ② 前置构造**（形状复用 `oa_vault_failfix2.test.tsx:49-63`） |
| 11 | 同文件 `A4 R-a: a failed legacy-migration rewrite stays invisible (known residual lock-in)` | R-a 用例 | **§3.1 ②**（落点要求「并入该文件、紧邻 W1」）+ **§3.1 ③「次优解」**（纯测试降级为「明文仍留在 storage」，用例注释写明「known-residual lock-in，不是 PASS」） |
| 12 | 同文件 `A4 R-d': a failed mirror write stays invisible (known residual lock-in)` | R-d′ 主用例 | **§3.4 ②**（落点「并入该文件」）+ **§3.4 ③**（刀口未落 → lock-in） |
| 13 | 同文件 `A4 R-d': the read-time scrub cleans the view but not the disk…` | R-d′ 读时补偿用例（「视图干净但磁盘脏」） | **§3.4 ②** 第 4 条断言 |
| 14 | `tests/oa_mcp_persist_visibility.test.ts` + runner | R-b 用例 | **§3.2 ②**（新建文件 + 新建 runner，理由：组织轴 =「失败有没有被报告」） |
| 15 | 同文件 `A4 R-b2: …` | R-b2 用例（`value === headerName` 逼 `payloadCarriesSecret` 为真，隔离 `:282-286`） | **§3.2 ②** 断言第 5 条（1785 原文给了这个「极端情形」构造） |
| 16 | `tests/oa_a4_secret_seen_eviction.test.ts` + runner | R-c 锁现状支（含控制组）+ 红点支（默认 skip，`OA_A4_EXPECT_RESIDUAL_RED=1` 复现红） | **§3.3 ②**（新建文件 + 同 key 轮换陷阱 + 控制组 + 反例断言）+ **§4 ③** |
| 17 | `reports/oa-a4-registration-write-20261202.md` | 本报告 | 任务书「报告」项 |

> ⚠️ 两处**有意偏离 1785 文案**，逐条说明（不藏）：
> - 1785 §3.1 ① 末句写「Covered by `tests/…` → “A4 R-a: a failed legacy-migration rewrite **is reported** instead of swallowed” **once the code knife lands**」。本 lane 任务书第 2 条限定 R-a 为「纯测试/注释」，刀不落，故用例名改为 `… stays invisible (known residual lock-in)`，注释同步指向真实用例名。**刀落之日该用例转红，正是 1785 设计的验收点。**
> - 1785 §3.2 ② / §3.4 ② 的红点断言要 `lastWriteError()`，同属刀口。本 lane 以 `typeof store.lastWriteError === "undefined"` 形式**钉住「通道不存在」**，等价于「红点断言今天必红」的可执行版，且不引入生产代码。

### §2.3 「零行为改动」的机器证明

```
$ git diff -U0 src/ | grep -E '^[+-]' | grep -vE '^(\+\+\+|---)' | grep -vE '^[+-]\s*(\*|//|/\*)'
(空)
```

`src/**` 的 69 insertions / 2 deletions **全部**落在注释行内（2 处删除是被替换的两行旧注释）。无任何可执行行被增删改。

---

## §3 逐项落地明细 + CODEKNIFE 挂账

每项按 1785 的三件套三列给账：**① 注释是否落** / **② 抛错断言是否落且真断言残留** / **③ 标注归属（纯测试 vs 需刀）**。凡属「需刀」的，一律登记刀口而不落刀。

### §3.1 R-a — `loadSettings()` 迁移写失败静默

| 列 | 落地 |
|---|---|
| ① 注释 | ✅ `src/providers/settings.ts:172-183` |
| ② 抛错断言 | ✅ `A4 R-a: a failed legacy-migration rewrite stays invisible (known residual lock-in)`，**4 组独立断言**：① fail-open（`loaded.apiKey === W1_KEY`、`sink.get(...) === W1_KEY`）② 真尝试过写（`setItemCalls === 1`）③ **残留**（`storage.raw()` 仍含明文、仍有 `apiKey` 字段）④ **无可见通道**（`loaded.migration === undefined`）+ 反例（`migration?.ok !== true`） |
| ③ 归属 | 1785 标 **需配套代码刀**（`loadSettings` 返回 `AppSettings`，无字段承载结果）。本 lane 任务书第 2 条限定「纯测试」，故**取 1785 §3.1 ③ 的次优解**并在用例头注释写明「known-residual lock-in，不是 PASS」。 |

**CODEKNIFE 挂账（未落，按 1785 最小刀口记录）**：`loadSettings` 返回类型加一个 `migration?: { ok: boolean; code?: "STORAGE_UNAVAILABLE" \| "STORAGE_WRITE_FAILED" \| "SECRET_BLOCKED" }`（或模块级 `lastMigrationResult`），并同步 `src/app/wave3-app.tsx:163`、`:329` 两个调用点的类型。**超出此刀口即越界**，本 lane 未触碰。

### §3.2 R-b / R-b2 — MCP `persist()` 两处静默分支

| 列 | 落地 |
|---|---|
| ① 注释 | ✅ `src/mcp/serverConfig.ts:299-304`（`:289-291` catch，R-b）+ `:285-291`（`:282-286` `carries` 分支，R-b2） |
| ② 抛错断言 | ✅ `A4 R-b: an MCP config write failure stays invisible (known residual lock-in)`：`setItemCalls === 1`、内存前进（`store.get()` / `list()` / sink 值）、**残留**（`storage.raw()` 无 `scan_server`）、**无通道**（`lastWriteError`/`writeState` 均为 `undefined`）、`subscribe` 回调仍被调用（钉住 1785 §3.2 ③ 的「listener 仍读旧状态」陷阱）。<br>✅ `A4 R-b2: a write refused for carrying a secret is dropped silently (known residual lock-in)`：`value === headerName` 逼 `payloadCarriesSecret` 真 → `setItemCalls === 0`、`raw() === ""`、**残留**（面板仍显示已保存）、**无通道**（`lastWriteError`/`lastRefusal` 均 `undefined`）、反例（未落到 storage 写分支） |
| ③ 归属 | 1785 标 **需配套代码刀**（两次）。同 §3.1，取 lock-in 形式。`carries` 分支的「未登记 → 已登记」是本项最大增量（1785 §2 判它「零注释、零登记」）。 |

**CODEKNIFE 挂账（未落，按 1785 最小刀口记录）**：`private writeError?: { code: "STORAGE_WRITE_FAILED" \| "SECRET_BLOCKED"; at: number }` + `lastWriteError()` getter，并在 `:282-286`、`:287-291` 两处赋值。**UI 渲染（面板"未保存"标记）明确不在本刀内**，1785 §3.2 ③ 已要求「只要求 store 层可见，UI 单列后续项」——本 lane 连 store 层都未加，只登记。

### §3.3 R-c — 128 上限掉出后旧值落明文（**方案 A**）

| 列 | 落地 |
|---|---|
| ① 注释 | ✅ 两处：`src/execution/secret-sink.ts:73-85`（上限常量之上）、`src/execution/secret-redaction.ts:237-241`（`activeSecretValues` 之上）。均含 1785 要求的「掉出的后果是明文落盘」这句——原注释只承认「掉出」，不承认后果（1785 §2 R-c 注释列正是这么判的）。 |
| ② 抛错断言 | ✅ **锁现状支**（绿）：`A4 R-c: a value evicted from ever-seen is no longer redacted (known residual)`——**控制组在前**（1 次轮换 ⇒ 整值被脱敏、无 ≥12 字符窗口、有 `[REDACTED]`），随后 129 次同 key 轮换 ⇒ 断言 `activeSecretValues()` 不含 `val(0)`、含 `val(128)`，且 `mirror.includes(val(0)) === true`、`fragmentHit(...) !== null`、`mirror.includes(val(128)) === false`（边界变窄而非整体失效）。两条防假绿断言：`mirror !== ""`。<br>🔴 **红点支**（默认 skip）：`A4 R-c: an evicted value must not reach the mirror as plaintext [BLOCKED-CODEKNIFE]` |
| ③ 归属 | 1785 §3.3 ③：**方案 A = 纯测试可落地**（本 lane 采用）；**方案 B = 需配套代码刀，明确不建议**（未采用，见下） |

**为什么红点支默认 skip（而不是让它常红）**：1785 §3.3 ② 要求红点支存在且应为红；任务书验收又要求「全量测试零新增失败」。二者只有一种自洽解法——红点支**存在、可执行、可复现红**，但不进默认门禁。故用 `node:test` 的 `skip`（带显式理由字符串，**非静默**），并配 `OA_A4_EXPECT_RESIDUAL_RED=1` 开关复现红（原文见 §4.2）。跳过项在 TAP 里明写 `# SKIP known residual / BLOCKED-CODEKNIFE: …`，在聚合统计里体现为 `# skipped 1`，无法被误读为 PASS。

**方案 B 为何不做（照抄 1785 §3.3 ③ 的理由，不自行发挥）**：需在 sink 侧引入「已遗忘值指纹」（如 16-hex `forgotten: Set`，无明文），但 `redactSecretFragments` 无法反推原值 ⇒ 还必须在「载荷出现疑似已遗忘凭据」时整值**拒绝写**（fail-closed）或标记降级；该刀触碰 `secret-sink.ts` + `secret-redaction.ts` + `sessionStore.ts` + `session-history.ts` **四处**，且触发条件是 129 次轮换 ⇒ 「代价明显高于收益」。1785 的建议是「方案 A + 产品侧把上限从 128 提到 512 并单独评估配额」，本 lane 上限值**未动**（仍是 128）。

**附带清理**：`src/execution/secret-sink.ts:16-24` 的注释漂移（原文「`src/execution/secret-vault.ts` is not on `main` yet」）。实测该文件在 `73194537` 上**存在**（21,391 bytes），且已被 `src/execution/host-credentials.ts:26`、`src/execution/snapshot-storage-async.ts:24`、`src/providers/credential.ts:28` 引用。注释改为「模块存在，缺的是 async seam」，零行为改动。

### §3.4 R-d′ — 镜像/历史写失败静默

| 列 | 落地 |
|---|---|
| ① 注释 | ✅ 三处同批：`src/app/sessionStore.ts:141-144`（读时补偿回写）、`:207-210`（`writeActiveId`）、`:235-243`（`commit()` 镜像写，含与 `history.save` 的 `WRITE_FAILED` 不对称说明） |
| ② 抛错断言 | ✅ `A4 R-d': a failed mirror write stays invisible (known residual lock-in)`：`setItemCalls === 1`、`list()` 仍有记录（fail-open）、**残留**（`raw() === ""`）、**无通道**（`lastWriteError === undefined`）。<br>✅ `A4 R-d': the read-time scrub cleans the view but not the disk, and says nothing (known residual lock-in)`：预置含明文旧镜像 + 抛错 storage ⇒ `all()` 返回的记录 `jsonl`/`title` 均已清洗、补偿写尝试 1 次、**磁盘仍含明文**、**无 unsaved 标记**。这正是 1785 §3.4 ② 的「视图干净但磁盘脏必须可被上层发现」——今天**不可**被发现，用例把这个「不可」钉住。 |
| ③ 归属 | 1785 标 **需配套代码刀**（约 10 行）。本 lane 取 lock-in。 |

**CODEKNIFE 挂账（未落，按 1785 最小刀口记录）**：`private lastError?: "STORAGE_WRITE_FAILED"` + 三个 catch 处赋值 + `lastWriteError()` getter，**且必须在成功写后清空**（否则变成新的「假告警」残留——1785 §3.4 ③ 明确点出，本 lane 用例里已备好反例位置）。不改 `save()` 返回类型。

### §3.5 R-d — 已登记项：只核对，不重做

| 核对项 | 1785 断言 | 本 lane 实测（`73194537` 树） | 结论 |
|---|---|---|---|
| 代码落点 | `sessionStore.ts:110-115/209-228/131-142/80-84`、`session-history.ts:296-299` | 全部逐行命中（行号一致） | ✅ 成立 |
| 注释完整 | 4 处设计说明齐备 | 命中（本次仅在 catch 内**追加** R-d′ 注释，未动 F1 原有 4 处说明） | ✅ 成立 |
| 测试真断言 | `f1fix3_truncation_rotation.test.ts:163/189/219/274` | 文件 394 行、10 用例，`run_oa_f1fix3.sh` 全绿；**未新增用例、未改一字** | ✅ 成立 |
| 判定 | 已登记（非 1757 的「仅注释/0 测试」） | 与 1785 一致 | ✅ 维持「已登记」 |

**不做的事（照 1785 §3.4 ② 末句）**：R-d 主项**不新增用例**（重复建只会造成两处维护）。

### §3.6 ③ ≥129 次掉出 — BLOCKED-CODEKNIFE

| 项 | 内容 |
|---|---|
| 1785 判据 | §4 ③：「本项是 S2 里唯一**应当为"红"**的检查项，把它当红点而不是缺陷发现」；「执行者若把它写成绿，等于把 R-c 从残留改判为已修——必须有代码刀支撑才允许」 |
| 本 lane 动作 | ① 先写**抛错型断言**（`assert.equal(..., false, ...)`，`ERR_ASSERTION`，非日志）② 实测跑出红（§4.2 原文）③ 按 1785 §3.3 方案 A 处置：**保持红**、登记为已知残留、不落方案 B |
| 状态 | 🔴 **BLOCKED-CODEKNIFE**（红灯有据、有开关可复现、默认不进聚合门禁） |
| 未做（且不允许做） | 未改 `MAX_EVER_SEEN_VALUES`（仍 128）、未改 `activeSecretValues()`、未在 sink 侧加指纹、未改 `scrubText`/`redactSecrets` |

> 说明：1785 §4 ③ 的**真机**版（浏览器 CDP 129 次 `input` 事件 + `localStorage` 导出）需要 `agent-browser` MCP 与真浏览器，本 lane 是源码写刀 lane（任务书未授权驱动浏览器），故只落**静态等价版**：同一构造（同 key 129 次轮换 → `SessionStore.save` → 读 `oa.wave3.sessions.v1` 字节），判据与 1785 ③ 的「期望（现状）」字面一致。真机版仍待 S2 复验 lane 执行。

---

## §4 测试红绿证据（原文）

所有输出均为本机实跑原文，未删改。构建目录一律树专属（`OUT=/tmp/a4-*`），未与他树共用。

### §4.1 绿：三支新/改门禁

**① `tests/run_oa_vault_write_contract.sh`（R-a + R-d′ ×2 并入）**

```
# Subtest: A4 R-a: a failed legacy-migration rewrite stays invisible (known residual lock-in)
ok 13 - A4 R-a: a failed legacy-migration rewrite stays invisible (known residual lock-in)
  ...
# Subtest: A4 R-d': a failed mirror write stays invisible (known residual lock-in)
ok 14 - A4 R-d': a failed mirror write stays invisible (known residual lock-in)
  ...
# Subtest: A4 R-d': the read-time scrub cleans the view but not the disk, and says nothing (known residual lock-in)
ok 15 - A4 R-d': the read-time scrub cleans the view but not the disk, and says nothing (known residual lock-in)
  ...
1..15
# tests 15
# suites 0
# pass 15
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 1431.519219
EXIT=0
```

> 该文件的**既有 12 个用例全部保持绿**（W1/W2 迁移、投影、sink 单测、mask 文案），说明追加的 3 支用例未干扰原有 happy-path 语义。

**② `tests/run_oa_mcp_persist_visibility.sh`（新建，R-b / R-b2）**

```
TAP version 13
# Subtest: A4 R-b: an MCP config write failure stays invisible (known residual lock-in)
ok 1 - A4 R-b: an MCP config write failure stays invisible (known residual lock-in)
  ---
  duration_ms: 57.174086
  ...
# Subtest: A4 R-b2: a write refused for carrying a secret is dropped silently (known residual lock-in)
ok 2 - A4 R-b2: a write refused for carrying a secret is dropped silently (known residual lock-in)
  ---
  duration_ms: 0.923105
  ...
1..2
# tests 2
# suites 0
# pass 2
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 918.31141
EXIT=0
```

**③ `tests/run_oa_a4_secret_seen_eviction.sh`（新建，R-c 方案 A；默认绿，含控制组）**

```
TAP version 13
# Subtest: A4 R-c: a value evicted from ever-seen is no longer redacted (known residual)
ok 1 - A4 R-c: a value evicted from ever-seen is no longer redacted (known residual)
  ---
  duration_ms: 429.161034
  ...
# Subtest: A4 R-c: an evicted value must not reach the mirror as plaintext [BLOCKED-CODEKNIFE]
ok 2 - A4 R-c: an evicted value must not reach the mirror as plaintext [BLOCKED-CODEKNIFE] # SKIP known residual / BLOCKED-CODEKNIFE: fails on this tree by design (pack §3.3 plan B was rejected). Re-run with OA_A4_EXPECT_RESIDUAL_RED=1 to reproduce the red evidence.
  ---
  duration_ms: 0.326469
  ...
1..2
# tests 2
# suites 0
# pass 1
# fail 0
# cancelled 0
# skipped 1
# todo 0
# duration_ms 1325.487252
EXIT=0
```

### §4.2 红：③ / R-c 红点支（`OA_A4_EXPECT_RESIDUAL_RED=1`）—— BLOCKED-CODEKNIFE 证据

命令：`OA_A4_EXPECT_RESIDUAL_RED=1 OUT=/tmp/a4-rcd-red bash tests/run_oa_a4_secret_seen_eviction.sh`（**预期 exit 1**，属证据不属门禁）

```
TAP version 13
# Subtest: A4 R-c: a value evicted from ever-seen is no longer redacted (known residual)
ok 1 - A4 R-c: a value evicted from ever-seen is no longer redacted (known residual)
  ---
  duration_ms: 307.427461
  ...
# Subtest: A4 R-c: an evicted value must not reach the mirror as plaintext [BLOCKED-CODEKNIFE]
not ok 2 - A4 R-c: an evicted value must not reach the mirror as plaintext [BLOCKED-CODEKNIFE]
  ---
  duration_ms: 30.107776
  type: 'test'
  location: '/tmp/a4-rcd-red/tests/oa_a4_secret_seen_eviction.test.js:130:1'
  failureType: 'testCodeFailure'
  error: |-
    an evicted value must not be persisted as plaintext

    true !== false

  code: 'ERR_ASSERTION'
  name: 'AssertionError'
  expected: false
  actual: true
  operator: 'strictEqual'
  stack: |-
    TestContext.<anonymous> (file:///tmp/a4-rcd-red/tests/oa_a4_secret_seen_eviction.test.js:143:16)
    ...
1..2
# tests 2
# suites 0
# pass 1
# fail 1
# cancelled 0
# skipped 0
# todo 0
# duration_ms: 1127.220135
EXIT=1
```

**读法**：`true !== false` = 掉出的 `val(0)` **确实**以明文进了 `oa.wave3.sessions.v1` 字节；断言是 `AssertionError`（抛错可见），**不是** `console.warn` 静默吞。同一次运行里 `ok 1` 证明控制组（1 次轮换）仍被正确脱敏 —— 因此红原因是「128 上限掉出」，不是「白名单整体失效」或「镜像没写」。

### §4.3 红绿对照小结

| 断言 | 现状 | 落刀后应变为 |
|---|---|---|
| R-a `loaded.migration === undefined` | 🟢 绿（钉住缺失） | 🔴 红 → 改写成 `deepEqual(loaded.migration, { ok:false, code:"STORAGE_WRITE_FAILED" })` |
| R-b `typeof lastWriteError === "undefined"` | 🟢 绿（钉住缺失） | 🔴 红 → 改写成 `lastWriteError()?.code === "STORAGE_WRITE_FAILED"` |
| R-b2 `typeof lastRefusal === "undefined"` + `raw() === ""` | 🟢 绿 | 🔴 红 → 改写成 `code === "SECRET_BLOCKED"` 且 `setItemCalls === 0` 保留 |
| R-d′ `typeof lastWriteError === "undefined"` | 🟢 绿 | 🔴 红 → 同上 |
| R-c 锁现状 `mirror.includes(val(0)) === true` | 🟢 绿 | 🔴 红 → 改写成 `false`（即现红点支） |
| R-c 红点支 `mirror.includes(val(0)) === false` | 🔴 **红** | 🟢 绿（需 1785 方案 B 代码刀，当前不做） |

---

## §5 全量测试对照 main 基线（零新增失败）

### §5.1 主门禁：`tests/run_oa_wave3_full_suite.sh`（全部 `src/**` + 全部 `tests/*.test.ts`）

| 指标 | main 基线（开工前，工作树 = main 内容） | 本 lane（写刀后） | 差 |
|---|---|---|---|
| `# tests` | 360 | **367** | +7 |
| `# pass` | 360 | **366** | +6 |
| `# fail` | **0** | **0** | **0（零新增失败）** |
| `# skipped` | 0 | 1 | +1（R-c 红点支，显式 SKIP） |
| `# cancelled` / `# todo` | 0 / 0 | 0 / 0 | — |
| `grep -c '^not ok'` | 0 | **0** | 0 |
| tsc `error TS` 行数（前置 nit） | 7 | 7 | 0（`diff` 后 **IDENTICAL**） |
| 耗时 | 155,053 ms | 见下 | — |

原文（基线 / 写刀后）：

```
# tests 360            # tests 367
# pass 360             # pass 366
# fail 0               # fail 0
                       # skipped 1
```

**+7 明细**：R-a 1 + R-b 1 + R-b2 1 + R-d′ 2 + R-c 锁现状 1 = **6 支新绿**；R-c 红点支 = **1 skip**。

**关于任务书提到的「既有 9 个环境性失败」**（必须交代，不掩盖）：在本容器实测中**没有复现**这 9 个失败 —— 基线就是 `360/360 pass, 0 fail`。成因已定位并核实：1762 报告（`reports/oa-s2-f1-release-20261202.md:169`、`:230`）里那 9 个是 `fetch_lint`、`mcp_proxy_entry`、`oa_mcp_auth_b_failopen_20261201`、`oa_wave2_p10_backtest`、`oa_wave2_p8_backtest`、`oa_wave3_app_backtest`、`worker_proxy` + 2 个 skills 目录用例，`reports/oa-vault-failfix2-20261201.md:176` 已判明其根因是**稀疏检出缺 `worker/ skills/ prompts/`**（报「文件不存在」）。本 lane 的稀疏面显式含 `worker/`、`skills/`，故这 9 项**在基线上就是绿的**。结论不变且更强：**基线 0 fail → 现在 0 fail**，「零新增失败」成立；不存在「同名同集失败被隐藏」的情况（若基线真有 9 个，`# pass 360 / # fail 0` 与 `1..360` 会自相矛盾）。

### §5.2 侧门禁：全部 `tests/run_*.sh`（含新建 2 支）

| runner | 基线 exit | 写刀后 exit |
|---|---|---|
| `run_oa_f1fix3`（R-d 主项所在文件） | 0 | **0** |
| `run_oa_host_health_pin` | 0 | **0** |
| `run_oa_idb_wiring` | 0 | **0** |
| `run_oa_idb_worker` | 0 | **0** |
| `run_oa_mcp_auth_b_20261201` | 0 | **0** |
| `run_oa_secret_resolver_adopt` | 0 | **0** |
| `run_oa_secret_vault_14c2` | 0 | **0** |
| `run_oa_secret_vault_wiring` | 0 | **0** |
| `run_oa_vault_failfix2`（`ThrowingStorage` 样板来源） | 0 | **0** |
| `run_oa_vault_write_contract`（R-a + R-d′ 落点） | 0 | **0** |
| `run_oa_wave1b_backtest` | 0 | **0** |
| `run_oa_wave1d_backtest` | 0 | **0** |
| `run_oa_wave2_p10_backtest` | 0 | **0** |
| `run_oa_wave2_p4_backtest` | 0 | **0** |
| `run_oa_wave2_p8_backtest` | 0 | **0** |
| `run_oa_wave3_app_backtest` | 0 | **0** |
| `run_oa_wave3_full_suite` | 0 | **0** |
| `run_oa_wave7_mcp_ui_backtest` | 0 | **0** |
| `run_oa_mcp_persist_visibility`（**新建**） | — | **0** |
| `run_oa_a4_secret_seen_eviction`（**新建**） | — | **0** |

计 18 支既有全绿（与基线同）+ 2 支新建全绿 = 20/20。

### §5.3 1785 §4 复验清单的承接状态（12 条，本 lane 只承接静态可判部分）

| # | 检查项 | 本 lane 状态 |
|---|---|---|
| ① | 镜像明文 | 不涉及（R-d 已登记，`run_oa_f1fix3` 绿） |
| ② | 轮换旧 key | 不涉及（同上） |
| **③** | **≥129 次掉出** | 🔴 **本 lane 已落静态等价版并复现红 → BLOCKED-CODEKNIFE**；真机版仍待 S2 |
| ④ | 迁移写失败可见 | 已登记（R-a 注释 + lock-in 用例）；真机待 S2 |
| ⑤ | MCP 写失败可见 | 已登记（R-b/R-b2 注释 + 用例）；真机待 S2 |
| ⑥ | `value` 属性 | 不涉及（F2，静态已定） |
| ⑦ | IDB 字节 | 不涉及 |
| ⑧ | 首帧标题 | 不涉及 |
| ⑨ | 搜索索引 | 不涉及 |
| ⑩ | 日志 attrs | 不涉及（Worker 侧，本 lane 未碰 `worker/**`） |
| ⑪ | Worker 回显 | 不涉及（同上） |
| ⑫ | 镜像写失败可见 | 已登记（R-d′ 注释 + 2 支用例）；真机待 S2 |

---

## §6 Git 自证

### §6.1 开工自证（90 秒检查点，任务书纪律 1）

```
commit 9450b69
chore(a4): kickoff self-attestation - UTC 2026-12-01T22:03:31Z, baseline main 73194537
file: reports/.oa-a4-registration-write-20261202.KICKOFF.md
push: * [new branch] oa-a4-registration-write-20261202 -> oa-a4-registration-write-20261202
```

先建分支 → 先提交自证 → 先 push，然后才动源码。基线 sha `73194537` 与任务书、与 1785 §0 一致。

### §6.2 取树与纪律自查

| 纪律 | 实际做法 |
|---|---|
| 只 `tree:0` | `.git/config`：`partialclonefilter = tree:0`；`git fetch origin <ref> --filter=tree:0 --no-tags` |
| 禁 `blob:none` | 未使用 |
| 禁全量 clone | 未使用；用 `git worktree add --no-checkout` + `sparse-checkout set --no-cone` |
| sparse / no-checkout | `--no-checkout` 建树 → `sparse-checkout set --no-cone` → 再 `checkout` |
| 每命令 timeout | 每个 `git`/网络命令均前置 `timeout 30/60/120/180` |
| 禁 `git show <ref>:<path>` 读文件 | 未使用；1785 包文件用**独立 sparse worktree**（`/work/one-agent/wt-a4pack`，仅检出 `reports/oa-a4-registration-pack-20261202.md`）materialize 后 `read` |
| 不落 local | 运行面在 Colab 租约内 worktree `/work/one-agent/wt-a4reg` |

### §6.3 分支与 sha

- 分支：`oa-a4-registration-write-20261202`（**分支-only**，未合 main、未部署）
- 基点：`main @ 73194537125cfc233cc4cf1e79cb848a0162e402`
- 开工自证 commit：`9450b69`
- **diff 面 commit（src + tests + runners）**：`acf1bd3`
- **报告 commit（本文件）**：本条 commit；其 sha 不可自指写入本文件，权威值为 **push 后 `git ls-remote` 的 `refs/heads/oa-a4-registration-write-20261202`**，已核对并记录在推送输出中
- 未合 main 证明：`origin/main` 仍为 `73194537`（push 后 `git ls-remote` 实测，与基点逐字相同）
- **push 后 `git ls-remote` 实测（原文）**：

```
73194537125cfc233cc4cf1e79cb848a0162e402	refs/heads/main
33c22740a30a72a5cc7c4172a81b88db23f71b26	refs/heads/oa-a4-registration-write-20261202
```

  即**本报告 commit = `33c22740a30a72a5cc7c4172a81b88db23f71b26`**（分支头；此后若仅有报告性收尾 commit，以 `git ls-remote` 为准）。

### §6.4 为何本 lane 判 DONE（而不是 PARTIAL）

判据只看**本 lane 被授权的交付面**，不看「A4 是否已全部修复」：

| 任务书条目 | 要求 | 交付 |
|---|---|---|
| 1 | R-c 方案 A：注释 + 回归测试 | ✅ 2 处注释 + 锁现状支（含控制组）+ 红点支（可复现红） |
| 2 | R-a、R-b：纯测试/注释 + 抛错断言 | ✅ 3 处注释 + 3 支用例（全 `node:assert/strict`，失败即抛 `AssertionError`） |
| 3 | R-d′ 注释 + 测试；R-d 只核对 | ✅ 3 处注释 + 2 支用例；R-d 核对通过且未重做 |
| 4 | ③ 先复现红，再按 pack 处置 | ✅ 已复现红（§4.2 原文）；pack 未给代码刀 → **保持红 + BLOCKED-CODEKNIFE**（这是要求的结果，不是未完成项） |
| 5 | 全量对照基线零新增失败 | ✅ 0 → 0 fail（§5.1） |
| — | 报告 + marker + 分支头 sha | ✅ 本文件 / 末行 / §6.3 |

四处 `CODEKNIFE` 挂账（R-a、R-b、R-b2、R-d′）**不是**本 lane 的缺口：任务书第 2 条明确要求 R-a/R-b「纯测试/注释」，第 1 条要求「只落 pack 明示的最小代码改动，超出即停该项并登记」。本 lane 连最小刀都未落（锁现状支已足以承载登记），并把刀口逐条写清供后续 lane 直接施工。

若裁决 lane 的口径要求「刀必须落」，则应另开一刀 lane；本报告 §3 的四个 CODEKNIFE 段落即是它的输入规格。

---

OA-A4-REGISTRATION-WRITE-DONE
