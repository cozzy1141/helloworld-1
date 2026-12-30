# newapi 线上回测 admin 登录失败 — seed 未更新已存在 admin 的密码

## 现象
- CI run 47827716978（main @ 8f0595a）attempt 2：`deploy-production` 走通 [1/5]–[4/5]，Worker 已上线；败在最后一步「线上回测」，首因 `FAIL admin login success :: 用户名或密码错误`，其后全是连锁 unauthorized。
- 同 job 里 `python3 scripts/seed.py --remote --admin-password "$ADMIN_PASSWORD"` 明明报了 "seed done. admin / demo users ready."。

## 根因（已证实）
- `scripts/seed.py: build_sql(admin_password, reset=False)` 默认用 `INSERT OR IGNORE INTO users ...`。生产 D1 已存在 id=1 的 admin 行，INSERT 被静默忽略，密码从未被更新；而线上回测用 CI secret `ADMIN_PASSWORD` 登录，于是报用户名或密码错误。
- 哈希方案不是原因：`scripts/seed.py` 的 `pbkdf2()` 与 `src/lib.js:30,47,50` 的 `hashPassword`/`verifyPassword` 完全一致（PBKDF2-SHA256、100000 次、`pbkdf2$iters$saltHex$hashHex`）。
- `deploy.yml:96` 的 seed 调用不带 `--reset`（带 `--reset` 会清空全部用户/日志/token，不可用于生产）。

## 修法（仅 scripts/seed.py，+25/−5）
- 非 `--reset` 时，admin/demo 两行改用 upsert：`INSERT INTO users ... ON CONFLICT(id) DO UPDATE SET password_hash=excluded.password_hash, updated_at=excluded.updated_at`。只更新密码哈希与 updated_at，不动生产用户的 quota、role、aff_code 等其他字段。
- `--reset` 路径不变（先 DELETE 全表，再 `INSERT OR REPLACE`）。
- redemptions 两行不变（仍 `INSERT OR REPLACE` / `INSERT OR IGNORE`）。

## 本地验证（控制面，/tmp/newapi-main，main @ 8f0595a）
- 本地 D1：`schema.sql` + `migrate.py --local` 后，seed 密码 A → 校验通过、错密码拒绝；再 seed 密码 B（模拟生产已存在 admin）→ 校验 B 通过、旧密码 A 失效，quota/role/aff_code/username 均未变；`--reset` 密码 C → 校验通过，用户数 2。
- `npm run test:unit` rc=0（131 个 passed 汇总，0 NOT OK）。
- 真正的线上验证在合入后的 CI：deploy-production 的 seed --remote 会把生产 admin 密码 upsert 成 CI secret，再由线上回测登录验证。

## 合入
- 分支 fix/admin-login-seed-20261208，fast-forward 合入 main（仓库无分支保护）。
