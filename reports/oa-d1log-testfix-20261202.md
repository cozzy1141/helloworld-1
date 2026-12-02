# oa-d1log-testfix-20261202 — 1870 V5(a) 测试强度补强（分支-only，禁合 main）

- 开工自证 UTC **2026-12-02T01:52:36Z**；基线 **`oa-d1-log-fix-20261202 @ d9255bb`**，对照 **`main @ 197f7f90`**
- **谱系声明（二选一已选「同分支」）**：本刀在 **`oa-d1-log-fix-20261202` 上续做**，未另起分支。
  `d9255bb`（1856 交付）→ `4468e61`（开工自证）→ `b088cb1`（本刀测试/harness/文档）→ 本报告提交。
- 工作树：`/work/one-agent/lane-d1testfix-20261202-014933`（独占 clone，`--filter=tree:0 --sparse`）
- 范围：**只补测试强度与 harness 卫生**；`worker/`、`src/` 修复逻辑与 128 上限（A4 ③）**零改动**；不合 main、不部署。
- 前提：1856 修复本体已由 1870 独立复现（红 0 行 → 绿 63 行、414/414、merge-tree 零冲突）；1870 唯一 FAIL 即 V5(a) settle 无语义守护。

## 1. 逐项落地（T1–T5）

| # | 要求 | 落地 | 证据 |
|---|---|---|---|
| **T1** | settle 注入式用例 + 消融红/绿 | `tests/oa_d1_log_fix_20261202.test.ts` 新增 2 条 `F4 settle:` 用例，使用「D1 `run()` 由测试手动 settle」的 `deferredD1()`：① 无 `waitUntil` 槽时响应必须 **await** 写任务；② 有 `waitUntil` 槽时响应必须 **不等** 写、任务必须真的进槽、**槽未 settle 前不得宣称已告警**（`warn=0 && d1LogFailureCount()=0`），槽 drain 后才 1 次告警 | 见 §2 消融矩阵；绿侧 18/18 |
| **T2** | harness 默认能复现 429 | 默认 `BURST=45 → 60`（桶容量 40 + 10/s 回填）；并在输出后加断言 **`throttled_429 >= 1` 否则 exit 5** | 默认跑：`burst:60, throttled_429:10, rows_429:10, rows_total:63`，rc=0；`--burst 5` 反证 rc=5 |
| **T3** | heredoc 卫生 | `entry.ts` 的 heredoc 改 **`<<'EOF'`**（注释里的 `` `ctx.waitUntil` `` 不再被命令替换），`__SRC__` 占位符用 `sed` 显式注入，并断言注入未残留占位符 | 新脚本实测 `command not found` 计数 **0**；旧写法微复现：`bash: line 1: ctx.waitUntil: command not found` |
| **T4** | 1856 报告 F4 口径 | 仅改文字：F4 可见性改为**「任一 settle 槽即可」**（`writeD1Log` 的 `hooks.waitUntil` 或 `settleLog` 的 `waitUntil`/`await` 任一生效），并注明当前对同一 task **重复登记、可择一简化**、行为不变（1870 §6.4） | `reports/oa-d1-log-fix-20261202.md` 两处措辞 |
| **T5** | 回归 + 类型门 + 非测试面零改动 | 全量套件、双 tsc、diff 面清单 | 见 §3 |

## 2. T1 消融红/绿（先红后绿留痕）

基线（未消融）：`bash tests/run_oa_d1_log_fix.sh` → **18/18 PASS, rc=0**。

| 消融（临时改 `worker/src/proxy.ts` 的 `settleLog`，跑完即 `git checkout` 还原） | 结果 | 变红的用例 |
|---|---|---|
| **A. 删 `waitUntil` 分支**，只保留 `await task` | **17/18, 1 FAIL, rc=1** | `not ok 11 F4 settle: a waitUntil slot takes the task off the response path…` — `error: 'with a waitUntil slot the response must not wait for the write'` |
| **B. 删整个 `settleLog` 语义**（1870 原消融：`waitUntil`+`await` 全部去掉） | **17/18, 1 FAIL, rc=1** | `not ok 10 F4 settle: with no waitUntil slot the response awaits the D1 task…` — `no settle slot ⇒ the handler must not resolve before the write settles` / `true !== false` |
| 还原后 | **18/18 PASS, rc=0** | — |

即：删 `waitUntil` 半个 → A 红；删 `await`（或整体删）→ B 红；两半任一缺失都无法全绿，1870 的 A2 消融已固化为回归断言。
（消融仅用于取证，最终 `git diff d9255bb..HEAD -- worker/ src/` = **0 行**。）

## 3. 回归与机器证明（T5）

| 面 | 命令 | 结果 |
|---|---|---|
| 目标用例 | `bash tests/run_oa_d1_log_fix.sh` | **18/18 PASS**，rc=0 |
| 全量逐用例对照 | `bash tests/run_oa_wave3_full_suite.sh` | 基线 **414/414 rc=0** → 本刀 **416/416 rc=0**；逐名对比：基线 414 个用例**全部仍在且 PASS**（baseline-only = 0），新增 **2**，`not ok` = **0 / 0** |
| 类型门 1 | `tsc -p tsconfig.json` | **rc=0** |
| 类型门 2 | `tsc -p tsconfig.app.json` | **rc=0** |
| 非测试面零改动 | `git diff --stat d9255bb..HEAD -- src/ worker/` | **空（0 行）**；本刀 changed files 仅 3 个：2 个 tests + 1 个 reports |
| 对照 main 的 src 漂移非本刀引入 | `git diff origin/main d9255bb -- src/` 与 `git diff origin/main HEAD -- src/` | 两份 diff **sha256 同为 `f0144b1b…092a22`**，同一 5 文件（sessionStore/secret-redaction/secret-sink/serverConfig/settings）→ 差异全部来自 main 前进，本刀未加一行 src |
| A4 ③ 清洗逻辑 / 128 上限 | — | 未触碰（`src/` 零改动） |

## 4. T2/T3 实测摘录

```json
// 默认参数（BURST=60）
{"burst":60,
 "responses":{"ok":50,"throttled_429":10,"bad_target_400":"400","other":0},
 "d1":{"rows_total":"63","rows_429":"10","rows_400":"1",
       "rows_with_client_hash":"63","rows_with_null_client_hash":"0",
       "rows_containing_plaintext_ip":"0","distinct_client_hash":"3"}}
// rc=0
```

```text
# T2 断言反证（--burst 5，桶未榨干）
"throttled_429": 0
FAIL: default burst produced no 429 (burst=5, throttled_429=0) — 429 branch not exercised
# rc=5
```

```text
# T3 旧写法微复现（未引号 heredoc + 注释反引号）
bash: line 1: ctx.waitUntil: command not found
# 新脚本实跑：command not found 计数 = 0
```

## 5. 边界与 CANNOT-TELL

- **生产 D1 / 边缘归因一律 CANNOT-TELL**：无 Cloudflare 凭证、未触碰生产；§4 的 63 行/哈希/429 均为 **wrangler dev --local（miniflare/workerd + 本地 D1）** 事实，不得外推生产。
- dev 侧 `cf-connecting-ip` 由脚本/测试设置，可伪造（F5/F6 口径不变）。
- 本刀不改限流键、不改清洗逻辑、不改 128 上限；429 触发条件与响应语义零回退。

## 6. 合入前置（必须遵守）

1. 本刀只解除 1870 V5(a) 的**测试守护缺口**，不改变 1856 修复本体。
2. **1856 + 本刀合入前，必须在 `main @ 197f7f90` 上 rebase/重跑门禁**（全量套件、双 tsc、目标 18 条、miniflare 双侧证据），因 main 已前进、`src/` 有 5 文件漂移（非本刀引入）。
3. 本分支**未合 main、未部署**；生产事实仍为 CANNOT-TELL。

OA-D1LOG-TESTFIX-DONE
