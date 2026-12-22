# OA-BETA-9EB7-TRAIN-DONE — one-agent beta→main 整提清单（单切面：祖先FF判 / 独有 / 冒烟 / 回滚点）

- **Lane**: `fix/oa-beta-9eb7-train-20261223`
- **Repo**: `one-agent`
- **基线/目标**: `main` @ `88aca4dcee33`；待整提源 `beta` @ `9eb7bcd671b8`（本报告快照）
- **性质**: 纯报告核验（无产品代码改动）；只推本 fix 分支，未推 `main`/`beta`，未删分支。
- **隔离**: `/work/oa-9eb7train-66976b80`（目录名带本会话唯一后缀 `66976b80`）；会话专属 tmp `/tmp/oa-9eb7train-66976b80`；未写共享 checkout。
- **防双修**: 本 lane 只刷新整提清单，不改产品代码、不合入 `beta`。`merge-oa` 仍在飞，`beta` 头可能继续移动；实际提升前必须重新核对头。
- **状态**: **已结算待合**（未执行合并；合并后才算完成）。

## 0. Gate0 正面核对

| 条件 | 实际 | 结论 |
|---|---|---|
| 落租约宿主 | `BRIDGE_CRED_LEASE=lease-cred-one-agent-20261216`，`BRIDGE_CRED_LANE/TRACE=66976b80`；hostname `53873d5bd4f2` 仅 12 位 hex，**不单独作为沙箱证明**，以租约环境为准 | PASS |
| `/work/one-agent` 是 git 仓 | `git rev-parse --is-inside-work-tree` → `true`；`origin` 为 broker URL | PASS |
| remote 经 insteadOf 指向 broker | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/`（另有 `git@github.com:`、cnb）；隔离 clone 的 `origin` 为 `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| 磁盘 | `df -h /work` → overlay 108G，可用 105G（≥20G） | PASS |
| 凭据 | 走 capability broker；未匿名直连 github.com 私仓；token 未入日志/报告 | PASS |
| 隔离 clone | `git clone --filter=blob:none` 到 `/work/oa-9eb7train-66976b80`；sparse-checkout 限定 `src/tests/scripts/public/worker/prompts/skills/eslint-rules`，未全量拉 reports | PASS |

## 1. 祖先 / FF 判定

远端快照（2026-12-22T23:50:31Z；首次 23:49:35Z 遇 broker 502，重试成功）：

- `main=88aca4dcee33c28e2fc1761f135926958a6f29ee`
- `beta=9eb7bcd671b8a77c3803002c918edd08b9a32799`

判定：

- `git merge-base --is-ancestor origin/main origin/beta` → **rc=0**：`main` 是 `beta` 祖先。
- `git merge-base --is-ancestor origin/beta origin/main` → **rc=1**：`beta` 不是 `main` 祖先（非 no-op）。
- `git rev-list --count origin/main..origin/beta` → **24**；`origin/beta..origin/main` → **0**（main-only=0）。
- merge-base = `88aca4d`；`beta` tree = `d02e05f196ec9c5d347b97a5e6b1628369ece0f8`。
- `git merge-tree --write-tree origin/main origin/beta` → **rc=0**，结果 tree `d02e05f` **等于 beta tree**：零冲突，可 `main` fast-forward 到 `9eb7bcd6`。

证据：`evidence/ancestry.txt`、`evidence/merge-tree.txt`。

## 2. 独有构成（24 个 beta-only）

- 24 = **6 个 merge commit + 18 个非 merge**；`main-only=0`。
- `main..beta` diffstat：**100 files changed, 15735 insertions(+), 34 deletions(-)**。
- 文件分类：reports **50**、tests **7**、public 构建产物 **39**、其他产品源码 **4**：
  `scripts/hooks/pre-push`、`src/app/wave3-app.tsx`、`src/execution/capability-snapshot.ts`、`src/ui/CronPanel.tsx`
  （另有 `public/index.html` 属 public 面）。
- 完整 24 条（oldest first，含 sha/日期/父提交/标题）：`evidence/ff-list.txt`。

## 3. 冒烟证据（真跑相关 CLI）

仓库无独立产品 CLI 入口；使用仓库既有 `run_oa_*` 运行器与真实 hook 脚本（真 DOM、真 localStorage、真 git hook spawn），不是仅 unit/build。全部在 `beta` @ `9eb7bcd6` 工作树上执行。

| 模块 | 确切命令 | 结果原文（节选） | rc |
|---|---|---|---|
| DiffPreview（verify52） | `OUT=/tmp/oa-9eb7train-66976b80/smoke/out-verify52 bash tests/run_oa_verify52_diff_preview_20261222.sh` | `# tests 2` `# pass 2` `# fail 0` | 0 |
| CronPanel create 失败反馈（verify53） | `OUT=/tmp/oa-9eb7train-66976b80/smoke/out-verify53 bash tests/run_oa_verify53_cron_create_error_20261222.sh` | `ok 1 - VERIFY53 cron create failure renders an alert, keeps the draft, and emits no unhandled rejection` `# pass 1` `# fail 0` | 0 |
| capability-snapshot（verify57） | `OUT=/tmp/oa-9eb7train-66976b80/smoke/out-verify57 bash tests/run_oa_verify57_capability_snapshot_20261223.sh` | `# tests 8` `# pass 8` `# fail 0`（含 `ok 8 - default storage: the real localStorage path persists and reloads`） | 0 |
| pre-push live-entry gate | `./node_modules/.bin/tsc tests/oa_live_entry_prepush_gate_20261222.test.ts --outDir /tmp/oa-9eb7train-66976b80/prepush --rootDir . --target ES2022 --module ESNext --moduleResolution Bundler --strict --skipLibCheck --types node --lib ES2022` 然后 `TMPDIR=/tmp/oa-9eb7train-66976b80/tmp OA_REPO_ROOT=/work/oa-9eb7train-66976b80 node --test /tmp/oa-9eb7train-66976b80/prepush/tests/oa_live_entry_prepush_gate_20261222.test.js` | `# tests 4` `# pass 4` `# fail 0`（stale 拦截 / 推送提交而非工作树 / 非 live 分支放行 / hook 接线） | 0 |
| bundle freshness（辅助） | `TMPDIR=/tmp/oa-9eb7train-66976b80/tmp bash scripts/build-wave3-release.sh --check` | `wave3 bundle fresh: /assets/wave3-app-CneSxvGv.js`；`wave3 bundle sha256: 86f799cb...a56a55` | 0 |

原始日志：`evidence/focused-verify52.log`、`focused-verify53.log`、`focused-verify57.log`、`prepush-hook.log`、`bundle-check.log`。未跑全量套件（本切面为整提核对 + 相关冒烟）。

## 4. 回滚点

- **回滚点 = `main` @ `88aca4dcee33`**（提升前 head）。源 head = `beta` @ `9eb7bcd671b8`。
- 因是 FF，无 merge commit：回滚即由维护者把 `main` 指回 `88aca4d`，或 revert `88aca4d..9eb7bcd` 区间。
- 本 lane 未推 `main`/`beta`，回滚点未被本 lane 改动。

## 5. 登记面清单（registry / env / 双写面 / 冲突面 / schema）

| 面 | 结论 | 理由 |
|---|---|---|
| registry | **无** | `main..beta` 无运行时 registry 文件变更；敏感路径名过滤只命中 reports 下的 `browser-results.json`、`wrangler-dev.log`、`registry-surface.txt`，均为报告证据。 |
| env | **无** | 产品代码（`src/worker/scripts`）新增行无 `process.env` / `import.meta.env`。 |
| 双写面 | **无** | 产品源码新增行无 `localStorage.`/`sessionStorage.`/`indexedDB`/`fetch(`/`.put(`/`.delete(` 等持久化或网络写。 |
| 冲突面 | **无** | `main` 是 `beta` 祖先且 `main-only=0`；`merge-tree` rc=0 且结果 tree 等于 beta tree。 |
| schema | **无** | `schema.sql`、`wrangler.toml`、`package*.json`、`.mcp.json`、`tsconfig*`、`vite.config.ts` diffstat 为空；`SNAPSHOT_SCHEMA_VERSION` 在 src 无定义/值变更，仍为 `oa-capability-snapshot/1`。 |

证据：`evidence/registry-surface.txt`、`evidence/merge-tree.txt`。

## 6. 新问题

- **环境（非产品）**：2026-12-22T23:49:35Z 首次 `git ls-remote` 遇 broker `502`；23:50:19Z 重试成功。影响：无，清单基于重试后的头。建议：对 broker 短暂 502 做重试/退避，勿立即判 blocked。
- **产品/代码新问题：无。**

## 7. 推送范围与自核

- 只推 `fix/oa-beta-9eb7-train-20261223`；**未推 `main`/`beta`**；未删除任何分支（因此无 403 记录）。
- 推送后 `git ls-remote` 自核见 `evidence/push-selfcheck.txt`；最终 head 以本 lane `done` 通知前的 `ls-remote` 为准。

## 8. 结论

**GO（按快照头）**：`main` 88aca4d 是 `beta` 9eb7bcd6 祖先，`main-only=0`、`beta-only=24`，merge-tree 零冲突；相关冒烟全部 rc=0；登记面无 registry/env/双写/schema 变更。**已结算待合**（OA-BETA-9EB7-TRAIN-DONE）；`merge-oa` 在飞，合并前需复核 `beta` 头未移动。
