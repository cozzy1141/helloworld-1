# E2b 流式截断修复 · 合入主头（合并 lane，独占合并刀）

- lane 分支：`migration/e2b-fix-merge-20261201`（自**实测**主头切出）
- 被合分支：`migration/fix-e2b-stream-pump-20261201 @ b73eabf8e8b3ff127b1e25cb6026309a17516ebb`
- 独立复验依据：`migration/e2b-verify-20261201 @ 3b97766bfd31c487025f35f57428dd8622b65e2b`（`NEWAPI-E2B-VERIFY-DONE`）
- 目标主头：`migration/colab-20261126 @ 1fd5fd3f4fe26ea3bc67529807b5320f84d71450`（开工时 `git ls-remote` 实测值 = 预期值）
- 执行端：remote（pi-remote / Colab 执行端），工作树 `/work/newapi/e2b-merge`
- 门禁结果：**①②③ 全过 → 已推主头**

---

## §0 开工自证（90 秒检查点）

| 项 | 实测 |
|---|---|
| UTC | `2026-12-01T15:33:55Z` |
| 主头 sha（`git rev-parse HEAD`，来自 `ls-remote` 实测 `1fd5fd3f`） | `1fd5fd3f4fe26ea3bc67529807b5320f84d71450` |
| 被合分支 sha（`git rev-parse` 复核） | `b73eabf8e8b3ff127b1e25cb6026309a17516ebb` |
| 检查点提交 | `7a78c50ceb32ca5e5d4e28ba938248d5ea8cb1c7` — `CKPT 7a78c50`（已 push，分支远端可见） |
| 取树方式 | `git clone --depth 1 --filter=tree:0 --no-checkout --single-branch --branch migration/colab-20261126` + `sparse-checkout`（cone：`src scripts tests reports public` + 根文件），**未用** `--filter=blob:none` |

检查点文件 `.pi-e2b-merge-ckpt.txt` 一度以仓根文件形式落盘（门禁 ③ 白名单外），**已在合入前删除**（`git rm`），
本轮末态树内**不含**该文件；内容留档即本节。

---

## §1 合并与差异面裁决

### 1.1 合并命令

```bash
git fetch origin refs/heads/migration/fix-e2b-stream-pump-20261201:refs/heads/tmp/fix-e2b
git merge --no-ff --no-commit tmp/fix-e2b      # -> Automatic merge went well
```

合并提交：**`b1fe719f060c791dcaf15fea594b98256d3626d2`**
（parents = `7a78c50` 检查点 + `b73eabf8` 被合头；`--no-ff` 保留合并点）

### 1.2 合并树差异面（`git diff --name-status 主头 HEAD`，剔除脚本后）

```
A  reports/e2b-repro-20261201/**            (11 个原始证据)
A  reports/fix-e2b-stream-pump-20261201.md
M  src/protocol_convert.js
A  reports/e2b-fix-merge-20261201.md        (本报告)
A  reports/e2b-fix-merge-20261201/raw/**    (本次复跑原始证据)
```

| 类别 | 实测 | 判定 |
|---|---|---|
| `src/**` | **只有** `src/protocol_convert.js`（M） | **PASS** |
| `reports/**` | 上述 4 类 | **PASS** |
| `scripts/**` | **无**新增（见 1.3） | **PASS** |

### 1.3 2 个 dev 探针脚本：**不入主头**（裁决 + 理由）

被合分支另含 `scripts/e2b-stream-pump-probe.mjs`（91 行）、`scripts/e2b-fragmented-upstream.mjs`（68 行）。
本 lane 按裁决**恢复为主头状态（即删除新增）**，命令：

```bash
git rm --cached scripts/e2b-fragmented-upstream.mjs scripts/e2b-stream-pump-probe.mjs
rm -f scripts/e2b-fragmented-upstream.mjs scripts/e2b-stream-pump-probe.mjs
```

理由（三条，均实测）：

1. **dev 探针不入主头** — 二者是修复 lane 的临时复现执行器（起 mock 上游 / 抓 pump 探针），不是产品代码，也不在 `package.json` 任何 script 中；
2. **零运行时面** — `grep -rn -E 'e2b-stream-pump-probe|e2b-fragmented-upstream' src/ package.json wrangler.toml` = **无命中**（同 1682 §4 结论），不进打包产物；
3. **1682 已核无引用** — 复验 lane 已明确登记为「白名单外 WARN、零运行时面」，并建议合入时剔除；本 lane 执行该建议，使末态差异面收敛为严格白名单。

结论：删除这 2 个文件**不改变任何运行时行为**；其功能等价物（分帧上游 mock）由 1671 入仓资产
`tests/api-collection/harness/upstream-mock.mjs` 提供（本次复跑即用该资产，见 §2）。

### 1.4 被测文件指纹（修复面逐字节对上）

```
主头   1fd5fd3f src/protocol_convert.js  sha256 6964b3d2f6da0c0397f1deb1e9b33ab835709598e395cdcbce23f3c6d672d947
合入后 HEAD      src/protocol_convert.js  sha256 5ac8575c4cf5bdbe2e8df3483c9b6a09d3c338461d0ee2a14b930355bed16618
被合   b73eabf8 src/protocol_convert.js  sha256 5ac8575c4cf5bdbe2e8df3483c9b6a09d3c338461d0ee2a14b930355bed16618  ← 与合入后逐字节相同
```

`git diff -w --stat 1fd5fd3f HEAD -- src/` = **1 file / +15 / -2**（与 1682 §5.1 记录一致：唯一 hunk
`@@ -1425,52 +1425,65 @@`，位于 `pumpConvertedSse()` 的 `async pull()`，其余为 `while` 包裹引起的缩进位移）。

---

## §2 门禁 ①：E2b 用例复跑（合入树，真 workerd）

### 2.1 环境（与 1682 同条件复刻）

| 项 | 实测 |
|---|---|
| 被测树 | `/work/newapi/e2b-merge` = 本 lane HEAD（`b1fe719` 合并树） |
| 网关 | `wrangler dev --local`（workerd 真运行时）`127.0.0.1:8897`；`8787` 属其他 lane，**未占用** |
| 上游 mock | 1671 入仓资产 `tests/api-collection/harness/upstream-mock.mjs` @ `127.0.0.1:8822`（`/up` 前缀）；`8811` 属其他 lane，**未占用** |
| D1 | `wrangler d1 execute newapi-db --local --file=./schema.sql` + `harness/seed.mjs` 生成的本地假数据 |
| collection | `tests/api-collection/d1-verify-20261201.json`（8 条），来源 `migration/api-verify-d1-respdir-20261201 @ 26963842a6d12f5d4bf57ff8479815d283df0e3e`，`git archive` 导出到 `/work/e2b-assets/`（**只读引用，未改其分支，未把这些文件写进本分支**） |
| 执行器 | 1682 的 `reports/e2b-verify-20261201/verify-run.mjs`（仅 `git show` 取到 `/tmp` 执行，**未**入本分支） |
| 凭据 | 全程本地假 key `sk-d1verify-r3-dummy-…`；cookie 由本地占位 `JWT_SECRET` 现场签发；输出脱敏，仓内无真实凭据 |
| 资产指纹（sha256 前 8） | collection `5ce171c8`、`gateway.mjs 46a550dd`、`seed.mjs a344bbc1`、`session.mjs b4133573`、`upstream-mock.mjs e2c22786` — **与 1682 §0.3 记录逐项相同** |

### 2.2 E2b 断言逐条（合入树）

| # | 断言 | 实测 | 判定 |
|---|---|---|---|
| 1 | HTTP 200 | `200` | PASS |
| 2 | `content-type: text/event-stream` | `text/event-stream; charset=utf-8` | PASS |
| 3-8 | 6 个 anthropic 帧齐全（`message_start` / `content_block_start` / `content_block_delta` / `content_block_stop` / `message_delta` / `message_stop`） | 6/6 齐全，`missing []` | PASS |
| 9 | 字节数 > 700 | **775** | PASS |
| 10 | `curl` 退出码 0 | **0**（非基线 18） | PASS |
| 11 | workerd `code had hung` = 0 | **0**（`grep -c 'code had hung'`=0，`Uncaught Error`=0，本实例共 7 次 `POST /v1/messages`） | PASS |

文本增量 `OAI_STREAM_OK` 完整；`stop_reason: end_turn`。

### 2.3 稳定性 6/6（同一实例：1 轮全 8 用例 + 5 轮 E2b 单跑）

| 轮 | 目录 | 字节 | curl | HTTP | 帧数 | 归一化 sha256_16 | 判定 |
|---|---|---|---|---|---|---|---|
| 1 | `raw/all8` | 775 | 0 | 200 | 6 | `48efe727a056acf6` | PASS |
| 2 | `raw/e2b-stab2` | 775 | 0 | 200 | 6 | `48efe727a056acf6` | PASS |
| 3 | `raw/e2b-stab3` | 775 | 0 | 200 | 6 | `48efe727a056acf6` | PASS |
| 4 | `raw/e2b-stab4` | 775 | 0 | 200 | 6 | `48efe727a056acf6` | PASS |
| 5 | `raw/e2b-stab5` | 775 | 0 | 200 | 6 | `48efe727a056acf6` | PASS |
| 6 | `raw/e2b-stab6` | 775 | 0 | 200 | 6 | `48efe727a056acf6` | PASS |

（归一化 = `msg_<uuid>`→`msg_ID`、`input/output_tokens` 数值→`N` 后 sha256；6 轮 **逐字节相同**，
且与 1682 修复侧记录 `775B / 6 帧 / 48efe727a056acf6` **完全一致**。）

### 2.4 附：回归 8 条（同 collection，合入树）

| # | 用例 | 实测 | 与 1682 修复侧字节 | 判定 |
|---|---|---|---|---|
| 1 | E1a `/v1/chat/completions` 非流 | 200 / 381B / curl 0 | 381 ✅ | PASS |
| 2 | E1b `/v1/chat/completions` 流 | 200 / 694B / curl 0 | 694 ✅ | PASS |
| 3 | E2a `/v1/messages` 非流 | 200 / 317B / curl 0 | 317 ✅ | PASS |
| 4 | **E2b** `/v1/messages` 流 | 200 / **775B** / curl 0 / 6 帧 | 775 ✅ | **PASS（修复目标）** |
| 5 | E3a `/v1/responses` 直通 | 200 / 451B / curl 0 | 451 ✅ | PASS |
| 6 | E3b `/v1/responses` 转换 | 200 / 606B / curl 0 | 606 ✅ | PASS |
| 7 | E4 `/api/models/square_usage?days=7` | 200 / 2361B / curl 0 | 2361 ✅ | PASS |
| 8 | E5 `/api/status` | 200 / 190B / curl 0 | 190 ✅ | PASS |

→ **8/8 PASS，且 8 条字节数与 1682 修复侧逐项相同**（合入无漂移）。

---

## §3 门禁 ②：全量回测 FAIL 名单 vs 主头基线 diff = 0

- 口径：`package.json` 的 `test:unit` 链式脚本**逐条拆开单跑**（140 条命令，避免 `&&` 在首个失败处截断），
  两树**同命令、同 `node_modules`（symlink 到执行端既有安装）、同 node v22.23.4** 各跑一遍，比对「FAIL 名单 + 退出码」。
- 基线树：`/work/newapi/e2b-base @ 1fd5fd3f4fe26ea3bc67529807b5320f84d71450`（同方式 `--depth 1 --filter=tree:0` 取树）
- 合入树：`/work/newapi/e2b-merge @ b1fe719`（本 lane HEAD）

| 项 | 基线 `1fd5fd3f` | 合入树 `b1fe719` |
|---|---|---|
| 命令总数 | 140 | 140 |
| PASS（rc=0） | **129** | **129** |
| FAIL | 11 | 11 |
| FAIL 名单逐行 `diff` | — | **完全相同（diff 空，退出码 0）** |

FAIL 名单（两侧一字不差，均为**基线既有失败**，与本次补丁无关）：

```
rc=1  tests/test_gap023_pat_wiring.mjs      rc=1  tests/test_gap032_route_matrix_e2e.mjs
rc=1  tests/test_gap034_token.mjs           rc=1  tests/test_gap033_topup_matrix_e2e.mjs
rc=1  tests/test_playground.mjs             rc=1  tests/test_gap030_user_fields.mjs
rc=1  tests/test_gap004_mj_admin.mjs        rc=1  tests/test_gap038_option.mjs
rc=1  tests/test_gap055_followups.mjs       rc=2  tests/test_subscription_payment.mjs
rc=1  tests/test_gap013a_wiring.mjs
```

→ **门禁 ② PASS：FAIL 名单 diff = 0**（无新增 FAIL，无既有 FAIL 转绿/转红）。

---

## §4 门禁 ③：差异面白名单（`git diff --name-only <主头> HEAD`）

实测输出（末态，提交本报告后最终复核见 §6）：

```
src/protocol_convert.js
reports/fix-e2b-stream-pump-20261201.md
reports/e2b-repro-20261201/**（11 个）
reports/e2b-fix-merge-20261201.md
reports/e2b-fix-merge-20261201/raw/**（30 个）
```

```bash
$ git diff --name-only 1fd5fd3f HEAD | grep -vE '^(src/|reports/)'
(无输出)
$ git diff --name-only 1fd5fd3f HEAD | grep '^src/'
src/protocol_convert.js
```

→ **门禁 ③ PASS**：只出现 `src/protocol_convert.js` 与 `reports/**`，无 `scripts/**`、无 `package.json`、
无 `wrangler.toml`、无 `tests/**`。

---

## §5 合并独占：推前复核 + 推后自证

| 时点 | 命令 | 实测 |
|---|---|---|
| 开工 | `git ls-remote origin refs/heads/migration/colab-20261126` | `1fd5fd3f4fe26ea3bc67529807b5320f84d71450` |
| 推送合并提交前（门禁 ①②③ 全过后立即复核） | 同上 | `1fd5fd3f4fe26ea3bc67529807b5320f84d71450`（**未变**，故放行） |
| 推送合并提交后 | 同上 | `b1fe719f060c791dcaf15fea594b98256d3626d2`（= 合并提交 sha，快进：`1fd5fd3f → b1fe719`） |
| 推送本报告（docs-only，不改代码树）后 | 同上 | 主头前移 1 个 docs-only 提交；**终局主头 sha 由交付末尾 `git ls-remote` 自证行给出**（见 §7） |

- 推送方式：`git push origin HEAD:migration/colab-20261126`（**快进，未强推**；无 `--force`、无 `+refspec`）。
- 若推前复核发现主头 ≠ `1fd5fd3f`，本 lane 按纪律**停在工作分支并报 PARTIAL**，不强推、不以相同树为由另起 merge。本次复核为 `1fd5fd3f`，未触发该分支。
- 合并提交 sha：**`b1fe719f060c791dcaf15fea594b98256d3626d2`**（parents `7a78c50` + `b73eabf8`）。

---

## §7 交付自证

| 项 | 实测 |
|---|---|
| 工作分支 | `migration/e2b-fix-merge-20261201`（开工自证 `7a78c50` 已 push；`git ls-remote` 可见） |
| 分支提交链 | `1fd5fd3f` → `7a78c50`(CKPT) → `b1fe719`(merge --no-ff) → `R`(本报告, docs-only) |
| 主头合并提交 | `b1fe719f060c791dcaf15fea594b98256d3626d2` |
| 主头终值 | 由交付末尾 `git ls-remote refs/heads/migration/colab-20261126` 自证（= 本报告提交 sha） |
| 克隆目录清理 | `/work/newapi/e2b-merge`、`/work/newapi/e2b-base`、`/work/newapi/e2b-ref` 在本 lane 结束后 `rm -rf` 删除 |
| 端口清理 | 8897（本 lane 网关）、8822（本 lane mock）已释放；8787/8811（其他 lane）**未动** |

---

## §6 限制 / 未验项（与 1682 一致，不扩大结论）

1. 数据库层未验证：本地 D1 为 miniflare SQLite 夹具，仅使 `/v1/*`、`/api/models/square_usage` 可跑；未验证表结构语义、计费/结算、生产 D1 健康度。
2. 未在真 Cloudflare 生产 workerd/生产 D1 上验证；证据来自 `wrangler dev --local` 真 workerd。
3. 未做长静默/并发/客户端中途 `cancel` 竞态压测。
4. 上游为固定脚本 mock，未覆盖真实上游延迟抖动、超长流、中途 5xx。
5. 「全量回测」= `test:unit` 140 条链式脚本逐条单跑；`tests/backtest.py`（需外部在线 base 的在线回测）**未纳入**本轮门禁口径（其基线名单本 lane 未建立，故不做未经对照的断言）。
6. `scripts/e2b-*.mjs` 已按裁决剔除，主头不保留这两个 dev 探针。

---

NEWAPI-E2BFIX-MERGE-DONE
