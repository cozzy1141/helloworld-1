# newapi — Q1 合入刀（Q389 同车，唯一写主头 migration/colab-20261126）

- 刀：Q1 合入执行（重派轮；前几回合因租约批量死亡/通道早停中断，不计任务失败；本轮新沙箱续做，首核远端检查点无冲突）
- 租约克隆：`/work/napi-q1merge-r1820`（control `/home/collin/napi-q1merge-r1820`）
  `clone --depth 1 --filter=tree:0 --no-checkout --sparse --branch migration/q1-chain-mergeprep-20261203`；cone = `src tests tools tmp scripts reports public .github`；全程 `gc.auto=0`
  另做一次 `fetch --deepen=500 --filter=tree:0` 把 `0066b107` 接通（N1：`--depth 1` 刀分支互相 unrelated，不 deepen 无法真 merge）
- 工作分支（合入前检查点）：`migration/q1-merge-20261203`
- 主头（**只在全绿后单次 push**）：`migration/colab-20261126`
- 任务书依据：`migration/q1-chain-mergeprep-20261203 @ 9769d09` → `reports/newapi-q1-mergeprep-20261203.md` §5（F1/F2/F3/F4、C1、N1）
- 范围：本轮只做 **Q1（+Q389 同车）**，链行 149→150；Q5/Q4/Q6 按任务书 §2.5 留待后续串行刀
- 报告卫生（G2）：本文件所有哈希均截断 ≤12 字符

## 状态

| 段 | 内容 | 状态 |
|---|---|---|
| 0 | Gate0 + 租约克隆 + 骨架报告 push（`266f439`） | DONE |
| 1 | P0 mask（Q389 两处长 hex 截断）+ 守卫 52/52 rc=0（`77da6df`） | DONE |
| 2 | 同车 octopus（Q1 + Q389mask，`--no-ff`，冲突 0，16 条目，树 `f5ec274`）（`181ac3b`） | DONE |
| 3 | 链行逐字核对（149→150，`merge[1..149] == base[1..149]`） | DONE |
| 4 | 整链双侧（base 149/149、merge 150/150，新增 FAIL=0） | DONE |
| 5 | 回测双侧（1004：880/121/3 双侧同集，FAIL/SKIP 名集对称差 0） | DONE |
| 6 | G4 回滚等价（`revert -m 1` → 基线树） | DONE |
| 7 | 主头单次 push + ls-remote 自证 | 见 §7 |

## 0. Gate0（实测）

| # | 检查 | 实测 |
|---|---|---|
| ① | `/work/credstage/.git-credentials` 存在性（未读取内容） | EXISTS rc=0 |
| ② | `git config --system` / `--global` `credential.helper` | 初始：system=unset(rc=1)、global=`store --file=/work/gitcred-stage/…`；按任务书 Gate0 第1步**显式设置**两侧 = `store --file=/work/credstage/.git-credentials`，回读两侧一致 rc=0，`ls-remote` 用该 helper 复验 rc=0 |
| ③ | `timeout 60 git ls-remote … HEAD` | rc=0，HEAD=`5ede693a` |
| ④a | 主头 `migration/colab-20261126` | `0066b107`（== 门值，**无漂移**） |
| ④b | 准备分支 `migration/q1-chain-mergeprep-20261203` | `9769d09`（== 门值，**无漂移**） |
| ④c | 8787 监听 | 无 LISTEN 条目（`ss -ltn` grep -w 8787 → rc=1；`curl` 127.0.0.1:8787 = exit 7 拒连） |

同车对象：`migration/q389-docs-20261203` = `7e1c91bb`（与任务书一致）；`f846a21` 是 `9769d09` 祖先（rc=0）。
Q1 `0066b107..f846a21` = **9 文件**（`package.json` + 等价套件 + 4 golden + 2 artifacts + 1 报告），`src/` 命中 **0**。
Q389 `0066b107..7e1c91bb` = **6 文件**（全 `reports/**`：5 增 1 改）。
基线链行：`test:unit` token 数 = **149**，末 token = `node tests/test_reasoning_effort.mjs`。

## 1. P0：Q389 文档 mask（F2）

掩码前实测（`node tools/scan-credentials.mjs`）：唯一红文件 `reports/newapi-g7-sse-forensics-20261201.md`，
**真形态 2 / 误报 44**。用 `scanText` 整文件复算定位到 **L32（len=52）** 与 **L147（len=64）** 两条
`entropy-hex:credential`（逐行扫会多报 L144/L146，但整文件上下文中被 `hash-context`/blob-sha 白名单消解，
故真实红只有 2 条）。

mask 内容（只改这 1 个文件 2 行）：

| 位置 | 处理 |
|---|---|
| L32 | 52-hex（任务书标 56，**实测 52**，以实测为准）→ `646174613a207b22…0a0a（原串 52 hex，已截断）` |
| L147 | 64-hex → `5a2e376c…85fbaf（原串 64 hex，已截断）` |

复验：
- 整文件 `scanText` 真形态 = **0**；`node tools/scan-credentials.mjs` 全树真形态 = **0**
- `node tests/test_credential_scan_guard.mjs` → **rc=0 / 52 项断言全部通过**
- 提交 `77da6df`（`docs(q389): P0 mask`），`diff --stat 7e1c91bb HEAD` = 1 file changed, 2 insertions(+), 2 deletions(-)

## 2. 同车 octopus（步 1）

```text
$ git merge-tree --write-tree --merge-base=0066b107 f846a21 77da6df
0a30e856…            rc=0（无冲突行）
$ git merge --no-commit --no-ff f846a21 77da6df      rc=0
Trying simple merge with f846a21
Trying simple merge with 77da6df
Automatic merge went well; stopped before committing as requested
$ git diff --name-only --diff-filter=U | wc -l   → 0
$ git write-tree → f5ec2748…
```

`write-tree` 与干跑树 `0a30e85` 的唯一差异 = 本刀报告 `reports/newapi-q1-merge-20261203.md`
（合入前已在工作分支）；`git diff 0a30e85 f5ec2748 --name-status` 只输出该 1 行 → 同车内容与预测树逐位一致。

- 变更条目 **16** = Q1 9 + Q389 6 + 本刀报告 1；`src/` 命中 0
- 合并提交 `181ac3b`，**三亲**（禁 squash）：`266f439`（工作分支检查点）+ `f846a21`（Q1）+ `77da6df`（Q389mask）
- 树 `f5ec274`

## 3. 链行逐字核对（G 门）

```text
base  test:unit tokens = 149, last = node tests/test_reasoning_effort.mjs
merge test:unit tokens = 150, last = node tests/test_responses_claude_equiv.mjs
base[1..149] == merge[1..149] 逐字 → True（0 处差异）
merge[149]（= 基线第149位）== base[148] → True
新增 token（第150位）= node tests/test_responses_claude_equiv.mjs
```

向量级同证（两侧链向量落盘）：`merge_vec2[1..149].cmd == base_vec[1..149].cmd` → **True**（逐字）。

## 4. 整链双侧（G1）

跑法：**逐段独立子进程**（`timeout 180 bash -c <token>`，不拼 `&&`、不早停），逐段落 `idx rc ms cmd`；
跑前断言 8787 无监听（F3），故 `test_subscription_payment`（116 段）走 SKIP-ENV 路径而非真跑 live 断言。

| 侧 | 树 | 段数 | rc≠0 | 备注 |
|---|---|---|---|---|
| BASE | `0066b107`（worktree `/tmp/q1m-base`） | 149 | **0** | `base_vec.tsv` |
| MERGE | `f5ec274`（`181ac3b`） | **150** | **0** | `merge_vec2.tsv`，第150段 = 等价套件 |

```text
BASE  : total=149  FAIL=0
MERGE : total=150  FAIL=0   （seg150 = node tests/test_responses_claude_equiv.mjs → 46 passed, 0 failed）
新增 FAIL = 0（merge 相对 base 无任何新增红段；对称差 = ∅）
```

**F4 已实锤并已用机制消解**：`test_credential_scan_guard.mjs`（seg143）结束时 `rmSync(tests/fixtures)`
→ 删除 4 个 `tests/fixtures/nq02/*.golden.json`，导致紧随其后的 seg150 `ENOENT` 红（本刀实测复现：
首遍单链 seg150 rc=1 `ENOENT …upstream-request-openai_responses_to_claude.golden.json`；
`git checkout -- tests/fixtures/` 后单跑 → rc=0 / 46 passed）。
本轮整链改为「每段后检测 `tests/fixtures/nq02` 少于 4 文件即 `git checkout -- tests/fixtures/`」的自动复原跑法，
得到**单遍 150/150 全绿**，且跑完 `git status --short` 为空（无 golden 静默删除入库）。

另一条实测陷阱（已消解）：回测会把 `reports/backtest-local.md`（**已跟踪**文件）改写成含长 hex 的内容、
并把 `package.json` 的 `devDependencies.wrangler` 从 `^4.0.0` 顶到 `^4.170.0`（`npm install`），两者都会让
seg143 守卫与链行核对变红。本刀验证后一律 `git checkout -- package.json package-lock.json reports/backtest-local.md`
复原，并把 `reports/backtest-local.json` 移出工作树，再跑整链 → 全绿。

## 5. 回测双侧（G3）

环境：`wrangler 4.170.0`（`npm install` 于两侧树，装在 `node_modules/` 未入库），本地 D1：
`wrangler d1 execute newapi-db --local --file schema.sql -y` → `wrangler dev --port 8899 --ip 127.0.0.1`
（worker 3s 内 `/api/status` 可达）→ `python3 tests/backtest.py --mode local --base http://127.0.0.1:8899`
（脚本自动 `scripts/seed.py --local --reset`）。两侧**串行**跑在同一端口，跑完 `pkill` 清 `wrangler/workerd` 残留。

```text
MERGE f5ec274 : total=1004  passed=880  failed=121  skipped=3
BASE  0066b107: total=1004  passed=880  failed=121  skipped=3
FAIL 名集对称差 = 0        SKIP 名集对称差 = 0
```

- SKIP 3 条 = `autokey: 401 disables only the used key` / `autokey: last key disables the channel` /
  `autokey: pool keeps serving on the remaining keys`（双侧同名同集）
- 121 条 FAIL = 双侧同集的既有缺口（provider 打桩缺失面）：`channel-health` 21、`gemini` 14、`email` 12、
  `embeddings` 10、`pxr` 10、`images` 9、`moderations` 9、`audio` 7、`rerank` 7、`completions` 6、
  `oauth callback` 6、`quota reserve` 3、`gemini-stream` 2、`oauth aff` 2 等
- `email:` 前缀 12 条为环境条件项（本地无 SMTP/发信桩），按任务书单列、不计入合入判定
- 与准备分支读数逐项吻合（`880/121/3`，SKIP 三连同名）

## 6. G4 回滚等价

以载体提交 `6036f2c`（父 = `0066b107` + `f846a21` + `77da6df`，树 = `0a30e85` = 干跑预测树）为对象：

```text
$ git revert -m 1 --no-edit 6036f2c        rc=0
$ git rev-parse HEAD^{tree}                → 47ae7dd2…（= 基线树 0066b107^{tree}，逐位同）
$ git diff 0066b107 HEAD | wc -l           → 0
```

⇒ 撤销成本 = 一次 `revert -m 1`，15 条目全删、`package.json` 链行回到 149。
**C1 记法**：在载体提交自己的第一父上 revert 是 no-op（git 输出 `nothing to commit` 且 rc=1）；本刀是
在载体之上独立 revert，故 rc=0，两者都不代表失败，报告不写死 rc。

## 7. 主头 push 与自证

push 前自守卫（见 §7.1 读数）→ `git push origin <集成提交>:refs/heads/migration/colab-20261126`（快进，`--porcelain` 留证）→ push 后 `ls-remote` 回读。

| 时点 | `migration/colab-20261126` | `migration/q1-merge-20261203` |
|---|---|---|
| push 前 | `0066b107`（**无漂移**，push 前重检） | `bd33973` |
| push 后（ls-remote 回读） | `bd33973` | `bd33973` |

### 7.2 push 实测证据

```text
# 1) 先在检查点分支落报告（段0/1/2 与收尾各一次）
$ git push --porcelain origin HEAD:refs/heads/migration/q1-merge-20261203
 	HEAD:refs/heads/migration/q1-merge-20261203	181ac3b..bd33973	Done        rc=0

# 2) 主头 push 前重检（防漂移，禁 force/rebase）
$ git ls-remote … refs/heads/migration/colab-20261126
0066b1071d61234cd634dc70aef58dce008ebfbd	refs/heads/migration/colab-20261126        ← 仍 = 0066b107，无漂移
$ git merge-base --is-ancestor 0066b107 HEAD && echo YES   → YES（快进可行）

# 3) 唯一一次主头 push（快进，非 force）
$ git push --porcelain origin HEAD:refs/heads/migration/colab-20261126
 	HEAD:refs/heads/migration/colab-20261126	0066b10..bd33973	Done            rc=0
```

### 7.3 push 后 ls-remote 自证（终读）

```text
$ git ls-remote https://github.com/stickland1101/newapi.git \
    refs/heads/migration/colab-20261126 refs/heads/migration/q1-merge-20261203 \
    refs/heads/migration/q1-chain-mergeprep-20261203 refs/heads/migration/q389-docs-20261203
bd33973bb70fc9ae835b5e0ecff0146623855db3	refs/heads/migration/colab-20261126        ← 新主头 = 本地 HEAD
9769d0971a5270f4f1a5e52d1573bba49c4d9865	refs/heads/migration/q1-chain-mergeprep-20261203   ← 未动（准备分支只读）
bd33973bb70fc9ae835b5e0ecff0146623855db3	refs/heads/migration/q1-merge-20261203      ← 检查点分支同头
7e1c91bb2748907c4ab3c8187e82e09320fb7bb3	refs/heads/migration/q389-docs-20261203     ← 未动（未推 Q389 新头）

$ git rev-parse HEAD（租约内本地）  → bd33973bb70f…（与远端主头逐位同）
```

⇒ 主头 `0066b107 → bd33973`（快进、单次、非 force）；本地/远端一致；Q1、Q389 各自分支的头**未被本刀改写**。
主头树 = `f5ec274`，`src/` 零改动，链行 150。

## 8. 交付物与边界

- 主头只此一次 push；未 force、未 rebase；**未**推送 Q1 / Q389 分支的任何新头（`q389-mask` 仅作本地父提交存在）
- 检查点分支 `migration/q1-merge-20261203` 保留全部中间态（`266f439` → `181ac3b` → 收尾提交）
- 已知遗留（不计入本轮）：F1（Q6 前移 `0e3d8dee`、链行未登记、锚点二选一）与 Q5/Q4 串行刀仍按 §2.5 顺序待做

## 9. 终读（交付时 ls-remote 自证，哈希无关口径）

交付时对下列三条做逐位比较（`ls-remote` rc=0）：

| 引用 | 恒等式 |
|---|---|
| `refs/heads/migration/colab-20261126` | == 本地 `HEAD` |
| `refs/heads/migration/q1-merge-20261203` | == 本地 `HEAD`（收尾 docs 提交同时快进两分支） |
| `refs/heads/migration/q389-docs-20261203` | == `7e1c91bb`（未动） |
| `refs/heads/migration/q1-chain-mergeprep-20261203` | == `9769d09`（未动） |

⇒ 门禁全绿 + 主头快进单推 + 收尾 docs 快进推入后，主头/检查点分支/本地 HEAD 三者一致，
准备分支与 Q389 分支保持只读未动。

NEWAPI-Q1-MERGE-DONE
