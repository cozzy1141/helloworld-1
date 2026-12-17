# one-agent beta 提升前审计与回测准备（2026-12-18）

- 分支：`fix/one-agent-beta-promote-audit-20261218`
- marker：`ONE-AGENT-BETA-AUDIT-DONE`
- 基线：`origin/beta` = `22a797461eb02b7d22862b738a3a4bb1173c4ba7`（隔离 clone，仅本分支可写）
- Gate0：hostname=`d9a64b261e39`（≠ `hcss-ecs-47d5`），`/work` 存在，`df` 可用 107G（≥20G），PASS。
- 通路：`credential.helper=!cred-git-helper` 未改；`insteadOf` 已自动注入 github 规则；`/work/one-agent/.git` 缺失按已知空仓处理，未作为阻塞。未读取/回显任何 token/密钥。

## 1. 现场 refs / 祖先关系 / FF 判定

`git ls-remote --heads origin`（2026-12-17T18:08Z 抓取；关键头）：

| ref | full sha | 备注 |
|---|---|---|
| `refs/heads/main` | `666b198c2d2197ab50b5240587656652a3708f05` | 与任务记录 666b198 一致 |
| `refs/heads/beta` | `22a797461eb02b7d22862b738a3a4bb1173c4ba7` | 与任务记录约 22a7974 一致 |
| `refs/heads/fix/one-agent-narrow-20261215` | `cda0c4e8f510d4dd3352b48690fcf1003d1aad34` | 窄屏/发布入口选择修复，未合 beta |
| `refs/heads/fix/one-agent-wave3-entry-20261215` | `f5684726bbeb124e4d54acf8c91f720ab8b7d68e` | 隔离目录构建+当前产出选入口，未合 beta |

- `merge-base(main, beta)` = `666b198c2d2197ab50b5240587656652a3708f05`（即 main 当前头）。
- `main..beta`（beta-only）= **38**；`beta..main`（main-only）= **0**。
- 祖先数：`rev-list --count main` = **693**；`beta` = **731**；`merge-base` = **693**。
- `main` 是 `beta` 的祖先（`merge-base --is-ancestor main beta` 成功）；`beta` 不是 `main` 祖先。
- **FF 判定：`main -> beta` 可 fast-forward（纯前进，无 main-only 回退风险）。** 但这只是图关系可 FF，不代表内容可直接上线（见第 4 节阻断项）。

未合入 beta 且以 beta 为 base 的分支（均 `behind_beta=0`，各自可 FF/合并）：

| 分支 | head | ahead beta |
|---|---|---|
| `fix/one-agent-narrow-20261215` | `cda0c4e` | 1 |
| `fix/one-agent-wave3-entry-20261215` | `f568472` | 1 |
| `fix/one-agent-pi-ai-browser-20261215` | `892878b` | 1 |
| `fix/one-agent-bundle-backfill-20261215` | `798d616` | 2 |
| `fix/cred-beta-push-retest-20261216` | `950ff86` | 3 |
| `fix/one-agent-integration-20261215` | `08b57ac` | 4 |
| `fix/one-agent-stale-bundle-cleanup-20261215` | `c56592c` | 5 |
| `fix/one-agent-integration2-20261215` | `06e08ae` | 7 |
| `fix/one-agent-eval-nowrite-20261215` | `26d1039` | 8 |
| `fix/one-agent-integration3-20261215` | `f08231f` | 9 |

## 2. 测试 / 构建（检出 beta `22a7974`，`npm ci` 成功）

`package.json` scripts 原文：`test` 是占位失败脚本（`echo "Error: no test specified" && exit 1`），不是测试入口；仓库实际测试门以 `tests/run_oa_wave3_full_suite.sh` 与 CI 为准。

- `npm run typecheck:app`：`tsc -p tsconfig.app.json`，**RC=0**（无输出错误）。
- `bash tests/run_oa_wave3_full_suite.sh`（加入本支回归后复跑）：**RC=0**，原文汇总：
  - `# tests 679`
  - `# pass 678`
  - `# fail 0`
  - `# skipped 1`
  - 基线 beta 首次运行为 676 tests / 675 pass / 0 fail / 1 skipped；新增 3 项金库移除回归全过。
- `node eval/runner.mjs --mode reference`：**RC=0**，原文：
  - `mode=reference  total=50  pass=50  fail=0`
  - `Tier A: 10/10   Tier B: 40/40`
  - `regression gate (Tier A 10/10 + Tier B 40/40): PASS`
- `npm run build:wave3`：**RC=0**，`✓ 785 modules transformed`，`✓ built in 11.36s`。注意构建产生了**新 hash**入口 `wave3-app-tXnz1aet.js`（sha256 `5b22afa3414ba2cdf10e52545be470d52637c5e5e49ebca9fd6f8708e6a84ef7`）及 19 个新 chunk，而 `vite.config.ts` 明确 `emptyOutDir:false` 且不改 `public/index.html`；`public/index.html` 仍指向旧入口 `wave3-app-CQfSJAWS.js`。构建产生的未跟踪文件已清理，未提交。

## 3. 金库移除是否真落地（beta 代码逐项核验）

结论：**金库移除在 beta 源码与当前 live bundle 中已落地；main 仍是移除前代码，需要靠本次提升带过去。** 静态回归已补 `tests/oneagent_vault_removal_regression_20261218.test.ts`。

| 检查项 | 结果 | 证据（文件:行 / 命令） |
|---|---|---|
| `VAULT_LOCKED` 运行时代码/UI 入口 | **PASS** | `rg -n "VAULT_LOCKED\|解锁金库\|设置金库\|金库\|vault" src` 仅剩 `src/app/error-plain.ts:5`、`:18` 两行历史注释；无代码分支/文案 |
| `解锁金库` / `设置金库` UI 文案与面板 | **PASS** | `src`、`public/index.html`、`public/assets` 均 0 命中；`VaultUnlockPanel.tsx` 不存在 |
| 金库/凭据模块文件移除 | **PASS** | 以下均 absent：`src/ui/VaultUnlockPanel.tsx`、`src/ui/SnapshotStoragePanel.tsx`、`src/execution/vault-session.ts`、`src/execution/secret-vault.ts`、`src/execution/host-credentials.ts`、`src/execution/vault-snapshot-bridge.ts`、`src/app/credential-guide.ts`、`src/app/entry-secret-source.ts`、`src/app/host-vault-wiring.ts`、`src/providers/credential.ts` |
| live bundle 中金库残留 | **PASS** | 对 `public/assets` 搜 `VAULT_LOCKED` / `解锁金库` / `设置金库` / `VaultUnlockPanel` / `secret-vault` 均 0 个文件命中 |
| 旧金库错误文案降级处理 | **PASS** | 仅作为历史 error code 在纯函数测试里验证（`tests/oa_error_plain_20261214.test.tsx:101-230`），不再有金库入口 |
| main 上是否已移除 | **FAIL（预期，未提升）** | `git ls-tree origin/main` 仍有 `src/ui/VaultUnlockPanel.tsx`、`src/execution/vault-session.ts`、`src/execution/secret-vault.ts`、`src/app/host-vault-wiring.ts` 等；beta FF 提升后才生效 |

## 4. 陈旧 bundle / 发布入口（提升阻断项，UNKNOWN 不删原则）

| 检查项 | 结果 | 证据 |
|---|---|---|
| `public/index.html` 唯一模块入口存在 | **PASS** | 入口 `/assets/wave3-app-CQfSJAWS.js`，文件存在（sha256 `4907f949cd158472bbe4fd4b334bb46f3f80e4245480f13aa8ddd35741d61e45`） |
| live bundle 是否跟得上源码 | **FAIL** | 该 bundle 最后一次提交是 `93d580f`（2026-12-14 15:50Z）；其后 `src` 又有 10 个提交（c0bd921、18a5222、944e03f、af49a18、19f7ecd、f478127 等），实测重新 `build:wave3` 产出新 hash `wave3-app-tXnz1aet.js`，与 live 入口不同 |
| release 构建入口选择是否安全 | **FAIL** | `scripts/build-wave3-release.sh` 先构建再从所有 `public/assets/wave3-app-*.js` 里按字母序找第一个含 `mcp-server-retry` 的候选；旧 `CQf...` 字典序早于新 `tXnz...`，会重新选中陈旧 bundle，盖掉本次构建产物。现有修复在未合分支 `fix/one-agent-narrow-20261215`（`cda0c4e`）与 `fix/one-agent-wave3-entry-20261215`（`f568472`），建议只选一个机制合并，勿同时叠两套 |
| 陈旧 wave3 文件可安全清理？ | **不删（UNKNOWN/仍有引用）** | 以 live `CQfSJAWS.js` 为根做引用闭包，当前跟踪的 25 个 `wave3-app-*` 文件全部可达（25/25）；43 个 `index-*.js` 是 CI 旧回测 fixture 仍引用的历史包（见 `.github/workflows/deploy.yml` v18-v48 命令），不能按“陈旧”删除。故本支未删除任何资产 |

**提升判定：**
- 图关系：**可 FF**（main 是 beta 祖先，main-only=0）。
- 直接提升并部署：**NO-GO / 暂缓**，直到先把“发布入口只取本次构建产物”的修复（二选一：`fix/one-agent-narrow-20261215` 或 `fix/one-agent-wave3-entry-20261215`）合入，并在构建后确认 `public/index.html` 指向本次新 hash、线上不复用 `CQfSJAWS.js`。否则 CI 会构建新包但入口仍可能选到旧包，导致“构建绿、线上旧”。

## 5. 提升命令序 / 回滚点 / 提升后线上复验

以下由有 main/beta 写权限的集成者执行（本 lane 只推自己的审计分支，不执行 main/beta 写入、不部署）：

1. 记录现场并确认无漂移（main 仍为 `666b198` 或仍是 beta 祖先；若有新提交先重跑本审计）：
   ```bash
   git fetch origin
   git rev-parse origin/main origin/beta
   git merge-base --is-ancestor origin/main origin/beta && echo FF_OK
   git merge-base --is-ancestor origin/beta origin/main && echo BETA_AHEAD || true
   ```
2. 先合入且只合入一套发布入口修复（推荐 `fix/one-agent-wave3-entry-20261215`，隔离目录构建、单入口选择；或 `fix/one-agent-narrow-20261215`），按常规 PR/合并写入 beta，不 force、不重写历史；完成后重跑 `npm ci && npm run typecheck:app && bash tests/run_oa_wave3_full_suite.sh && node eval/runner.mjs --mode reference`。
3. 在已含入口修复的 beta 上本地演练 `bash scripts/build-wave3-release.sh`，断言：脚本输出的 `wave3 release entry` 等于本次新构建 hash，`public/index.html` 已切到新入口，且 `git diff` 中没有意外回退；确认后再提交/合并该 beta 状态。
4. **FF 提升命令（仅 fast-forward，绝不 force）：**
   ```bash
   git push origin origin/beta:refs/heads/main
   # 推送后用 ls-remote 复核 main 完整头 == beta 完整头
   git ls-remote origin refs/heads/main refs/heads/beta
   ```
5. **回滚点：**
   - 仓库回滚点：旧 main `666b198c2d2197ab50b5240587656652a3708f05`；提升前记录该完整 sha。仓库侧回滚仅在确需时由集成者用 `--force-with-lease` 指回旧 main（属历史回退，需审批），常规优先向前修复。
   - 线上回滚点：部署前 Cloudflare 生效 version_id（`scripts/deploy-ci.sh` 打印；手工 `scripts/deploy.sh` 会写 `.secrets/rollback-version.txt`），回滚执行 `CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... bash scripts/rollback.sh`（脚本会按当前 hashed Wave3 bundle 做回滚后可访问验证）。
6. **提升后线上复验清单：**
   - `curl -fsS https://agent.stickland.top/` 返回 200；HTML 中 `type="module"` 唯一入口为 `/assets/wave3-app-<新hash>.js`，且该 URL 返回 200；确认 live 入口不再是旧的 `wave3-app-CQfSJAWS.js`。
   - 拉取线上 HTML 与 live bundle 检索 `VAULT_LOCKED` / `解锁金库` / `设置金库` 均为 0（金库移除在线生效）；页面无旧金库入口。
   - 回归近期 UI：侧栏仅保留新任务入口、header 品牌去重且主题按钮图标化、模型选择器默认折叠且 Auto/Auto Router 置顶、全局搜索 Esc 关闭、设置仅标题栏入口、错误提示单行中文可关闭、删除会话 6s 撤销 toast。
   - 运行 `LOG_QUERY_KEY=*** bash scripts/verify_online.sh` 与 `python3 scripts/verify_mcp_online.py https://agent.stickland.top`，记录原始通过输出。
   - 对照部署前后 Cloudflare version_id，确认新版本已 100% 生效；观察首页/生成接口无 5xx 与 CSP/模块加载错误，必要时按上面回滚点切回旧 version。

## 6. 本支改动文件

- `reports/oa-beta-promote-audit-20261218/report.md`（本报告）
- `tests/oneagent_vault_removal_regression_20261218.test.ts`（金库移除静态回归守卫）
- 未改业务源码、未引入 React、未重构、未删除任何 bundle、未部署、未写 main/beta。
