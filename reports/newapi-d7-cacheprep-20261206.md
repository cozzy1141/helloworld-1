# newapi D7 缓存失效修复准备（只读预备，分支-only）— 2026-12-06

- Lane: `prep/newapi-d7-cacheprep-20261206`（本分支 only；禁写主头、禁 force-push、禁部署）
- 显式远端：`https://github.com/stickland1101/newapi.git`（不从租约文件推断）
- 锚点：`migration/colab-20261126 @ 2302650`（本 prep 全部代码证据取自该树）
- 背景：3795（`verify/gap033-slice3-20261206` @ a7d0a88）SLICE-3 第 6 步复验 PASS 登记偏离 D7——H9 二次改绑时首发 `email_changed` 收件人受 KV 用户缓存 TTL 影响停在上一跳旧箱。字面 PASS、前存面非 SLICE-3 引入，修复另立 R 队列项；本 lane 只做修复准备（登记法已试过，本次改修复准备法）。

## seg0 · Gate0 与取仓方式

- 凭据：`~/.config/git/credentials` 自 `/work/credstage/.git-credentials` 复制（0600），`credential.helper=store`。
- `git ls-remote https://github.com/stickland1101/newapi.git HEAD refs/heads/main refs/heads/migration/colab-20261126` → **rc=0**：
  `HEAD=main=5ede693ac72a…`，`migration/colab-20261126=eede4f599075…`（与任务书预期一致，无漂移），`prep/newapi-d7-cacheprep-20261206` 远端不存在（本次新建推送）。
- 取仓：`git clone --filter=tree:0 --no-checkout`（promisor + `partialclonefilter=tree:0`），禁止全量取仓；工作树 sparse-checkout（cone）仅 `src reports tests tools scripts schema.sql package.json wrangler.toml .mcp.json`。

## seg1 · ① 源码定位（锚点 2302650 树，file:行号证据，本机实 grep 复核）

### 用户缓存键 / TTL / 读写原语 —— `src/hotpath_cache.js`

| 项 | 位置 | 内容 |
| --- | --- | --- |
| 前缀 | `src/hotpath_cache.js:21` | `CACHE_PREFIX = 'g050:'` |
| **TTL** | `src/hotpath_cache.js:22` | `export const CACHE_TTL = 600;`（600s） |
| **用户缓存键** | `src/hotpath_cache.js:47` | `user: (id) => \`g050:user:${id}\`` |
| 信封判读 | `src/hotpath_cache.js:63-66` | `cacheGet` 只认 `{__g050:1, v}` 信封 |
| 写 | `src/hotpath_cache.js:73` | `cachePut(KV, key, value, ttl = CACHE_TTL)` → `expirationTtl` |
| **读** | `src/hotpath_cache.js:113` | `cacheGetOrLoad(KV, key, load, ttl = CACHE_TTL)` |
| 失效 | `src/hotpath_cache.js:197-199` / `:137-139` | `invalidateUser(KV, userId)` / `invalidateUserForDB(DB, userId)`（best-effort `cacheDelete`） |

### 用户读路径（缓存消费侧）

- `src/db.js:23-32` `getUserById`：`cacheGetOrLoad(kv, CACHE_KEYS.user(id), …SELECT * FROM users WHERE id=? AND status=1…)`；
  `src/db.js:753-758` `getUserByIdAnyStatus` 同键（:29-31 注释：status 过滤在读后做）。
- `src/index.js:874` `resolveCurrentUser` → `db.getUserById(env.DB, …, env.KV)`（:879/:890/:900/:918 四处），
  即 `opts.currentUser` 的来源——**email-bind start 由此读到 KV 缓存的旧 `user.email`**。

### 改绑（rebind）路径 —— `src/auth/oauth_supplement.js`（锚点树）

- `emailBindStart` :613；**`:622` `oldEmail = normalizeEmail(user.email || '')`**（来自缓存用户）；
  **`:628` flow payload `old_email: oldEmail` 钉入 `auth_flows.context_json`**；:639-641 旧箱验证码经 `issueCode`（:569）发往 `oldEmail`。
- `emailBindFinish` :680；:707-711 旧码校验对 `payload.old_email`；
  **`:722-723` `UPDATE users SET email = ?, updated_at = ? WHERE id = ?` —— 之后无任何 `invalidateUser` 调用（全文件 grep 计数 = 0，缺口确认）**；:724 返回。
- 反例（同仓 precedent）：`src/users/self_account.js:357-360` 同一条 `UPDATE users SET email` **紧跟 `invalidateUserForDB(DB, userId)`**；另见 `src/db.js:83,88,308,343,372,820,850,857`、`src/index.js:1352,1355,1763,1811` 等写路径均失效。

### 通知收件人解析路径（SLICE-3 面，`feat/gap033-slice3-20261206` @ 8a1adae）

- `src/auth/oauth_supplement.js:730-731`（该分支）首发 `notifyAccountSecurityChange(env, payload.old_email || '', 'email_changed')`、次发 `(env, email, 'email_confirmed')`——**收件人来自 start 时钉入 flow payload 的 `old_email`**（DEC 防请求体伪造），故 TTL 内二次改绑首发收件人 = 上一跳旧箱。
- `src/verification.js:98-99`（该分支）`email_changed`/`email_confirmed` 文案；`:102-116` `notifyAccountSecurityChange` 投递（webhook，purpose=security-notice）。
- 根因链：二次 start 在 600s TTL 内 → `getUserById` 命中 `g050:user:<id>` 旧行 → `old_email`=上一跳旧箱 → 钉入 payload → finish 首发通知与二次 start 旧箱验证码均投往该箱；`users.email` 更新本身正确。

## seg2 · ② 修复选项表（逐项改动面与风险）与推荐

| # | 选项 | 改动面 | 风险 | 评价 |
| --- | --- | --- | --- | --- |
| A | **改绑时主动失效缓存**：在 `src/auth/oauth_supplement.js:722-723` UPDATE 后加 `await hotpath.invalidateUserForDB(env.DB, user.id)`（需补 1 行 `import * as hotpath from '../hotpath_cache.js';`，该文件目前未引 hotpath） | 1 文件 2 行 + 回归测试（KV mock 可见键删除） | 低：与全仓 10+ 写路径口径一致（`self_account.js:360` 同形 precedent）；失效为 best-effort，失败语义与 quota/password 路径相同；不影响读路径性能 | **推荐** |
| B | 缩短 TTL（改 `hotpath_cache.js:22` 或局部 ttl） | 1 行 | 中：TTL 是全局共用（token/session/option/user 同一 `CACHE_TTL`），牵动全热路径；只缩小时间窗口、不消除窗口；与 `:11-13` 设计注释「TTL 仅为 backstop、显式失效为主」相悖 | 不推荐 |
| C | 版本号键（user 键携带 `auth_version`/`updated_at`） | `CACHE_KEYS.user` + 所有读写点 + version 表耦合，面大 | 高：与 GAP-050「写后显式失效」设计相悖；版本源读取本身引入新缓存/竞态问题 | 不推荐 |
| D | 读时校验（`getUserById` 读时比对新鲜度） | `src/db.js:23-32` 读路径 | 中高：热路径每次读多一次 D1 查询或引入新鲜度悖论，与 `cacheGetOrLoad` 语义冲突，性能退化 | 不推荐 |

**推荐 A 的理由**：改动面最小（2 行）；根因就是「该写路径漏了失效」，补齐即与既有契约一致；消除窗口而非缩小窗口；不触碰任何读路径与其他键族。修复后二次改绑（TTL 内）start 经 `getUserById` 读到新 `email`，`old_email`=当前旧箱，首发 `email_changed` 与旧箱验证码收件人逐跳正确。边界登记：修复不改变 `warning`/审计实值语义（审计 detail 不存收件人），也不改变 finish 返回结构。

## seg2 · ③ 与在飞面（Q7/SLICE-3/R1/R2）的文件交叠登记（均以各自 tip vs 2302650 实 diff）

- D7 修复面（推荐 A）：`src/auth/oauth_supplement.js`（:723 后插入，与 SLICE-3 的 notify 块 :725-738 相邻）、测试（扩 `tests/test_gap033_slice3_notify.mjs` 或新文件）、`reports/`、`package.json`（若新增测试段 +1）。
- SLICE-3 `feat/gap033-slice3-20261206` @ 8a1adae：src 面 `anthropic.js, auth/oauth_supplement.js, index.js, sse.js, verification.js` → **∩ = {`src/auth/oauth_supplement.js`}** 非空，且 hunk 相邻（同一 :722-731 区域）→ 合并必冲突或须定序。
- Q7 `fix/newapi-q7-20261206` @ 477accf：src 面 `anthropic.js, auth/oauth_supplement.js, auth/step_up.js, edits.js, index.js, relay/edits.js, relay_exhaustion.js, sse.js` + `scripts/route_diff.py` → **∩ = {`src/auth/oauth_supplement.js`}** 非空 → 行号漂移，实施开工须重 grep 不钉绝对行。
- R1 `feat/gap052-group-prefix-20261206` @ d82d6c3：`groups.js, index.js, …` → **∩ = ∅**。
- R2（GAP-024 authz， per r2prep 任务书）：`src/index.js` authz 面（条件式 `src/auth/authz.js`）+ tests → **∩ = ∅**（D7 面不含 index.js）。
- `package.json`：Q7/SLICE-3/R1 均改（段数）→ D7 若新增测试文件亦改 → 段数按恒式重算，不硬钉绝对数。

## seg3 · ④ 修复刀任务书（供独立 fix lane 启用；本 prep 不合入、不改产品代码）

- **分支名**：`fix/newapi-d7-cache-invalidate-20261206`（建议），基线 = SLICE-3 与 Q7 合入后的主头（见串行位）。
- **文件面**：`src/auth/oauth_supplement.js`（补 import + :723 后 1 行 `invalidateUserForDB`）；测试扩 `tests/test_gap033_slice3_notify.mjs` 或新 `tests/test_d7_rebind_cache_invalidate.mjs`（KV mock 可见失效、TTL 内双跳改绑两跳收件人逐跳正确、旧箱验证码投递箱正确）；`reports/newapi-d7-*.md`；`package.json` 仅当新增测试段。
- **双侧全链 + 1004 三集对称差配方**：基线 = 合入时主头树 fresh、候选 = 合并树 fresh，同配方双侧重跑——全链（package.json 段序列）逐段比对、FAIL 集对称差 ∅ 且逐序一致；1004（D2 harness，tests/backtest.py 1005 用例）双侧三名集 PASS/FAIL/SKIP 对称差 0 且逐序一致；绝对数不混比，判据只取对称差（承 slice3-prep seg2 口径）。
- **API Testing MCP H 面清单**：MCP 以仓库 `.mcp.json` 为准（`api-testing` = `@cocaxcode/api-testing-mcp@0.14.3`，`tools/list` 实证），request/assert/flow_run 驱动，collection 脱敏导出扫描（密码/cookie/proof/JWT 0 命中）。H1–H11 承 SLICE-3 清单（a7d0a88 §3 锚），**H9 二次改绑重演断言（D7 修复后口径）**：TTL 内二次改绑，`users.email` 更新至新箱、两发均尝试且序 changed→confirmed、`warning` 语义不变，**且首发 `email_changed` 收件人 == 当前旧箱（非上一跳旧箱）**，二次 start 旧箱验证码收件人 == 当前旧箱；MCP 不可达则直连通道记 P 面、MCP 标 NOT-TESTED，不得互冒。
- **package 并集口径**：`N_final = N_HM@实施开工 (+1 若新增测试文件)`，前缀逐字保留 + 新增按相对序尾接 + 无重复 + JSON 可解析；终态以机算段集为准。
- **合入串行位**：现行在飞序 NEXT-3（已落 2302650）→ SLICE-3（8a1adae）→ Q7（a0bc9a5 在飞）→ R1（d82d6c3）→ R2。D7 fix 依赖 SLICE-3 通知面与 H9 测试，且与 SLICE-3/Q7 同文件 `src/auth/oauth_supplement.js` → **必排 SLICE-3 与 Q7 之后**，建议位：**SLICE-3 → Q7 → D7-fix → R1 → R2**（保守串行，单写者，禁并行写主头）。

## 终稿结论

- ① 定位完成：用户键 `g050:user:<id>`（hotpath_cache.js:47）、TTL 600s（:22）、读路径 db.js:23/:753 经 index.js:874、改绑路径 oauth_supplement.js:613/:622/:628/:680/:722-723（失效缺口，全文件 invalidateUser 计数 0）、通知收件人解析 SLICE-3 分支 oauth_supplement.js:730-731 ← verification.js:102。
- ② 推荐选项 A（改绑时主动失效缓存），理由见 seg2。
- ③ 交叠：与 SLICE-3、Q7 交叠于 `src/auth/oauth_supplement.js`；与 R1、R2 文件面 ∅。
- ④ 任务书已出（分支名/文件面/双侧全链+1004 配方/MCP H 面含 H9 重演/package 并集/串行位）。
- 本 lane 只读预备：未改产品代码、未写主头；主头 main=5ede693、migration/colab-20261126=eede4f5 均未被触碰。

NEWAPI-D7-CACHEPREP-DONE
