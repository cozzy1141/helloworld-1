# 活体套件自门控 合入主头 — 1677 合并刀（1689 后串行）

- 仓库：`stickland1101/newapi`
- 目标分支：`migration/colab-20261126`
- 被合分支：`migration/live-suite-selfgate-20261201` @ `b405d8c9fab388fa66d1fe662817e7775a7aee4a`（1677，实施已完成并核验）
- 工作分支：`migration/live-suite-selfgate-merge-20261201`
- 取树：`git clone --depth 1 --filter=tree:0 --no-checkout --single-branch --branch migration/colab-20261126 … /work/newapi/selfgate-merge` + 最小 sparse（`tests src scripts reports public package.json`，`--skip-checks` 收 `package.json` 单文件）；基线对照树 `/work/newapi/selfgate-base`（同法同 sparse 口径）。**未用 `--filter=blob:none`，未落 local，全程 remote 执行**。收尾 `rm -rf` 两个克隆树。
- 独占合并：本轮 newapi 唯一合并刀；1689 E2b 已落地，本刀之前无其他合并在途（推前 `git ls-remote` 复核主头未变）。

## 0. 开工实测 + 90 秒检查点（硬纪律 1）

开工 `git ls-remote` 实测（预期与实际一致）：

```
d14b50a305100120263b952a973ecef9a7b7d640  refs/heads/migration/colab-20261126          ← 主头实测（= 1689 E2b 合入后的新主头）
b405d8c9fab388fa66d1fe662817e7775a7aee4a  refs/heads/migration/live-suite-selfgate-20261201 ← 被合分支实测
28207665bc8ff36143e2cfdbad9c44de1db237ff  refs/heads/migration/testchain-r4-ckpt-20261201   ← 1686 在跑分支实测
```

取树后第一件事即提交一行自证并 push：

```
UTC=2026-12-01T16:02:46Z  main_head=d14b50a3  merge_src=b405d8c9
commit 7c17ea8982c29756a73b81d7d837afdafa421c12  chore(selfgate): merge kickoff checkpoint
CKPT 7c17ea8982c29756a73b81d7d837afdafa421c12
```

`merge-base(d14b50a3, b405d8c9) = 1fd5fd3f4fe26ea3bc67529807b5320f84d71450`（= 1677 的开工基线，主干连续，无 unrelated-histories）。

## 1. 1686（测试入链）文件面先比对 — 零重叠

1686 在跑分支 = `migration/testchain-r4-ckpt-20261201 @ 2820766`（`test(chain-r4): wire NQ-02 ③④⑥ suites into scripts.test:unit (package.json:11)`），同族 `migration/testchain-nq02-square-20261201 @ 9094970`。对主头 `d14b50a3` 的非 `reports/` 差异面：

```
== migration/testchain-r4-ckpt-20261201 @ 2820766
   package.json            ← test:unit 链尾部追加 test_respdir_registry / test_responses_input_file / test_reasoning_effort
   src/protocol_convert.js
== migration/testchain-nq02-square-20261201 @ 9094970
   src/protocol_convert.js
   tests/test_parallel_tool_calls.mjs
```

本刀被合面（`tests/**` 7 文件）：`tests/live_gate.mjs`、`tests/test_gap013a_wiring.mjs`、`tests/test_gap023_pat_wiring.mjs`、`tests/test_gap032_route_matrix_e2e.mjs`、`tests/test_gap033_topup_matrix_e2e.mjs`、`tests/test_gap034_token.mjs`、`tests/test_gap038_option.mjs`。

**交集 = 空集**（脚本对全部 `migration/**` 远端分支的 `tests/**`+`package.json` 差异面做了 `comm -12` 交集）：1686 只动 `package.json` 链 + `src/protocol_convert.js` + `tests/test_parallel_tool_calls.mjs`，本刀**完全不碰 `package.json`**，故两者可无冲突并行落地。判定：**不重叠，继续**。

## 2. 合并（`--no-ff`，落在主头上的干净合并提交）

先在主头 `d14b50a3` 上做演练合并（保留检查点提交）得 `26af3bc`（parents `7c17ea8` + `b405d8c`），门禁全过；随后在 `d14b50a3` 之上重建**主头用合并提交**（首父即主头，检查点提交不入主头历史）：

```
commit de6b58ac730ebf76d07ac96f11c60afd4d5e2465
parents d14b50a (主头) + b405d8c9 (1677)
merge(selfgate): 活体套件自门控 6 套件 + test_gap038_option 端口默认 8787（1677 @ b405d8c9）
 9 files changed, 196 insertions(+), 2 deletions(-)
```

差异面（`git diff --name-only d14b50a3 de6b58a`）：

```
.selfgate-checkpoint                      ← 1677 自门控自证（元数据，非代码）
reports/live-suite-selfgate-20261201.md   ← 1677 实施报告（元数据）
tests/live_gate.mjs                       ← 新增门控 helper
tests/test_gap013a_wiring.mjs
tests/test_gap023_pat_wiring.mjs
tests/test_gap032_route_matrix_e2e.mjs
tests/test_gap033_topup_matrix_e2e.mjs
tests/test_gap034_token.mjs
tests/test_gap038_option.mjs              ← 默认端口 8795 → 8787
```

源码/配置面零改动自证：

```
$ git diff --name-only d14b50a3 de6b58a -- src package.json wrangler.toml package-lock.json
（空）
```

代码面 100% 落在 `tests/**`；非 `tests/**` 的 3 个路径全部是交付元数据（两条自证/报告 + 本报告），已在此列明。`tests/**` 内容与被验证过的演练树 `26af3bc` 逐字节相同（`git diff 26af3bc de6b58a -- tests/` 为空）。

门控合同（`tests/live_gate.mjs::gateOrExit`）：探针只打 `GET <base>/api/status`；**任何 HTTP 响应（含 4xx/5xx）= 可达** → 返回，套件跑全断言；仅 3 次重试（3s/次 + 250ms 退避）后仍抛网络错才打印**恰好一行** `SKIP: <suite> — BASE <url> unreachable (<code>); live assertions not run` 并 `process.exit(0)`。helper 不包裹任何断言。

## 3. 门禁 ① — 无活体环境：6/6 SKIP 且 `rc=0`

`BASE=BASE_URL=GAP_E2E_BASE=http://127.0.0.1:59999`（无监听端口），在**最终合并树**（`de6b58a`）上逐条执行：

| # | 套件 | rc | `SKIP:` 行数 |
|---|---|---|---|
| 1 | `test_gap013a_wiring` | **0** | 1 |
| 2 | `test_gap023_pat_wiring` | **0** | 1 |
| 3 | `test_gap034_token` | **0** | 1 |
| 4 | `test_gap038_option` | **0** | 1 |
| 5 | `test_gap032_route_matrix_e2e` | **0** | 1 |
| 6 | `test_gap033_topup_matrix_e2e` | **0** | 1 |

`OVERALL=0`，6/6 带 `SKIP:`

```
SKIP: test_gap013a_wiring — BASE http://127.0.0.1:59999 unreachable (ECONNREFUSED); live assertions not run
SKIP: test_gap023_pat_wiring — BASE http://127.0.0.1:59999 unreachable (ECONNREFUSED); live assertions not run
SKIP: test_gap032_route_matrix_e2e — BASE http://127.0.0.1:59999 unreachable (ECONNREFUSED); live assertions not run
SKIP: test_gap033_topup_matrix_e2e — BASE http://127.0.0.1:59999 unreachable (ECONNREFUSED); live assertions not run
SKIP: test_gap034_token — BASE http://127.0.0.1:59999 unreachable (ECONNREFUSED); live assertions not run
SKIP: test_gap038_option — BASE http://127.0.0.1:59999 unreachable (ECONNREFUSED); live assertions not run
```

## 4. 门禁 ② — BASE 可达时断言失败**绝不**转 SKIP（双向证据，复现 1677）

可达到达性用**自建确定性探针**：`127.0.0.1:18080` 的 HTTP 服务对任何路径返回 `401 {"success":false,…}`（HTTP 有响应 = 可达；`GET /api/status` 实测 `401`）。同一 6 套件在 `de6b58a` 树上跑：

| # | 套件 | rc | `SKIP:` 行数 | 首个失败断言 |
|---|---|---|---|---|
| 1 | `test_gap013a_wiring` | **1** | **0** | `AssertionError: login admin` |
| 2 | `test_gap023_pat_wiring` | **1** | **0** | `AssertionError: login admin` |
| 3 | `test_gap034_token` | **1** | **0** | `AssertionError: login admin` |
| 4 | `test_gap038_option` | **1** | **0** | `AssertionError: login admin: 501 Unsupported method ('POST')` |
| 5 | `test_gap032_route_matrix_e2e` | **1** | **0** | `AssertionError: login admin: 501 …` |
| 6 | `test_gap033_topup_matrix_e2e` | **1** | **0** | `AssertionError: login admin: 501 …` |

结论（双向闭环）：
- **不可达 → SKIP + `rc=0`**（门禁 ①，6/6）；
- **可达 → `SKIP=0` 且跑全断言；断言失败 → `rc=1`，未降级为 SKIP**（门禁 ②，6/6）。

补充：共享 Worker `127.0.0.1:8787` 此时在线（`GET /api/status` → `200 {"status":"ok","version":"1.41.0-cloudflare"}`），但**刻意不拿它做断言失败探针**——1686 lane 正在同一共享实例上跑入链实测，避免交叉污染；改用自建 401 探针，证据更确定（不依赖凭据巧合）。

## 5. 门禁 ③ — `test:unit` 全量 FAIL 名单 vs 新主头基线，增量 0

**同环境同口径**：`package.json:scripts.test:unit` 的 **140 步**逐条独立执行（避开 `&&` 首败截断），`BASE=BASE_URL=GAP_E2E_BASE=127.0.0.1:59999`，每步 240s 上限；基线树 `selfgate-base`（`d14b50a3`）与合并树 `selfgate-merge`（`de6b58a`）同 sparse 面、同 node（v22.23.4）。

| 指标 | 基线 `d14b50a3`（1689 后） | 合并 `de6b58a` | 增量 |
|---|---|---|---|
| 步数 | 140 | 140 | 0 |
| PASS 步 | **129** | **135** | +6 |
| FAIL 步 `FAILRC` | **11** | **5** | **−6** |
| `not ok / NOT OK / FAIL` 行 | **0** | **0** | **0 ✅** |
| `SKIP:` 行 | 0 | **6** | +6 |

基线 FAIL 名单（实测，与任务给定「1689 后 129 PASS / 11 FAIL」口径一致）：

```
step049 rc=1 test_gap023_pat_wiring.mjs
step051 rc=1 test_gap034_token.mjs
step077 rc=1 test_playground.mjs            （稀疏树缺 public/js → 见下 §5.1）
step081 rc=1 test_gap004_mj_admin.mjs       （同上）
step089 rc=1 test_gap055_followups.mjs      （同上）
step113 rc=1 test_gap013a_wiring.mjs
step115 rc=2 test_subscription_payment.mjs
step119 rc=1 test_gap032_route_matrix_e2e.mjs $GAP_E2E_BASE
step121 rc=1 test_gap033_topup_matrix_e2e.mjs $GAP_E2E_BASE
step130 rc=1 test_gap030_user_fields.mjs
step132 rc=1 test_gap038_option.mjs
```

合并后 FAIL 名单：

```
step077 rc=1 test_playground.mjs            （同上稀疏树缺 public）
step081 rc=1 test_gap004_mj_admin.mjs       （同上）
step089 rc=1 test_gap055_followups.mjs      （同上）
step115 rc=2 test_subscription_payment.mjs
step130 rc=1 test_gap030_user_fields.mjs
```

**新增失败 = 空集**（基线 11 ⊇ 合并 5，差集为 6 个被门控套件：049/051/113/119/121/132）。被移除的 6 项正是本刀门控对象，全部由 `rc!=0` 翻为 `rc=0` + `SKIP:`。剩余 5 项**两侧完全一致**：`test_subscription_payment`(rc=2，需 `wrangler dev` D1 落盘 + 支付 stub)、`test_gap030_user_fields`(需 `external/tools` 的 `sql.js`，本环境未装) 及 §5.1 的 3 项稀疏树限制——均非本刀引入（1677 报告 §3.3 亦记录 `test_subscription_payment`/`test_gap030_user_fields` 在基线即失败）。

### 5.1 口径保真复核（补 `public/` 后重跑 3 项）

为区分「门控改动」与「最小稀疏树缺失前端资源」，把两棵树的 sparse 补上 `public` 后**同环境重跑**这 3 步：

```
selfgate-base  (d14b50a3):  test_playground rc=0   test_gap004_mj_admin rc=0   test_gap055_followups rc=0
selfgate-merge (de6b58a):   test_playground rc=0   test_gap004_mj_admin rc=0   test_gap055_followups rc=0
```

即两项在真实树上均为 PASS，且**两侧一致**。保真口径对照：

| 口径 | 基线 FAIL | 合并 FAIL | 增量 |
|---|---|---|---|
| 最小 sparse（与任务给定 129/11 基线同口径） | 11 | 5 | **−6 / 新增 0** |
| 补 `public/` 保真口径（= 1677 §3.3 口径） | **8** | **2** | **−6 / 新增 0**（8→2，与 1677 实测一致） |

两种口径下 **FAIL 名单差异均为「仅减少 6 个门控套件」，新增失败 0、`not ok` 增量 0**，门禁通过。

## 6. 推前复核与推送自证

推前复核（硬纪律 6）——主头仍为开工实测值，未变：

```
$ git ls-remote origin refs/heads/migration/colab-20261126
d14b50a305100120263b952a973ecef9a7b7d640  refs/heads/migration/colab-20261126
PREPUSH_GUARD_OK main still d14b50a3
```

推送（快进，非强推）：

```
$ git push origin de6b58ac730ebf76d07ac96f11c60afd4d5e2465:refs/heads/migration/colab-20261126
   d14b50a..de6b58a  de6b58ac730ebf76d07ac96f11c60afd4d5e2465 -> migration/colab-20261126
push rc=0

$ git ls-remote origin refs/heads/migration/colab-20261126
de6b58ac730ebf76d07ac96f11c60afd4d5e2465  refs/heads/migration/colab-20261126
```

- 合并提交 sha：`de6b58ac730ebf76d07ac96f11c60afd4d5e2465`
- 推后主头实测：`de6b58ac730ebf76d07ac96f11c60afd4d5e2465`（本报告提交随后以 `reports/**` 元数据提交追加，追加后的最终主头 sha 见交付消息中 `git ls-remote` 实测输出；代码面不再变动）

## 7. 结论

- 1677 自门控 6 套件 + `test_gap038_option` 端口 8795→8787 已合入主头 `migration/colab-20261126`。
- 门禁 ①：无活体 6/6 `SKIP` + `rc=0`；
- 门禁 ②：BASE 可达 → `SKIP=0` 跑全断言，断言失败 `rc!=0`，**绝不转 SKIP**（双向证据齐备）；
- 门禁 ③：`test:unit` 140 步，`not ok` 增量 **0**，FAIL 名单仅净减 6（两种口径均新增失败 0）；
- 差异面仅 `tests/**` 7 文件 + 3 个元数据路径（`.selfgate-checkpoint`、1677 报告、本报告），`src/**`、`package.json` 零改动；
- 与 1686（`testchain-r4-ckpt @ 2820766`）文件面**零重叠**，无硬合风险。

NEWAPI-LIVE-SUITE-SELFGATE-MERGE-DONE
