# OA-BETA-READY-1046 — one-agent beta 提升前只读审计

- 报告分支：`investigate/one-agent-beta-ready-20261215`（从 `origin/beta` `45528ec` 切出，只提交本报告文件）
- Marker：`OA-BETA-READY-DONE`
- 审计时间：2026-12-15（UTC 03:00–03:15）
- 隔离目录：`/work/oa-beta-ready-1046`；临时目录：`/tmp/lane-oa-beta-ready-1046/`
- 未合 beta/main、未部署、未删分支、未读取或打印任何凭据值（只使用 `/work/gitcred-stage/.git-credentials` 的既有 staged helper）。

## 0. Gate0（写任何文件前）

| 条件 | 实测 | 判定 |
| --- | --- | --- |
| hostname 非 `hcss-ecs-47d5` | `55a79afdfda1` | PASS |
| `/work` 存在且可写 | 存在、可写 | PASS |
| staged 凭据可读 one-agent beta/main | `git ls-remote` rc=0，`beta=45528ec82a6fa7ea0ef70f5fe67832e8a9475f74`，`main=666b198c2d2197ab50b5240587656652a3708f05` | PASS |
| 隔离目录可建 | `/work/oa-beta-ready-1046` 创建成功 | PASS |
| 临时文件只写指定目录 | 全部日志/构建中间产物在 `/tmp/lane-oa-beta-ready-1046/` | PASS |
| `df` 余量 >=20G | `Available=109,860,950,016 B`（约 102.3 GiB） | PASS |

Gate0 全部通过后才创建隔离仓库；未触碰共享目录 `/work/one-agent`。

## 1. 审计方法

- 在 `/work/oa-beta-ready-1046` 单独 `git init`，remote 指向 `https://github.com/stickland1101/one-agent.git`。
- **显式 refspec fetch**（非懒克隆/非全量懒取回）：
  - `refs/heads/main:refs/remotes/origin/main`
  - `refs/heads/beta:refs/remotes/origin/beta`
  - `refs/heads/fix/*:refs/remotes/origin/fix/*`（一次取回全部 19 支 `fix/*`）
- 祖先/独有提交判定全部在本地对象库用 `git merge-base` / `git merge-base --is-ancestor` / `git rev-list` 完成，不再联网补取。

## 2. beta 相对 main 的提交与文件面

### 2.1 提交关系

- `merge-base(beta, main) = 666b198c2d2197ab50b5240587656652a3708f05`（即当前 `main` 头）。
- `main..beta = 33` 个提交（22 个普通提交 + 11 个 merge 提交）；`beta..main = 0`。
- 结论：`main` 是 `beta` 的直接祖先，`beta` 相对 `main` 为线性领先，无 main 独有提交；提升可采用 fast-forward 或普通 merge，不会产生内容回退冲突。
- 33 个提交（旧→新）：
  - `7f9734c` 金库区去调试前缀 + 按状态只显一个适用动作（VAULT-ACTIONS）
  - `b1ab382` 记录 OA-VAULT-ACTIONS 报告 head
  - `e7d21f5` 历史生成错误单行中文、可关闭折叠详情（ERROR-PLAIN）
  - `f47d08f` / `47496a8` 合并 vault-actions、error-plain
  - `8c8054f` / `5a3a2b7` 去解释文案 + 报告（STRIP-EXPLAINERS）
  - `ee135f3` / `3998627` 删会话 6s 撤销 toast + 报告（DELETE-CONFIRM）
  - `46e4246` / `20ac907` / `25b58a9` / `1eefc31` / `0a121dc` 移除本地金库 + 报告/冲突口径（REMOVE-VAULT）
  - `9075de9` / `1a28702` / `04e4c9c` 合并 strip-explainers、delete-confirm、remove-vault
  - `93d580f` / `9c3213f` 删除“打开工作区”误导入口、只留标题栏设置入口（WORKSPACE-LABEL）
  - `c0bd921` 全局搜索 Esc 可靠关闭（SEARCH-ESC）
  - `18a5222` / `ed84642` Auto/Auto Router 置顶 + 报告（AUTO-PIN）
  - `451960a` / `664ab02` / `388c94a` 合并 search-esc、workspace-label、auto-pin
  - `944e03f` 侧栏去内部标签 + 收起按钮无障碍名同步（SIDEBAR-LABELS）
  - `af49a18` 模型分组默认折叠 + 最近使用去重（PICKER-FOLD）
  - `6b293af` / `65280a3` / `831c2c2` / `c013075` 两份报告与合并 sidebar-labels、picker-fold
  - `19f7ecd` / `45528ec` header 去重品牌 + 纯图标主题切换 + 合并（HEADER-BRAND，当前 beta 头）

### 2.2 文件面（`main...beta`，310 文件，+11,561 / -806,981 行）

| 面 | 数量/状态 | 说明 |
| --- | --- | --- |
| `src/` | 32：2 A / 10 D / 20 M | 金库整块删除（`secret-vault.ts`、`vault-session.ts`、`vault-snapshot-bridge.ts`、`host-credentials.ts`、`host-vault-wiring.ts`、`entry-secret-source.ts`、`credential-guide.ts`、`provider credential.ts`、`VaultUnlockPanel.tsx`、`SnapshotStoragePanel.tsx`）；新增 `error-plain.ts`、`TranscriptError.tsx`；改 `wave3-app.tsx`、`settings.ts`、`modelPicker.ts`、`GlobalSearch.tsx`、`ThemeToggle.tsx` 等 |
| `tests/` | 52：5 A / 28 D / 16 M / 3 R | 删除纯金库测试/夹具；新增 header/sidebar/picker/error-plain 回归；同步旧断言 |
| `public/assets/` | 72：14 A / 49 D / 8 R | 删除 42 个旧 `index-*.js` 遗留 bundle、替换若干 wave3 分块；新增 `wave3-app-quickjs-*.wasm` 等 |
| `reports/` | 151 A | 各 lane 报告与浏览器证据（vault/header/sidebar/picker/error/delete/search/workspace 等） |
| `public/index.html` | 1 M | 入口切到 `wave3-app-*.js` |
| `vite.config.ts`、`eval/e2e/oa-gap-q3-browser.e2e.mjs` | 各 1 M | 构建配置/浏览器脚本随金库移除同步 |
| `worker/`、`wrangler.toml`、`package.json`、`package-lock.json`、`.github/`、`scripts/` | **0 变更** | 架构仍是纯静态 SPA + 薄 Worker；无新增服务端依赖/绑定 |

### 2.3 审计中发现的提升阻断项

**阻断项 B1：beta 删除了全部 42 个遗留 `public/assets/index-*.js`，导致 CI 29 条 Python 旧回测门中 28 条失败。**

- 删除发生在合并提交 `04e4c9c`（其两个父提交 `1a28702`、`0a121dc` 都仍各有 42 个遗留 `index-*.js`，合并解析后全部删除；当前 main 仍有 42 个，beta 为 0）。
- main 中已由 `026968b` 建立的 34 个 `tests/fixtures/legacy-index/index-*.js` 是对 `../../../public/assets/index-*.js` 的软链接；beta 下实测 **34/34 断链**。
- `.github/workflows/deploy.yml` CI 的旧回测步骤既引用这些软链接夹具，也直接引用 `public/assets/index-5e8df10b1b.js`、`index-9376c686b4.js`、`index-5285dcbc10.js`、`index-a00c660365.js`、`index-b0cf9ca4c3.js` 等文件（beta 中均不存在）。
- 影响：main 推送后 CI 会在 `hook_backtest.py`（v18）即失败并阻断 `deploy-production`；即使人工绕过 CI 部署，也丢失了这批回归门。**提升前必须先修复**（恢复遗留资产，或把夹具/工作流改到仍在仓库的副本/新 bundle 并重跑 29 条全绿）。
- 复跑明细见 §4.3。

**提示项 B2（非阻断但需确认部署链路）：**

- beta 提交中的 `public/index.html` 当前引用 `public/assets/wave3-app-CQfSJAWS.js`，该 bundle 最后更新于 `93d580f`，**不包含其后合并的 sidebar-labels / picker-fold / header-brand 最新源码改动**（bundle 内仍能搜到旧文案 `最近 · 本机会话`、无 `model-auto-pin`）。
- 本次从 `45528ec` 源码执行 `scripts/build-wave3-release.sh` 可成功生成新 bundle（`wave3-app-ByE9tIc1.js`）并切换入口，说明源码本身可构建；仓库 CI 在 main 上会先重新构建再部署，因此走 CI 会带上最新源码。但若 supervisor 用“直接复制提交的 `public/` 产物”方式部署，会部署到旧 bundle。提升时应确保走 `.github/workflows/deploy.yml` 的 build 步骤，或额外补一次构建产物提交。

## 3. 远端 `fix/*` 分支合入判定（显式 fetch + merge-base）

- 远端 heads：除 `main`、`beta` 外共 19 支 `fix/*`，已按 `refs/heads/fix/*` 显式取回并逐支判定。
- **未合入 beta 的分支清单（有 beta 未包含的独有提交）：空（0 支）。** 19/19 均为 `beta` 祖先，`ahead_beta=0`。
- 其中 11 支尚未进入 `main`，但均已包含在 `beta` 中，会随 beta 一并提升；8 支早已在 `main`。

| 分支 | 远端 head | 是 beta 祖先 | 已入 main | merge-base(branch,beta) | 独有提交(beta..branch) | 判定 |
| --- | --- | --- | --- | --- | --- | --- |
| `fix/one-agent-auto-pin-20261214` | `ed84642cdf02a1e2f114e8fbfc9a22ca54bdf976` | YES | NO | `ed84642c` | 0 | 已并入 beta，无未合入提交 |
| `fix/one-agent-delete-confirm-20261214` | `399862747b5c2faf84f403a5358dd3f8fdb20dbd` | YES | NO | `39986274` | 0 | 已并入 beta，无未合入提交 |
| `fix/one-agent-error-plain-20261214` | `e7d21f55a4d72042926785d579330e737b66ea5b` | YES | NO | `e7d21f55` | 0 | 已并入 beta，无未合入提交 |
| `fix/one-agent-error-toast-v2-20261214` | `d2160ccf085576cd601bca4f24c511eced3c293c` | YES | YES | `d2160ccf` | 0 | 已在 main/beta，无未合入提交 |
| `fix/one-agent-header-brand-20261215` | `19f7ecdb3da232b3d740c46283378fbbbad59ec5` | YES | NO | `19f7ecdb` | 0 | 已并入 beta，无未合入提交 |
| `fix/one-agent-hide-debug-20261214` | `2424cf19a01f6afaf4cc9914a974dc2344c1a2a9` | YES | YES | `2424cf19` | 0 | 已在 main/beta，无未合入提交 |
| `fix/one-agent-model-picker-20261214` | `7fba8748f6a8c7cb882e41cbba2c568de8b9fbc1` | YES | YES | `7fba8748` | 0 | 已在 main/beta，无未合入提交 |
| `fix/one-agent-panel-default-20261214` | `ec81b9b2743534b5cfc83ce1e4251d4adb58fbf6` | YES | YES | `ec81b9b2` | 0 | 已在 main/beta，无未合入提交 |
| `fix/one-agent-panel-simplify-20261214` | `2f048f3cc34c22332a343a4016edd07e9bf3965c` | YES | YES | `2f048f3c` | 0 | 已在 main/beta，无未合入提交 |
| `fix/one-agent-picker-clip-20261214` | `1b849a4f0a7ca6149f46d3f94b2840ac49fe2caa` | YES | YES | `1b849a4f` | 0 | 已在 main/beta，无未合入提交 |
| `fix/one-agent-picker-fold-20261215` | `65280a3e23d1ad5bb9ea4bfd3d39e36fdf05ce57` | YES | NO | `65280a3e` | 0 | 已并入 beta，无未合入提交 |
| `fix/one-agent-remove-vault-20261214` | `0a121dcf60d3bd448ab664c714c6b3642de32929` | YES | NO | `0a121dcf` | 0 | 已并入 beta，无未合入提交 |
| `fix/one-agent-search-esc-20261214` | `c0bd9218ead025601788b822b2b79114f771fc9b` | YES | NO | `c0bd9218` | 0 | 已并入 beta，无未合入提交 |
| `fix/one-agent-sidebar-labels-20261215` | `6b293af03462dae665f8769ccdd09e3f1fa6e79c` | YES | NO | `6b293af0` | 0 | 已并入 beta，无未合入提交 |
| `fix/one-agent-strip-explainers-20261214` | `5a3a2b78889cb0677de10a71dbde578e31d542d1` | YES | NO | `5a3a2b78` | 0 | 已并入 beta，无未合入提交 |
| `fix/one-agent-ui-residual-20261214` | `9d6acac4a5aab81f33d8bfec364fd421e5453ab9` | YES | YES | `9d6acac4` | 0 | 已在 main/beta，无未合入提交 |
| `fix/one-agent-vault-actions-20261214` | `b1ab38215f53ac4f856d0948797a874c0e9dc600` | YES | NO | `b1ab3821` | 0 | 已并入 beta，无未合入提交 |
| `fix/one-agent-vault-flow-20261214` | `d6b92515e945d7f8502b8a84a9d8930500792cd6` | YES | YES | `d6b92515` | 0 | 已在 main/beta，无未合入提交 |
| `fix/one-agent-workspace-label-20261214` | `9c3213fdef966be3eb3f7205b99af3041a325658` | YES | NO | `9c3213fd` | 0 | 已并入 beta，无未合入提交 |

## 4. beta 构建/测试门禁复跑结果

环境：Node `v22.23.5`，npm `11.21.3`；隔离目录 `/work/oa-beta-ready-1046`；临时输出均在 `/tmp/lane-oa-beta-ready-1046/`。验证后工作树构建/回测改动已清理，报告分支只保留本报告。

### 4.1 通过项

| 门禁 | 命令/方式 | 结果 |
| --- | --- | --- |
| 依赖安装 | `npm ci` | rc=0（271 packages；5 vulnerabilities 为 npm audit 提示） |
| Wave3 发布构建 | `bash scripts/build-wave3-release.sh` | rc=0；生成 `wave3-app-ByE9tIc1.js`，sha256 `c0c6ba16b9856d394e2dbd35af96203e57b1789329ca28213f9c5faac6e2623b`；含 `mcp-server-retry` |
| TS 项目类型检查 | `npx tsc -p tsconfig.json` | rc=0 |
| app 类型检查 | `npm run typecheck:app` | rc=0 |
| Worker 类型检查 | `npx tsc worker/src/*.ts --noEmit ...` | rc=0 |
| 全量 TS 套件 | `bash tests/run_oa_wave3_full_suite.sh`（`OUT` 指向临时目录） | rc=0；**674 tests / 673 pass / 1 skipped / 0 fail** |
| eval 评测门 | `node eval/runner.mjs --mode reference` | rc=0；total=50 pass=50 fail=0；Tier A 10/10，Tier B 40/40 |
| MCP KV 三件套回归 | `bash tests/run_mcp_kv_wiring_20261205.sh` | rc=0；5/5 pass |
| catalog 一致性 | `public/assets/catalog-data-v3.js` 导入检查 | rc=0；2311 models |
| 入口引用一致性 | index `type=module` 主 JS 存在 | rc=0 |
| Worker dry-run | `npx wrangler deploy --dry-run --outdir <临时目录>` | rc=0；只 dry-run 未部署；KV/D1/ASSETS 绑定可解析 |
| Python 旧回测 | 29 条中仅 `tests/proxy_timeout_backtest.py` | rc=0（1/29） |

### 4.2 失败项：CI 旧回测 28/29 失败（阻断项 B1）

以下步骤在 beta `45528ec` 逐条按 `.github/workflows/deploy.yml` 参数复跑；失败原因均为遗留 bundle/夹具文件缺失：

| # | 回测 | rc |
| --- | --- | --- |
| 1 | `tests/hook_backtest.py` | 1（缺失 legacy-index/index-6b43af336f.js） |
| 2 | `tests/ext_conflict_backtest.py` | 1（同上） |
| 3 | `tests/delivery_check_backtest.py` | 1（同上） |
| 4 | `tests/longtask_visible_backtest.py` | 1（同上） |
| 5 | `tests/compact_backtest.py` | 1（Node harness 因缺失输入失败） |
| 6 | `tests/multisession_backtest.py` | 1（同上） |
| 7 | `tests/subagent_backtest.py` | 1（同上） |
| 8 | `tests/cache_backtest.py` | 1（缺失 legacy-index 夹具） |
| 9 | `tests/multisession_ui_v27_backtest.py` | 1（Node harness 缺失输入） |
| 10 | `tests/catalog_resilience_v28_backtest.py` | 1（缺失 legacy-index 夹具） |
| 11 | `tests/todo_v28_backtest.py` | 1（同上） |
| 12 | `tests/proxy_timeout_backtest.py` | **0（唯一通过）** |
| 13 | `tests/stream_truncation_backtest.py` | 1（缺失 `public/assets/index-5e8df10b1b.js`） |
| 14 | `tests/loop_guard_backtest.py` | 2（缺失 `index-9376c686b4.js`/基线） |
| 15 | `tests/stream_idle_backtest.py` | 1（缺失 legacy-index 夹具） |
| 16 | `tests/read_paging_backtest.py` | 1（同上） |
| 17 | `tests/edit_backtest.py` | 1（同上） |
| 18 | `tests/offline_edit_e2e.py` | 1（缺失 legacy bundle） |
| 19 | `tests/grep_backtest.py` | 1（缺失 `index-977f244e94.js`） |
| 20 | `tests/usage_ledger_backtest.py` | 2（产物不存在） |
| 21 | `tests/budget_guard_backtest.py` | 3（Node harness 缺失输入） |
| 22 | `tests/budget_ledger_v41_backtest.py` | 3（v41 基线缺失） |
| 23 | `tests/session_accounting_v42_backtest.py` | 3（v41 基线缺失） |
| 24 | `tests/tool_budget_backtest.py` | 1（缺失 legacy-index 夹具） |
| 25 | `tests/tool_pair_backtest.py` | 1（harness 无输出） |
| 26 | `tests/fs_lock_backtest.py` | 1（缺失 `index-6b43af336f.js`） |
| 27 | `tests/py_warm_backtest.py` | 1（harness FATAL） |
| 28 | `tests/tool_timeout_backtest.py` | 2（缺失 `index-5285dcbc10.js`/基线） |
| 29 | `tests/stream_ui_isolation_backtest.py` | 1（缺失 `index-b0cf9ca4c3.js`） |

## 5. 提升前清单（supervisor）

1. **修复 B1 后才能提升**：恢复 beta 合并时误删的 42 个 `public/assets/index-*.js`（或等价修复 34 个 `legacy-index` 夹具与 CI 中 5 处直接引用），随后复跑 `.github/workflows/deploy.yml` 全部 29 条 Python 旧回测确认全绿；否则 main CI 会在 `hook_backtest.py` 失败并阻断部署。
2. **确认提升头无漂移**：提升时重新 `git ls-remote` 核对 `refs/heads/beta`；本次审计头为 `45528ec82a6fa7ea0ef70f5fe67832e8a9475f74`，`main=666b198c2d2197ab50b5240587656652a3708f05`。
3. **合并方式**：`main` 是 `beta` 祖先且 `beta..main=0`，可 fast-forward/merge；无需手工解冲突。
4. **走 CI 构建链路（注意 B2）**：确保 main 的 `.github/workflows/deploy.yml` 在部署前执行 `build-wave3-release.sh`，生成最新 `wave3-app-*.js` 并切换 `public/index.html`；不要直接复制 beta 工作树中较旧的 `wave3-app-CQfSJAWS.js`。
5. **架构约束确认**：`worker/`、`wrangler.toml`、依赖与 CI 脚本相对 main 零变更；仍为纯静态 SPA + 薄 Worker；无金库/口令/解锁后端。
6. **保留既有部署顺序**：MCP KV seed 在 deploy 前，deploy 后跑 `verify_online.sh` 与 `verify_mcp_online.py`；`MCP_SERVERS_KV` 绑定存在（dry-run 已验证）。
7. **分支卫生**：19 支 `fix/*` 均已包含在 beta，提升后可按既有策略另行清理；本 lane 未删任何分支。

## 6. 部署后回测项（线上 `https://agent.stickland.top`）

1. **冒烟/基础**：首页 200、无白屏/无 pageError、入口为最新 `wave3-app-*.js`、CSP/安全头正常；`verify_online.sh`、`verify_mcp_online.py` 通过。
2. **金库移除**：
   - 设置面板只有网关地址 + API key 输入；无“金库/解锁/口令/快照与存储”面板或提示。
   - 填写网关 + API key 后刷新页面值仍在（`oa-wave3-settings-v1`），无需解锁，下一次发送直接可用；key 不出现在 transcript/log。
   - 预置旧 `oa.secret-vault.14c2.v1.*` 残留字节后刷新：无弹窗/无 `role=alert`/不报 `VAULT_LOCKED`/发送仍可用；历史错误只显示一句中文并可展开/关闭，不露原始错误码。
3. **header / sidebar**：
   - header 无重复 `one-agent` 标题；品牌只在侧栏（logo `aria-label/title=one-agent`），header 图标不溢出。
   - 主题切换为纯图标（无“深色/浅色”文字），`aria-label/title` 与图标随状态切换，点击后 `data-theme`/`oa-theme` 持久化，刷新保持。
   - 侧栏分组标签为“最近”，无“最近 · 本机会话”、无用户“本机”badge；收起按钮 `aria-label/title` 在“收起侧边栏/展开侧边栏”间切换，收起后 logo 仍可辨；“＋更多操作”只有“新建任务”，无“打开工作区”，设置入口仅标题栏一个。
4. **模型选择器（picker）**：
   - 顶部 `Auto` → `Auto Router` 固定顺序，当前项有明确 current/active 标记；分组默认折叠，展开 OpenRouter 计数/列表正常且菜单在视口内可内部滚动。
   - 搜索（如 `claude opus`/`gpt-4o`/`openrouter gpt-4o`）跨组直达并自动展开命中分组；Escape 可关闭。
   - 选择/重开：最近使用与收藏/分组不重复渲染同一 canonical 模型；选中后 chip、`localStorage` 路由与重新打开后的 active 状态一致。
5. **窄屏（390/540px）**：
   - 页面无横向溢出；header 控件均可见可点；侧栏抽屉可开/关、无内部标签；picker 弹出层不裁剪且内部滚动；设置面板与 key 输入可达；删除会话撤销 toast 完整落在视口内且按钮可点。
6. **key 未配置发送**：
   - 清空 key（网关空/非空两种）时发送置灰，提示为短句“未配置 API key”/“未配置网关地址和 API key”/“未配置网关地址”之一；点“去配置”打开设置并聚焦 API key 输入框；不发出 `/api/proxy` 请求、无异常。
   - 若触发发送守卫，聊天区显示“未配置 API key，请在「模型与网关」填写。”并进入 error 相；不会出现 `VAULT_LOCKED` 等原始码。
7. **其他随 beta 上线的行为回归**：
   - 删除会话出现含标题的 6s 撤销 toast，点撤销恢复并刷新仍在；6s 不操作后删除生效；删当前/最后一个会话落到已有会话或真空态，不自动新建。
   - 全局搜索框内/框外 Esc 均可关闭；设置面板打开时 Esc 只关搜索不误关设置；Ctrl+K 仍可打开。
   - MCP 白名单配置（`_servers`、deepwiki/context7 initialize/tools/list）按既有线上脚本验证通过。

OA-BETA-READY-DONE
