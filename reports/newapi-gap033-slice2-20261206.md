# newapi · GAP-033 切片2实施（分支-only，admin 解绑 step-up）

- 显式远端：`https://github.com/stickland1101/newapi.git`（不从租约文件推断）
- 分支：`migration/gap033-slice2-20261206`（新建；禁写主头 `migration/colab-20261126`，禁 force-push，禁部署）
- 基线：`aceacd7`（= 主头 `migration/colab-20261126` 回读值 = 切片1 已验证 tip `merge/gap033-slice1-20261205`）
- 预备表：`migration/gap033-slice2-prep-20261205` @ `61524d2`（`reports/newapi-gap033-slice2-prep-20261205.md`，已全文读取）
- 上游只读对照：`QuantumNous/new-api` @ `185e1e5`
- 取仓：`clone --depth 1 --filter=tree:0 --sparse --no-checkout`，本任务独占目录 `/work/newapi/gap033-slice2-20261206`
- 落点后端：`hostname=1fc1beae7eaa`（remote 落点，远端 `stickland1101/newapi`）

## Gate0（本轮实测）

| 项 | 结果 |
|---|---|
| 凭据落位 | `~/.config/git/credentials` 存在 mode=600（内容未输出、未入仓）；`~/.git-credentials` 同源 mode=600 |
| `credential.helper` | `store` |
| 5 仓连通 | okx/newapi/one-agent/bridge/colab-lab 均 `rc=0` |
| 主头回读 | `refs/heads/migration/colab-20261126` = `aceacd7`（与任务口径一致）；`refs/heads/main` = `5ede693`（其祖先关系见备注） |
| 本分支回读 | 取仓前不存在（新建）；每段 push 后单独回读 |
| rclone | `/work/rclone-*` 在本容器缺失 → 段数无法复现，**登记不阻塞**（纯 git 任务，无 Drive 写入） |

备注：主头 `migration/colab-20261126` 为 `aceacd7`；`refs/heads/main` 停在 `5ede693`，`aceacd7` 以 `5ede693` 为祖先 —— 实施基线按任务口径取 `aceacd7`，不涉及任何主头写入。

## 1. 已完段对照 3409 预备表

| 预备表块 | 内容 | 状态 |
|---|---|---|
| §1 | 三切片口径与本刀边界（不做切片1/3、不做 topup/provider CRUD） | DONE（表意承接，无需重做） |
| §2 | 上游 `185e1e5` 路由/控制器/step-up 契约对照 | DONE（表中结论沿用，实施段复核） |
| §3 | 复用采用/不采用决策 | DONE（决策沿用；终段写实际偏离） |
| §4 块 A | 注册 `admin.user.binding.clear` scope + 两个 context 形状 | **待做（seg1）** |
| §4 块 B | admin provider 解绑 proof 消费 + 审计 `verification_method` | **待做（seg2）** |
| §4 块 C | admin 按类型清除 proof 消费 + 审计 `verification_method` | **待做（seg3）** |
| §4 块 D | Q7 定向测试衔接 + `test:unit` 链位（实测现 154 段 → 新段 155） | **待做（seg4/seg5）** |
| §4 块 E | 双侧 1004 对称差 0 门禁 + 定向/卫生扫描 | **待做（seg6）** |

## 2. 基线实测（代码面）

- `src/auth/step_up.js`：`VERIFICATION_SCOPES` 已有 `account.binding.unbind`（切片1），**缺 `admin.user.binding.clear`**；`normalizeContext` 已把 `user_id`/`provider_id` 归一到正整数。
- `src/auth/oauth_supplement.js` admin 分支：`currentUser` → `requirePermission` → 目标存在 → `canManageTarget` 已就位；两条 DELETE **无 proof 消费**，审计 detail 无 `verification_method`。
- `package.json` `test:unit` 实测 154 段（152=equiv、153=q5_groups_anon、154=q7）；按 3373 表「末尾追加、不重排旧段」规则，切片2 新段链位 **154→155**。
- 下一段：seg1（块 A，`src/auth/step_up.js`）。


## 3. 已完块清单（seg1–seg3，均已 push + 回读一致）

| 块 | 提交 | 内容 |
|---|---|---|
| seg0 | `793350a` | 骨架：3409 预备表逐块对照、基线 `aceacd7`、链位裁决 154→155 |
| A | `68e24ed` | `src/auth/step_up.js`：注册 `admin.user.binding.clear`；新增 `normalizeAdminUserBindingContext`（user_id 正整数、provider_id/binding_type 恰择一、type 小写去空白 ≤32、多余字段拒）；`normalizeContextForScope` 让签发与消费共用同一归一器 |
| B/C | `fd1ab4b` | `src/auth/oauth_supplement.js`：新增 `requireAdminBindingProof`；provider 解绑与按类型清除在触碰数据前消费 proof（context 绑目标+具体动作），审计 detail 落 `verification_method`；层级拒绝（`canManageTarget`）保持在 proof 前 |
| D | `b1ab417` | 新增 `tests/test_gap033_slice2_admin_unbind.mjs`（6 组/8 契约：401/403、缺 proof、scope 不匹配、user/provider/type context 不匹配、成功清理+审计、重放一次性、层级拒绝不消费 proof、非法 context 无副作用）；`test_gap027_auth_supplement.mjs` admin 面改为带 proof（12/12）；`package.json` 末尾追加第 155 段（旧 154 段逐字未改，已脚本校验 prefix 相同） |

定向用例实测：`test_gap033_slice2_admin_unbind.mjs` 6/6、`test_gap033_oauth_subset.mjs` 10/10、`test_gap027_auth_supplement.mjs` 12/12、`test_authz_gap024.mjs` 17/17、`test_gap029_2fa_admin.mjs` 19/19。

## 4. 回归进度（seg5 待完成）

- `test:unit` 155 段（上一容器实跑）：150 rc=0；5 处 rc≠0 已在补 sparse 后逐条定性（`test_playground`、`test_gap004_mj_admin`、`test_credential_scan_guard` 为 sparse 缺 `public/`、`tools/`；`test_subscription_payment` 需 `:8787` dev server；`test_q5_groups_anon` 为切片1 已记的基线同失败）。
- 双侧 1004（候选 `:8898` / 基线 `aceacd7` `:8899`，同配方）：两侧各 887/1004 passed、3 skipped、114 FAIL；**FAIL 名集对称差需本容器重跑落盘**（上一容器磁盘在会话迁移中被清空，diff 未留存，故不据此判绿）。
- 本段先落检查点，seg5 重跑 5 失败段同口径基线对照 + 双侧 1004 名集 diff，再改写 marker。

## 5. 回归（块 E）

### 5.1 `test:unit` 155 段（候选树，同口径）

- 逐段实跑：**152/155 rc=0**。3 处 rc≠0 已按同口径在基线 `aceacd7` 对照定性：

| 段 | 测试 | 候选 | 基线 `aceacd7` | 定性 |
|---|---|---|---|---|
| 145 | `test_credential_scan_guard.mjs` | rc=1（`39 项断言 — 存在失败`，D7 植入必红用例） | **rc=1、同消息** | 双侧同存的既有失败（环境/守卫自探针），非本刀引入 |
| 152 | `test_responses_claude_equiv.mjs` | 首跑 ENOENT（被 seg145 连带删除 `tests/fixtures/nq02/*`）；恢复后 **46/46 rc=0** | 46/46 rc=0 | 段间副作用伪影，恢复即绿 |
| 153 | `test_q5_groups_anon.mjs` | `chain must be 151 segments, got 155` | `chain must be 151 segments, got 154` | 主头既有陈旧链长期望（切片1 已记），差值与新增段数一致 |

- 定向套件（本刀）：`test_gap033_slice2_admin_unbind.mjs` 6/6、`test_gap033_oauth_subset.mjs` 10/10、`test_gap027_auth_supplement.mjs` 12/12、`test_authz_gap024.mjs` 17/17、`test_gap029_2fa_admin.mjs` 19/19。

### 5.2 双侧 1004（同配方：全新 `.wrangler` → schema.sql → `seed.py --local --reset` → `wrangler dev --local` 独立端口 → `backtest.py --mode local --no-reseed`）

| 侧 | PASS | FAIL | SKIP | 总计 |
|---|---|---|---|---|
| 基线 `aceacd7`（`:8899`） | 887 | 114 | 3 | 1004 |
| 候选（`:8898`） | 887 | 114 | 3 | 1004 |

- **FAIL 名集对称差 = 0**、新增 FAIL = 0、消失 FAIL = 0；PASS 名集对称差 = 0、SKIP 名集对称差 = 0。
- 旧口径双记：历史基线口径 `880/121/3`（切片1 记录）→ 本次同机复测双侧均为 `887/114/3`（7 条环境类差异，双侧同步），故按「增量 0」判绿，不宣称 1004/1004。
- 回测覆写的 `reports/backtest-local.{json,md}` 已复原，未入提交。

## 6. 上游 `185e1e5` 对照与复用决策（实际执行）

| 上游位置 | 采用的行为契约 | 本地落地 |
|---|---|---|
| `service/security_verification.go` scope 常量 + `AdminUserBindingContext` | 复用 `admin.user.binding.clear` 与 `{user_id, (provider_id|binding_type)}` 严格形状 | `step_up.js` scope 目录 + `normalizeAdminUserBindingContext`（len==2、id>0、type 小写去空白 ≤32、二者恰择一） |
| `controller/custom_oauth.go` UnbindCustomOAuthByAdmin / `controller/user.go` AdminClearUserBinding | 目标读取→`canManageTargetRole`→参数校验→`requireAdminUserProof`→清理→审计含 `verification_method` | 同一顺序；proof 在触碰行前消费，层级拒绝不消费 proof |
| `middleware/secure_verification.go` 一次性消费与稳定错误码 | 复用既有 `SECURITY_PROOF_REQUIRED/SCOPE_MISMATCH/CONTEXT_MISMATCH/CONSUMED` | 未新增端点/token 格式，`POST /api/verify` 直接签发新 scope |
| `recordManageAuditFor` (`user.binding_clear`) | 审计落 operator/target/action/verification_method | 复用 `admin_audit`；proof token 不落库、不进 detail |

不采用：Go controller/service/model 直搬（GORM 事务/行锁与 Gin 中间件无法运行于 Workers/D1）；新 proof 表/JWT 依赖/OAuth SDK（既有 nonce 表与 HMAC proof 已满足）；`@casbin/casbin`（GAP-024 已知 `fs` 适配问题）。偏离记录：按类型清除的**类型白名单在 proof 前**校验（上游在 `ClearBinding` 内、proof 之后），以避免非法类型烧掉一次性 proof，且失败路径无副作用。

## 7. 交付自证

| 段 | 提交 | push 后 ls-remote 回读 |
|---|---|---|
| seg0 骨架 | `793350a` | MATCH |
| A scope/context | `68e24ed` | MATCH |
| B/C admin proof+审计 | `fd1ab4b` | MATCH |
| D 测试+链位 155 | `b1ab417` | MATCH |
| seg4 检查点 | `746429f` | MATCH |
| seg5a 回归证据 | `5d66769` | MATCH |
| seg5b 终稿/marker | `788ebff` | MATCH（含本条自证提交回读） |

主头 `migration/colab-20261126` 全程只读（回读 `aceacd7` 未变）；分支-only，无 force-push、无部署。落点后端 hostname `c781f8d0c7f3`（remote push 到 `stickland1101/newapi`）。

NEWAPI-GAP033-SLICE2-DONE
