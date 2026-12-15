# OA-LEGACY-ASSETS-1106 — 修复 beta 遗留 index 资产误删导致的 CI 旧回测断链

- Lane / 分支：`oa-legacy-assets-1106` / `fix/oa-legacy-assets-fixtures-20261215`
- Marker：`OA-LEGACY-ASSETS-DONE`
- 派发时远端头（`git ls-remote`）：
  - `beta = 45528ec82a6fa7ea0ef70f5fe67832e8a9475f74`（本分支基点）
  - `main = 666b198c2d2197ab50b5240587656652a3708f05`
  - 报告分支 `investigate/one-agent-beta-ready-20261215 = 2c4f93869f1de0a08b63202a2c8cdea9b6444026`
  - `fix/oa-legacy-assets-fixtures-20261215` 派发时尚不存在
- 隔离目录：`/work/oa-legacy-assets-1106`
- 临时文件目录：`/tmp/lane-oa-legacy-assets-1106/`
- 约束：只推本修复分支；未合 `beta`/`main`、未部署、未删分支/回测、未 skip/放宽断言。

## 0. Gate0（任何仓库写入前）

| 条件 | 实测 | 判定 |
| --- | --- | --- |
| hostname 为租约主机（非 `hcss-ecs-47d5`） | `55a79afdfda1`，非 `hcss-ecs-47d5` | PASS |
| `/work` 存在且可建隔离目录 | `/work` 存在；仅新建 `/work/oa-legacy-assets-1106`，未触碰共享或其他 lane 目录 | PASS |
| staged 凭据可读 one-agent beta | 使用既有 `/work/gitcred-stage/.git-credentials` staged helper，`git ls-remote` rc=0，读到 `beta=45528ec...`、`main=666b198...` | PASS |
| 临时文件只写指定目录 | npm cache、tmp、回测日志、构建日志、TS 输出均在 `/tmp/lane-oa-legacy-assets-1106/` | PASS |
| `df` 余量 >= 20G | 约 `101G` Available（overlay `/`） | PASS |

说明：未把 12 位 hex 主机名单独当作沙箱证明；同时核验了 `/work` 实际工作根、新建隔离 clone、远端访问与写入边界。Gate0 全部通过后才创建隔离目录并写入。

## 1. 根因结论（B1）

**判定：42 个遗留 `public/assets/index-*.js` 的删除不是预期改动，而是合并提交 `04e4c9c` 的错误解析；应恢复原文件，而不是把回测改指新 bundle。**

证据：

- `04e4c9cdb177bbfdccc4f23d0d605f63b362f1c5` 是 `1a28702` 与 `0a121dc` 的 merge。
- 遗留文件计数：`origin/main` = **42**，`04e4c9c^1` = **42**，`04e4c9c^2` = **42**，合并提交 `04e4c9c` = **0**，当前 `beta 45528ec` = **0**。
- `git diff --stat origin/main 04e4c9c^1 -- 'public/assets/index-*.js'` 与 `04e4c9c^2` 对 `main` 的差异均为空：三方内容逐字节一致；`0a121dc` 自身未改任何 `index-*.js`。
- `reports/oa-remove-vault-20261214/report.md` §6「有意保留的历史物」明确写明：`public/assets/index-5285dcbc10.js` 等旧 `index-*` 构建是 CI 回测按文件名 pin 的历史基线，不是线上入口，**有意保留**。
- 但合并提交 `04e4c9c` 的提交说明称“public/assets + index.html 重新构建/重链”，实际将该 42 个历史基线文件一并删除；构建链本身不会删它们（`vite.config.ts` 为 `emptyOutDir: false`，`scripts/build-wave3-release.sh` 只新增/切换 `wave3-app-*`）。
- 既有提交 `026968b` 已把旧回测迁到 34 个软链接夹具 `tests/fixtures/legacy-index/index-*.js -> ../../../public/assets/index-*.js`；`04e4c9c` 后实测 **34/34 断链**。
- `.github/workflows/deploy.yml` 另有 5 个旧 bundle 直接引用：`index-5e8df10b1b.js`、`index-9376c686b4.js`、`index-5285dcbc10.js`、`index-a00c660365.js`、`index-b0cf9ca4c3.js`。
- 这些旧 bundle 承载 `__piV49*` 等旧实现面，新 `wave3-app-*` 是独立 React 外壳，不含这些回归靶点；把回测改指新 bundle 会改变被测对象/断言语义，不合要求。

42 个文件分类：34 个软链接夹具目标 + 5 个 CI 直接引用 + 3 个其他历史基线（`index-839347bd86.js`、`index-8dc28d19dc.js`、`index-9ef2b59f40.js`），合计 42。

## 2. 修复内容

- 在 `beta 45528ec` 上创建分支 `fix/oa-legacy-assets-fixtures-20261215`。
- `git checkout origin/main -- 'public/assets/index-*.js'`，恢复**全部 42 个且仅此 42 个**文件；与 `origin/main`、`04e4c9c^1`、`04e4c9c^2` 的内容差异均为 0。
- 未改任何 `tests/`、软链接夹具、`.github/workflows/deploy.yml`、断言、`src/`、`public/index.html` 或 wave3 构建产物。
- 修复提交：`6de4dc1f079fab7325b12370b100dbd567c76f7d`（42 files changed, 794406 insertions）。
- 恢复后：`public/assets/index-*.js` = 42，`tests/fixtures/legacy-index` 断链 = 0，5 个直接引用文件全部存在。

## 3. 回测：先复现 28 条失败，再验证 29/29 全绿

方法：显式 refspec fetch `beta` / `main` / 报告分支，无懒取回；`npm ci` rc=0（271 packages）。29 条命令逐条取自 `.github/workflows/deploy.yml` 的 `run: python3 tests/...`，仅把 `--out` 重定向到 `/tmp/lane-oa-legacy-assets-1106/`。修复后按 CI 顺序先执行 `build-wave3-release.sh` 再跑 29 条。

复现阶段（`45528ec` 原样）：**1 pass / 28 fail**。失败原因全部是缺失遗留 `index-*.js` 或其导致的 Node harness 无法加载输入；唯一既有通过项是 `proxy_timeout_backtest.py`。

修复后：**29 pass / 0 fail**。

| # | 回测 | 修复前 rc | 修复后 rc |
| --- | --- | --- | --- |
| 1 | `tests/hook_backtest.py` | 1 | 0 |
| 2 | `tests/ext_conflict_backtest.py` | 1 | 0 |
| 3 | `tests/delivery_check_backtest.py` | 1 | 0 |
| 4 | `tests/longtask_visible_backtest.py` | 1 | 0 |
| 5 | `tests/compact_backtest.py` | 1 | 0 |
| 6 | `tests/multisession_backtest.py` | 1 | 0 |
| 7 | `tests/subagent_backtest.py` | 1 | 0 |
| 8 | `tests/cache_backtest.py` | 1 | 0 |
| 9 | `tests/multisession_ui_v27_backtest.py` | 1 | 0 |
| 10 | `tests/catalog_resilience_v28_backtest.py` | 1 | 0 |
| 11 | `tests/todo_v28_backtest.py` | 1 | 0 |
| 12 | `tests/proxy_timeout_backtest.py` | 0 | 0 |
| 13 | `tests/stream_truncation_backtest.py` | 1 | 0 |
| 14 | `tests/loop_guard_backtest.py` | 2 | 0 |
| 15 | `tests/stream_idle_backtest.py` | 1 | 0 |
| 16 | `tests/read_paging_backtest.py` | 1 | 0 |
| 17 | `tests/edit_backtest.py` | 1 | 0 |
| 18 | `tests/offline_edit_e2e.py` | 1 | 0 |
| 19 | `tests/grep_backtest.py` | 1 | 0 |
| 20 | `tests/usage_ledger_backtest.py` | 2 | 0 |
| 21 | `tests/budget_guard_backtest.py` | 3 | 0 |
| 22 | `tests/budget_ledger_v41_backtest.py` | 3 | 0 |
| 23 | `tests/session_accounting_v42_backtest.py` | 3 | 0 |
| 24 | `tests/tool_budget_backtest.py` | 1 | 0 |
| 25 | `tests/tool_pair_backtest.py` | 1 | 0 |
| 26 | `tests/fs_lock_backtest.py` | 1 | 0 |
| 27 | `tests/py_warm_backtest.py` | 1 | 0 |
| 28 | `tests/tool_timeout_backtest.py` | 2 | 0 |
| 29 | `tests/stream_ui_isolation_backtest.py` | 1 | 0 |

原始日志与 JSON：`/tmp/lane-oa-legacy-assets-1106/repro/`、`/tmp/lane-oa-legacy-assets-1106/fix/`。

## 4. 构建 / 类型检查 / TS 套件

| 门禁 | 结果 |
| --- | --- |
| `npm ci` | rc=0（271 packages，5 vulnerabilities 为既有 npm audit 提示） |
| `bash scripts/build-wave3-release.sh` | rc=0；产出 `wave3-app-ByE9tIc1.js`，sha256 `c0c6ba16b9856d394e2dbd35af96203e57b1789329ca28213f9c5faac6e2623b`；构建后恢复的 42 个 `index-*.js` 仍在、断链仍为 0 |
| `npx tsc -p tsconfig.json` | rc=0 |
| `npm run typecheck:app` | rc=0 |
| `OUT=/tmp/lane-oa-legacy-assets-1106/ts-suite bash tests/run_oa_wave3_full_suite.sh` | rc=0；**674 tests / 673 pass / 1 skipped / 0 fail**（与审计基线一致，无回归） |

构建验证后已还原 `public/index.html` 并删除本次临时生成的未跟踪 `wave3-app-*` 产物，使分支差异仅保留 B1 必需的 42 个遗留 `index-*.js` 与本报告；未在 lane 内重建/提交 B2 产物。

## 5. B2 确认（不在本 lane 重建提交产物）

确认此前审计结论：`beta` 提交中的 `public/index.html` 指向旧 `wave3-app-CQfSJAWS.js`，该产物早于 sidebar-labels / picker-fold / header-brand 最新源码；本次从源码执行 `scripts/build-wave3-release.sh` 成功生成新 `wave3-app-ByE9tIc1.js` 并切换入口，证明 CI 构建链可用。**部署必须走 `.github/workflows/deploy.yml` 的构建步骤**，不要直接复制 beta 工作树中已提交的 `public/` 产物。本 lane 未重建/提交 wave3 产物（B1 修复不依赖此动作）。

## 6. 提交与推送

- 修复提交：`6de4dc1f079fab7325b12370b100dbd567c76f7d`
- 报告提交：本报告文件单独一笔，紧随修复提交。
- 只推 `fix/oa-legacy-assets-fixtures-20261215`；`beta`/`main` 未动，未合并、未部署。分支远端 head 以 push 后 `git ls-remote` 核实为准。

## 附录：恢复的 42 个文件

```
public/assets/index-01cb5d1829.js
public/assets/index-05429750f4.js
public/assets/index-0948cf6b12.js
public/assets/index-0e458e004c.js
public/assets/index-104b65a7f1.js
public/assets/index-10b4d2a6ac.js
public/assets/index-12fa006187.js
public/assets/index-3228728831.js
public/assets/index-33e10bcd40.js
public/assets/index-3b8be6b8e3.js
public/assets/index-481e4c4e49.js
public/assets/index-50bb82fe33.js
public/assets/index-5285dcbc10.js
public/assets/index-5e8df10b1b.js
public/assets/index-62d421990d.js
public/assets/index-6799a4b4b1.js
public/assets/index-69e5b409b3.js
public/assets/index-6b43af336f.js
public/assets/index-839347bd86.js
public/assets/index-8bb9e939e2.js
public/assets/index-8dc28d19dc.js
public/assets/index-9376c686b4.js
public/assets/index-96f833cf00.js
public/assets/index-977f244e94.js
public/assets/index-999dec157f.js
public/assets/index-9ef2b59f40.js
public/assets/index-a00c660365.js
public/assets/index-a53b9e082d.js
public/assets/index-a6e0eb2d4b.js
public/assets/index-b0cf9ca4c3.js
public/assets/index-b6279fe4db.js
public/assets/index-ba300ec461.js
public/assets/index-bae96fb698.js
public/assets/index-bce50394f8.js
public/assets/index-bf013bef6d.js
public/assets/index-c73e13ee40.js
public/assets/index-ca374d806f.js
public/assets/index-d174332543.js
public/assets/index-dc3f0fac6c.js
public/assets/index-e293f269eb.js
public/assets/index-e654a4f253.js
public/assets/index-e704608123.js
```

OA-LEGACY-ASSETS-DONE
