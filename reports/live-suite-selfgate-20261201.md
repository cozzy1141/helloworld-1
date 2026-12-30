# 活体套件自门控 + 端口默认修正 — Q2

- 仓库：`stickland1101/newapi`
- 取树：`git clone --depth 1 --single-branch --branch migration/colab-20261126 … selfgate-r3`（专用干净树，未用旧脏树 `/work/newapi`，未碰并发 lane 1675 的 `e2bfix-r3`）
- 基线主头：`migration/colab-20261126` @ `1fd5fd3f4fe26ea3bc67529807b5320f84d71450`（开工 `git ls-remote` 复核一致）
- 产出分支：`migration/live-suite-selfgate-20261201`（自 `1fd5fd3f` 切，**只推分支，未合主头**）
- 改动面：**仅 `tests/**`**（6 个套件 + 1 个 helper）；`src/**`、`package.json`、`wrangler.toml`、`package-lock.json` 零改动（见 §3.4）

## 0. 90 秒检查点先行（硬纪律 1）

取树后第一件事：建分支 → 提交一行自证 → push → 打印 `CKPT-PUSHED`。

```
UTC=2026-12-01T14:54:17Z  baseline=1fd5fd3f
commit 0961801  checkpoint: 自门控自证 2026-12-01T14:54:17Z baseline 1fd5fd3f
CKPT-PUSHED
```

## 1. `test_gap038_option` 默认端口 8795 → 8787

`tests/test_gap038_option.mjs`：

```
- const BASE = (process.env.BASE || 'http://127.0.0.1:8795')…
+ const BASE = (process.env.BASE || 'http://127.0.0.1:8787')…
- //   BASE=http://127.0.0.1:8795 node tests/test_gap038_option.mjs
+ //   BASE=http://127.0.0.1:8787 node tests/test_gap038_option.mjs
```

（8795 是历史迭代的临时端口；共享 Worker 的标准端口是 8787，`package.json:test` 也默认 8787。）

## 2. 6 个活体套件加自门控

新增 `tests/live_gate.mjs`，导出 `gateOrExit(base, suite)`。**硬合同**：

- 探针只打 `GET <base>/api/status`；任何 HTTP 响应（含 4xx/5xx）即判定 **BASE 可达** → 返回，套件照常跑**全断言**。
- 仅当探针在 3 次重试（3s 超时/次）后仍抛网络错（`ECONNREFUSED`/`ENOTFOUND`/超时…）才判定 **不可达** → 打印**恰好一行** `SKIP: <suite> — BASE <url> unreachable (<code>); live assertions not run` 并 `process.exit(0)`。
- 重试用于吸收瞬时连接抖动，避免"可达却误判 SKIP"；探针**不包裹**任何断言，断言失败照常 `rc!=0`，**绝不转 SKIP**。

| # | 套件 | 门控点（插入位置） | BASE 来源 |
|---|---|---|---|
| 1 | `tests/test_gap013a_wiring.mjs` | `:19` import，`:25` `await gateOrExit(BASE,…)`（`DEMO` 定义后、首个 `login()` 前） | `process.env.BASE`，默认 `127.0.0.1:8787` |
| 2 | `tests/test_gap023_pat_wiring.mjs` | `:14` import，`:20` 同上 | `process.env.BASE`，默认 `127.0.0.1:8787` |
| 3 | `tests/test_gap034_token.mjs` | `:11` import，`:17` 同上 | `process.env.BASE`，默认 `127.0.0.1:8787` |
| 4 | `tests/test_gap038_option.mjs` | `:10` import，`:16` 同上 | `process.env.BASE`，默认 `127.0.0.1:8787`（§1 修正后） |
| 5 | `tests/test_gap032_route_matrix_e2e.mjs` | `:5` import，`:9` `await gateOrExit(base,…)`（`base` 解析后、首个 `login()` 前） | `argv[2]`，默认 `127.0.0.1:8971`（链上 `$GAP_E2E_BASE`） |
| 6 | `tests/test_gap033_topup_matrix_e2e.mjs` | `:5` import，`:9` 同上 | `argv[2]`，默认 `127.0.0.1:8971`（链上 `$GAP_E2E_BASE`） |

**入选口径**：这 6 个是 `test:unit` 链内、共享同一 `BASE/login/jar` 黑盒 HTTP 模式、无服务时**硬失败**的活体套件。链内另有两个活体但**刻意不在本批**：
- `test_subscription_payment.mjs`：需 `wrangler dev` 的 D1 落盘文件 + 支付 provider stub，不是纯 BASE 可达性门控（其 `rc=2` 的 fatal 语义另行处理）。
- `test_gap030_user_fields.mjs`：本身已按 `BASE_URL` 显式设置才跑 HTTP 段（未设置则跳过 HTTP 并 `rc=0`），自带门控，不重复加。

两者在本分支行为与基线**完全一致**（见 §3.3 `FAILRC` 对照中仍为 114/129 两项，增量 0）。

## 3. 验收证据

### 3.1 无活体环境：全套件 `rc=0` 且每条带 `SKIP:` 行

`BASE/BASE_URL/GAP_E2E_BASE = http://127.0.0.1:59999`（无监听端口）：

```
SKIP: test_gap013a_wiring — BASE http://127.0.0.1:59999 unreachable (ECONNREFUSED); live assertions not run   RC=0
SKIP: test_gap023_pat_wiring — BASE http://127.0.0.1:59999 unreachable (ECONNREFUSED); live assertions not run  RC=0
SKIP: test_gap034_token — BASE http://127.0.0.1:59999 unreachable (ECONNREFUSED); live assertions not run        RC=0
SKIP: test_gap038_option — BASE http://127.0.0.1:59999 unreachable (ECONNREFUSED); live assertions not run       RC=0
SKIP: test_gap032_route_matrix_e2e — BASE … unreachable (ECONNREFUSED); live assertions not run                  RC=0
SKIP: test_gap033_topup_matrix_e2e — BASE … unreachable (ECONNREFUSED); live assertions not run                  RC=0
OVERALL=0
```

6/6 `rc=0`，6/6 带 `SKIP:` 行。

### 3.2 BASE 可达必须跑全断言、断言失败绝不转 SKIP

打到本机**可达**的共享 Worker `127.0.0.1:8787`（该实例凭据与本批默认 `admin/AdminPass123!` 不匹配，属并发环境）：

| 套件 | `SKIP:` 行数 | rc | 结论 |
|---|---|---|---|
| `test_gap013a_wiring`（连跑 3 次） | 0 | 1 | 门控放行，执行到 `login` 断言失败（`用户名或密码错误`）→ `rc=1`，**未转 SKIP** |
| `test_gap034_token` | 0 | 1 | 同上，断言失败照常非零 |
| `test_gap038_option` | 0 | 1 | 同上 |
| `test_gap023_pat_wiring` | 0 | 1 | 同上 |
| `test_gap032_route_matrix_e2e` | 0 | 1 | 同上 |
| `test_gap033_topup_matrix_e2e` | 0 | 1 | 同上 |

即：`BASE` 可达 → `SKIP=0` 且跑断言；断言失败 → `rc=1`。合同成立。

### 3.3 `test:unit` 本分支 vs 基线（同环境对照计数，无活体）

为确保"同环境"且不受 `&&` 链首败截断影响，把 `package.json:test:unit` 的 **140 步**逐条独立执行（同样 `BASE/BASE_URL/GAP_E2E_BASE=127.0.0.1:59999`，逐套件 180s 上限），统计 `not ok|NOT OK|FAIL` 行与失败步数：

| 指标 | 基线 `1fd5fd3f` | 本分支 `293cf1c` | 增量（本分支−基线） |
|---|---|---|---|
| 失败步数 `FAILRC` | **8** | **2** | **−6** |
| `not ok` 行数 | **0** | **0** | **0（≤0 ✅）** |
| `SKIP:` 行数 | 0 | **6** | +6 |

- 分支仅剩 2 个失败步 = 上文刻意不在本批的 `test_subscription_payment`(rc=2) 与 `test_gap030_user_fields`(rc=1)，两者基线亦失败，**未新增**。
- 6 个门控套件由基线 `rc!=0` 翻为分支 `rc=0`+`SKIP:`，故失败步净减 6。
- 首轮逐条运行曾出现 `test_gap053_cron`/`test_authz_gap024` 的瞬时抖动（每条 +1 `not ok`）；隔离复跑 3/3 通过（两树均通过），延长逐步超时后复跑归零，确认是测量抖动而非改动引入。

### 3.4 `git diff --name-only` 只出现 `tests/**`（源码/配置面）

```
$ git diff --name-only 1fd5fd3f HEAD -- src package.json wrangler.toml package-lock.json
（空，[end]）
```

源码/配置面零改动。全量 `git diff --name-only 1fd5fd3f HEAD`：

```
tests/live_gate.mjs
tests/test_gap013a_wiring.mjs
tests/test_gap023_pat_wiring.mjs
tests/test_gap032_route_matrix_e2e.mjs
tests/test_gap033_topup_matrix_e2e.mjs
tests/test_gap034_token.mjs
tests/test_gap038_option.mjs
.selfgate-checkpoint   ← 硬纪律 1 要求的一行自证（元数据，非代码）
```

代码面 100% 落在 `tests/**`；唯一非 `tests/` 路径是硬纪律要求的检查点自证文件，本报告本身位于 `reports/`（同为交付元数据）。

## 4. 增量提交（每套件一提交，逐次 push）

```
0961801 checkpoint: 自门控自证 2026-12-01T14:54:17Z baseline 1fd5fd3f
aa49aad test(gap038): default BASE 8795 -> 8787 + BASE-unreachable self-gate
6fe23a5 test(test_gap013a_wiring): self-gate on BASE unreachable (SKIP: + exit 0)
2134d7d test(test_gap023_pat_wiring): self-gate on BASE unreachable (SKIP: + exit 0)
baa383f test(test_gap034_token): self-gate on BASE unreachable (SKIP: + exit 0)
49b33cd test(test_gap032_route_matrix_e2e): self-gate on BASE unreachable (SKIP: + exit 0)
293cf1c test(test_gap033_topup_matrix_e2e): self-gate on BASE unreachable (SKIP: + exit 0)
```

## 5. 结论

- 端口默认修正完成（8795→8787）。
- 6 活体套件自门控完成，合同严格：**只有 BASE 不可达才 `SKIP:`+`exit 0`；可达必跑全断言；断言失败绝不转 SKIP**。
- 无活体环境 6/6 `rc=0` + 每条 `SKIP:`；`test:unit` 同环境 `not ok` 增量 **0（≤0）**、失败步净减 6；源码/配置面零改动。
- 未合主头。

NEWAPI-LIVE-SUITE-SELFGATE-DONE
