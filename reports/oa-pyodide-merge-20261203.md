# Pyodide 接线合入 main — 合入报告（分段执行，段A/段0）

- 工作分支：`oa-pyodide-merge-20261203`
- 合入源（被测）：`feat/oa-pyodide-wire-20261203` @ `405691f`
- 目标基线：`main` @ `a50f923`（B4 合入刀 2704 已落地：`OA-MCP-B4-MERGE-DONE`）
- 本段范围：段A / 段0 — Gate0 自证 + 独占克隆 + 工作分支 + 骨架检查点。**main 未推、未合入、未跑门禁。**
- 末行 marker：`OA-PYODIDE-MERGE-SEG0-DONE`

---

## 0. Gate0（凭据与环境自证，先跑后写）

凭据直投落点 `/work/credstage/.git-credentials`，通过 repo-local/global `credential.helper store --file=...` 使用，**凭据内容不进入任何输出**。

```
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

- 路径：`/work/oa-pyodide-merge-r1920`（本轮独占，未复用既有目录）
- 方式：`git init` + `git remote add origin` + `git config core.sparseCheckout true` + `git sparse-checkout init --no-cone`
- 部分克隆：`git fetch --filter=tree:0 --no-tags`（**未用 `blob:none`**、**未做全量 checkout**）
- sparse 面：仅 `reports/`（`printf 'reports/\n' > .git/info/sparse-checkout`），`data/*` 不落盘
- repo-local 身份：`user.name=OA Pyodide Merge Bot` / `user.email=oa-pyodide-merge@local`；`gc.auto=0`
- 全流程 `git` 调用均带 `timeout 120`，输出重定向后 `tail`

## 2. 工作分支

```
$ git checkout -b oa-pyodide-merge-20261203 origin/main
$ git log --oneline -1
a50f923 docs(b4merge): 修正 merge commit 父提交记录 [OA-MCP-B4-MERGE-DONE]
```

工作分支基线 = main `a50f923`。

## 3. 下一段（段A 剩余）计划

1. `git merge-tree` 预演 `405691f` 合入 `a50f923`，冲突面如实登记。
2. `--no-ff` 本地合入，生成 merge commit。
3. 门禁：定向用例 + 全量套件双侧失败集 diff=0 + 双 `tsc` 0 + A4 面（`worker/src` + `src/execution/secret-redaction.ts`）sha256 逐字节同 + `public/` diff quiet。
4. 报告补终稿并推工作分支检查点；**仍不推 main**（段B 由下回合执行，推前再验 B4 已在 main 祖先）。

## 4. 本段状态

- main：**未推**（`main` 仍为 `a50f923`）
- 工作分支：仅本骨架提交（检查点）
- 合入/门禁：未执行

OA-PYODIDE-MERGE-SEG0-DONE
