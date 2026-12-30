# NEWAPI Q4 — Gemini 音频计费长度近似：接力段4（全量回归）报告

- 分支：`migration/q4-gemini-audio-billing-20261203`（**仅分支**；主头 `migration/colab-20261126` 全程未写）
- 接力起点：`a1c274a`（段1–段3 已推）；本段新增提交见下表
- 段4 UTC：2026-12-03T04:40Z–05:10Z
- 前序：2513 `PARTIAL BLOCKED-ENV`（迁移丢工作树/凭据 → 段4 全量回归未执行）

## 段4-0 Gate0 一次判定（不循环探针）

```
git config --global credential.helper "store --file=/work/credstage/.git-credentials"   # rc=0
GIT_TERMINAL_PROMPT=0 git ls-remote https://github.com/stickland1101/newapi.git refs/heads/migration/colab-20261126
→ 0066b1071d61234cd634dc70aef58dce008ebfbd  refs/heads/migration/colab-20261126   rc=0
```

判定 **PASS**：主头实测 = `0066b107`，与任务基线一致。凭据仅经 credential helper 静默使用，未 cat/echo/ls 任何凭据内容；仓库内零凭据落盘（`test_credential_scan_guard` 本段全绿，见段4-3）。

## 段4-1 独占目录 / tree:0 稀疏取树 / 头核验

| 项 | 值 |
|---|---|
| 独占目录（分支侧 worktree） | `/work/nq4-a1c274a`（本段独占，非共享 `/work/newapi`） |
| 基线侧 worktree | `/work/nq4-base`（detached @ `0066b107`） |
| 取数方式 | `git init` + `remote.origin.promisor=true` + `partialclonefilter=tree:0`；`git fetch --filter=tree:0 --no-tags` 仅取两 ref |
| sparse（`--no-cone`） | `/*`、`/public/`、`/.github/`、`/scripts/`、`/tools/`、`/tmp/`、`/reports/`、`/src/`、`/tests/`（无 node_modules） |
| 主头核验 | `origin/migration/colab-20261126` → `0066b1071d61234cd634dc70aef58dce008ebfbd` ✅ |
| 分支头核验 | `origin/migration/q4-gemini-audio-billing-20261203` → `a1c274a09f9c117d9af39cafbae979fce4826043` ✅（= 交接 sha） |
| 段0 自证 | 分支已有 `cd34070 chore(q4): 开工自证——UTC 2026-12-03T03:56Z / 主头 0066b107 实测 / Gate0 PASS` ✅（本段复述于上表，未重写历史） |

## 段4-2 段3 矩阵复跑（复核，不放宽）

```
node tests/test_q4_gemini_audio_billing.mjs
→ 33 passed, 0 failed   (rc=0)
```

在 `a1c274a` 与推送后 `e0f5131` 各跑一次，两次均 **33/33**。相邻 `tests/test_gemini.mjs` 同步复核 **36 passed, 0 failed**。

## 段4-3 段4 双侧逐条全量回归（`test:unit` 链）

方法：按 `package.json` 的 `test:unit` 以 ` && ` 切分为**逐条**命令，3 并发，单条 300 s 硬上限，`SPAWN /bin/sh -c`，记录每条的 rc/耗时/输出尾部；两个头各跑一遍全链，按命令名逐条对齐。

| 侧 | 头 | 链长 | PASS | FAIL | 墙钟 |
|---|---|---|---|---|---|
| 基线 | `0066b107` | 149 | **149** | **0** | 367.3 s |
| 分支 | `e0f5131`（= `a1c274a` + 入链） | 150 | **150** | **0** | 346.9 s |

逐条对齐结果：

- `only_in_branch` = `node tests/test_q4_gemini_audio_billing.mjs`（本刀新增，rc=0）——唯一差异项；
- `only_in_base` = ∅；
- 共同 149 条 **rc 逐条完全相同**（`rc_diff = []`）；
- **新增 FAIL = 0** ✅（分支无任何在基线不失败的失败条目；亦无超时 124）。

慢条目（2 vCPU，单条仍 < 300 s 上限）：`test_credential_scan_guard.mjs` 基线 194.9 s / 分支 162.0 s；其后 `test_gap029_2fa_admin` 20.5 s、`test_gap030_user_fields` 17.8 s、`test_sse` 16.6 s。

## 段4-4 回滚等价（revert 后树 == 基线树）

在 `e0f5131` 的临时 worktree 中 `git revert --no-commit e0f5131 a1c274a cd34070`（三段提交 = 入链 + 功能 + 开工自证），`git write-tree`：

```
rollback_tree = 47ae7dd223ba0f30262d525a00315dc989b742a0
baseline_tree = 47ae7dd223ba0f30262d525a00315dc989b742a0   (0066b107^{tree})
→ ROLLBACK_EQUIVALENT = YES
```

即本刀全部改动可**逐字节回退**到主头树，无残留、无隐性依赖。

## 段4-5 入链登记（Q1/Q5 后串行插链纪律）

- 提交：`e0f5131 test(q4): 段4-入链 —— test_q4_gemini_audio_billing 登记进 test:unit（紧随 test_audio，135/150 位；其余链行逐字未改）`
- 位置：`test:unit` 中 `node tests/test_audio.mjs` 之后、`node tests/test_rerank.mjs` 之前（音频段；与 `test_gemini.mjs` 同族相邻）
- 改动面：`package.json` `--numstat` = `1 1`（单点插入，149 → 150 条）；**其余链行逐字未改**，链语义（串行 `&&`、`$GAP_E2E_BASE` 透传、`node --test` 两条）保持不变
- 合入顺序约束：Q1/Q5 分支合入后串行插链；插链位置与其它刀无重叠上下文，可直接 rebase 串联

## 段4-6 推送与远端核验

| 提交 | 说明 | 远端 |
|---|---|---|
| `cd34070` | 段0 开工自证（前序） | 已推 |
| `a1c274a` | 段1–3 实现 + 矩阵测试（前序） | 已推 |
| `e0f5131` | 段4-入链 | 已推（`a1c274a..e0f5131`） |
| 本报告 | 段4 报告 | 见本次 push |

远端实测（`git ls-remote`，rc=0）：

```
0066b1071d61234cd634dc70aef58dce008ebfbd  refs/heads/migration/colab-20261126      ← 未变（禁写主头 ✅）
e0f5131973826f8f2f99d4f6ce759e1bd49f1837  refs/heads/migration/q4-gemini-audio-billing-20261203
```

## 结论

- Gate0 一次判定 PASS；主头 `0066b107` 全程未写（远端核验同 sha）。
- 段3 矩阵复核 33/33；段4 双侧全量回归 **基线 149/149、分支 150/150，新增 FAIL = 0**，共同条目 rc 逐条完全一致。
- 入链登记落地（`test:unit` 149→150，单点插入），回滚等价已证（tree 逐字节等于基线）。
- 无 BLOCKED-ENV 残留项；段4 收口完成。

NEWAPI-Q4-AUDIO-BILLING-DONE