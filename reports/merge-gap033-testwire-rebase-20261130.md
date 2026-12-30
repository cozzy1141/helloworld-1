# GAP-033 test:unit 收口分支 rebase 合入与全量门禁报告（2026-11-30）

> 状态：**全绿**。只做 rebase、快进合入与门禁；不改实现（`src/**`、`tests/**`、`wrangler.toml`、`tests/backtest.py` 均未改），不合 main，不 force-push。GAP-033 的 N1 处置争议（SUBSET-DONE / NOT-APPLICABLE）本 lane 不裁决。

## 1. 独占检查与取分支（开工先做，实测）

- `git ls-remote --heads origin migration/colab-20261126 migration/gap033-testwire-20261130` 原文：

```text
e51eeaeeecff8f2cf84d4306e3fc5196c38f1b7f	refs/heads/migration/colab-20261126
16f09cc8b375359d53b96d4b27464b0d59e83c89	refs/heads/migration/gap033-testwire-20261130
```

- 主迁移分支现头仍为 `e51eeae`，未被他人推进；`git merge-base --is-ancestor 16f09cc e51eeae` → RC=1，现头历史不含本分支改动，**不是**「已合入，仅核验」情形，继续合入。
- 取分支只用浅单分支：`git clone --depth 200 --single-branch --branch migration/colab-20261126 --filter=blob:none <url> /tmp/gap033-rebase-20261130`；被合入分支用单 refspec remote `gapr` + `git fetch --depth 200 --filter=blob:none gapr`（只取 `refs/heads/migration/gap033-testwire-20261130`）。未全量 fetch、未无 refspec fetch；基线 worktree `/tmp/gap033-base-20261130` 在上述浅取之后才 `git worktree add --detach`。
- 串行纪律：本 lane 只处理 1311（`16f09cc`）；未触碰 1340（`0b22c98`）与 1364（`da009f1`）分支。共享 checkout `/work/newapi` 被其他 lane 推进，本轮全程使用隔离浅副本。

## 2. rebase 前后头、冲突与并集解法

- rebase 前目标头：`e51eeaeeecff8f2cf84d4306e3fc5196c38f1b7f`；被搬分支头：`16f09cc8b375359d53b96d4b27464b0d59e83c89`；实测 `git merge-base e51eeae 16f09cc` → `017f4a779e57ab80ac998c11cf1d0400780eb21d`。
- 实测命令：`git rebase --onto e51eeaeeecff8f2cf84d4306e3fc5196c38f1b7f 017f4a779e57ab80ac998c11cf1d0400780eb21d 16f09cc8b375359d53b96d4b27464b0d59e83c89`。重放两个提交：`1ff5535` `test(gap033): wire oauth subset suite into test:unit chain`、`9fa9d30639a969d08b2cca60356c6f030c05d4b0` `docs(gap033): record wired test:unit gate and DONE closure`。
- rebase 后头：**`9fa9d30639a969d08b2cca60356c6f030c05d4b0`**；父链 `9fa9d30 → 1ff5535 → e51eeae → 6ceadd3 → …`，随后本地快进到 `migration/colab-20261126`。
- **冲突清单：`package.json:11`（test:unit 链）一处，其他文件零冲突。** 首提交报 `CONFLICT (content): Merge conflict in package.json`；解为并集：取现头侧整条链（134 条命令，一条未删、一条未注释）并在链尾追加 gap 侧唯一新增命令 `node tests/test_gap033_oauth_subset.mjs`，得到 **135 条命令**。实测并集校验：结果链 == 现头链 + gap 侧相对共同基线的唯一增量；现头 134 条全数保留。
  - 两条 e2e 命令在现头侧已带 `$GAP_E2E_BASE` 实参（`test_gap032_route_matrix_e2e.mjs`、`test_gap033_topup_matrix_e2e.mjs`），采用现头较新形式；gap 侧基线旧形式被其自身更新形式替代，没有套件被删除或跳过。
  - 第二提交（报告文档）自动应用成功；全流程无 `UU` 残留，`git rebase --continue` RC=0。
- 相对 `e51eeae` 的落盘 diff：`package.json | 2 +-`、`reports/iteration-gap033-oauth-20261130.md | 61 +++++-`，合计 2 files / +61 / -2；**`src/**` 改动 0**。

## 3. 全量门禁（在 rebase 后头 `9fa9d30` 实跑）

### 3.1 环境前置（按 1338 / conv 1274 口径；值不落报告）

- `node_modules` 与 `external/tools` 用本机既有依赖软链（未提交）；`SKIP_FULL_BACKTEST=1 node tests/verify_subscription_payment.mjs --server` 生成一次性 `BASE` / `WRANGLER_VERIFY_PERSIST` / `VERIFY_ROOT` / `EPAY_KEY` / `CREEM_WEBHOOK_SECRET` / `STRIPE_WEBHOOK_SECRET` / `WAFFO_PUBLIC_KEY` / `WAFFO_PRIVATE_KEY`，只写入私有临时文件 `/tmp/gate-gap033-merge/test-env.sh`（chmod 600，未提交）。
- Worker `.dev.vars` 补齐 OAuth/邮件/限流/安全开关（仅变量名）：`GITHUB_CLIENT_ID`、`GITHUB_CLIENT_SECRET`、`GITHUB_OAUTH_MOCK`、`OAUTH_MOCK`、`EMAIL_VERIFY_ENABLED`、`EMAIL_MOCK`、`JWT_SECRET`、`COOKIE_SECURE`、`SSRF_ALLOW_PRIVATE_IP`、`SSRF_ALLOWED_PORTS`、`AUTH_RATE_LIMIT_ENABLED=true`、`MODEL_RATE_LIMIT_ENABLED`、`BILLING_MAINTENANCE_ENABLED`。
- 三个独立 `--persist-to` Worker：e2e `:8981`（`GAP_E2E_BASE`）、合入后回测 `:8985`、合入前基线 `:8986`（detached worktree `e51eeae`）；各自先 `wrangler d1 execute newapi-db --local --file=schema.sql` 再 `--file=<seed.sql>`（`scripts/seed.py::build_sql(..., reset=True)` 生成），启动后 `/` 均返回 200。无 `wrangler deploy`。

### 3.2 `test:unit`（135 条命令原链）

- 命令：`source /tmp/gate-gap033-merge/test-env.sh; npm run test:unit`。
- **RC=0**；`NOT OK` **0** 条、`not ok` **0** 条；`  ok  -` **2236** 条；`  skip -` **3** 条（既有设计内环境跳项：`BILLING_E2E_BASE` 未设 1 条 + epay 回调 2 条，非本轮删/跳套件）。
- 关键 suite 原文：`== 71/71 passed, 2 skipped`、`== 35/35 passed`、`GAP-013 re-audit: 7 passed, 0 failed`、`gap029 2fa admin: 19 passed, 0 failed`、`GAP-030: 22 passed, 0 failed`、`44/44 passed`、`7/7 passed`、`== RESULT: 17 passed, 0 failed ==`。
- 本轮新接入的收口用例原文：`GAP-033 OAuth subset (email binding state machine)` → 七条逐条 PASS（正常换绑 / 重放幂等 / 未登录与未知状态 / 未知 provider / 60s 重发等待 / 5 次错码锁定 / 邮箱已占用），`7 passed, 0 failed`，位于链尾。完整日志：`/tmp/gate-gap033-merge/test-unit.log`。

### 3.3 完整回测与合入前基线对照

- 合入后：`python3 tests/backtest.py --mode local --no-reseed --base http://127.0.0.1:8985` → **RC=0**，尾行 `==> 1004/1004 passed. reports: /tmp/gap033-rebase-20261130/reports/backtest-local.json`，`FAIL` 0、`SKIP` 0；日志 `/tmp/gate-gap033-merge/backtest-post.log`。
- 合入前基线（独立 worktree `e51eeae`）：同命令 `--base http://127.0.0.1:8986` → **RC=0**，尾行 `==> 1004/1004 passed. reports: /tmp/gap033-base-20261130/reports/backtest-local.json`，`FAIL` 0、`SKIP` 0；日志 `/tmp/gate-gap033-merge/backtest-base.log`。
- 逐项对照：两份 JSON 均 `total=1004 / passed=1004 / failed=0 / skipped=0`；按执行顺序取 1004 条 `pass[].name`，两侧**逐项、同序完全一致**，对称差 0、重复项 0；`fail` / `skip` 列表均空。未改 `tests/backtest.py` 或任何期望值。

## 4. 合入、落盘与边界

- push 前 `ls-remote` 回读仍为 `e51eeaeeecff8f2cf84d4306e3fc5196c38f1b7f`；`git push origin HEAD:refs/heads/migration/colab-20261126` → `e51eeae..9fa9d30  HEAD -> migration/colab-20261126`（RC=0，单次成功，无重试、无 force-push）；推后回读 `9fa9d30639a969d08b2cca60356c6f030c05d4b0`。
- 门禁过程中的 `reports/backtest-local.json/.md`、`tmp/`、依赖软链均已还原/清除，未随提交推送；本报告自身 commit sha 因自指不在正文内，在交付消息给出。
- 本任务只产生本报告一个小文本文件；未写 parquet、未写本地大文件；未打印任何凭据值；未裁决 GAP-033 N1 争议。

NEWAPI-MERGE-GAP033-TESTWIRE-REBASE-DONE
