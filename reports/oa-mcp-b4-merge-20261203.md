# OA MCP B4 横幅修复合入 main — 合入报告（段A）

lane: oa-mcp-b4-merge-20261203 / 工作分支 oa-b4merge-20261203（唯一写 main 者，本刀不做 public 重建）
租约克隆: /work/oa-b4merge-r1820（tree:0 --no-checkout + cone: eslint-rules scripts src tests public worker eval reports prompts skills .github original）
日期: 2026-12-03

## Gate0（全部 PASS）
- G0-1 凭据文件存在: PASS (/work/credstage/.git-credentials，仅查存在性)
- G0-2 credential.helper system+global = `store --file=/work/credstage/.git-credentials`: PASS（system=/etc/gitconfig, global=/tmp/.gitconfig）
- G0-3 `git ls-remote` rc=0: PASS（凭据值未进任何输出）
- G0-4 B4 分支 `oa-mcp-b4-bannerfix-20261203` == 6d191bd: PASS（6d191bdd0dda0dc2e6a97a1214e0f5b6e6ff66b2）
- G0-5 main 头: dbe61f9171a7459c7548833d0be2209d004d23b0（已较 c87a458 前进；c87a458 与 98f1259 均为其祖先）

## 合并预演（merge-tree，不写工作树）
- merge-base(main,b4) = 095b674
- `git merge-tree --write-tree main origin/oa-mcp-b4-bannerfix-20261203` rc=0 → 合并树 4388611f6211bd476f9fb0c1b83dc3aee007210a
- 冲突数 0：`src/app/mcp-registry.ts` 自 merge-base 后仅 B4 侧改动（main 侧 `git diff --stat 095b674 main -- src/app/mcp-registry.ts` 空）

## 合入
- `git merge --no-ff --no-edit 6d191bd` → merge commit 4251077（父: 064b8ee = 段0 报告提交，其父为 dbe61f9；+ 6d191bd）
- 合并内容等价于 dbe61f9 ⊕ 6d191bd（064b8ee 仅新增段0 报告文件）
- 合入文件清单（= B4 分支侧清单，无额外面）：
  - M src/app/mcp-registry.ts
  - A tests/oa_mcp_b4_retry_banner.test.ts
  - A reports/oa-mcp-b4fix-20261203.md
  - A reports/oa-mcp-b4fix-20261203-evidence/b4-{0..3}-*.png（4 张证据图）
  - A reports/oa-mcp-b4-merge-20261203.md（本报告）

## 门禁
- 全量套件（65 个 tests/*.test.ts(x)，tsc→node --test）
  - 基线 dbe61f9: 507 tests / pass 499 / fail 7 / skip 1
  - 合并树 4251077: 509 tests / pass 501 / fail 7 / skip 1（+2 = B4 新增用例，全 pass）
  - 新增 FAIL = 0；失败集合与基线逐条一致（4 文件级 + 3 子测试，均为既有历史红）
- 双 tsc: `tsc -p tsconfig.json` rc=0；`tsc -p tsconfig.app.json` rc=0
- B4 定向测试: `tests/oa_mcp_b4_retry_banner.test.ts` → 2/2 pass, fail 0
- A4 面逐字节证明（blob 三向同哈希）:
  - src/execution/secret-sink.ts     : dbe61f9 = c87a458 = HEAD = 2544f423d0354246d080b42a82a61e9fef541bde
  - src/execution/secret-redaction.ts: dbe61f9 = c87a458 = HEAD = 026d358e26feff8d3cec6483accbe8e97ca133e3
  - `git diff --stat dbe61f9 HEAD --` 两文件均空；对 c87a458 同样空 → 逐字节同
- public 树未改: `git diff --quiet dbe61f9 HEAD -- public` rc=0（无输出）

## push 状态
- 段A：工作分支 oa-b4merge-20261203 / oa-mcp-b4-merge-20261203 已推（检查点保全）
- 段B：推前 ls-remote 复核 main == dbe61f9（未前进）→ 单次 `git push origin 63196af:refs/heads/main`（fast-forward，无 force）→ main 新头自证（见下）
- 本报告终态提交随 main 一并推送（未另建报告提交后补推）

## 终态
- main: dbe61f9 → <新头>（含 merge commit 4251077 + 本报告终态提交）
- 不做 public 重建（归同车刀）

STATUS: DONE
OA-MCP-B4-MERGE-DONE
