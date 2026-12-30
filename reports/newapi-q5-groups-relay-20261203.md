# newapi — Q5 匿名分组 实施接力（段3 重建 / 段4 门禁）

- 分支：`migration/q5-groups-anon-20261203`（**仅分支**；主头 `migration/colab-20261126` 未写、未合）
- 主头基线：`migration/colab-20261126 @ 0066b1071d61234cd634dc70aef58dce008ebfbd`
- 接力起点：`55934b1`（段0–段2 已推：`src/groups.js` 公开组过滤 + `src/index.js` 鉴权门前分派，已鉴权分支逐字节不变）
- 段3 检查点：`8049f57`（`55934b1..8049f57`，3 文件 +277/−3）
- 本报告提交：`reports/newapi-q5-groups-relay-20261203.md`（docs-only，附在 `8049f57` 之上）

## 0 · Gate0（一次判定，无循环探针）

```
$ git config --global credential.helper "store --file=/work/credstage/.git-credentials"
$ GIT_TERMINAL_PROMPT=0 git ls-remote https://github.com/stickland1101/newapi.git \
                          refs/heads/migration/colab-20261126
0066b1071d61234cd634dc70aef58dce008ebfbd	refs/heads/migration/colab-20261126
RC=0
```

首次即 rc=0，主头 `0066b107` 与任务书逐字节一致 → 未触发 BLOCKED-ENV。凭据全程只经 helper 使用，
未 `cat` / `echo` / `ls` 凭据文件内容（`git push --dry-run` 亦无凭据回显）。

### 取树

- 独占目录 `/work/nq5-04a5a5`（随机后缀，非共享目录；首轮误入 `/work/newapi` 时发现该目录已被
  另一会话并发重写 sparse 集合与 HEAD，**立即弃用并另建独占目录**，未在其中留下任何产物）。
- `git init` + `git remote add origin` + `git fetch --depth=1 origin <branch>`（单分支、无 `--all`、无裸 refspec）
  + `git sparse-checkout init --cone` / `set public .github scripts tools tmp tests src reports`。
- 未使用 `git worktree add`、未 force-push、未触碰主头。
- 树头核对：`HEAD = 55934b12ef6fdd0395b07d78c9b799f7d4334cda`（= 任务书给定分支头），
  `ls-remote` 主头 `0066b107…`（= 给定值）。
- 段0 自证 push：`git push --dry-run origin migration/q5-groups-anon-20261203` → `Everything up-to-date`
  （rc=0，写入路径与凭据可用性成立，且不改远端）。

## 1 · 段3 重建（2510 PARTIAL 的丢失产物）

前置核对：`tests/test_q5_groups_anon.mjs` 不存在、`tests/backtest.py:2018` 仍断言 401、
`test:unit` 链段数 = 149 —— 与"段3 产物随租约丢失"一致，按 2510 规格重建。

| 文件 | 改动 | 说明 |
| ---- | ---- | ---- |
| `tests/test_q5_groups_anon.mjs` | 新增 265 行，12 用例 | 三面 + 门禁回归（见下） |
| `tests/backtest.py` | +13/−3（`2016-2029`） | 匿名断言由 `401` 改为 `200 + 公开组子集`，并保留已鉴权 `{ratio,desc}` 断言 |
| `package.json` | 1 行 | `test:unit` 末尾追加 `&& node tests/test_q5_groups_anon.mjs`，链 **149 → 150** 段 |

### 1.1 套件构成（12/12，rc=0）

| # | 面 | 用例 | 断言语义 |
| - | -- | ---- | -------- |
| A1 | 纯逻辑 | `parseUserUsableGroups` 容错 | 空/坏 JSON/非对象 → `{}`；组名 64 / 描述 128 截断 |
| A2 | 纯逻辑 | 内置公开子集 ∩ 已配置目录 | `default/svip/vip`，形状 `{ratio,desc}`，`desc` 与已鉴权面同源 |
| A3 | 纯逻辑 | 内部组不泄露 | `internal-x` / `team` 匿名不可见，已鉴权面仍可见（同目录两侧一致） |
| A4 | 纯逻辑 | `UserUsableGroups` 只收窄 | 声明 ∩ 配置；未配置名 `ghost` 被丢弃；管理员显式公开的 `internal-x` 才可见 |
| A5 | 纯逻辑 | 匿名 ratio 无用户级覆盖 | 匿名 `vip=0.5`（base）vs `vip` 用户 `0.2`（`group_group_ratio`） |
| B1 | 匿名 HTTP | `GET /api/user/groups` → 200 | `success=true`，键集 `['default','svip','vip']`，无 `internal-x` |
| B2 | 匿名 HTTP | 选项行收窄 | DB 内 `UserUsableGroups` 行生效 → 键集 `['default','vip']` |
| B3 | 匿名 HTTP | 坏凭据降级 | 伪造 session cookie / 坏 PAT → 200 公开子集（非全量、非 401） |
| C1 | 已鉴权 HTTP | payload == 前 Q5 表达式 | `deepEqual(响应 data, usableGroups(user.group_name \|\| 'default', maps))`，含内部组 → 全量目录 |
| C2 | 已鉴权 HTTP | 用户级覆盖仍生效 | `vip` 用户 `vip=0.2`、`team=1.1`；匿名侧仍 `0.5` |
| D1 | 门禁回归 | 其它 `/api/user/*` 仍匿名拒绝 | 12 个探针（self/aff/self-groups/2fa/checkin/fields/models/PUT setting/PUT self/POST groups/topup/aff_transfer）全 `401` |
| D2 | 接线 | 分派位置与注册 | `sub === 'groups' && method === 'GET'` 必须早于 `if (!user) return fail('unauthorized', 401)`；两个 `groups.*` 调用点；链段数断言 `== 150` |

`C1` 用"改动前的同一表达式"做等值对照（不是复制期望值），因此已鉴权面"逐字节不变"由测试持续钉住。

### 1.2 结果

```
$ node tests/test_q5_groups_anon.mjs
  PASS A1 … PASS A2 … PASS A3 … PASS A4 … PASS A5 …
  PASS B1 … PASS B2 … PASS B3 …
  PASS C1 … PASS C2 …
  PASS D1 … PASS D2 …
test_q5_groups_anon: 12 passed, 0 failed        (rc=0)
```

### 1.3 回测断言（`tests/backtest.py:2016-2029`）

```python
# Q5: 上游 router/api-router.go:91 把 GET /groups 挂在公开 userRoute（无 UserAuth），
# 匿名 caller 的 id=0 → service.GetUserUsableGroups("") 只回公开白名单。
st, gnoauth, _ = req('GET', base + '/api/user/groups')
ana = gnoauth.get('data') if isinstance(gnoauth, dict) else None
check('user/groups anonymous -> 200 with public group subset only',
      st == 200 and isinstance(ana, dict) and bool(ana)
      and set(ana).issubset({'default', 'vip', 'svip'})
      and all(isinstance(v, dict) and 'ratio' in v and 'desc' in v for v in ana.values()),
      str(st) + ' ' + str(gnoauth)[:200])
```

- 该块前一步已把 `group_ratio` 复位为 `{default/vip/svip: 1}`，故匿名子集恰为三内置组；断言写的是
  **子集关系 + 非空 + 形状**，不硬编码顺序或数量。
- 已鉴权断言 `user/groups returns {group:{ratio,desc}} map` 原样保留（未放宽）。
- 语法自证：`python3 -c "import ast; ast.parse(open('tests/backtest.py').read())"` → OK。
- **未实跑 live 回测**：本容器无 `node_modules` / `wrangler`（`command -v wrangler` 空），无法起
  `wrangler dev --local`；同一断言语义已由 in-process D1 的 `B1/B2/B3 + C1` 覆盖（真路由、真 SQL）。
  记为 **NOT-RUN-ENV（环境缺件）**，不冒充已跑。

## 2 · 段4 · 全量链双侧对照（同树，149 vs 150）

方法：串行逐段执行 `package.json` `test:unit` 的全部段，记录 `rc / ms / skip`，产物为向量 TSV
（`tmp/q5_chain_runner.mjs`，detached + 有界轮询；两侧**同工作树**，仅"是否包含 Q5 新段"不同）。

- `BASE149`：链去掉第 150 段（`exclude test_q5_groups_anon`）→ 149 段
- `CAND150`：完整链 → 150 段
- cone 已扩到 `public/.github/scripts/tools/tmp`：**两侧 ENOENT = 0**（2510 首轮 `TOTAL=150 FAIL=9`
  全为 `scripts/public/tools` 缺件所致，本轮不复现）

| 侧 | 段数 | PASS | PASS-partial | SKIP | FAIL | FAIL 集 | 耗时 |
| -- | ---- | ---- | ------------ | ---- | ---- | ------- | ---- |
| BASE149（同树，去 Q5 段） | 149 | 144 | 2 | 3 | **0** | `∅` | 678s |
| CAND150（分支，含 Q5 段） | 150 | 145 | 2 | 3 | **0** | `∅` | 529s |

- 恒等式：144+2+3 = 149，145+2+3 = 150，**两侧均成立**。
- 前 149 段 **rc 向量逐位相同**（`diff` 行数 = 0）；唯一差异 = 新增第 150 段 `rc=0 PASS 5671ms`。
- **候选侧新增 FAIL = 0**；FAIL 集对称差 = `∅`。
- 非 PASS 段（两侧同集，均为环境性 SKIP，非本刀引入）：
  - `64` `test_dashboard_billing.mjs` — PASS-partial（部分 E2E 断言需 `BILLING_E2E_BASE`）
  - `116` `test_subscription_payment.mjs` — SKIP（`74 skipped (SKIP-ENV)`，无 live 计费环境）
  - `120` `test_gap032_route_matrix_e2e.mjs` — SKIP（`$GAP_E2E_BASE` 未注入）
  - `121` `test_gap033_topup_matrix.mjs` — PASS-partial
  - `122` `test_gap033_topup_matrix_e2e.mjs` — SKIP（`$GAP_E2E_BASE` 未注入）
- 工件：`reports/artifacts/q5-relay-20261203/vec_base149.tsv|.json`、`vec_cand150.tsv|.json`
  （列：label / 段号 / rc / ms / kind / 命令 / 输出尾 3 行）。

## 3 · 段4 · 回滚等价（revert 段2 后树 == 段0 树）

在第二个独占目录 `/work/nq5rev-25e586`（独立 checkout，不动主工作树）上执行：

| 项 | 值 |
| -- | -- |
| 段0 树 `5a3d09b^{tree}` | `64708fe6bb00628152fc7ee95d3dcf72324d8128` |
| 段0 `src` 子树 | `13f18c19fcd378e97fb3cf6ec7b5a3fce48846e7` |
| 段3 头 `8049f57^{tree}` | `84eabba499ff06e53fd3a7f2889a82a9bb02b042` |
| 段3 头 `src` 子树 | `8381e78164a4e14693b4b7ec6d275e988e9670ab`（= 段2 特性在位） |
| `git revert --no-commit 55934b1` | **rc=0，无冲突**（3 文件改动：report / `src/groups.js` / `src/index.js`） |
| 回滚后 `git write-tree` | `e7df0c0edd4e770fc9561d462124cedbac140fa1` |
| 回滚后 `src` 子树 | `13f18c19fcd378e97fb3cf6ec7b5a3fce48846e7` = **段0 同值（逐字节）** |
| `git diff 5a3d09b -- src` | **0 字节** |

残余差异只允许段3 的测试产物，实测恰为三项（`git diff --name-status 5a3d09b`）：

```
M	package.json                  (1 行：链注册)
M	tests/backtest.py             (+13/−3：匿名断言)
A	tests/test_q5_groups_anon.mjs (265 行)
```

即：**回滚段2 后 `src/**` 与段0 逐字节等价**，未留死代码、未留半截分派；非 `src` 差异全部是段3 测试工件。

**消融（非空跑证明）**：在回滚树上跑 `node tests/test_q5_groups_anon.mjs` → `rc=1`
（`publicGroups` 等导出不存在，ESM 导入即失败）。说明 12 条用例对段2 改动**真敏感**，不是恒真断言。

## 4 · 合入登记（串行点）

- 本刀**不合入主头**。合入排在 **Q1 之后串行**执行（避免两条 lane 同时改 `src/index.js` 的
  `handleUser()` 分派区、以及 `package.json` 的 `test:unit` 链行冲突）。
- 并入时预期：`--no-ff` 双父合并；冲突面 = `package.json` 链行（Q1 若也加段则取其后再串 1 段，段数 = 149+Q1+1）
  与 `src/index.js` 分派区（Q1 若未触及 `groups` 分派则零冲突）。
- **链行串行登记点**（本刀唯一"顺序敏感"改动）：`package.json` `scripts["test:unit"]` 末段之后追加，
  即 `… && node tests/test_reasoning_effort.mjs && node tests/test_q5_groups_anon.mjs`。
  合入顺序若为 Q5 → Q1，则 Q1 的段应追加在 Q5 之后；反序同理。**只允许追加，不允许重排**（保 rc 向量可比）。
- 合入后需复跑：`npm run test:unit`（期望 `N+1` 段、FAIL=0）+ `tests/backtest.py` live（需 wrangler 环境）。

## 5 · 与上游对齐复核（段1 结论回顾，未改）

`GET /api/user/groups` 匿名可达性、匿名 id=0 语义、`UserUsableGroups` 公开白名单、
"白名单 ∩ `GroupRatio`"过滤、匿名 ratio 不套用户级覆盖 —— 五点在段2 已实现且由 A1–A5 / B1–B3 / C1 钉住；
`-:`/`+:` 特殊组、`auto` 合成组仍为本刀**范围外**（未扩面）。

## 6 · 纪律自证

- 第一动作 = bash（Gate0），一次判定 rc=0，无循环探针。
- 凭据只经 `credential.helper`（staging store 文件）静默使用；全程无凭据内容读取/回显。
- 独占目录 + 稀疏 cone；未用 `--all`、未用 `worktree add`、无 force-push、**主头零写入**（仅 `ls-remote` 只读）。
- 长命令（两条全量链、revert 目录准备）均 **detached（`setsid nohup`）+ 有界轮询**，每段 300s 上限。
- 未写主头；本分支新增 3 提交（`8049f57` 段3 + 本 docs 提交 + 推送后核对）。

## 7 · 结论

| 项 | 结果 |
| -- | ---- |
| Gate0 | PASS（rc=0，主头 `0066b107` 命中） |
| 段3 重建 | PASS（12/12 rc=0；回测匿名断言已改；链 149→150） |
| 段4 全量链双侧 | PASS（149 vs 150 同树；rc 向量 149/149 相同；双侧 FAIL=0；新增 FAIL=0；ENOENT=0） |
| 段4 回滚等价 | PASS（revert 段2 → `src` 子树 == 段0 `13f18c19`；src diff 0 字节） |
| 回测 live | NOT-RUN-ENV（无 wrangler/node_modules），语义由 in-process 套件覆盖 |
| 主头 | 未写、未合（合入排 Q1 后串行） |

NEWAPI-Q5-GROUPS-IMPL-DONE