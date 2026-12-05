# admin 租约池区导入探针缺陷修复（F1/F2/F3）— 2026-12-05

- 修复分支：`fix/admin-pools-probe-20261205`
- 分支头：`7523766`（`test(admin-pools): manual browser evidence script for F2/F3 …`）
- 基线：rebased 到 `origin/main` = `31c03b7`；`git merge-base HEAD origin/main` = `31c03b7`，
  `git merge-base --is-ancestor origin/main HEAD` → **是**（祖先证明成立，见 §1）
- 来源：`feat/admin-leased-pools-20261204` @ `cfd8149`（该分支头**未改动**，仍为 `cfd8149`）
- 远端：`https://github.com/stickland1101/colab-lab.git`（显式，未从租约文件推断）
- 后端落点：pi-remote（远端执行）；所有 push 目标为 `origin fix/admin-pools-probe-20261205`
- 约束遵守：只推本修复分支；未合 main、未部署、未改启用门、未本地打包
- 裁决：**DONE**（F1 为真修复并留存实测证伪；F2/F3 修复并留存真实浏览器证据）

> 合入时序关系（重要）：本分支是 `feat/admin-leased-pools-20261204` **rebase 到当前 main 的产物** +
> 3 个修复提交。因此**合并本分支即等于同时合入已 PASS 的 feat 池区**（S5 复验 + 第 6 步补段均 PASS），
> 不需要再单独合 feat 分支。合入动作由 S5 PASS 之后的串行合入 lane 执行。

---

## 1. Gate0 与 rebase 记录

Gate0（单链完成，脚本自证）：

- 凭据：`/work/credstage/.config/git/credentials` → `~/.config/git/credentials` + `~/.git-credentials`，
  均 `chmod 600`（只复制，未输出内容）。
- `git config --global credential.helper store`；`git ls-remote` 显式远端 **rc=0**，实测：
  - `refs/heads/main` = `31c03b77…` ✅ 与监督给出的 `31c03b7` 一致
  - `refs/heads/feat/admin-leased-pools-20261204` = `cfd81492…` ✅ 与监督给出的 `cfd8149` 一致

独占工作目录：`/work/fix-admin-pools-probe-20261205`（全新 clone，未与其他 lane 共享目录）。

rebase 事实：

| 项 | 值 |
| --- | --- |
| feat 头 | `cfd8149` |
| rebase 前 merge-base(feat, main) | `fb149d8` |
| 修复分支初始头（从 feat 切出） | `ec24b64`… 前为 `cfd8149`，首次 push 用于验证推送链 |
| rebase onto | `origin/main` = `31c03b7` |
| rebase 结果 | `Successfully rebased`，**0 冲突**（31 个 feat 提交逐个 replay） |
| rebase 后 merge-base(HEAD, main) | `31c03b7` |
| 祖先检查 | `main` 是 `HEAD` 祖先 → **yes** |
| 工作树状态 | clean |

零冲突原因（已复核，与监督结论一致）：feat 侧仅触及 6 个文件
`harness/admin_app.py / harness/admin_pools.py / harness/admin_ui.html /
reports/admin-leased-pools-20261204.md / tests/test_admin_app.py / tests/test_admin_leased_pools.py`；
main 自 `fb149d8` 起漂移的文件是 `harness/kaggle_lease.py / harness/sentinel.py /
tests/test_claim.py / tests/test_kaggle_lease.py / tests/test_sentinel.py` + 4 份 kaggle/snt3 报告，
两侧交集为空（`comm -12` 输出为空），因此 rebase 逐提交无冲突。

检查点推送（每步 ≤5 分钟，全部 `rc=0`，均以 `git ls-remote` 自证）：

| 提交 | 内容 |
| --- | --- |
| `ec24b64` | rebase 后骨架（推送链自证，内容 = rebased feat） |
| `69d77e8` | F1 代码修复 |
| `e6e1475` | F1 回归单测 |
| `3228d4d` | F2 + F3 修复 + 证据（node UI harness / 静态 / 服务端断言） |
| `7523766` | 手工浏览器证据脚本（不入 pytest 收集） |

---

## 2. F1（中）：modelscope 探针假阳性 —— 真修复

### 2.1 根因

`harness/admin_pools.py::default_probe` 对 modelscope 打的是**公开列表端点**：

```
GET https://modelscope.cn/openapi/v1/models?pageSize=1
Authorization: Bearer <token>
```

该端点**不校验 Authorization**，任何（甚至伪造的）Bearer 都返回 `200 {"success":true,...}`。
探针的判据只有"能拿到 2xx"，于是假 token 判成功 → `import_accounts` 落盘 0600 凭据 + 写
`modelscope-accounts.json`，即 3178 报告 §3.2(c) 记录的假阳性。
kaggle 侧不存在该问题（`/api/v1/kernels/list` 真校验 Basic → 401）。

### 2.2 实测证伪（只用假 token，掩码 `fake****cdef`）

假 token：`faketoken…cdef` 共 28 字符（报告中一律掩码，不出明文）。直接 `urllib` 直连结果：

| 端点 | 方法/凭据 | 结果 | 结论 |
| --- | --- | --- | --- |
| `modelscope.cn/openapi/v1/models?pageSize=1` | GET, `Bearer fake****cdef` | **200** `{"success":true,...}` | ❌ 缺陷源：不校验凭据 |
| `modelscope.cn/openapi/v1/users/me` | GET, `Bearer fake****cdef` | **401** `code=InvalidAuthentication` | ✅ 可用作探针 |
| `www.modelscope.ai/openapi/v1/users/me` | GET, `Bearer fake****cdef` | **401** `InvalidAuthentication` | ✅ cn/ai 一致 |
| `modelscope.cn/openapi/v1/users/me` | GET, 无 header | **401** `missing or invalid Authorization header` | ✅ 空凭据也拒 |
| `modelscope.cn/openapi/v1/users/me` | GET, `Bearer `（空值） | **401** 同上 | ✅ |
| `modelscope.cn/api/v1/login` | POST `{"AccessToken":"fake****cdef"}` | **400** `Code=10010103009`「AccessToken错误」 | ✅ 回退候选 |
| `www.modelscope.ai/api/v1/login` | POST 同上 | **400** `Code=10010103009` | ✅ |
| `modelscope.cn/api/v1/users/me` | GET, Bearer | 400 `获取用户信息失败` | ⚠ 语义含混（既有资源也有鉴权），不用 |
| `modelscope.cn/api/v1/user/own`、`/api/v1/account/info`、`/api/v1/models?...Mine=1` | GET, Bearer | 404 | 不适用 |
| 对照：`kaggle.com/api/v1/kernels/list` | GET, `Basic fakeuser:fake****cdef` | **401** `Unauthenticated` | 基线行为正常 |

结论：候选端点中 `GET /openapi/v1/users/me`（cn 与 ai 两个站点）能在**无真实 token**的情况下
稳定证伪（401），并可作为真凭据的成功判据；因此不是 PARTIAL，可以做真修复。

### 2.3 修复实现（`69d77e8`）

- `default_probe` 拆出 `_modelscope_probe`；modelscope 分支改打
  `GET <site_root>/openapi/v1/users/me`，`Authorization: Bearer <token>`。
- **401/403 = 明确拒绝 → 直接判失败，不做回退**（避免"兜圈判真"）。返回 detail `HTTPError`
  （与 kaggle 保持同一套脱敏词汇，服务端 422 文案仍为「探针未通过：HTTPError」）。
- 非鉴权类失败（404/405/5xx/网络异常）→ 回退 `POST <site_root>/api/v1/login`
  （body `{"AccessToken": token}`，官方 SDK 的 token 登录口径）；回退也失败才判失败，
  detail 形如 `HTTPError_404/HTTPError`（保留两段原因，便于排障，不含凭据）。
- 新增 `_modelscope_site_root()`；`_modelscope_api_base()` 保留（旧调用面兼容），内部改为复用 site root。
- kaggle 分支逻辑**未改**（仅把成功路径的 `urlopen` 内联，语义等价）。

diff 摘要：

```
harness/admin_pools.py | +77 / -14
  + import urllib.error
  ~ default_probe          -> kaggle 分支内联；modelscope 委托 _modelscope_probe
  + _modelscope_probe      -> /openapi/v1/users/me，401/403 即失败，非鉴权错误回退 /api/v1/login
  + _modelscope_site_root  -> cn/ai 站点根
  ~ _modelscope_api_base   -> 复用 _modelscope_site_root
```

修复后用**同一个假 token** 走真实网络复测（`harness/admin_pools.py` 直接调用）：

```
modelscope cn -> (False, 'HTTPError')
modelscope ai -> (False, 'HTTPError')
kaggle        -> (False, 'HTTPError')   # 基线不回退
```

### 2.4 F1 单测（`e6e1475`，`tests/test_admin_leased_pools.py`）

`DefaultProbeF1Test`（注入 `urlopen` 替身，离线）7 例：

1. `test_modelscope_fake_token_401_is_rejected_without_fallback` — 401 → `ok=False, detail='HTTPError'`，
   且**只有 1 次请求**（证明不回退兜圈），URL 命中 `/openapi/v1/users/me`、不含 `/models?`。
2. `test_modelscope_403_on_ai_site_is_rejected` — ai 站点 403 → 失败，URL 前缀
   `https://www.modelscope.ai/openapi/v1/users/me`。
3. `test_modelscope_valid_token_ok` — 200 → `ok=True, detail='http_200'`，单次请求。
4. `test_modelscope_falls_back_to_login_on_non_auth_error` — `users/me` 404 → 回退 `/api/v1/login`，
   回退 200 判成功（2 次请求，回退为 POST）。
5. `test_modelscope_fallback_rejection_is_failure` — 404 + 回退 400 → 失败，detail
   `HTTPError_404/HTTPError`。
6. `test_probe_never_hits_unauthenticated_models_list` — 护栏：任何情形都不得再打
   `/models?pageSize`（防回归到旧端点）。
7. `test_kaggle_probe_unchanged` — kaggle 200 成功 / 401 失败，仍打 `kaggle.com/api/v1/kernels/list`
   且 `Authorization` 以 `Basic ` 开头（既有路径不回退）。

`ImportFakeTokenNoWriteTest::test_modelscope_fake_token_no_token_file_no_account_row`：
端到端（真实 `import_accounts` + 真实 `default_probe`，只因 401 由替身给出）——假 token 下
`ok=False, error_code='probe_failed'`、结果 JSON 不含 token、`tokens/` 目录不存在或为空、
`modelscope-accounts.json` 不存在（**不落盘**）。

---

## 3. F2（低，UX）：422 只显示 "HTTP 422"

### 3.1 根因

`harness/admin_ui.html::api()` 对 `!res.ok` 直接
`throw new Error(data.error || ('HTTP ' + res.status))`。而导入接口 422 的响应体是
`{provider, results:[{slug, ok:false, error_code:'probe_failed', error:'探针未通过：HTTPError'}]}`，
**没有顶层 `error` 字段** → 抛出的是裸 `HTTP 422`；`poolImport` 的 catch 只做
`out.textContent = e.message`，于是 `/api/accounts/import` 的逐条原因被整体丢掉。

### 3.2 修复（`3228d4d`）

- `api()`：`!res.ok` 时构造 `Error(data.error || 'HTTP <status>')`，并**附加** `err.status = res.status`、
  `err.data = data`，仍然 `throw`（既有调用方的 catch 语义不变，401 分支不动）。
- `poolImport()` 的 catch：优先读 `e.data.results`，非空则用统一格式化函数
  `formatImportResults(results)` 渲染逐条 `error_code + error`，并 toast
  `导入失败：N 条未通过探针（详见下方逐条原因）`；无逐条信息（如 500）才回退 `e.message`。
- 成功路径抽成同一 `formatImportResults()`，行为保持（`已导入 → <token_file>`）。

服务端**未改**：422 仍不带顶层 `error`，逐条原因留在 `results[]`（新增断言锁定这一契约）。

### 3.3 证据

- `tests/ui_harness_pool_import.mjs`（新增，node ≥18，无浏览器/无网络）：从
  `harness/admin_ui.html` 中**抽取真实的 `api()` / `poolImport()` / `formatImportResults()` 源码**
  （`new Function` + 最小 DOM/fetch 桩）跑 4 个场景：
  1. 422 逐条失败 → 断言输出含 `探针未通过：HTTPError` 与 `probe_failed`，**不含** `HTTP 422`，
     且失败 toast 存在、输入框已清空、页面 DOM 序列化不含 token。
  2. 200 成功 → `已导入 → /tmp/tokens/ms1`，输入框清空（成功路径不回归）。
  3. 500 无 `results` → 回退 `boom`（message 路径保留）。
  4. 批量模式 422 → 批量框清空、无明文残留。
- **变异验证**（证明该 harness 真能抓缺陷）：把 `admin_ui.html` 里 `api()` 与 `poolImport()`
  catch 还原成修复前写法，同一 harness 立即失败并逐条报出
  「422 逐条 error 未渲染，实际: HTTP 422」「F3: 422 失败路径未清空 token 输入」等 10 条，
  `rc=1`；修复版 `rc=0`。→ harness 非空转。
- 静态/服务端断言（`tests/test_admin_leased_pools.py`）：
  `UiImportErrorSurfaceTest` 4 例（`err.data = data` 存在、旧裸 throw 已消失、
  `poolImport` catch 读 `e.data.results`、`finally` 内清空单条+批量框、node harness 真跑）
  + `AdminHTTPTest::test_import_422_body_carries_per_item_error`
  （422 顶层**无** `error`、`results[0].error_code=='probe_failed'`、
  `results[0].error` 以「探针未通过：」开头 —— 锁定前端依赖的数据形状）。

---

## 4. F3（低，加固）：失败导入后 token 输入未清空

### 4.1 根因

`poolImport()` 只有成功路径写 `$('#poolImportToken').value = ''`；422/网络错误走 catch，
没有任何清空动作，口令输入框 `.value` 仍留存用户键入的 token（虽然它不进响应、不进
`innerHTML`、不进日志，但留在页面内属可避免的暴露面）。

### 4.2 修复（`3228d4d`）

把清空动作移进 `try/catch` 之后的 `finally`：单条模式清 `#poolImportToken`，
批量模式清 `#poolImportBatch`（批量的 textarea 同样可能含 token 明文）。
成功、422、500、网络异常四条路径一致清空。

### 4.3 证据

真实浏览器（Playwright + Chromium headless，脚本 `tests/manual/browser_pool_import_evidence.py`，
不参与 pytest 收集），本地起服务 `127.0.0.1:8791`，登录后切到「租约池」页实际操作表单：

```
A. modelscope 假 token 导入（真实浏览器）
   resultText:      "msfake2: 失败 probe_failed 探针未通过：HTTPError"
   tokenInputValue: ''                        ← 空（F3）
   toast:           "导入失败：1 条未通过探针（详见下方逐条原因）"
   page_html_contains_token: False            ← 页面序列化无明文
B. kaggle 假 token 导入
   resultText:      "kgfake2: 失败 probe_failed 探针未通过：HTTPError"
   tokenInputValue: ''                        ← 空
   page_html_contains_token: False
C. 批量模式失败
   batchValue:      ''                        ← 空
   resultText:      "msfake3: 失败 probe_failed 探针未通过：HTTPError"
   page_html_contains_token: False
```

（浏览器证据脚本确认为一次性手工证据：`playwright` 不在仓库依赖里，故放 `tests/manual/`
且文件名不以 `test_` 开头，pytest 不收集。）

---

## 5. 本地服务复测（导入段）

环境：`python3 harness/admin_app.py --host 127.0.0.1 --port 8791 --log-dir <tmp>/logs`
（`--set-password` 先写入口令；modelscope 池路径用 `COLAB_LAB_MODELSCOPE_*` 指向临时目录）。

| 场景 | 请求 | 结果 |
| --- | --- | --- |
| modelscope 假 token 单条 | `POST /api/accounts/import` `{provider:modelscope, accounts:[{slug:msfake, site:cn, token:fake****cdef}]}` | **HTTP 422**，`results[0].error_code=probe_failed`、`error="探针未通过：HTTPError"` |
| kaggle 假 token 单条 | 同上 `{provider:kaggle, username:fakeuser}` | **HTTP 422**，同上（基线行为保持） |
| 落盘检查 | — | `tokens/` 目录**不存在**；`ms-accounts.json`**不存在**；`~/.config/modelscope/`**未生成** |
| 明文 grep | 响应体 `/tmp/r_ms.txt`、`/tmp/r_kg.txt`；服务 stdout；`logs/admin.jsonl`；`logs/rotation.jsonl`；`vault.json` | 全部 **0 命中**（`grep -c "faketoken"` = 0） |
| 浏览器后明文 grep | 同上 + 整棵临时根目录 | 全部 **0 命中** |
| 服务端下发的 UI 是否含修复 | `GET /` | `err.data = data` 命中 1、`} finally {` 命中 3、`formatImportResults` 命中 3（服务端内联的 JS 就是修复版） |

> 真实凭据成功路径无法在无真 token 环境下实测，改由单测覆盖（`default_probe` 200 →
> `ok=True/http_200`、注入 probe 的 200 导入 → 0600 文件 + 账号配置 + 响应无明文），
> 与 feat 阶段 `test_import_probe_first_and_no_secret_echo` 原有覆盖一致。

---

## 6. 测试对账

### 6.1 池区定向（必须全过）

```
python3 -m pytest tests/test_admin_leased_pools.py -q
22 passed
```

feat 阶段该文件为 **9 例**（`AdminPoolsTest` 9），本分支净加 **13 例**：
`DefaultProbeF1Test` 7 + `ImportFakeTokenNoWriteTest` 1 + `UiImportErrorSurfaceTest` 4
+ `AdminPoolsTest::test_import_422_body_carries_per_item_error` 1 → **22 例全过**。

JS 证据：

```
node tests/ui_harness_pool_import.mjs   ->  UI_HARNESS_OK 4 cases      (rc=0)
同 harness 打在还原成修复前的 html 上    ->  UI_HARNESS_FAIL + 10 条断言 (rc=1)
```

### 6.2 admin 定向集

```
python3 -m pytest tests/test_admin_leased_pools.py tests/test_admin_app.py \
    tests/test_admin_lease_routes.py tests/test_admin_drive.py \
    tests/test_admin_extended.py tests/test_sentinel.py -q
1 failed, 163 passed in 149.29s
FAILED tests/test_admin_app.py::AdminHTTPTest::test_check_optional_deps_reports_status
  AssertionError: 'missing' unexpectedly found in 'missing (not installed)' : mcp_server_colab_exec
```

**环境项确认（同基线一致）**：在 `31c03b7`（当前 main）的独立 worktree 上单跑同一用例，
同样 `1 failed`，同一断言、同一原因 → 属**本机缺 `mcp_server_colab_exec`**，与本次修改无关。

剔除该环境项后的口径：**163 passed, 0 failed**。
收集数逐文件核对：`test_admin_leased_pools` 22 + `test_admin_app` 50 + `test_admin_lease_routes` 14
+ `test_admin_drive` 34 + `test_admin_extended` 25 + `test_sentinel` 19 = **164**（= 163 passed + 1 环境失败）。

---

## 7. 变更清单

相对 rebase 后基线 `ec24b64`（= rebased feat）本分支净变更：

| 文件 | 变更 |
| --- | --- |
| `harness/admin_pools.py` | F1：`_modelscope_probe` + `_modelscope_site_root`，modelscope 改打 `/openapi/v1/users/me`，401/403 即失败，非鉴权错误回退 `/api/v1/login`；kaggle 分支不变 |
| `harness/admin_ui.html` | F2：`api()` 透传 `status`/`data`，422 逐条 `results[].error` 展示；F3：`finally` 清空单条 token + 批量框；抽 `formatImportResults()` |
| `tests/test_admin_leased_pools.py` | 9 → 22 例：+F1 探针 7（含不落盘 1）、+F2/F3 静态与 harness 4、+服务端 422 契约 1 |
| `tests/ui_harness_pool_import.mjs` | 新增：抽取真实前端函数的行为 harness（4 场景，含变异验证） |
| `tests/manual/browser_pool_import_evidence.py` | 新增：真实浏览器证据脚本（手工，不入 pytest 收集） |

未触碰：`feat` 分支头、`main`、启用门、部署脚本、打包产物、`harness/admin_app.py`（3000+ 行路由未改）。

---

## 8. 裁决

| 项 | 级别 | 结论 | 证据 |
| --- | --- | --- | --- |
| F1 modelscope 探针假阳性 | 中 | **修复**（假 token 401 → `probe_failed` → 导入 422 且不落盘） | 端点实测表（§2.2，掩码）、单测 7+1 例、本地服务复测 422 + 无落盘 |
| F2 422 只显示 "HTTP 422" | 低 | **修复**（逐条 `results[].error` 展示，成功路径不变） | node harness 4 场景 + 变异反向验证、真实浏览器输出、服务端 422 契约断言 |
| F3 失败后 token 未清空 | 低 | **修复**（`finally` 清空单条 + 批量，四条路径一致） | 真实浏览器 `tokenInputValue=''` / `batchValue=''`、页面无明文、harness 断言 |

- rebase：**0 冲突**，`origin/main` 是分支祖先（`merge-base` = `31c03b7`）。
- 复核门槛：`tests/test_admin_leased_pools.py` 22/22 全过；admin 定向集 163 passed + 1 个
  **基线同款环境失败**（`mcp_server_colab_exec` 缺失，已剔除并写明口径）。
- 未做：未合 main、未部署、未改启用门、未本地打包、未改 feat 分支头。

**裁决：DONE**

（合入提示：本分支已包含 rebased 的 feat 池区全部提交，合并本分支即连同已 PASS 的池区一起落地；
按约定由 S5 PASS 之后的串行合入 lane 执行。）

ADMIN-POOLS-PROBE-FIX-DONE
