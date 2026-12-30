# newapi GAP-034 KV 陈旧快照鉴权缺陷修复（2026-11-30）

- 分支：`migration/gap034-kvfix-20261130`
- 基线：`26038669e37467f197628649567e1560309f78fe`（浅克隆 `26038669`）
- 隔离目录：`/work/newapi-gap034-kvfix-20261130`（未扫描/复用 `/work/newapi` 工作树；`node_modules`/`external` 仅 symlink，不提交）
- 输入报告：`migration/gap034-035-20261130` @ `2569622f15eafdd020509065eeef61983be28baa` → `reports/iteration-gap034-035-20261130.md` §3（复制件 `/tmp/gap034-035-report.md`）
- 裁决：**已修复，全部门禁通过**（`NEWAPI-GAP034-KVFIX-DONE`）

## 1. 修复前的最小复现（先复现，后修）

严格按源报告 §3 的「两个 isolate 共享 KV」内存 fixture 实跑：isolate A 用 `db.getTokenByKey(A, key, KV)` 把 live 快照写入 KV；isolate B 使用**全新 D1 句柄 / 空 WeakMap**、共享同一个 KV，将同一令牌行直接置为 `deleted_at=1, status=2`（即删除请求的 KV 失效没有到达 B）；再在 B 上调用 `getTokenByKey` / `getTokenByKeyRaw`。

复现命令（在基线代码上执行，fixture DDL/调用参数与源报告 §3 一致）：

```bash
cd /work/newapi-gap034-kvfix-20261130
node --input-type=module -e '
import { createFakeD1 } from "./tests/fake_d1_node_sqlite.mjs"; import * as db from "./src/db.js";
const ddl=`CREATE TABLE tokens (id INTEGER PRIMARY KEY AUTOINCREMENT,user_id INTEGER,name TEXT,key_hash TEXT,key_prefix TEXT,status INTEGER DEFAULT 1,remain_quota INTEGER DEFAULT 100,unlimited_quota INTEGER DEFAULT 1,model_limits TEXT DEFAULT "",model_limits_enabled INTEGER DEFAULT 0,allow_ips TEXT DEFAULT "",group_name TEXT DEFAULT "",expired_time INTEGER DEFAULT -1,allow_user_quota_query INTEGER DEFAULT 1,created_at INTEGER,updated_at INTEGER,deleted_at INTEGER);`;
const A=createFakeD1(); A._exec(ddl); const {record,key}=await db.createToken(A,1,{name:"victim"});
const store=new Map(); const KV={async get(k,t){const v=store.get(k);return v===undefined?null:(t==="json"?JSON.parse(v):v)},async put(k,v){store.set(k,String(v))},async delete(k){store.delete(k)}};
console.log("A cache live:",!!(await db.getTokenByKey(A,key,KV)));
const B=createFakeD1(); B._exec(ddl);
await B.prepare("INSERT INTO tokens (id,user_id,name,key_hash,key_prefix,status,remain_quota,unlimited_quota,created_at,updated_at,deleted_at) VALUES (?,?,?,?,?,2,100,1,?,?,?)").bind(record.id,1,"victim",record.key_hash,record.key_prefix,1,1,1).run();
console.log("B D1 deleted_at/status:",(await B.prepare("SELECT deleted_at,status FROM tokens WHERE id=?").bind(record.id).first()).deleted_at,2);
console.log("B relay auth:",!!(await db.getTokenByKey(B,key,KV)),"raw auth:",!!(await db.getTokenByKeyRaw(B,key,KV)));'
```

原始输出（`/tmp/gap034-repro-before.log`）：

```
(node:221437) ExperimentalWarning: SQLite is an experimental feature and might change at any time
(Use `node --trace-warnings ...` to show where the warning was created)
A cache live: true
B D1 deleted_at/status: 1 2
B relay auth: true raw auth: true
```

→ 缺陷已复现：D1 已软删/禁用，B 仍借 A 写入的 KV 快照通过 relay 与只读鉴权。

修复后同一命令的原始输出（`/tmp/gap034-repro-after.log`）：

```
(node:223683) ExperimentalWarning: SQLite is an experimental feature and might change at any time
(Use `node --trace-warnings ...` to show where the warning was created)
A cache live: true
B D1 deleted_at/status: 1 2
B relay auth: false raw auth: false
```

另按源报告验收标准补做真实 HTTP 冒烟（独立 worker `127.0.0.1:8985`，admin 登录→建 token→`/v1/models` 预热缓存→`DELETE /api/token/<id>`→旧 key 打 `/v1/chat/completions`），原始输出（`/tmp/gap034-kvfix-gate/http-401-check.log`）：

```
login 200 create 200 models-before 200 delete 200
chat-after-delete 401 {"error":{"message":"invalid API key (request id: 20261130071219270011839b97809246f6f3863)","type":"authentication_error
```

## 2. 根因

1. **KV 被当成鉴权权威**：`getTokenByKey` 对命中的 KV 快照只检查快照自身的 `deleted_at/status`，不再查 D1；`getTokenByKeyRaw` 同样直接把快照返回给 `/api/usage/token`、`/api/log/token` 等只读链路。其他 isolate 删除令牌后，快照最长存活到 KV TTL（600s）。
2. **失效依赖隐式 WeakMap 绑定**：`deleteToken` / `deleteTokensBatch` 经 `hotpath.kvFor(DB)` 取 KV，而该绑定只在**同一 isolate 先发生过 `bindKV` 读**时才存在；`index.js` 的单删、批量删、状态切换、IP/组/quota-query 更新、v2 session 用户查询均未显式传 `env.KV`。删除请求落在未绑定的 isolate 时，KV 里旧快照不会被删。
3. **失效失败被吞掉**：`cacheDelete` 对 `KV.delete` 异常 best-effort 忽略，D1 软删仍然成功并对外报成功，造成「已删但缓存仍 live」的静默窗口。

## 3. 修复 diff 摘要

仅修改 4 个源文件，新增 1 个独立测试文件；`package.json`、订阅/支付代码、1303 item 3 的 024/025/031/032 文件、其他 GAP 测试均未改。

```
 src/db.js             | 84 +++++++++++++++++++++++++-------
 src/hotpath_cache.js  | 44 ++++++++++++++++++++++++-----
 src/index.js          | 16 ++++++------
 src/token_gap034.js   | 21 ++++++++++++----
 tests/test_gap034_kv_invalidation.mjs (新增，未接入 package.json:11)
```

- `src/hotpath_cache.js`：新增 `cacheDeleteStrict()`；`deleteKeys(..., strict)` 在 strict 下对缺失/无 `delete()` 的 KV 或 `KV.delete` 失败抛错；`invalidateTokenHash(KV, hash, strict)` 与 `invalidateTokenById(DB, KV, id, hashes, { strict })` 透传 strict。普通缓存写入仍保持 best-effort。
- `src/db.js`：新增 `authoritativeTokenState(DB, hash)`；`getTokenByKey` / `getTokenByKeyRaw` 命中 KV 后复核 D1 `deleted_at/status`，拒绝对已删/禁用行返回快照并顺手清除陈旧条目（旧表无 `deleted_at` 列时兼容回退）；`deleteToken` 改为显式 `KV`，在 D1 软删**之前** strict 失效，KV 删除失败则整次删除失败；`deleteTokensForUser` 使用显式 `KV` + strict；`toggleToken` / `updateTokenAllowIps` / `updateTokenAllowUserQuotaQuery` / `updateTokenGroup` 不再用 `hotpath.kvFor(DB)`，改用显式 `KV || null`。
- `src/token_gap034.js`：`deleteTokensBatch(DB, userId, ids, KV)` 新增显式 KV 参数，删除前 strict 失效所有目标 hash；`recordNewToken` / `updateTokenFull` 使用 `env.KV` / `opts.KV`。
- `src/index.js`：单删、批量删、状态切换、group/IP/quota-query 更新、全量更新令牌与 v2 session 用户查询均显式传 `env.KV`。
- `tests/test_gap034_kv_invalidation.mjs`：独立回归，`node <file>` 运行，不新增到测试链。

## 4. 验证结果

### 4.1 独立回归（新增文件，未接线）

```
node tests/test_gap034_kv_invalidation.mjs
```

覆盖：① 显式 KV 删除后旧 key 立即被两种鉴权拒绝；② 另一 isolate 的陈旧快照无法复活已删令牌；③ 陈旧快照无法掩盖 D1 的 `status=2` 禁用；④ 批量删除逐 key 失效且不影响旁人；⑤ 正常缓存令牌不受权威复核影响（含禁用/重新启用）；⑥ `KV.delete` 失败时删除请求抛错且 D1 行不被软删。

原始输出（`/tmp/gap034-regression.log`）：

```
== GAP-034 KV invalidation / revoked-token regression ==
(node:224101) ExperimentalWarning: SQLite is an experimental feature and might change at any time
(Use `node --trace-warnings ...` to show where the warning was created)
  ok  - delete with explicit KV rejects the old key on both auth lookups
  ok  - stale snapshot from another isolate cannot revive a deleted token
  ok  - stale snapshot cannot hide a D1 disable (status 2)
  ok  - batch delete with explicit KV revokes every targeted key
  ok  - normal cached token is unaffected by authoritative revalidation
  ok  - KV.delete failure aborts deletion instead of reporting success
== GAP-034 KV invalidation: 6 passed, 0 failed ==
```

### 4.2 相关既存套件（均 RC=0，原始日志 `/tmp/gap034-related-suites.log`）

| 套件 | 结果 |
|---|---|
| `test_gap034_token.mjs` | 19/19 passed |
| `test_gap034_remediation.mjs` | # pass 6, # fail 0 |
| `test_gap029_2fa_admin.mjs` | 19 passed, 0 failed |
| `test_gap030_user_fields.mjs` | 22 passed, 0 failed（HTTP 因 `BASE_URL unset` 跳过） |
| `test_gap050_hotpath_cache.mjs` | 17 passed, 0 failed |
| `test_gap052_auto_groups.mjs` | 10 passed, 0 failed |
| `test_token_group.mjs` | 16 passed, 0 failed |
| `test_access_token.mjs` | 19 passed, 0 failed |
| `test_gap035_model_whitelist.mjs` | 47/47 passed |
| `test_gap021_sessions.mjs` | 11 passed, 0 failed |
| `test_gap023_access_tokens.mjs` | 10/10 passed |
| `test_auth_session.mjs` | 24 passed, 0 failed |

### 4.3 `npm run test:unit` 全量（未改 `package.json`）

门禁环境（全部为本 lane 独立进程/目录，未触碰其他 lane 的 worker）：

- 支付验证器：`SKIP_FULL_BACKTEST=1 node tests/verify_subscription_payment.mjs --server`，独立进程/随机端口 `127.0.0.1:43707`，自带 fake payment provider；测试侧注入该脚本生成的 `EPAY_KEY` / `CREEM_WEBHOOK_SECRET` / `STRIPE_WEBHOOK_SECRET` / `WAFFO_PUBLIC_KEY` / `WAFFO_PRIVATE_KEY`（值不记录在报告），`WRANGLER_VERIFY_PERSIST` 指向其独立 D1 state。
- 另起「验证器 worker + OAuth/限流变量」合并实例于独立端口 `127.0.0.1:8986`（D1 state `/tmp/gap034-kvfix-gate/state-8986`）：`BILLING_MAINTENANCE_ENABLED=true`，`OAUTH_MOCK=1`、`GITHUB_OAUTH_MOCK=1`、`EMAIL_MOCK=1`、`EMAIL_VERIFY_ENABLED=true`、`GITHUB_CLIENT_ID/SECRET`、`AUTH_RATE_LIMIT_ENABLED=true`、`MODEL_RATE_LIMIT_ENABLED=false`、`COOKIE_SECURE=false`、`SSRF_ALLOW_PRIVATE_IP=true`、JWT_SECRET 等均在本实例配置中。`:8787` / `:8971` / `:8975` / `:43171` 已被其他 lane 占用，故按「独立端口」要求改用 8983/8985/8986（本分支代码）与 8984（基线），未重启或写入他人 worker。
- 每个独立 worker 均先 `wrangler d1 execute ... --file=schema.sql`，再执行 `scripts/seed.py::build_sql(reset=True)` 生成的 seed（admin 密码仅本地测试用）。
- 两处 hardcoded `:8971` 的 e2e 也在本分支 `8983` 上单独复跑：`test_gap032_route_matrix_e2e.mjs` 10/10、`test_gap033_topup_matrix_e2e.mjs` 9/9。

执行（完整 chain，未加/删任何脚本）：

```bash
source /tmp/gap034-kvfix-gate/test-env.sh   # 仅导出 BASE/密钥/WRANGLER_VERIFY_PERSIST
export BASE=http://127.0.0.1:8986 WRANGLER_VERIFY_PERSIST=/tmp/gap034-kvfix-gate/state-8986
npm run test:unit
```

结果：`RC=0`，各套件摘要均为 `passed == total`（如 `297 passed, 0 failed`、`71/71 passed, 2 skipped`、`47/47 passed`）；`grep -c 'NOT OK'` = **0**。日志 `/tmp/gap034-kvfix-gate/test-unit-oauth8986.log`。

原始 tail（原样）：

```
  ok  - splitRangeByWatermark: sealed/open split is exhaustive and disjoint
  ok  - materialised sealed hour + live open hour == full live scan (all 5 readers)
  ok  - open-hour log (now-30min) is present via the live half
  ok  - repeated tick for the same hour leaves row counts and values unchanged
  ok  - QUOTA_PREAGG_ENABLED=false reads the old write-time quota_data path
       tick stats: 3 ticks, 100+40 rows, 24ms wall
  ok  - bounded tick keeps its cursor and resumes without losing rows
  ok  - empty logs and empty windows are harmless

== RESULT: 8 passed, 0 failed ==
```

（先在同一验证器 `43707` 上跑过一次完整链，同样 `RC=0`、0 `NOT OK`；日志 `/tmp/gap034-kvfix-gate/test-unit.log`。）

### 4.4 `tests/backtest.py` 全量 + 基线重跑对比

- 修复树：全新独立 worker `127.0.0.1:8985`（本分支代码，独立 D1 state `state-8985`，schema→seed 后未被其他测试触碰），`python3 tests/backtest.py --mode local --no-reseed --base http://127.0.0.1:8985` → **1004/1004**，`RC=0`，0 FAIL。日志 `/tmp/gap034-kvfix-gate/backtest-fixed-fresh.log`，JSON `/tmp/gap034-kvfix-gate/backtest-fixed-fresh.json`。
- 同步基线：从本隔离仓 `git worktree add --detach /tmp/gap034-kvfix-gate/base-wt 26038669`，同配置模板、全新 D1 state `state-8984` 的 worker `127.0.0.1:8984`，同命令 → **1004/1004**，`RC=0`，0 FAIL。日志 `/tmp/gap034-kvfix-gate/backtest-baseline.log`，JSON `/tmp/gap034-kvfix-gate/backtest-baseline.json`。
- 一致性：两侧 `total/passed/failed/skipped = 1004/1004/0/0`，`fail=[]`、`skip=[]`；对 1004 条 `pass[].name` 逐项比较**完全一致**（0 差异，0 重复）。`detail` 字段含运行期随机值（时间戳、token、session id、随机用户名），故按检查项名称+状态做等价比较。

修复树原始 tail（原样）：

```
  PASS channel-priority: undo succeeds :: {'success': True, 'message': '优先级已更新', 'data': {'revision': '36ca4dc49296a0457bc0026547888ad32d1b9e777db15c8c3c30631b5f5f2e3b', 'items': [{'id': 27, 'priority':
  PASS channel-priority: undo restores original priorities + revision :: prios={27: 300, 28: 200, 29: 100} rev_match=True
  PASS GET / serves dashboard :: 200

==> 1004/1004 passed. reports: /work/newapi-gap034-kvfix-20261130/reports/backtest-local.json
```

基线原始 tail（原样）：

```
  PASS channel-priority: undo restores original priorities + revision :: prios={27: 300, 28: 200, 29: 100} rev_match=True
  PASS GET / serves dashboard :: 200

==> 1004/1004 passed. reports: /tmp/gap034-kvfix-gate/base-wt/reports/backtest-local.json
```

说明：第一次固定树回测误用已被 gap032/033 e2e 写入过的 `state-8983`，得 969/1004（ redemption/mrl/channel-health 等受 prior state 影响）；为与「同步基线重跑」公平对比，两侧均在**全新 schema→seed state** 上重跑，结果如上。仓库内被回测覆盖写的 `reports/backtest-local.json/.md` 已 `git checkout --` 还原，不进入提交。

## 5. 边界与未做项

- 未改 `package.json:11`，新回归测试保持 standalone；未改订阅/支付实现、GAP-024/025/031/032 文件及其他 GAP 测试。
- 未 merge main、未部署、未触碰其他 lane 的 worker/D1/端口。
- 基线对比只比较回测检查项与状态；动态 detail（时间戳/随机串）按设计不同。

## 结论

§3 缺陷已修复：复现从 `relay/raw auth: true` 变为 `false`，HTTP 旧 key 在删除后返回 401；独立回归 6/6、相关套件全绿、`npm run test:unit` 全链 `RC=0` 且 0 `NOT OK`；`tests/backtest.py` 修复树与 `26038669` 基线均为 1004/1004 且检查项完全一致。所有门禁满足。

NEWAPI-GAP034-KVFIX-DONE
