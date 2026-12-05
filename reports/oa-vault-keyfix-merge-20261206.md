# OA vault provider-key 写路径修复 · 合入刀（3613 → main）2026-12-06

- 输入：3613 `OA-VAULT-KEYFIX-DONE @a596253`（分支 `fix/oa-vault-providerkey-20261206`）；3617/3620 生产 FAIL 与本修复同根因（prod 纯 UI `UNKNOWN_KEY`）。
- 显式远端：`https://github.com/stickland1101/one-agent.git`（**不从租约文件推断远端**）。
- 落点：hostname `26c0e14ccc2c`，控制目录 `/work/one-agent/repo`；独立候选工作树 `/work/oa-vault-keyfix-cand`。
- 纪律：串行主写唯一（本刀是唯一 main 写入者）；不改修复内容，只做独立快验、变基、合入、部署与生产 bundle 切换确认。

## Gate0（开工前，远端只读）

| 项 | 实测 | 判定 |
|---|---|---|
| 凭据 | `/work/credstage/.git-credentials` 397 B / 0600 复制到 `~/.config/git/credentials`，`credential.helper=store`、`gc.auto=0`；只核大小/权限，值不输出 | PASS |
| ls-remote（显式 URL） | `HEAD=refs/heads/main=17d62c0b5038733ca23ccd5762e3887ba01f2042`；`fix/oa-vault-providerkey-20261206=a5962536d6b7e0a583adad6e4f71080b0a5a4148` | PASS |
| 变基基点 | `git merge-base origin/main a596253 = 17d62c0…`；`rev-list --left-right --count origin/main...a596253 = 0 6`——分支已在最新 main 之上，变基为 no-op | PASS |
| main 写者 | 本刀开工后 `main` 全程回读 `17d62c0`，合并前再次 fetch 无漂移 | PASS |

## 独立快验（Gate0 后，不复用实现方自证）

候选树 `/work/oa-vault-keyfix-cand` detach `a596253`（`node_modules` 软链自 `/work/one-agent/repo`）。

### 1) 定向测试

| 套件 | 结果 |
|---|---|
| `tests/run_oa_vault_providerkey_write.sh`（本修复 K1–K9） | **9/9 pass，0 fail** |
| `run_oa_vault_init.sh`（既有） | 5/5 pass |
| `run_oa_secret_resolver_adopt.sh`（既有） | 10/10 pass |
| `run_oa_secret_vault_14c2.sh`（既有） | 10/10 pass |
| `run_oa_secret_vault_wiring.sh`（既有） | 10/10 pass |
| `run_oa_vault_write_contract.sh`（既有） | 15/15 pass |

### 2) 类型门

- `./node_modules/.bin/tsc -p tsconfig.json --noEmit` → **rc=0**
- `./node_modules/.bin/tsc -p tsconfig.app.json --noEmit` → **rc=0**
- 注记：本机 `npx tsc` 包装层出现空转挂起（无 tsc 子进程、零输出），改用仓内 `node_modules/.bin/tsc` 直跑；两树均慢（约 5/8 分钟），但 rc 已直接捕获，非 `tail` 退出码。

### 3) 生产 bundle 复现（根因对齐）

| 项 | 实测 |
|---|---|
| 生产入口 | `GET https://agent.stickland.top/` HTTP 200（`cf-cache-status: HIT`），`assets/wave3-app-BuZOe9fO.js`，1,049,882 B，sha256 `90521beda2b92a912d10626ddb965e8b38c3e792fa0f54e8fd3a3da1e4f3b10d` |
| main@17d62c0 本地重建 | `npm run build:wave3` 输出 **同名同内容** `wave3-app-BuZOe9fO.js`，sha256 `90521bed…` 完全一致 → 生产当前跑的就是 pre-fix main 构建 |
| 生产 bundle 标记 | 修复前标记：`credential resolution failed`=1、`UNKNOWN_KEY`=1、`OA_PROVIDER_API_KEY`=2、`OA_VAULT_VERIFIER`=1；修复新增面 **缺失**：`VAULT_KEY_WRITE_FAILED`=0、`金库未解锁或不可写`=0 |
| 候选 @a596253 本地重建 | 新入口 `wave3-app-wVuegqX5.js`，1,050,816 B，sha256 `98bddeaf6101bf58ff8ff86bf92344f141f11621e14ee134ea29c4ac13a14c17`；`VAULT_KEY_WRITE_FAILED`=2、`金库未解锁或不可写`=1，`OA_PROVIDER_API_KEY`=2 |

结论：生产为 pre-fix main 的逐字节构建，缺的正是「UI 填 key → vault 条目」写路径；候选构建补上该路径并生成新入口。根因与本修复面**对齐**，且可预注册部署后应切换到的 bundle 名/哈希：`wave3-app-wVuegqX5.js` / `98bddeaf…`（同 CI 构建环境已由 main 复现验证）。

快速验证边界：本段只做定向套件 + 双 tsc + bundle 对齐；CI 侧 `tests/run_oa_wave3_full_suite.sh` 会在 main push 后全量复跑（该脚本按 `tests/*.test.ts` 自动收录本套件）。

## 合入

- 分支 `merge/oa-vault-keyfix-20261206` 基于 `a596253`（其基点为最新 `main@17d62c0`，`git rebase origin/main` no-op）。
- 以 `--no-ff` 合入 `main`，保留可追溯合并点；仅含修复 5 文件：`src/providers/settings.ts`、`src/app/wave3-app.tsx`、`tests/oa_vault_providerkey_write.test.ts`、`tests/run_oa_vault_providerkey_write.sh` 与本报告；无删除。
- 推送 `main` 后由 GitHub Actions（`.github/workflows/deploy.yml`）跑 CI → `deploy-production`（build → `scripts/build-wave3-release.sh` 切 live 入口 → wrangler 部署 → 线上冒烟/MCP 验证）。

## 部署复验

见文末追加段（随后续 readback 提交补入）：Actions run 结论、生产入口 bundle 名/哈希切换、标记核查。

状态：已合入并推送，待 Actions 部署复验。
