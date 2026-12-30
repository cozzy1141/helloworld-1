# GAP-034 KV 修复 rebase 合入与全量门禁报告（2026-11-30）

> 状态：**全绿**。本 lane 只做 `migration/gap034-kvfix-20261130` → `migration/colab-20261126` 的 rebase 合入与全量门禁；不改实现（未手工修改任何 `src/**`、`tests/**`、`wrangler.toml`、`tests/backtest.py`），未改 `package.json:11`，不合 main、不部署、不 force-push、不碰 `migration/gap035-e2e-20261130`，不裁决 GAP-033 N1 争议。

## 1. 独占检查与分支实测

- 开工时 `git ls-remote origin refs/heads/migration/colab-20261126 refs/heads/migration/gap034-kvfix-20261130 refs/heads/migration/gap035-e2e-20261130` 实测：

| ref | sha |
| --- | --- |
| `migration/colab-20261126` | `5ba33c2334c55ab47783147022f6d044faccd52d` |
| `migration/gap034-kvfix-20261130` | `0b22c985d58b3e92d98cb76126e93c5b10274400` |
| `migration/gap035-e2e-20261130` | `da009f1ccf390c39c833ad67d9b03c0c7643b06c` |

- 主分支现头仍为 `5ba33c2`（与已核实的 conv 1383 结果一致）；GitHub compare 实测 `diverged`，`ahead_by=1 / behind_by=10`，`0b22c98` **不是**现头的祖先，故不属于「已合入、只核验」情形，继续合入。被合入分支远端仍存在，非空壳。
- 取分支方式：`git fetch origin <branch> --depth 1 --filter=blob:none` 分别浅取两条分支，随后为求实测共同基线加深到 30/60 层（仍带 `--filter=blob:none`）；全程在隔离 worktree（`/tmp/gap034-merge`、`/tmp/gap034-merge2`、`/tmp/gap034-base`）操作，`/work/newapi` 当前 lane 的未跟踪文件未被改动。
- 串行纪律：只处理本 lane 的 `0b22c98`；`da009f1` 未 fetch 内容、未 checkout、未推送。

## 2. rebase 合入结果

- 实测共同基线：`git merge-base 0b22c985 5ba33c2` → `26038669e37467f197628649567e1560309f78fe`（即 `0b22c98` 的唯一父提交）。
- 执行命令：`git rebase --onto 5ba33c2334c55ab47783147022f6d044faccd52d 26038669e37467f197628649567e1560309f78fe 0b22c985d58b3e92d98cb76126e93c5b10274400`（**未使用也不再尝试 `--ff-only`**）。
- 重放 1 个提交：`fix(gap034): revalidate cached tokens against D1 before auth` → 新 sha `f3774db`（父链 `f3774db → 5ba33c2 → …`）。**零冲突**，无 `UU` 残留，`git rebase` RC=0。
- patch-id 校验：`git show 0b22c98 | git patch-id --stable` 与 `git show f3774db | git patch-id --stable` 均为 `114a123578f73283d69a40f697706faecdfc719b`，即实现逐字等价搬运、无手工改码。
- 相对 `5ba33c2` 的落盘 diff 仅 6 个文件：`src/db.js`、`src/hotpath_cache.js`、`src/index.js`、`src/token_gap034.js`、`tests/test_gap034_kv_invalidation.mjs`、`reports/iteration-gap034-kvfix-20261130.md`（+492 / -52）。`package.json` diff 为空，`package.json:11` 的 `test:unit` 链与现头完全一致（一条命令未删、未跳过）。
- 源码核验：`src/hotpath_cache.js` 的 KV 命中后 D1 权威复核（`deleted_at` / `status`）、`src/token_gap034.js` 删除前 `invalidateTokenById(..., { strict: true })` 均随提交存在。

## 3. 全量门禁（按 `reports/merge-gate-20261130.md` 复现条件，在 rebase 后头实跑）

### 3.1 环境前置（仅变量名，值不落报告）

- 支付 stub/secrets：`SKIP_FULL_BACKTEST=1 node tests/verify_subscription_payment.mjs --server` 生成一次性 verifier（`BASE` / `WRANGLER_VERIFY_PERSIST` / `VERIFY_ROOT`）及 `EPAY_KEY`、`CREEM_WEBHOOK_SECRET`、`STRIPE_WEBHOOK_SECRET`、`WAFFO_PUBLIC_KEY`、`WAFFO_PRIVATE_KEY`，worker 侧另注入 `PAYMENT_API_BASE`、`PANCAKE_API_BASE`、`STRIPE_API_SECRET`、`WAFFO_API_KEY`、`PANCAKE_MERCHANT_ID_TEST`、`PANCAKE_PRIVATE_KEY_TEST`、`PANCAKE_WEBHOOK_PUBLIC_KEY_TEST`、`BILLING_MAINTENANCE_ENABLED=true`。
- `:8787` 合入后回测 worker、`:8991` e2e worker（`GAP_E2E_BASE` 按现头命令链显式传入）、`:8992` 合入前基线 worker（`5ba33c2` detached worktree）：各自独立 `--persist-to`，先 `schema.sql` 再 `scripts/seed.py::build_sql(reset=True)` 生成的 seed，启动后 `/` 均返回 200。
- OAuth / 邮件 / 限流 / 安全开关：`.dev.vars` 注入 `GITHUB_CLIENT_ID`、`GITHUB_CLIENT_SECRET`、`GITHUB_OAUTH_MOCK`、`OAUTH_MOCK`、`EMAIL_VERIFY_ENABLED`、`EMAIL_MOCK`、`JWT_SECRET`、`COOKIE_SECURE`、`SSRF_ALLOW_PRIVATE_IP`、`SSRF_ALLOWED_PORTS`、`AUTH_RATE_LIMIT_ENABLED=true`、`AUTH_RATE_LIMIT_MAX/WINDOW`、`MODEL_RATE_LIMIT_ENABLED`、`BILLING_MAINTENANCE_ENABLED=true`。全程未 `wrangler deploy`。
- 依赖：`node_modules` 与 `external/tools/node_modules/sql.js` 为 worktree 内未提交软链/本地安装，未进任何 commit。

### 3.2 `npm run test:unit`（现头 135 条命令原链，一条未删）

- 最终命令：`source <私有 env>; export GAP_E2E_BASE=http://127.0.0.1:8991; npm run test:unit`。
- **RC=0**；`NOT OK` **0**、`not ok` **0**、`  ok  -` **2236**、`  skip -` **3**（设计内跳项：`BILLING_E2E_BASE` 未设 1 条 + epay 订阅回调相对地址 2 条；与 1383 基线一致）。
- 关键 suite 原文：`== 71/71 passed, 2 skipped`、`== 35/35 passed`、`GAP-013 re-audit: 7 passed, 0 failed`、`gap029 2fa admin: 19 passed, 0 failed`、`GAP-030: 22 passed, 0 failed`、`PASS-FAIL 297 passed, 0 failed`、`PASS-FAIL 44/44 passed`、`GAP-032/033 e2e 10 passed / 0 failed`、`GAP-033 OAuth subset 7 passed, 0 failed`。
- 完整日志：`/tmp/gate-gap034/test-unit-final.log`。
- 首两轮红项逐条定性（均为环境，未改测试/代码，最终全绿）：
  1. `epay notify: TRADE_SUCCESS credits quota exactly once` → `database is locked: SQLITE_BUSY`（verifier D1 查询/写入并发锁），报错原文是 SQLite 锁而非断言失败；重建一次性 verifier D1、顺序启动 worker 后同用例转绿。
  2. `topup info reports compliance and channel state :: expected [false,false,false,false,false], got [false,false,false,false,true]`（第二轮复用已写脏的 verifier D1，compliance option 残留）；换全新 verifier 后同用例在**未改任何测试代码**前提下转绿。
  - 真回归：**0 条**；无删测试命令取绿。

### 3.3 GAP-034 专项 KV 回归（分支自带、未入 `test:unit` 链）

- `node tests/test_gap034_kv_invalidation.mjs` → RC=0，`6 passed, 0 failed`：显式 KV 删除后旧 key 在两个 auth 入口均 401、跨 isolate 陈旧快照不能复活已删 token、不能掩盖 D1 disable(status=2)、批量删除全量失效、正常缓存 token 不受权威复核影响、`KV.delete` 失败中止删除。日志 `/tmp/gate-gap034/gap034-kv-test.log`。

### 3.4 Backtest（合入后 vs 同步基线重跑）

| 运行 | worktree / base | 命令 | 结果 |
| --- | --- | --- | --- |
| 合入后 | rebase 后头 `f3774db` / `:8787` | `python3 tests/backtest.py --mode local --no-reseed --base http://127.0.0.1:8787` | RC=0，`==> 1004/1004 passed`；`fail=0 / skip=0` |
| 合入前基线 | `5ba33c2` detached / `:8992` | 同命令，`--base http://127.0.0.1:8992` | RC=0，`==> 1004/1004 passed`；`fail=0 / skip=0` |

- 两份 JSON 均 `total=1004 / passed=1004 / failed=0 / skipped=0`；按执行顺序取 1004 条 `pass[].name`，两侧**逐项同序完全一致**，对称差 0；日志中的 1004 条 `PASS/FAIL` 序列完全一致（`PASS`×1004、`FAIL`×0）。未改 `tests/backtest.py` 或任何期望值。
- 完整日志：`/tmp/gate-gap034/backtest-post.log`、`/tmp/gate-gap034/backtest-base.log`。

## 4. 交付与边界

- 本报告为本次合入唯一新增的跟踪文件；门禁产生的 `reports/backtest-local.json`、临时 env/日志、依赖软链均未提交。
- 只推 `migration/colab-20261126`；push 前回读、单次 push、推后回读在交付消息给出，不重试、不 force-push。
- 未写 parquet、未打印任何凭据值、未触碰其他 lane / 其他 GAP / main / 部署；`migration/gap035-e2e-20261130`（`da009f1`）未改动。
- 现头命令链中的 `$GAP_E2E_BASE` 是当前分支已有写法，本轮仅按该写法显式设置变量，不宣称任何“可选支持”改动。

NEWAPI-MERGE-GAP034-KVFIX-GATE-DONE
