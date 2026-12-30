# GAP-034  remediation — 令牌补充项的 P1 降级修复

## 0. 审计上下文与判定

- 原始队列定义：`reports/upstream-gap-queue.md` GAP-034（upstream `QuantumNous/new-api @185e1e5`，`controller/token.go` / `model/token.go` / `middleware/auth.go`）。
- 上一轮报告：`reports/iteration-034-token.md`（路由已覆盖，但末尾仍把四项列为未关闭风险）；只读队列审计 `reports/queue-audit-20261129.md` 判为 **PARTIAL**。
- 本轮基线：隔离 worktree 起点 `origin/migration/colab-20261126` @ `6ebf3c3`（本地主工作区当时为 `50b1081`，有大量并行改动，未触碰）。
- **审计结论**：上一轮“路由层可用”成立，但四项残留风险均为实证存在，需修复后才能判 DONE：

| 风险 | 审计证据（修复前） | 判定 |
| --- | --- | --- |
| `key_full` 明文暴露 | `src/token_gap034.js` 的 `recordNewToken()` 把完整 `sk-` key 原样写入 `key_full`，`fullKeyOf()` 直接返回该列，`searchTokens()` 用 `substr(key_full, 4)` 做 LIKE；`tokenView()` 虽有 `assert.ok(!('key_full' in d))` 保护，D1 落库仍是明文 | **属实** |
| `accessed_time` 未更新 | `src/db.js` 只有 `createToken()` 经 `recordNewToken()` 写过一次；`reserveTokenQuota()` / `settleQuotaAtomically()` / `consumeTokenQuota()` / `release*()` 均无 `accessed_time` | **属实** |
| `model_limits_enabled` 未参与 relay 白名单 | `tokenView()` 返回该字段，但 relay 的 13 处调用一律用原始 `token.model_limits`，开关位从未参与判定 | **属实** |
| 硬删除保留策略 | `src/db.js deleteToken()`、`src/token_gap034.js deleteTokensBatch()`、`src/users/self_account.js`、`src/db.js deleteUserAdmin()` 均为 `DELETE FROM tokens`；schema 无 `deleted_at`。上游 `model/token.go` 的 `Token` 带 `gorm.DeletedAt`，`Delete()` / `DeleteTokenById()` / `BatchDeleteTokens()` 都是 GORM 软删除 | **属实（与上游不一致）** |

## 1. 上游复用取舍（不重复造轮子）

| 上游实现 | 采用情况 | 理由 |
| --- | --- | --- |
| `middleware/auth.go:696-700` + `middleware/distributor.go:603` 的 `token_model_limit_enabled` / `token_model_limit` 上下文判定 | **采用语义**：新增 `effectiveModelLimits()`（`src/model_limit.js:131`），在 `handleV1()` 认证后归一化一次（`src/index.js:5812`），复用已有的 GAP-035 `tokenModelAllowsModel()` 与既有 13 处调用点 | 上游 middleware 依赖 Gin context 与 Go map，CF Worker 无对应框架；只搬语义、不改所有调用点，避免重复实现匹配器 |
| `model/token.go` 的 `GetModelLimits()` 空串直接 `strings.Split` 导致“开关开+空列表拒绝一切” | **采用** | 与上游行为一致，作为 fail-closed 契约写入单测 |
| `model/token.go` 的 `gorm.DeletedAt` 软删除 | **采用**：新增 `tokens.deleted_at` + 索引，所有删除路径改为写入删除时间戳并禁用 token，所有读取路径排除已删除行 | 保留审计/额度/密钥元数据，符合上游与保留策略要求 |
| `Token.Key` 明文持久化 + `GetFullKey` 直接返回 | **不采用** | D1 备份、KV 缓存和日志都可能泄露完整 key；改为 AES-GCM 密封副本，**仅**在既有的显式取 key 路由（`GET /:id/key`、`POST /batch/keys`）解密返回，API 契约保持上游一致 |
| `common/setting/middleware/model` 中的 AES helper | **不采用（无可复用项）** | grep 上游 `185e1e5` 未找到可复用的 key_full 加密 helper；使用 Worker 自带 WebCrypto（HMAC 派生 + AES-GCM）实现，不新增依赖、不新增密钥轮换流程 |

## 2. 实际修改（只修四项实证缺失）

1. **`key_full` 不再落库明文**（`src/token_gap034.js:87,101,181,211,292,334,356,361`，`src/index.js:3382,3393,3460,3493`）
   - `sealKey()`：`enc:v1:` + 12-byte IV + AES-GCM 密文（base64）；AES 密钥由 `TOKEN_KEY_SECRET`（缺省回落 `JWT_SECRET`）经 HMAC-SHA256 域分离派生；`openKey()` 对称解密。
   - 新 token 写入密封值 + `key_search_prefix`（key 前 20 字符，与已展示的脱敏前缀一致）。
   - 精确搜索改走既有 `key_hash = sha256(full key)` 索引；通配符搜索改走 `key_search_prefix` / `key_prefix`，**不再对密文做 LIKE**，保留上游“整段 key 粘贴可搜”的体验。
   - 旧明文行在首次取 key 时由 `resealLegacyKey()` 原子条件更新（`WHERE key_full = ?`）改为密文；`batch/keys` 同样触发。
   - `tokenView()` 仍未返回 `key_full`；原有断言 `assert.ok(!('key_full' in d))` 保留未改。
2. **`accessed_time` 真正更新**（`src/db.js:237,252,277,291,314`）
   - `reserveTokenQuota()` / `consumeTokenQuota()` / `settleQuotaAtomically()` / `releaseTokenQuota()` / `releaseQuotaReservation()` 全部以 `nowSec()` 写入 `accessed_time`。
   - `hasTokenColumn()`（`:104`）用 `PRAGMA table_info(tokens)` 一次性探测，未升级的 fixture/DB 不会因缺列报错；生产 schema/migration 均有该列。
3. **开关参与 relay 判定**（`src/model_limit.js:131,140`，`src/index.js:241,5812`）
   - 关（`model_limits_enabled=0`）：返回空串 → 所有模型放行，即使库里残留旧列表；
   - 开且空列表：返回 `' '`（无可解析条目）→ 拒绝所有模型，等同上游 `GetModelLimitsMap()`；
   - 无该字段的历史调用（Playground 虚拟 token）：保持旧字符串行为，不静默放宽。
4. **软删除保留策略**（`schema.sql:78-88,182`，`scripts/migrate.py:93-101,294`，`src/db.js:98,183,193`，`src/token_gap034.js:334`，`src/cron_tasks.js`，`src/users/self_account.js`）
   - 新增 `tokens.deleted_at INTEGER`（NULL = 存活）与 `idx_tokens_deleted`；迁移项幂等、对旧行无破坏。
   - 单个/批量删除、用户自助注销、管理员删用户统一写 `deleted_at` + `status=2`，不再物理删行；重复删除返回 0，old KV 条目按 key_hash 失效。
   - 读路径：`db.js` 以 `isLive()` 在 JS 层过滤（兼容未迁移 fixture），`token_gap034.js` 查询加 `deleted_at IS NULL`，过期任务不碰已删除行；缓存命中也检查 `deleted_at`。

其余 GAP 文件（含 GAP-035 的测试文件）未修改；只新增自己的单测并把 suite 接入 `package.json` 的 `test:unit`，未删除任何既有断言。

## 3. 单测结果（逐项执行，均全绿）

| 命令 | 结果 |
| --- | --- |
| `node --test tests/test_gap034_remediation.mjs` | **6/6 passed**（密封落库、显式取 key、旧行重新密封+搜索、开关语义、accessed_time 全路径、软删除保留/隐藏/幂等） |
| `BASE=http://127.0.0.1:8977 node tests/test_gap034_token.mjs` | **19/19 passed**（原有黑盒断言全部保留并通过） |
| `node tests/test_model_limit.mjs` | **33 passed, 0 failed** |
| `node tests/test_gap035_model_whitelist.mjs` | **36/36 passed** |
| `node tests/test_gap052_auto_groups.mjs` | **10/10 passed**（billing fixture 用的是未迁移 tokens 表，验证了 `hasTokenColumn()` 的兼容路径） |
| `node tests/test_gap050_hotpath_cache.mjs` | **17/17 passed**（schema.sql 全量 fixture，KV/缓存失效无回归） |

## 4. fresh-D1 全量回测

- 隔离 worktree：`/work/gap034-remediation-wt`（分支 `gap034-remediation`，`node_modules` 从主工作区 symlink；wrangler 4.162.0）。
- `.dev.vars`：`GITHUB_OAUTH_MOCK=1`、`EMAIL_VERIFY_ENABLED=true`、`EMAIL_MOCK=1`，以及本地回测必需的 `JWT_SECRET`、`ADMIN_PASSWORD`、`COOKIE_SECURE=false`、`SSRF_ALLOW_PRIVATE_IP=true`、`SSRF_ALLOWED_PORTS=1-65535`。
- 全新 D1：`rm -rf .wrangler` → `wrangler d1 execute newapi-db --local --file schema.sql` → `scripts/migrate.py --local` → `scripts/seed.py --local --reset`。
- **wrangler 冷启动优化说明**：`scripts/migrate.py` 逐条调用 wrangler 会耗时数十分钟（本轮实测 20 分钟仍未跑完），因此按仓库既有惯例（见 `reports/iteration-untracked-20261128.md`），直接读取同一份 `scripts/migrate.py` 的 `TABLES/MIGRATIONS/INDEXES/DATA_MIGRATIONS` 常量，为全新库生成 47 条语句的单文件 `wrangler d1 execute --local --file`，**语义等价、幂等、未改动 migrate.py 行为**；随后确认 `key_search_prefix`、`deleted_at`、`idx_tokens_deleted` 均已落库。
- 服务：`wrangler dev --local --ip 127.0.0.1 --port 8977`（独立端口，未使用/干扰 8787 或其他会话实例）。
- 回测：`python3 tests/backtest.py --mode local --base http://127.0.0.1:8977 --no-reseed`
  - 结果：**1004/1004 passed，0 FAIL，0 SKIP**（`reports/backtest-local.json` / `.md` 为回测自动生成，已还原为基线内容）。
  - 首次尝试因 `.dev.vars` 缺少 SSRF 私网/端口放行，出现 99 条“base_url rejected: port … is not allowed”/mock upstream 不可达类 FAIL（902/1004）；补齐本地回测环境并重建全新 D1 后全部通过，判定为**环境前置问题，不是代码回归**。

## 5. 收尾

- 验证完成后已停止本会话的隔离 `wrangler dev`（8977），临时 `.wrangler` / `.dev.vars` 不提交。
- 提交范围仅上表所列 GAP-034 相关文件；`git pull --rebase` 后只推送本分支改动，不合并 main。

GAP-034-DONE
