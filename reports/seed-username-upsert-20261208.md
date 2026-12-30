# newapi 线上回测 admin 登录失败 — seed 按 id upsert 撞上用户名错位

## 现象
- CI run 47872347770（main @ 9a141a7）两次尝试：`ci` 全绿，`deploy-production` 走通部署，败在最后一步「线上回测」，首因 `FAIL admin login success :: 用户名或密码错误`，其后 86 个 FAIL 全是连锁 unauthorized。
- 同 job 里 `python3 scripts/seed.py --remote --admin-password "$ADMIN_PASSWORD"` 报 "seed done"，且第二次重跑同败，D1 读副本滞后已排除。

## 根因（已证实：生产 D1 只读核查）
- 生产 D1 共 178 用户，唯一 role=10 的行是 **id=1、username='collin'、status=1、deleted_at=NULL**（活着，未软删除）；**根本没有 username='admin' 的行**。
- `scripts/seed.py` 非 `--reset` 路径用 `INSERT ... VALUES (1,'admin',...) ON CONFLICT(id) DO UPDATE SET password_hash=...`：按 id upsert、只改密码，从不改用户名。每次部署都在静默改写用户自己的 'collin' 账号密码，而回测要登录的 'admin' 账号始终不存在。
- 上一刀 9a141a7（INSERT OR IGNORE → ON CONFLICT(id) upsert）只修了密码过期的一半，没修用户名错位。

## 修法（仅 scripts/seed.py 非 `--reset` 路径，+20/−13）
- admin/demo 两行改按 USERNAME upsert：`INSERT INTO users (username,password_hash,email,role,status,quota,aff_code,created_at,updated_at) VALUES ('admin',...) ON CONFLICT(username) DO UPDATE SET password_hash=excluded.password_hash, updated_at=excluded.updated_at`，demo 同理。
- 列清单里不再写 id：新行由 AUTOINCREMENT 分配 id；已存在的 'admin'/'demo' 行只刷新密码与 updated_at。
- 效果：保证 username='admin'（role 10）行存在且密码等于 CI secret；id=1 'collin' 与其他所有已存在行完全不动，部署不再改写用户自己的账号密码。
- `--reset` 路径不变（先 DELETE 全表，再 `INSERT OR REPLACE` id=1 'admin' / id=2 'demo'）；redemptions 两行不变；登录代码与回测均未动。

## 本地验证（控制面，/tmp/newapi-main，main @ 9a141a7，本地 D1）
- 预置生产形态：id=1 'collin'（role 10，密码 A，quota 777，aff COLLINKEEP）+ id=2 'someone'（密码 X，quota 12345）。跑新 seed（密码 B）后：'collin' 仍验 A、quota/role/aff 全未变；'someone' 未变；新建 'admin'（id=3，role 10）验 B、'demo'（id=4）验 DemoPass123；用户数 4。
- 再 seed（密码 C）：'admin' 验 C、B 失效，'collin' 仍验 A，用户数仍 4（无重复行）。
- `--reset`（密码 D）：恰好 2 行，id=1 'admin' 验 D、id=2 'demo' 验 DemoPass123。
- 密码校验用的仓库自身 `src/lib.js` 的 verifyPassword。`npm run test:unit` rc=0。
- 真正的线上验证在合入后的 CI：deploy-production 的 seed --remote 会新建 'admin' 行，再由线上回测登录验证。

## 附带提醒
- 用户自己的 'collin' 账号密码目前是 CI secret 的值（过去几次部署的 seed 把它覆盖了）。本修复让以后的部署不再碰它，但**不会**把它改回去：合入后请用户在网关 UI 里把 'collin' 密码改回自己的。

## 合入
- 分支 fix/seed-username-upsert-20261208，fast-forward 合入 main（仓库无分支保护）。CI run 号：待填。
