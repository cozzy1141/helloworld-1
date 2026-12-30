# newapi · oauth state-oracle 回测红 / CNB ci 998→1005 取证与修复（20261213）

- 分支：`fix/newapi-oauth-state-oracle-20261213`，基于 `origin/beta` = `origin/main` = `9484307`
- 标记：`NEWAPI-OAUTH-STATE-20261213-DONE`
- 隔离目录：`/work/newapi-oauth-state-20261213`；临时区 `/tmp/lane-oauth-state-20261213/`
- 凭据纪律：clone 用 `git -c credential.helper='store --file=/work/gitcred-stage/.git-credentials'`；**全程未读取/打印任何 secret 值**，未改 `cnb-keys`，未绕过 `deploy_preflight.sh`。本报告只出现变量名。

## 1. 结论先说

| 判定 | 结果 |
|---|---|
| 根因类型 | **测试环境差异**，不是代码回归 |
| 是不是 9484307 引入 | 不是。该提交只把 `secret(env)` 从 `env.JWT_SECRET \|\| 'dev-…'` 换成 `jwtSecret(env)`，在 `ENVIRONMENT=local` 下两者返回**同一个** dev 兜底字面量（语义等价，见 §2.3） |
| 是不是 state 校验行为变了 | 没有。state 签发/验签代码自 `1f67a02`（v1.13.0 GitHub OAuth）后未被改动，oracle 函数同样 |
| “期望 400 收到 302” | **在本提交上不可复现，也不是 CI 实际红点**。本仓库 oauth 路径没有任何 302：garbage/伪造 state 一律 `400` + 无 `Set-Cookie`（§2.4） |
| 真正的 7 条 FAIL | 回测 oracle 与本地 Worker **用了两把不同的 HMAC 密钥**（签到/session/oauth state 三条签名比对类断言），失败详情是 `none`，与 status code 无关 |
| 修复后 | 本地全套件 **1006/1006 PASS**（新增 1 条断言，见 §3） |

复现证据（同一台机、同一 commit、同一套件）：

```
本地干净跑（oracle 与 Worker 同密钥）：  1005/1005 passed
本地导出 JWT_SECRET 给 oracle 进程：      998/1005 passed   ← 与 CNB 构建 cnb-eun-1k9mkpjta 数字完全一致
失败的 7 条：
  FAIL oracle verifies session signature
  FAIL self uid == oracle uid
  FAIL oauth state: oracle verifies HMAC signature
  FAIL oauth state: purpose bound
  FAIL oauth state: carries aff + redirect_uri
  FAIL oauth state: nonce unique
  FAIL oauth callback: oracle verifies session
```

注意：这 7 条里**没有一条**是 state 拦截断言。`oauth callback: bad state rejected (400)`、
`missing code rejected (400)`、`oracle rejects tampered signature` 三类安全断言在有/无该环境差异时**都 PASS**。

## 2. 根因证据链

### 2.1 差异点：`imports:` 把 JWT_SECRET 灌进每个 stage 的进程环境

- `.cnb.yml`：`imports: https://cnb.cool/stickland.top/cnb-keys/-/blob/main/envs.yaml` 是 **pipeline 级**字段，
  变量透传到所有 stage（含 `ci / 本地回测`）。
- `.github/workflows/deploy.yml`：secret 是 **per-step** 映射。`ci` 的「本地回测」step 只映射
  `ADMIN_PASSWORD`；`JWT_SECRET` 只在 `deploy-production / 部署` step 里映射。
  ⇒ 同一 commit，GitHub ci 绿、CNB ci 红，差异恰好是这个变量（变量名，不含值）。

### 2.2 关键事实：`wrangler dev --local` 不把进程环境变量绑定给 Worker

本机实测（未涉及真实密钥）：

```
# 以 JWT_SECRET=probe-jwt-secret-not-a-real-value 作为 wrangler dev 的进程环境启动，
# 且 ENVIRONMENT=local（--var），不带 --var JWT_SECRET
GET /api/oauth/state  → 用 probe 值验签 = False；用 dev 兜底字面量验签 = True
```

即：`wrangler dev --local` 的 secret 只来自 `.dev.vars`（本仓库无 `.dev.vars`），进程环境变量**不透给 Worker**；
Worker 按 `src/jwt_secret.js` 的 `ENVIRONMENT != production` 分支用 `dev-only-insecure-secret-change-me`。

而 `tests/backtest.py` 的 oracle 从**自己的进程**取密钥：

```python
secret = os.environ.get('JWT_SECRET', 'dev-only-insecure-secret-change-me')
```

CNB 下 ⇒ Worker 用 dev 兜底、oracle 用生产 JWT_SECRET ⇒ 所有「验签型」断言必然红。
这正是 `.cnb.yml` 里 `--var ENVIRONMENT:local` 注释所期望的「本地回测走 dev 兜底密钥」，
只是漏掉了「回测进程也必须没有 JWT_SECRET」这一半。

### 2.3 不是 9484307 的回归

```
git diff 482e6e2..9484307 -- src/auth src/index.js | grep oauth/secret
-function secret(env) { return env.JWT_SECRET || 'dev-only-insecure-secret-change-me'; }
+function secret(env) { return jwtSecret(env); }        (×2: index.js / auth/oauth_supplement.js)
```

`jwtSecret(env)` 在 `ENVIRONMENT=local` 且无 `JWT_SECRET` 绑定时返回 `DEV_FALLBACK_SECRET`
（与旧表达式同值）；只有 `ENVIRONMENT=production` + 缺密钥才 throw（fail-closed）。
且：`git log -S "signOAuthState" / "verifyOAuthState"` → 最后一次改动是 `1f67a02`；
`git log -S "oracle_verify_oauth_state"` → 同为 `1f67a02`。**state 校验逻辑与 oracle 均未被 9484307 触碰。**

### 2.4 “302 redirect”假说被否证

- 全仓 grep：oauth 相关代码里没有 `302` / 重定向返回；唯一的 `redirect(url, status=302)` 在
  `src/billing/http.js`（支付），oauth 路径不引用。
- 路由层：`GET /api/oauth/github` 的 state 失败是 `fail('OAuth state 无效或已过期…', 400)`；
  `GET /api/oauth/<provider>` 的 unified callback 是 `fail('State parameter is empty or mismatched', 403)`；
  `public/_redirects` 只有 3 条 200 重写，无 302 兜底。
- 实测（本地 Worker）：
  ```
  GET /api/oauth/github?state=garbage                        → 400, no set-cookie
  GET /api/oauth/github?code=x&state=garbage                 → 400, no set-cookie
  GET /api/oauth/github?state=<session purpose 伪造签名>      → 400, no set-cookie
  ```
- 因此结算口径：任务描述里的「期望 400 invalid_state/state_mismatch，实际 302 redirect」与
  `9484307` + `tests/backtest.py` 的实际断言不符（套件断言的就是 400，且 Worker 返回 400）；
  CNB 真实红点是上面 7 条 oracle 比对。**未按“把断言改成接受 302”处理——那条分支根本不存在。**

## 3. 改了什么（3 个文件，零安全弱化）

1. `.cnb.yml` · `ci / 本地回测` stage
   ```yaml
   script: env -u JWT_SECRET python3 tests/backtest.py --mode local --base http://127.0.0.1:8787
   ```
   显式把 `imports` 注入的 JWT_SECRET 从**回测进程**里移除，让 oracle 与本地被测 Worker 使用同一把
   test-only 兜底密钥；并就地写明原因、GitHub/CNB 差异、以及“断言零弱化”。
   不采用 `--var JWT_SECRET:"$JWT_SECRET"` 方案：那会把生产密钥落到 runner 的命令行/进程参数里，
   违背“不打印/不外泄 secret”，也会让本地回测变成生产密钥的下游消费者。

2. `tests/backtest.py` · 新增 `diagnose_signing_key()` / `hint()`
   - local 模式下若**本进程有 JWT_SECRET 且 `.dev.vars` 未声明该键**，启动即打印一行 `WARN`，
     说明“oracle 与 Worker 密钥不一致”，并只给变量名/文件名（不含值）。
   - 6 条 oracle 断言的 detail 追加同一诊断，失败信息从无用的 `none` 变成可直接行动的说明。
   - **不降级任何断言**：新增诊断只在失败时附加文本，判据仍然是 `oracle is not None and …`。

3. `tests/backtest.py` · 新增 2 条**更强**的安全断言（local + online 各一条）
   ```
   oauth callback: bad state issues no session cookie        'newapi_session=' not in set-cookie
   oauth callback (online): bad state issues no session cookie
   ```
   这就是“302 若是带 error 参数的安全重定向则等价”这一契约的**可执行版本**：不管状态码是 400、
   还是未来某人改成 302+error，只要**没有建 session**就仍安全；一旦建了 session 立刻红。
   本次实测该断言以 `400 + no set-cookie` 通过。

## 4. 安全断言论证（未削弱）

- HMAC 验签仍然强制：`oauth state: oracle verifies HMAC signature` 用 Python `hmac` 独立复算；
  唯一变化是 local 回测的密钥统一为仓库公开的 **test-only** 兜底字面量。该字面量本来就是
  `ENVIRONMENT=local` 下 Worker 实际使用的值，**不是生产密钥**，也没有被写进任何断言。
- 伪造/不匹配 state 仍被拦：`state=garbage`、session-purpose 伪造签名均为 `400`，且新增断言证明
  **不建 session**；`oracle rejects tampered signature` 仍 PASS。
- 生产不会被这条测试密钥影响：`ENVIRONMENT=production` 时 `jwtSecret()` 对缺失/空白 JWT_SECRET
  fail-closed（throw），deploy 前还有 `scripts/deploy_preflight.sh` 守卫；本次未改 `src/**`。
- 线上回测（`deploy-production / 线上回测`）保持注入 JWT_SECRET：那边要验的正是**部署后的真实密钥**，
  与本地回测的诉求相反，故**未**改动。

## 5. 测试结果

| 运行 | 命令 | 结果 |
|---|---|---|
| 基线（oracle 与 Worker 同密钥） | `env -u JWT_SECRET python3 tests/backtest.py --mode local` | **1005/1005 PASS** |
| 复现 CNB 红（oracle 独立拿 JWT_SECRET） | `JWT_SECRET=<random> python3 tests/backtest.py --mode local` | **998/1005**（7 FAIL，与 CNB 数字/条目一致） |
| 修复后 · CI 同构（Worker 启动时进程内有 JWT_SECRET，回测按新 stage 命令） | `env -u JWT_SECRET python3 tests/backtest.py --mode local` | **1006/1006 PASS** |
| 诊断有效性（人为制造差异） | `JWT_SECRET=<random> python3 …` | 1 条 `WARN` + 6 条 FAIL 均带签名不一致说明（999/1006），**失败未被掩盖** |
| 单元测试 key 相关 | `node tests/test_jwt_secret_wiring.mjs`（有/无 JWT_SECRET 两种环境） | 18/18 PASS ×2 |

oauth 相关用例（共 23 条）全部 PASS，含：

```
oauth: config exposes githubClientId
oauth state: 200 + success / data is raw string / oracle verifies HMAC signature
oauth state: purpose bound / carries aff + redirect_uri / nonce unique
oauth state: nonce makes states unique
oauth callback: 200 + success / created=1 / returns new user id / session cookie issued
oauth callback: oracle verifies session
oauth callback: repeat login created=0 / same user id
oauth aff: inviter aff_count +1 / aff_quota +100000
oauth callback: bad state rejected (400)
oauth callback: bad state issues no session cookie          ← 新增
oauth callback: missing code rejected (400)
oauth state: oracle rejects tampered signature
```

剩余失败：**0**（1006/1006）。无 SKIP。

## 6. 分支

- 分支：`fix/newapi-oauth-state-oracle-20261213`（只推分支，不合入）
- 基线：`948430774af85e3c29f955c77b32af148f5996b8`（origin/beta = origin/main）
- 头提交见 `git log -1 --format='%H %s'`（推送后与 `origin/fix/newapi-oauth-state-oracle-20261213` 一致）

## 7. 给下游 deploy 的可执行结论

CNB ci 变绿的**唯一**必要改动就是 §3.1 这一行（`.cnb.yml`）。若希望**不改 CI 配置**也自愈，
另一个等价做法是在 `ci / 本地搭建 D1 + 启动 Worker` 里把 `.dev.vars` 的 `JWT_SECRET` 写成
test-only 值并让回测读到同一个值——但那需要把值落盘到构建目录，安全性不如 `env -u`，
故本次采用 `env -u`。部署侧 preflight/secret 注入链路未做任何改动。
