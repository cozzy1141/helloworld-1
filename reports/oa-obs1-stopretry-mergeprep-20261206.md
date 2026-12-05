# oa-obs1-stopretry-mergeprep-20261206 — Stop/Retry 合入预演（分支-only，不写 main）

- 远端（显式，非租约推断）: https://github.com/stickland1101/one-agent.git
- 被合入分支: fix/oa-obs1-stopretry-20261205 @ d7aca2bffe8ec497f1dc4da2078b91f828c72289（3452 DONE；3473 第6步复验 PASS @a50ff1d）
- 目标主线: main @ aaca19f533a9b66f51617298277e2970a3a87a30（首回合时点）
- 预演分支: merge/oa-stopretry-mergeprep-20261206（合入预演用，不推送 main、不部署）
- 约束: 纯前端（WebContainer/Pyodide 浏览器内，无服务端沙箱）；本 lane 分支-only

## seg0 — Gate0 + 取仓 + merge-tree 预演检查点（本回合唯一块）
### Gate0（微步单块法第1段）
- 凭据: `~/.config/git/credentials` 在位（本机 HOME=/tmp，落点 `/tmp/.config/git/credentials`），权限 600、目录 700；`/work/credstage` 在本租约不存在（磁盘现状为准，未从租约/转录文件推断任何凭据值），凭据值全程未打印。
- helper: `git config --global credential.helper=store` → `$HOME/.git-credentials`（600，store 落点已核）。
- 显式远端探针: `timeout 60 git ls-remote https://github.com/stickland1101/one-agent.git refs/heads/main refs/heads/fix/oa-obs1-stopretry-20261205` → **rc=0**
  - `aaca19f533a9b66f51617298277e2970a3a87a30  refs/heads/main`（与任务给定 main aaca19f 一致）
  - `d7aca2bffe8ec497f1dc4da2078b91f828c72289  refs/heads/fix/oa-obs1-stopretry-20261205`（与给定 fix 头 d7aca2bf 一致）
- 取仓: 复用既有工作树 `/work/one-agent` + `git fetch --filter=tree:0 origin main '+refs/heads/fix/oa-obs1-stopretry-20261205:refs/remotes/origin/fix/oa-obs1-stopretry-20261205'`（rc=0），sparse cone = .github eslint-rules prompts public reports scripts skills src tests worker；回读 refs 命中上述两 SHA；merge-base = 274d9e03d783e7af1ebec02695b831bc848ca75d。

### merge-tree 预演（无写树、无合并提交）
- `git merge-tree --write-tree --name-only aaca19f533… d7aca2bffe…` → **rc=0**，结果 tree `e00d01d5baedcab0df0a914aac218ba1c65856c1`，**冲突文件 0**（输出无逐文件冲突行）。
- 双侧对账（base 274d9e0 → 两侧）: main 侧改动 34 文件、fix 侧改动 10 文件、**交集 ∅**（故无同文件双改，也就无文本冲突面）。

### 冲突面清单（逐文件，≤40 行）
```
overlap = ∅   (0 files)   ->  冲突面: 无
fix 侧 (10):
  src/app/wave3-app.tsx
  tests/oa_obs1_stopretry_20261205.test.tsx
  tests/run_oa_obs1_stopretry_20261205.sh
  reports/oa-obs1-stopretry-20261205.md
  reports/oa-obs1-stopretry-20261205-evidence/{01-retry-error,02-retry-success,03-stop-streaming,04-after-stop-reload}.png
  reports/oa-obs1-stopretry-20261205-evidence/{browser-result.json,full-suite-summary.txt}
main 侧 (34, 摘要): package{,-lock}.json, public/assets/index-977f244e94.js,
  scripts/patch_grep_v38.py, worker/src/mcp.ts,
  src/agent/toolLoop.ts, src/app/mcp-registry.ts, src/contracts/execution-backend.ts,
  src/execution/{backends,host-credentials,pyodide-worker,secret-vault,vault-session,vault-snapshot-bridge}.ts,
  src/mcp/{client,serverConfig}.ts, src/ui/{McpServerConfig,Terminal,VaultUnlockPanel}.tsx,
  tests/{grep_backtest.py,mcp_client.test.ts,mcp_ui.test.ts,oa_pyodide_toolface_20261203.test.ts,tool_execution.test.ts},
  tests/{oa_vault_init.test.tsx,run_oa_vault_init.sh},
  reports/oa-p2-merge-20261205.md, reports/oa-pi18-p2-fix-20261205.md,
  reports/oa-pi18-p2-residual-fix-20261205.md, reports/oa-vault-merge-20261205.md,
  reports/oa-vault-init-20261205/{OA-VAULT-INIT.md,README.md,evidence/full-suite-reconciliation.txt,evidence/typecheck.txt}
```

### rebase 重演点注记
- fix 基点 274d9e0 → 当前 main aaca19f 已漂移（41cbe33 之后合入 OA-VAULT-MERGE：ff5e90a→8e7d29f→199928f→b71ccd3→aaca19f）。本预演分支现基于 fix 头 d7aca2b；下一回合将 `git rebase aaca19f` 重演 6 个提交（8c8b675..d7aca2b），再对 rebase 后头做 merge-tree/双侧对账。3516 深色合入若在此期间推进致 main 头再次漂移，按同一 rebase 重演点重演并如实注记。
- 下一回合: 双侧全量失败集对称差门禁表、双 tsc、合入后第6步冒烟任务书（Retry 同 prompt 无重复、Stop partial 入 transcript）。

## 状态
- 本回合（检查点块）完成；marker: OA-STOPRETRY-MERGEPREP-PARTIAL
