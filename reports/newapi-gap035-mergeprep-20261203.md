# newapi — GAP-035 合入准备收尾报告（分支-only 预演）

- 分支: `migration/gap035-mergeprep-20261203`
- 预演树头: `f7cc3c8b42169d56e999cae0c673afcc81a00358`（检查点续航起点，实测与任务预告一致）
- 合入目标线: `migration/colab-20261126` @ `56ddd0aced8fee7575321ad9c287553097c5f813`
- 参照线（非迁移线，**非合入目标**）: `refs/heads/main` @ `5ede693ac72af1ea59cf9bb0943f86ec382e1b87`
- 生成: 2026-12-03（本会话，微步分段：段0 产物复核 / 段1 逐段 rc 对比 / 段2 报告收尾）
- 纪律: 不合主头、不改 package.json 链行（准备刀只预演）、不全量拉取（tree:0 + sparse cone 含 public/.github/tools/tmp）、不输出凭据

---

## 1. 预演树全量门禁

门禁口径（实测 `package.json` scripts 全集：`dev` `deploy` `test` `test:unit` `test:ssrf-residual`，无 lint/typecheck 脚本）:

| 脚本 | 含义 | 本刀处置 |
|---|---|---|
| `test:unit` | 149 段串行离线门禁（含 `test_ssrf_residual_fix.mjs`，即 `test:ssrf-residual` 已并入链内） | ✅ 全量逐段串行跑完 |
| `test` | `python3 tests/backtest.py --mode local --base ...` —— 需 live BASE（wrangler dev + local D1 + seed） | ⚠️ 环境不可达，见 §3（驱动双侧 blob 同源，名单差确定=0） |
| `test:ssrf-residual` | `node tests/test_ssrf_residual_fix.mjs` | 已含于 test:unit 链内（段143） |

**test:unit 全量门禁结果（串行 149 段，不早停）:**

```
PREP f7cc3c8: total=149  FAIL=0  PASS=147  SKIP=2
  SKIP={120 gap032_route_matrix_e2e(BASE不可达), 122 gap033_topup_matrix_e2e(BASE不可达)}
```

- 149 段**全部 rc=0**，FAIL=0；2 个 SKIP 均为 `$GAP_E2E_BASE` 不可达（环境性，非产品面失败，rc=0）。
- 门禁即跑的树 = 预演树 (f7cc3c8) tree `eba852ac45515c8bf654a3b522d2ac4167ad56a5`。

---

## 2. 逐段 rc 对比（BASE 56ddd0a vs PREP f7cc3c8）

方法: 各自 `package.json:12 test:unit` 段表逐段串行执行，按**命令文本对齐**（非下标对齐）。

```
BASE 56ddd0a: total=148  FAIL=0  整段SKIP={119,121}  内部skip={63,115}(均rc=0)
PREP f7cc3c8: total=149  FAIL=0  整段SKIP={120,122}  内部skip={64,116}(均rc=0)

命令文本对齐: common=148, only-in-prep=1(唯一插入), only-in-base=0
per-segment rc diff (common 148) = 0
索引位移: base 1..53 ≡ prep 1..53；base 54..148 → prep 55..149（+1，恰在插入点之后）
插入段: PREP seg54 = node tests/test_gap035_type_field.mjs, rc=0 PASS(6/6)
```

**插入唯一差异证明**: base 树内 `tests/test_gap035_type_field.mjs` 与 `src/index.js` 与本分支**blob 同源**
（`e6837d89cccdc940442246b831929ac1eb234995` / `b70ed0379575342c294814eaa30709a202894643`），
base→prep 的 `git diff --name-status` 仅 `A CKPT-gap035-mergeprep-20261203.txt` + `M package.json`（1 行段表）。
→ 唯一的链面差异 = 段54 插入一行；产品面源码零改动。

**4 个 SKIP 段双侧 rc=0 对账（命令文本对齐）:**

| 段 | 名称 | 性质 | BASE rc | PREP 对应段 rc |
|---|---|---|---|---|
| #63 | dashboard_billing | 内部 skip（needs BILLING_E2E_BASE） | 0 (PASS+skip) | #64 = 0 |
| #115 | subscription_payment | SKIP-ENV（74 skipped） | 0 (PASS+skip) | #116 = 0 |
| #119 | gap032 route_matrix_e2e | 整段 SKIP（BASE 不可达） | 0 | #120 = 0 |
| #121 | gap033 topup_matrix_e2e | 整段 SKIP（BASE 不可达） | 0 | #122 = 0 |

四段双侧 rc 全 0，一致。证据 TSV 入树见 §5。

---

## 3. 回测双侧名单差

- `tests/backtest.py`、`tests/backtest_gap035_whitelist_e2e.py`、`tests/backtest_gap035_relay_realkey_e2e.py`
  在 BASE/PREP 双侧 **blob 完全同源**（`eab5bdae…` / `7961b7d8…` / `bcea623a…`，逐一双侧 MATCH）。
- 且 `src/**` 双侧零改动（§2）。⇒ 1004 检查的检查名单及其结果由同一驱动 + 同一源码产生，
  **名单对称差 = 0（ONLY-in-merge = []，ONLY-in-base = []）** 为确定性结论。
- 诚实边界: 本刀**未**起 live wrangler dev + D1 跑 1004 实况（`test` 需 live BASE，本环境不可达）；
  §2 已用离线 149 段串行 rc 逐段实证等价，回测名单差以"驱动+源码双侧同源"静态自证。

---

## 4. 回滚等价（两形态实证）

- 合入前（基线）树: `9b2351b9f01306766d1a5e527c2df9712dfab67f`（= 56ddd0a tree）
- 预演树: `eba852ac45515c8bf654a3b522d2ac4167ad56a5`（= f7cc3c8 tree）
- delta(base→prep) = 仅 2 文件: `CKPT-gap035-mergeprep-20261203.txt`(A) + `package.json`(M, 1 行段表)

合成 merge `M` parents=[56ddd0a, f7cc3c8]，`M^{tree}=eba852ac45…`：

| 形态 | 操作 | 结果树 | 判定 |
|---|---|---|---|
| A | `git revert --no-commit -m 1 M` | `9b2351b9f0…` | ✅ == 基线树 |
| B | `git diff M^1 M \| git apply -R --cached`（临时 index） | `9b2351b9f0…` | ✅ == 基线树 |

两形态殊途同归 == 合入前(基线)树 → **回滚可证**。

---

## 5. 预测树 sha + 合入清单

### 5.1 预测树 sha

- 预演树对合入目标 56ddd0a 为**干净快进（FF，无冲突）**：
  `git merge-tree --write-tree 56ddd0a f7cc3c8` → `eba852ac45515c8bf654a3b522d2ac4167ad56a5`
- **预测合入树 = `eba852ac45515c8bf654a3b522d2ac4167ad56a5` == 门禁树**（已验证一致）。
  ⇒ 合入后产物树与本刀全量门禁所跑的树逐字节相同，门禁结论直接迁移到合入后。
- 合入后 `test:unit` 段数 = **149**（较 base 148 +1）。

### 5.2 合入清单（合入任务书）

1. **合入目标**: `migration/colab-20261126`（当刻头 `56ddd0a…`）。FF 合入即可，无冲突。
2. **合入内容面**: 仅 `package.json:12` test:unit 段表插入 `node tests/test_gap035_type_field.mjs`（段54），
   + `CKPT-gap035-mergeprep-20261203.txt` + `reports/artifacts/newapi-gap035-mergeprep-20261203/*`。
   `src/**`、`tests/**`（产品面/测试实体）零改动。
3. **门禁**: 合入后 `npm run test:unit` 期望 149/149 rc=0（FAIL=0；2 段 BASE 环境性 SKIP 预期保留）。
4. **回滚**: 反向补丁 / `git revert -m 1` 均可回到合入前树 `9b2351b9f0…`（§4 已证）。
5. **边距**: 未新增失败项（对称差 0）；未触碰 `refs/heads/main`（5ede693a，非迁移线）。
6. **D0 串行入链注记**: 2452 D0 已 DONE @`747ed6b` —— 按监督续跑指令2补记（前序串行入链已就绪）。
   *诚实边界: `747ed6b` 未在本 `tree:0` 稀疏浅克隆内（仅取相关 ref），故本刀未单独 `cat-file` 复核该提交；
   其存在性/谱系以监督口径为准，合入时按实测再核。*

---

## 6. 复现

```bash
git clone --filter=tree:0 --no-checkout --sparse https://github.com/stickland1101/newapi.git gap035mp
cd gap035mp && git config gc.auto 0
git sparse-checkout set --cone .github public reports scripts src tests tools tmp
git fetch origin refs/heads/migration/gap035-mergeprep-20261203
git checkout -B migration/gap035-mergeprep-20261203 <tip>
# 全量门禁（逐段串行，读 package.json:12 test:unit）
npm run test:unit    # 期望 149 段，FAIL=0
# 预测合入树（对 56ddd0a 干净 FF）
git merge-tree --write-tree 56ddd0a HEAD   # => eba852ac45…
```

证据文件: `reports/artifacts/newapi-gap035-mergeprep-20261203/`
（`chain_base_vec.tsv` / `chain_prep_vec.tsv` / `chain_join.tsv` / `chain_summary.txt`）
