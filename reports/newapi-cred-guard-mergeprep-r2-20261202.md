# newapi 凭证守卫收紧 r2 · 合入准备（分支-only，不推主头）

| 项 | 值 |
|---|---|
| 执行道 | `lane-cgmergeprep-r2-20261202T0525Z`（Colab 租约道 / 后端 **remote** = Colab pi-remote，workdir `/home/collin/newapi`，租约 `/work/newapi`，folderId 30） |
| 工作分支 | `migration/cred-guard-mergeprep-r2-20261202` |
| 基线主头 | `migration/colab-20261126 @ 314bb5c8afc0b7ade644483516f43d942eb69891`（开工/收尾两次 ls-remote 实测，未漂移） |
| 被测 r2 头 | `migration/cred-guard-tighten-r2-20261202 @ b808a7f87bf75c51081a79639d9a02f1575fd4a6` |
| 复验凭据 | `migration/cred-guard-r2-verify-20261202 @ 33d8578f`（1954，V1–V6 全 PASS） |
| 开工自证 | `0be3197`（UTC 2026-12-02T05:24:11Z，`reports/newapi-cred-guard-mergeprep-r2-20261202-ack.md`），已 push |
| 旧合入准备 | `migration/cred-guard-mergeprep-20261202 @ 1ec38e0`（1948，基于 r1 `c70f8dc`）**已作废**，本刀不复用（r1 缺三缺口修复） |
| 隔离区 | `/work/newapi/lane-cgmergeprep-r2-20261202T0525Z`（既有 tree:0 partial clone 的 `git worktree`，full checkout，非 raw clone）；主工作树 `/work/newapi` 未动 |
| 判定 | **PASS — 合入准备就绪（G1–G5 全 PASS，无阻塞项）** |

## 0. 口径与纪律

1. **分支-only**：本刀只写本分支；主头 `314bb5c` 与被测 `b808a7f8` 零写入（未提交、未合并、未 rebase 远端）。
2. **取树口径**：沿用既有 `promisor=1 / partialclonefilter=tree:0` 仓，仅 `git fetch --filter=tree:0 --no-tags <单个 refspec>`；未做 raw `git clone`、未做全量 `git fetch`、未改 `blob:none`。检出用 `git worktree add --no-checkout` 后显式 checkout（full checkout，避免 sparse 造成的 5 段假失败，1954 §V5 已登记该坑）。
3. **主头漂移门**：开工 `ls-remote` 与收尾 `ls-remote` 各一次，主头均为 `314bb5c8afc0b7ade644483516f43d942eb69891`，未漂移。
4. **并行隔离**：`tests/test_subscription_payment.mjs`（1962 在跑）、`tests/test_authz_gap024.mjs`（1963 复验面）在本刀 diff 中文件数 = **0**（见 `logs/g2-surface.txt` 末节）。
5. **不碰判定本体**：未改 `tools/scan-credentials.mjs` 的任何一行（本刀对产品面零改动，只做 rebase/验证/文档）。

## 1. G1 — rebase 到主头 + merge-tree 预测树 == 真合并树 —— PASS

### 1.1 谱系与 rebase

- `git merge-base 314bb5c b808a7f8` = `314bb5c8afc0b7ade644483516f43d942eb69891` → **主头是被测 r2 的祖先**，因此「把 r2 rebase 到主头」在纯主头基线下是恒等映射（零冲突、零树变化）。
- 本刀实做（为把开工自证留在分支底部）：`git rebase --onto 0be3197 314bb5c`（`0be3197` = 主头 + 本刀开工自证提交）。
- 结果：**9/9 提交全部重放成功，冲突 0，rerere 0，中断 0**（`REBASE_RC=0`，无 conflict 输出）。
- 补丁等价核验：9 个老提交与 9 个新提交 `git patch-id --stable` **逐一 MATCH**（表见 `logs/g1-rebase-patchids.txt`），即内容未变、只是换基底重写父链：

| # | old (r2 原) | new (rebase 后) | patch-id 等价 |
|---|---|---|---|
| 1 | `b3cd3ac` chore(ckpt) | `fba4ceb` chore(ckpt) | MATCH |
| 2 | `05a2d3e` feat(cred-guard) D7 | `c35cbc2` 同 | MATCH |
| 3 | `c70f8dc` docs 收尾 | `71952bb` 同 | MATCH |
| 4 | `4939c0a` chore(guardr2) 自证 | `ce75844` 同 | MATCH |
| 5 | `b0846d0` docs 脚手架 | `550de98` 同 | MATCH |
| 6 | `526f34c` test 矩阵 | `9bb7307` 同 | MATCH |
| 7 | `4176c68` fix 三缺口 | `1e5893a` 同 | MATCH |
| 8 | `3bee415` docs 证据 | `0778706` 同 | MATCH |
| 9 | `b808a7f` docs 回执 | `750dd41` 同 | MATCH |

### 1.2 冲突逐项登记

| 提交 | 冲突文件 | 处理 |
|---|---|---|
| 1–9（全部） | **无** | 无需手工解冲突；`git ls-files -u` 为空，`git merge-tree` rc=0，工作树无冲突标记 |

### 1.3 预测树 == 真合并树

| 项 | 结果 |
|---|---|
| `git merge-tree --write-tree 314bb5c 750dd41` | `1baccf095f8c9097b28cc9bb2374530a4a34df16`（rc=0，无冲突区） |
| `git rev-parse 750dd41^{tree}` | `1baccf095f8c9097b28cc9bb2374530a4a34df16` |
| 真合并（临时 worktree，主头为第一父，`git merge --no-ff --no-commit <分支>`） | `git write-tree` = `1baccf095f8c9097b28cc9bb2374530a4a34df16`，`merge_rc=0`，冲突 0 |
| **结论** | 预测树 == 真合并树 == `1baccf095f8c9097b28cc9bb2374530a4a34df16`，**双向等式成立** |

> rebase 后树与 r2 原树的差异仅 1 个文件：`reports/newapi-cred-guard-mergeprep-r2-20261202-ack.md`（开工自证）；产品面 `tools/tests/src` 逐字节零差异（`git diff b808a7f8 750dd41 -- tools tests src` 文件数 = 0）。
> 本报告与证据只新增 `reports/**`，不改产品面；故对**分支最终头**复跑 G1 仍为同一等式（最终树的实测值写在回执空提交 message 中——空提交不改树，避免"报告文件里写自己所在树的 sha"的自指问题）。

## 2. G2 — 改动面恰为 r2 面 + 零差异 + 值域行守恒 —— PASS

### 2.1 改动面（`314bb5c → 750dd41`）

| 目录 | 文件数 | 内容 |
|---|---|---|
| `tools/` | 1（M） | `tools/scan-credentials.mjs`（blob `1f2dfb4c` → `18c08d68`） |
| `tests/` | 1（M） | `tests/test_credential_scan_guard.mjs`（blob `eae7788e` → `007b69c5`，52 项） |
| `reports/` | 15（A） | r2 证据与报告 + 本刀开工自证 |
| lane 元数据 | 2（A） | `.pi/lane-open-proof.txt`、`CKPT-cred-guard-tighten-20261202.txt`（自 r2 头原样带入，非产品面） |

### 2.2 禁触面零差异（硬判据）

| 路径集 | `git diff --stat 314bb5c 750dd41 -- ...` |
|---|---|
| `src/`、`wrangler.toml`、`schema.sql`、`package.json`、`scripts/`、`public/` | **空输出（零差异）** |

### 2.3 守恒（双侧逐字节）

| 对象 | 主头 `314bb5c` | 合入准备头 | 结论 |
|---|---|---|---|
| `src/index.js` blob | `b70ed0379575342c294814eaa30709a202894643` | 同 | 未动 |
| `src/index.js` 行数 | 8198 | 8198 | 同 |
| `:6116` sha256 | `cf07433943703b2f…` | 同 | 逐字节同 |
| `:6136` sha256 | `3dbe772cbb492001…` | 同 | 逐字节同 |
| `:6189`（当前实际值域行） sha256 | `63508b9cff43d11f…` | 同 | **63508b9c 双侧守恒** |
| `package.json` blob | `8589772f003fc7d3…` | 同 | 段序列不可能漂移 |

> 口径注记：值域行 sha256 按「行文本不含行尾换行」计算（与 1954 报告同口径）；若按含 `\n` 计算会得到另一组值，本报告统一用前者，`logs/g2-surface.txt` 内有两条哈希的原始输出。

## 3. G3 — 25 条矩阵复跑 + 真树真凭据 0 + 消融 5/2/2 —— PASS

### 3.1 25 条矩阵（13 红 / 12 绿）全对

脚本 `scripts/v2-matrix.mjs`（1954 道自写脚本，本刀原样取用，仅改 SUT 指向本分支）；种子 `guardr2-verify-lane::20261202T1250Z::v2`；结果 `logs/v2-matrix.json`。

```
#V2 total=25 pass=25 fail=0 positives={"G1":5,"G2":4,"G3":4}
```

- 13 条「必须红」：G1 5（40-hex 低/大/混写绑定 + 大写非绑定 refs）+ G2 4（无 padding 44/40、pad1、pad2）+ G3 4（空用户名 redis/postgres、单字符用户名、命名用户 mongodb）。
- 12 条「不得误杀」：5 条缺口负例（非绑定小写 40-hex、URL 路径、无口令 redis）+ 7 条 NEG（git-sha 回执/ls-remote 行、Vertex URL、无口令 pg、placeholder 口令、hash 上下文 hex64、32-hex 资源 id、代码标识符、内联资产）。
- 与 1954 报告逐条 id / 期望 / 实得 / 命中类一致（`mismatches=[]`）。

### 3.2 真树真凭据 = 0

| 树 | 守卫 | 跟踪/扫描 | 命中 | 涉及文件 | **真凭据** |
|---|---|---|---|---|---|
| `314bb5c`（主头） | 主头守卫 | 703 / 703 | 77 | 16 | **0** |
| 合入准备头 | r2 守卫 | 720 / 720 | 1493 | 194 | **0** |

- 增量为 4 条：本刀开工自证文件里的 3 个 sha + 1 个 40-hex 串，全部 `false-positive:git-sha1-length`。
- 守卫自证：`node tools/scan-credentials.mjs --quiet` → **rc=0**；`--self-test` → `SELF-TEST-OK`（`0 / 扫描 720 文件`）；`node tests/test_credential_scan_guard.mjs` → **52/52 全过**。
- 账目对得上 1954：720 = 719（r2 最终头）+ 1（本刀自证文件）；1493 = 1489 + 4。

### 3.3 消融（5 / 2 / 2）与还原

影子副本由 `scripts/make-ablations.mjs` 生成于 `/tmp/cgprep/abl/`（未入仓），源 sha256 = `54255558416d68db…`（与 1954 记录一致）。

| 消融 | 回退内容 | 翻转集 | 条数 | 期望 | 实测 |
|---|---|---|---|---|---|
| `a-hex` | 恢复 `/^[0-9a-f]{40}$/i` 且去掉绑定前提 | G1-bound-lower/upper-api_key、G1-bound-mixed-client_secret、G1-bound-capital-Key、G1-unbound-upper-refs | **5** | 5 | 5/5 精确（无多余/缺失） |
| `b-b64` | `{40,}={0,2}` → `{40,}={1,2}` | G2-nopad-44-quoted、G2-nopad-40-boundary | **2** | 2 | 2/2 精确（pad1/pad2 仍红） |
| `c-conn` | 用户名段 `{0,64}` → `{1,64}` | G3-empty-user-redis、G3-empty-user-postgres | **2** | 2 | 2/2 精确（单字符用户名仍红） |

- 每个变体 `MISMATCH` 集合与上表翻转集**完全相同**；即三处修复各自必要、互不遮掩。
- 还原：原文件写回（sha256 回到 `54255558…`）后矩阵 **25/25**、`--self-test` **rc=0** → 「还原绿」成立，双向可逆（`logs/v2-restored.json`）。

## 4. G4 — 144 段逐段扫描（双侧）FAIL 集 diff=0 —— PASS

采集器 `scripts/chain-runner.mjs`（自解析 `package.json#scripts.test:unit`，按 ` && ` 切 144 段，逐段独立 `spawn`、不早停、独立超时）。两侧各自 **full checkout**（非 sparse）独立 worktree。

| 侧 | 树 | 段数/实跑 | 段序列 sha256 | FAIL 集 | 耗时 |
|---|---|---|---|---|---|
| 主头 | `314bb5c` | 144 / 144 | `1520155d0336476a95c1ab3bb7ca21ccccdfddba31dff58e62d502904b15328e` | `{115}` | 176.7s |
| 合入准备头 | `migration/cred-guard-mergeprep-r2-20261202` | 144 / 144 | `1520155d0336476a95c1ab3bb7ca21ccccdfddba31dff58e62d502904b15328e` | `{115}` | 140.1s |

- **段序列 sha 不变**：双侧 `JSON.stringify(segs)` 口径同为 `1520155d…`；`join("\n")` 口径同为 `e16f76d2862ba03a0b540abd9753d126388302a8295fb7e129920f1a3394181a`（与 1954 记录同值，且 `package.json` blob 双侧同为 `8589772f…`，结构上不可能漂移）。
- **FAIL 集双侧 diff = 0**：对称差 `∅`；逐段 rc 对比 **144/144 相同**（耗时差异不计入判据）。
- **段 115（环境断点）双侧同款登记**：`node tests/test_subscription_payment.mjs`，双侧 `rc=2`，尾部（根路径归一后）逐字节相同：
  `== target http://127.0.0.1:8787` → `FATAL :: TypeError: fetch failed`（undici / `127.0.0.1:8787`）。
  环境实测：`curl -m2 http://127.0.0.1:8787/` → rc=7（连接被拒）；`ss -ltn` 无 8787 监听 → 环境性前置缺失，非守卫引入。
- **段 142（凭证守卫）双侧 rc=0**：主头 5.3s / 准备侧 27.0s（差异来自准备侧多跑的 52 项植入断言，非失败）。
- 与被测 r2 报告（1952）的段 142 一致：守卫段 rc=0，整链单命令口径在段 115 早停属既有结构问题，本刀不扩大范围处理、仅登记。

## 5. G5 — 回滚预案 + 合入刀任务书草案 —— 已就绪

### 5.1 回滚预案（禁强推）

**触发条件**（任一成立即回滚，不得"改绿"续推）：
1. 合入后 `node tools/scan-credentials.mjs --quiet` rc≠0，或 `--self-test` ≠ `SELF-TEST-OK`；
2. `node tests/test_credential_scan_guard.mjs` < 52/52；
3. 144 段逐段 FAIL 集 ⊋ `{115}`（或出现新的必现失败段）；
4. 合入后 `git diff <合并前主头> HEAD -- tools tests` 与本文 §2 记载的 surface 不符。

**回滚范围（外科手术式，只动两文件）**：

| 文件 | 合入后 blob | 回滚目标 blob（= 合并前主头） |
|---|---|---|
| `tools/scan-credentials.mjs` | `18c08d682dc432212e11a7bf6ebd022b515f56cd` | `1f2dfb4c30fce04f5ee5b374e1ebabe24691bfd0` |
| `tests/test_credential_scan_guard.mjs` | `007b69c51a33e4b4d7c73bcc7a9e750f216009ed` | `eae7788eb0aa8db6eed067ec5ad78711905932b3` |

命令（**生成新提交**，不改写历史）：

```bash
# 口径 A：合入形态为 merge 提交（推荐，见 §5.2 的 --no-ff）
git revert --no-commit -m 1 <merge_sha> -- tools tests
git commit -m "revert(cred-guard-r2): 回滚守卫面至合并前 blob (tools 1f2dfb4c / tests eae7788e)"

# 口径 B：合入形态为 FF / 单提交
git checkout <4176c68_rebased>^ -- tools/scan-credentials.mjs tests/test_credential_scan_guard.mjs
git commit -m "revert(cred-guard-r2): 守卫面回滚至合并前 blob"
```

**硬禁（写死）**：
1. 禁 `git push --force` / `--force-with-lease` 作用于 `migration/colab-20261126` 及任何共享分支；禁 `reset --hard` 后强推。
2. 禁**无 pathspec 的整体 revert**（`git revert -m 1 <merge>` 不带路径）：会把 15 个 `reports/**` 证据一并删除，且跨刀 revert 有复活历史已删文件的风险（本刀只允许 `-- tools tests`）。
3. 禁在回滚提交里顺带调阈值 / 放宽 allowlist / 改自测样本换绿。
4. 禁「整支报废」式回滚（不要 `git revert 314bb5c..HEAD` 一把梭）：会把 r2 文档与证据清空，并可能连带其他刀的提交。

**回滚后校验（顺序固定）**：两文件 blob 回到 `1f2dfb4c` / `eae7788e` → `git diff <合并前主头> HEAD -- tools tests` 为空 → `scan --quiet` rc=0 → 144 段逐段 FAIL 集仍为 `{115}` → 记录 revert 提交 sha 与 ls-remote 三值。

### 5.2 合入刀任务书草案（唯一合并刀；R2/R3 排其后 rebase）

- **刀名**：`cred-guard-r2-merge-<UTC>`（**唯一**一次合并动作；不得拆成多刀、不得先合 r1 `c70f8dc`）
- **前置（全绿才动手）**：
  1. 主头 `ls-remote` == `314bb5c8afc0b7ade644483516f43d942eb69891`（漂移即停）；
  2. 本分支头 == 本报告末节登记的头（`ls-remote` 双端一致）；
  3. 本刀 G1–G5 证据仍在本分支内（`reports/cred-guard-mergeprep-r2-20261202/**`）。
- **动作（单刀）**：

```bash
git fetch --filter=tree:0 --no-tags origin \
  'refs/heads/migration/colab-20261126:refs/remotes/origin/migration/colab-20261126' \
  'refs/heads/migration/cred-guard-mergeprep-r2-20261202:refs/remotes/origin/migration/cred-guard-mergeprep-r2-20261202'
git checkout -B migration/colab-20261126 origin/migration/colab-20261126
git merge --no-ff --no-edit migration/cred-guard-mergeprep-r2-20261202 \
  -m "merge(cred-guard-r2): 合入凭证守卫收紧 r2（三缺口闭合 / 52 项断言 / 144 段仅 {115} 环境断点）"
git push origin HEAD:refs/heads/migration/colab-20261126
```

（`--no-ff` 产生单一可 revert 的 merge 提交，且因主头是被测祖先，合并树 == 本分支树，见 §1.3。）

- **合并后门禁（顺序固定，不得跳步）**：
  1. `node tools/scan-credentials.mjs --quiet` → rc=0；
  2. `node tools/scan-credentials.mjs --self-test` → `SELF-TEST-OK`；
  3. `node tests/test_credential_scan_guard.mjs` → 52/52；
  4. 144 段**逐段**（禁止只跑 `npm run test:unit`）→ FAIL 集 == `{115}`，段序列 sha 应为 `1520155d…`；
  5. 树守恒：`git diff 314bb5c HEAD -- src wrangler.toml schema.sql package.json scripts public` 为空；`src/index.js:6189` sha256 == `63508b9c…`；
  6. `ls-remote` 复核三值（主头新 sha / 被测 r2 未动 / 合入刀分支）。
- **串行接口（R2/R3）**：本刀落主头后，`migration/ssrf-r2r3-*` 等 R2/R3 刀**再** rebase 到新主头并各自重跑门禁；不允许本刀与 R2/R3 并行合入。R2/R3 rebase 后需重新登记段序列 sha 基线（`package.json` 若改动则段数 144→145 已由 1942 预测，以实测为准）。
- **隔离约束**：合入刀**不得**触碰 `tests/test_subscription_payment.mjs`（1962 在跑）与 `tests/test_authz_gap024.mjs`（1963 复验面）；若这两刀先落主头，本刀须先 rebase 再重跑 G3/G4，不得直接引用本报告基线。
- **失败处置**：任一门禁失败 → 不续推，按 §5.1 口径回滚并登记，禁止强推。

## 6. 改动面 / 隔离 / 卫生

| 路径 | 本刀 |
|---|---|
| `reports/newapi-cred-guard-mergeprep-r2-20261202.md`、`reports/newapi-cred-guard-mergeprep-r2-20261202-ack.md`、`reports/cred-guard-mergeprep-r2-20261202/**` | 本刀报告 + 开工自证 + 证据 |
| `tools/scan-credentials.mjs`、`tests/test_credential_scan_guard.mjs` | 随 rebase 原样带入，**本刀零改动** |
| `src/**`（含 `src/index.js` 值域行）、`wrangler.toml`、`schema.sql`、`package.json`、`scripts/**`、`public/**` | **改动 0** |
| 1972/1963 隔离面（`tests/test_subscription_payment.mjs`、`tests/test_authz_gap024.mjs`） | **改动 0** |
| SSRF 判定本体、R2/R3 运维面、历史凭据文件 | **未触** |

凭据卫生：未读取/输出 `.git/config`；样本一律为固定种子生成的合成假值；真树命中只登记 `path:line:category`，不回显完整串；报告无任何真实 token/口令/密钥。

## 7. 证据索引（本分支内）

| 路径 | 内容 |
|---|---|
| `reports/cred-guard-mergeprep-r2-20261202/logs/g1-rebase-patchids.txt` | merge-base / is-ancestor / 9 对 patch-id MATCH 表 / 产品面零差异 |
| `…/logs/g1-merge-tree.txt` | `merge-tree --write-tree` 预测树、真合并 `write-tree`、冲突数 |
| `…/logs/g2-surface.txt` | name-status 全表、禁触目录零差异、blob/值域行 sha256（双口径原始输出）、隔离面 diff 数 |
| `…/logs/v2-matrix.json` | 25 条矩阵（13 红/12 绿）逐条 expect/actual/命中类 |
| `…/logs/v2-abl-{a-hex,b-b64,c-conn}.json` | 三消融变体矩阵结果 |
| `…/logs/v2-restored.json` | 还原后矩阵（25/25） |
| `…/logs/tree-main-by-main.json`、`tree-prep-by-r2.json` | 真树全扫（703/77/REAL=0、720/1493/REAL=0） |
| `…/logs/chain-main.json`、`chain-prep.json` | 144 段逐段 rc/耗时/尾部原始记录 + 段序列 sha |
| `…/logs/g3-scan-quiet.log`、`g3-selftest.log`、`g3-guardtest.log` | 守卫 rc=0 / SELF-TEST-OK / 52 项 |
| `…/logs/g4-summary.txt` | 双侧汇总、115 尾部归一对照、142 段、144/144 rc 相同 |
| `…/scripts/{prng,v2-matrix,tree-audit,make-ablations,chain-runner}.mjs` | 判据脚本（取自 1954 复验道，原样，仅改 SUT/路径入参） |

## 8. 收尾回执

- 报告 + 证据提交：见本节所在提交（`git rev-parse HEAD`）。
- 其后**回执空提交**（`--allow-empty`，不改树）记录：推送后 `ls-remote` 三值与分支最终树 sha —— 空提交口径避免「报告文件里写自身所在树的 sha」的自指，同时保证 G1/G2 对最终头仍逐字节成立。
- 推送后 `ls-remote` 实测（三值）：

| ref | sha | 说明 |
|---|---|---|
| `migration/colab-20261126` | `314bb5c8afc0b7ade644483516f43d942eb69891` | 主头，开工/收尾两次实测均未推进 |
| `migration/cred-guard-tighten-r2-20261202` | `b808a7f87bf75c51081a79639d9a02f1575fd4a6` | 被测，未动 |
| `migration/cred-guard-mergeprep-r2-20261202` | 本分支头（= 回执空提交，sha 见本刀终报与回执 commit message） | 本刀分支 |

- 旧 1948 合入准备分支 `migration/cred-guard-mergeprep-20261202 @ 1ec38e0`（基于 r1）**作废**：**禁止**用其合入（缺三缺口修复），合入刀只认本分支。
- 本刀只建分支并 push，**未合并、未推主头**。

NEWAPI-CRED-GUARD-MERGEPREP-R2-DONE
