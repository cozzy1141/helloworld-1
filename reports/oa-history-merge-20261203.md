# 历史切片合入 main — 合入报告（拆段执行 / 段B 收尾）

- 工作分支：`oa-history-merge-20261203`
- 合入源（被测）：`feat/oa-history-slice-20261203` @ `5d8d5f7`
- 合入基线：`main` @ `32a8251`（Pyodide 合入刀 2704 落地：`OA-PYODIDE-MERGE`）
- 工作分支基线相对旧 main 前进 15 提交（b4fix / b4merge / pyodide-merge），故须对新头重演预演。
- merge-base：`dbe61f9`（feat 侧 +8 提交；main 侧 +15 提交）
- 合入方式：`git merge --no-ff 5d8d5f7`（0 冲突），merge commit `764468d`
- 末行 marker：`OA-HISTORY-MERGE-DONE`

> 说明：2694 的准备预演（预演树 `f06cf9e`、558/557/0/1、0 冲突）基于旧 main 基线；本报告为对 `32a8251` 的重演结果。

---

## 0. Gate0（凭据与环境自证）

凭据经 `credential.helper store --file=/work/credstage/.git-credentials` 使用，**凭据内容不进入任何输出**。

```
$ git config --global --get credential.helper
store --file=/work/credstage/.git-credentials
$ timeout 60 git ls-remote https://github.com/stickland1101/one-agent.git HEAD refs/heads/main
32a8251...   HEAD
32a8251...   refs/heads/main
$ echo $?
0
```

结论：`rc=0` ✅；main 头 = `32a8251`（与任务书一致，未漂移）；feat 头 = `5d8d5f7`。

## 1. 独占克隆

- 路径：`/work/one-agent/lane-histmerge-fresh`（本 lane 独占）
- 方式：`git clone --depth 1 --filter=tree:0 --no-checkout` + sparse cone（`src tests public worker scripts reports skills eslint-rules`）
- 依赖：`npm ci`（275 包，供 tsc/套件）
- `gc.auto=0`；repo-local 身份；全流程 `git` 调用均 `timeout` 包裹
- **无浅克隆 merge-base** → `git fetch --deepen`（保留 tree:0 filter，未用 `blob:none`，未用 `fetch --all`）取得共同祖先 `dbe61f9`

## 2. 预演与合入

```
$ git checkout -b oa-history-merge-20261203   # 于 32a8251
$ git merge-tree --write-tree --name-only HEAD origin/feat/oa-history-slice-20261203
39d2025...        # 单行树 oid，无冲突文件列出
$ echo $?
0
```

- 预演树：`39d2025`（**0 冲突**）
- 实际合并 `--no-ff`：0 冲突成功，merge commit `764468d`
- **预演树 == 实际合并树**：`HEAD^{tree}` = `39d2025` ✔

改动面（相对 `32a8251`，仅 8 文件，全部为历史切片新增/接线）：

```
 reports/oa-history-mergeprep-20261203.md      | 119 +++
 reports/oa-history-slice-20261203.md          | 201 +++
 src/app/session-history-wiring.ts             | 379 +++（新）
 src/app/wave3-app.tsx                         | 121 +-
 tests/oa_history_live_paths_20261203.test.tsx | 303 +++（新）
 tests/oa_history_wiring_20261203.test.ts      | 440 +++（新）
 tests/run_oa_history_live_paths_20261203.sh   |  24 +++（新）
 tests/run_oa_history_wiring_20261203.sh       |  28 +++（新）
 8 files changed, 1602 insertions(+), 13 deletions(-)
```

正因 feat 基于旧 main，其旧基线两点 diff 会“显示删除” pyodide/b4 文件；三方合并按 merge-base 正确保留。已核验以下文件在合并后**均存在**（无误删）：
`src/execution/pyodide-worker.ts`、`tests/oa_pyodide_toolface_20261203.test.ts`、`tests/oa_mcp_b4_retry_banner.test.ts`、`reports/oa-pyodide-merge-20261203.md`、`reports/oa-mcp-b4-merge-20261203.md`、`reports/oa-mcp-b4fix-20261203.md`。

## 3. 门禁

### 3.1 双 tsc（基线 vs 合入后，均 rc=0 / 零输出）

| 树 | `tsc -p tsconfig.json` | `tsc -p tsconfig.app.json` |
|---|---|---|
| 基线 `32a8251` | **0** | **0** |
| 合入后 `764468d` | **0** | **0** |

### 3.2 全量套件双侧对比（`tests/run_oa_wave3_full_suite.sh`，`node --test`）

| 树 | tests | pass | fail | skipped |
|---|---|---|---|---|
| 基线 `32a8251` | 558 | 557 | **0** | 1 |
| 合入后 `764468d` | 573 | 572 | **0** | 1 |

- 新增 15 例 = `oa_history_wiring_20261203.test.ts` + `oa_history_live_paths_20261203.test.tsx`，全部 PASS。
- 失败集：基线 `{ }` → 合入后 `{ }` ⇒ **新增 FAIL=0** ∎。
- 跳过一个集合两侧逐字相同（唯一 skip）：
  `A4 R-c: an evicted value must not reach the mirror as plaintext [BLOCKED-CODEKNIFE]`（既有 residual，非本 lane 引入）。

### 3.3 A4 面 blob 前后对照（`git rev-parse <rev>:<path>`，逐文件）

base `32a8251` vs 合入后 `764468d`：

```
SAME  src/execution/secret-sink.ts        (MAX_EVER_SEEN_VALUES = 128 未动)
SAME  src/execution/secret-redaction.ts   (CREDENTIAL_SHAPES 未动)
SAME  src/execution/host-credentials.ts   (OA_SECRET_SOURCE 默认 vault)
SAME  src/app/entry-secret-source.ts
```

- `git diff --stat 32a8251 HEAD -- src/execution` → **空**（整目录字节未改）。
- `MAX_EVER_SEEN_VALUES = 128` 仍在（`secret-sink.ts:88`）。
- `OA_SECRET_SOURCE` 默认仍为 `vault`（`host-credentials.ts:91`：`env[OA_SECRET_SOURCE_KEY] ?? "vault"`）。

### 3.4 `public/` 未改（禁重建）

```
$ git diff --stat 32a8251 HEAD -- public
（空）
$ git diff 32a8251 HEAD -- public | wc -l
0
```

## 4. 发布与自证

- 报告随本提交并入工作分支，ff 推 `main`。
- 推前复核远端 `main` 仍为 `32a8251`（未漂移）；ff 推后远端 `main` 前进至本报告提交。
- `ls-remote` 自证见段B 收尾。

## 5. 回滚路径

如需回滚：`git revert -m 1 764468d`（撤销历史切片接线，保留 pyodide/b4 及其后提交），或 `git reset --hard 32a8251`（仅限未再前进的分支副本）。`public/` 与 A4 面从未改动，回滚不涉及密钥面。

---
末行：`OA-HISTORY-MERGE-DONE`
