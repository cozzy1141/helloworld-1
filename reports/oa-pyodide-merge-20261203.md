# Pyodide 接线合入 main — 合入报告（分段执行）

- 工作分支：`oa-pyodide-merge-20261203`
- 合入源（被测）：`feat/oa-pyodide-wire-20261203` @ `405691f`
- 合入基线：`main` @ `a50f923`（B4 合入刀 2704 已落地：`OA-MCP-B4-MERGE-DONE`）
- 合入方式：`git merge --no-ff 405691f`（0 冲突），merge commit `b9ef1ec`
- 末行 marker：`OA-PYODIDE-MERGE-DONE`

---

## 0. Gate0（凭据与环境自证，先跑后写）

凭据直投落点 `/work/credstage/.git-credentials`，通过 `credential.helper store --file=...` 使用，**凭据内容不进入任何输出**。

```
$ git config --global --get credential.helper
store --file=/work/credstage/.git-credentials
$ test -f /work/credstage/.git-credentials ; echo $?
0
$ timeout 120 git ls-remote https://github.com/stickland1101/one-agent.git HEAD refs/heads/main refs/heads/feat/oa-pyodide-wire-20261203
a50f9231b210603e9acedba01198b6faf31a6420	HEAD
405691fbbb019d23f5e8a25f934bd000c87d4888	refs/heads/feat/oa-pyodide-wire-20261203
a50f9231b210603e9acedba01198b6faf31a6420	refs/heads/main
$ echo $?
0
```

结论：`rc=0` ✅，凭据可用；main 头 = `a50f923`，被测分支头 = `405691f`。

## 1. 独占克隆

- 路径：`/work/oa-pyodide-merge-r1920`（本 lane 独占，未复用既有目录）
- 方式：`git init` + sparse + `git fetch --filter=tree:0 --no-tags`（**未用 `blob:none`**）
- sparse 面：`/*` 且排除 `!/data/`（`data/*` 不落盘）
- repo-local 身份：`user.name=OA Pyodide Merge Bot` / `user.email=oa-pyodide-merge@local`；`gc.auto=0`
- 全流程 `git` 调用均带 `timeout 120`，输出重定向后 `tail`

## 2. 合入预演与执行

```
$ git checkout -b oa-pyodide-merge-20261203 origin/main
# 基线：a50f923 docs(b4merge): 修正 merge commit 父提交记录 [OA-MCP-B4-MERGE-DONE]

$ git merge-tree --write-tree --name-only HEAD 405691f
330da2ce99cea7a71a879de04ed2e69906dee0f2        # 无冲突输出（仅树 oid）

$ git merge --no-ff --no-edit 405691f -m "merge(pyodide-merge): ..."
# 10 files changed, 1562 insertions(+), 2 deletions(-)
# merge commit b9ef1ec
```

冲突面：**0 冲突**（merge-tree 未列出任何冲突文件；`--no-ff` 直接成功）。

改动面（相对 `a50f923`）：

```
 reports/oa-pyodide-wire-20261203-evidence/{browser-harness.ts.txt,browser-run.json,gates.txt}
 reports/oa-pyodide-wire-20261203.md
 src/app/main.tsx
 src/app/wave3-app.tsx
 src/execution/pyodide-worker.ts            (新)
 src/index.js
 src/ui/Terminal.tsx
 tests/oa_pyodide_toolface_20261203.test.ts (新)
 10 files changed, 1562 insertions(+), 2 deletions(-)
```

## 3. 门禁

### 3.1 双 tsc（基线 vs 合入后，均 rc=0）

| 树 | `tsc -p tsconfig.json` | `tsc -p tsconfig.app.json` |
|---|---|---|
| 基线 `a50f923` | **0** | **0** |
| 合入后 `b9ef1ec` | **0** | **0** |

### 3.2 全量套件双侧对比（`tests/run_oa_wave3_full_suite.sh`，`node --test`）

| 树 | tests | pass | fail | skipped |
|---|---|---|---|---|
| 基线 `a50f923` | 545 | 544 | **0** | 1 |
| 合入后 `b9ef1ec` | 558 | 557 | **0** | 1 |

- 新增 13 例 = `tests/oa_pyodide_toolface_20261203.test.ts`，全部 PASS。
- 失败集基线 `{ }`，合入后 `{ }` → **新增 FAIL=0**（diff=0 ∎）。
- 既有 1 skipped 两侧一致（非本 lane 引入）。

### 3.3 Pyodide 定向测试

```
$ OA_REPO_ROOT=$PWD node --test .../tests/oa_pyodide_toolface_20261203.test.js
# tests 13 / pass 13 / fail 0 / cancelled 0 / skipped 0
```

### 3.4 A4 面字节一致（`worker/src` + `src/execution/secret-redaction.ts`）

`git diff --stat a50f923 HEAD -- worker/src src/execution/secret-redaction.ts` → **空**；逐文件 sha256 对照：

```
SAME src/execution/secret-redaction.ts
SAME worker/src/allowlist.ts
SAME worker/src/d1log.ts
SAME worker/src/mcp-entry.ts
SAME worker/src/mcp.ts
SAME worker/src/proxy.ts
SAME worker/src/ratelimit.ts
SAME worker/src/schedules.ts
```

128 值上限 / `CREDENTIAL_SHAPES` 承载面字节未动。

### 3.5 `public/` 未改（禁重建）

```
$ git diff --stat a50f923 HEAD -- public
（空）
$ git diff a50f923 HEAD -- public | wc -l
0
```

本 lane 未跑 vite build、未写 `public/`。

## 4. B4 祖先校验（推 main 前）

```
$ git merge-base --is-ancestor a50f923 HEAD && echo yes
yes        # B4 合入提交 a50f923 已在待推 main 的祖先链内
```

## 5. 推送

- 工作分支 `oa-pyodide-merge-20261203`：骨架 `fef464d` 先推（检查点），合入与报告随后推送。
- `main`：`a50f923..b9ef1ec` 普通 push（快进到 merge commit），`ls-remote` 自证见提交末尾。

## 6. 结论

合入 0 冲突；双 tsc 0；全量 558/557/0/1（新增 FAIL=0）；定向 13/13；A4 面字节一致；`public/` 零改动。main 已推 `b9ef1ec`。

OA-PYODIDE-MERGE-DONE
