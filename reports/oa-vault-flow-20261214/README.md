# OA-VAULT-FLOW-20261214 · 金库流程自相矛盾的 UX 修复

分支：`fix/one-agent-vault-flow-20261214`（基线 `origin/beta` @ `f87044b`）
范围：**只改 UX 文案与引导**。金库加密、存储、resolver、fail-closed 语义零改动。

## 0. Gate0（落点核对，先于任何写入）

| 检查 | 实测 | 结论 |
|---|---|---|
| hostname 不是控制面 `hcss-ecs-47d5` | `756510241fd7` | ✅ |
| `/work` 存在 | `/work`（含 gitcred-stage、其他 lane 目录） | ✅ |
| `/work` 可用磁盘 > 20G | overlay 108G，Avail **106G** | ✅ |

隔离目录：`/work/one-agent-vault-flow-20261214`（未使用共享 `/work/one-agent`）。
临时文件：`/tmp/lane-oa-vault-flow/`（浏览器脚本、站点副本、截图、日志）。
克隆用 staged 凭据（`-c credential.helper='store --file=/work/gitcred-stage/.git-credentials'`），无匿名克隆。

## 1. 线上实测复现（修复前，agent.stickland.top）

真实 Chromium（Playwright 1.66.0 / chromium-1259），线上现役入口
`assets/wave3-app-DnlQ1-1E.js`。**未设置金库**状态下：

| 观察点 | 修复前实测 |
|---|---|
| 侧栏标题 | `本机密钥（可选）` |
| 保存 key 失败提示 | `保存失败：金库未解锁或不可写，API key 未落入金库。本次修改仅在当前会话内存中生效；解锁金库后重新保存即可写入。` |
| 发送消息 | transcript：`生成失败：credential resolution failed: VAULT_LOCKED` |
| 输入框下方 | 同一条英文原文**再出现一次**（`generation-actions-status`），实测 `englishErrorOccurrences = 2` |
| 解锁 / 设置入口 | **0 个**（`anyVaultActionButton = 0`） |

即：文案说“可选”+“内存里可用”，实际发送**必需**且失败提示为英文原文、重复两处、无出口。

证据：`evidence/before-desktop-sidebar.png`、`evidence/before-desktop-saveerror.png`、
`evidence/before-desktop-senderror.png`、`evidence/before-narrow-0{1,2,3}-*.png`（540px）。

## 2. 改了什么

### 2.1 如实表述，不再叫“可选”
`src/app/wave3-app.tsx` — 侧栏 `<summary>` 由固定文案改为按真实状态：

| 实际部署/状态 | 标题 |
|---|---|
| vault 源 + 已解锁 | `本机密钥（已解锁）` |
| vault 源 + 锁定/超时 | `本机密钥（发送前需解锁）` |
| 无 resolver 注入 | `本机密钥（未接入）` |
| `OA_SECRET_SOURCE=env` 回滚 | `本机密钥（环境变量）` |

面板锁定态补一行 `发送消息前需要先解锁。`（`data-testid=vault-unlock-required`）；
输入框 placeholder 在 vault 锁定时改为 `先解锁金库后再发送`；
未就绪原因行改为 `… · 解锁金库 · 去配置`（`data-testid=send-disabled-unlock-vault`），
不再只有“去配置”。

### 2.2 错误说人话（中文）+ 一处出现 + 直达按钮
新增 `src/app/credential-guide.ts`：`CredentialErrorCode → { code, text, action }`。
- 稳定机器码只进 `data-code`，不进可见文案；句子不含英文明文、不含 code。
- `VAULT_LOCKED` → `金库未解锁，消息没有发出去。` + action `unlock`；
  探测到金库为空（`probeInitialization() === "empty"`）→ action 升级为 `init`。
- `UNKNOWN_KEY` / `DECRYPT_FAILED` / `INVALID_ENVELOPE` / `STALE_ENVELOPE` /
  `STORAGE_FAILURE` / `INVALID_SECRET_SOURCE` / `INVALID_CONFIG` 各有中文句与路由。
- 非凭据类错误返回 `null`，原（已脱敏）错误路径不变。

发送路径拦截（`onSend`）：
1. provider 调用**之前**若 resolver 为 vault 源且 `locked`，直接产出引导（live 读取
   `resolver.locked`，不依赖渲染期快照），未发起任何网络请求；
2. `resolveProviderCredential` 抛出的其余凭据错误统一走同一引导；
3. 两种路径都 `setGeneration(idleGeneration())` 且**不写 transcript 的 assistant 错误行**，
   因此同一错误只出现在输入框下方一处（实测 `guideTextOccurrences = 1`，
   `englishErrorInDom = false`，`generationStatus = null`）。

引导块（`data-testid=credential-guide`）只有一个主按钮 `设置金库`/`解锁金库`；
点它 → 打开侧栏 `<details>`、窄屏同时拉出抽屉、面板收到 `openRequest` 并**直接展开对应表单、
聚焦输入框**（实测 `focusedTestId = vault-init-input` / `vault-unlock-input`）。
解锁成功后同一块翻成 `金库已解锁。` + `重试发送`，不丢刚才那条消息。

### 2.3 删掉与行为矛盾的“内存里可用”
`src/providers/settings.ts`：

- 旧：`保存失败：金库未解锁或不可写，API key 未落入金库。本次修改仅在当前会话内存中生效；解锁金库后重新保存即可写入。`
- 新：`API key 未保存：金库未解锁。解锁金库后重新保存，否则发送会失败。`

理由：vault 模式下 provider 调用点**只**读金库条目，内存里的 key 根本用不上，
旧文案正好把用户送进 `VAULT_LOCKED`。保存失败横幅同时加一个 `解锁金库`
（`data-testid=settings-save-error-vault`）直达面板。

### 2.4 往简洁里优化
- 面板锁定态从“大段说明”压成一行 `发送消息前需要先解锁。`。
- 解锁/初设失败文案去术语：`金库已存在，请直接用「解锁」。`、
  `无法校验口令：金库里没有可校验条目（未解锁）`、`VAULT-UNAVAILABLE：本部署未接入 vault`。
- 保留（合规/安全必需，未删）：口令不可恢复提示、`VAULT-UNAVAILABLE` fail-closed
  横幅与 `env` 回滚态说明、`fail-closed/不回退 env` 措辞。
- 未触碰：`OA_SECRET_SOURCE` 读写、`resolveProviderCredential`、`secret-vault.ts`、
  `vault-session.ts`、`host-credentials.ts`、AES-GCM/KDF/存储层。

文件清单：

```
src/app/credential-guide.ts                 新增（错误→中文+动作路由）
src/app/wave3-app.tsx                       +177/-…（标题/拦截/引导块/直达面板/样式）
src/ui/VaultUnlockPanel.tsx                 openRequest 外部开路 + 文案精简
src/providers/settings.ts                   VAULT_KEY_WRITE_FAILED_MESSAGE 改写
tests/oa_vault_init.test.tsx                同步 ALREADY_INITIALIZED 文案断言
tests/oa_vault_flow_ux_20261214.test.tsx    新增（本 lane 回归守卫，4 例）
tests/run_oa_vault_flow_ux_20261214.sh      新增（跑法，同既有 run_oa_vault_*.sh）
```

## 3. 回测

### 3.1 类型与构建
```
npx tsc -p tsconfig.app.json          → rc=0（无输出）
npm run build:wave3                   → ✓ built in 19.61s
产物 public/assets/wave3-app-Dof87jA7.js
  size   6,747,518 B
  sha256 6ab931af02161a4c9af043f19aa1fdb7add71a52d355d53ac4eac581b81a1166
产物内自证：含「金库未解锁，消息没有发出去」1 处；不含「本机密钥（可选）」0 处。
本次会话的产物目录未入库（分支只带源码 + 用例，避免把整棵 beta 的重建 chunk 混进 diff）；
切换 lane 重新 `npm run build:wave3` 即可得到等价产物。
```
> 入口切换（`public/index.html` 的 module src）**未在本分支改**：`vite.config.ts` 明示
> “never touches public/index.html（live bundle stays referenced until the switch is
> approved）”。本分支只提供可切换的产物，切换属独立审批步骤。

### 3.2 已有套件（防回归）
| 套件 | 结果 |
|---|---|
| `tests/run_oa_vault_init.sh` | 5/5 pass（1 处文案断言已按新中文同步） |
| `tests/run_oa_vault_flow_ux_20261214.sh`（新增） | 4/4 pass |
| `run_oa_vault_failfix2.sh` | 3/3 |
| `run_oa_vault_write_contract.sh` | 15/15 |
| `run_oa_secret_vault_wiring.sh` | 10/10 |
| `run_oa_vault_providerkey_write.sh` | 9/9 |
| `run_oa_a4_writefail_visible.sh` | 11/11 |
| `run_oa_darkmode_20261205.sh` | 9/9 |
| UI/App 合并跑（composer_model_menu、oa_gap_q4_wave3_live、oa_gap_q6、oa_gapq4_f4_overflow、oa_gapq5_vault_eviction、oa_history_live_paths、oa_obs1_stopretry、oa_wave3_app_backtest、ui_beautify、oa_vault_failfix2、vault_unlock_ui、oa_s3_vault_panel、oa_darkmode_20261205） | 70/70 pass |

`tests/oa_s3_wiring.test.tsx` 在本机 ad-hoc 编译下报既有 `AsyncSnapshotStorage` 类型不匹配
（与本 lane 无关，改动前后同样报，未纳入本次跑批；该文件不在本 lane 的改动面内）。

### 3.3 真机浏览器验证（真实 Chromium，非 jsdom）

被测站点：本分支产物以线上 `public/` 结构本地静态服务（`127.0.0.1:8791`，
`index.html` 的 module src 指向 `wave3-app-Dof87jA7.js`），因此验的是**本分支真实产物**，
不是源码模拟。脚本：`/tmp/lane-oa-vault-flow/{after_verify,narrow_verify,existing_vault_verify,gate_verify}.mjs`。

**A. 金库未设置 + 桌面 1280×900**（`evidence/after-desktop-0*.png`）

| 断言 | 实测 |
|---|---|
| 侧栏标题 | `本机密钥（发送前需解锁）`，`sidebarSaysOptional=false` |
| 面板状态/提示 | `vault: 已锁定`；`发送消息前需要先解锁。`；按钮 `解锁` `首次设置` |
| 保存 key 失败 | `API key 未保存：金库未解锁。解锁金库后重新保存，否则发送会失败。` + `解锁金库`（`saveErrorSaysMemoryWorks=false`） |
| 尝试发送（Enter 真实发送，已配置 key） | 引导块 `data-code=VAULT_LOCKED`、`data-action=init`、文案 `金库未解锁，消息没有发出去。`、按钮 `设置金库` |
| 英文原文 / 重复 | `englishErrorInDom=false`，`guideTextOccurrences=1`，`generationStatus=null`，transcript 只剩用户那条 |
| 点 `设置金库` | `detailsOpen=true`、`initFormVisible=true`、`focusedTestId=vault-init-input` |
| 控制台异常 | 无（`consoleErrors=[]`） |

**B. 窄屏 540×900**（`evidence/after-narrow-540-0*.png`）

| 断言 | 实测 |
|---|---|
| 抽屉内标题/提示 | `本机密钥（发送前需解锁）`、`vault: 已锁定`、`发送消息前需要先解锁。` |
| 横向溢出 | `overflowX=0`、`panelOverflowX=0`（无横向滚动） |
| 发送拦截引导 | 中文句 + `设置金库`，`englishErrorInDom=false`，`guideTextOccurrences=1` |
| 点引导按钮 | 抽屉自动打开（`drawerOpenedByGuide=true`）、初设表单可见并聚焦 |

**C. 金库已存在但锁定（首设→刷新→发送→解锁→重试）**（`evidence/after-existing-0*.png`）

| 步骤 | 实测 |
|---|---|
| 空金库首设 | `initOfferedOnEmptyVault=true`；创建后 `vault: 已解锁`，标题 `本机密钥（已解锁）` |
| 刷新页面（口令只在内存） | 标题回落 `本机密钥（发送前需解锁）` |
| 发送 | 引导动作按探测升级为 `unlock`，按钮 `解锁金库`（不是“设置”） |
| 点按钮 | `unlockFormFocused=vault-unlock-input`；输入口令 → `vault: 已解锁` |
| 解锁后 | 引导翻为 `金库已解锁。` + `重试发送`（`retryOffered=1`） |
| 解锁后保存 key | 保存失败横幅消失（`saveErrorAfterUnlock=0`）→ 说明引导到的路径真的能写进金库 |
| 重试 | 不再出现 `VAULT_LOCKED`（`vaultLockedGoneAfterRetry=true`），请求真正打到网关 |

**D. 未就绪原因行**：`未配置网关地址和 API key · 解锁金库 · 去配置`，
placeholder `先解锁金库后再发送`。

## 4. 不做 / 已知边界

- **未改加密与存储机制**：`secret-vault.ts`、`vault-session.ts`、`host-credentials.ts`、
  `providers/credential.ts`、`OA_SECRET_SOURCE` 一律未动；本 lane 无新增存储写入、
  无新增网络请求（拦截发生在 provider 调用之前）。
- **未切换线上入口**：`public/index.html` 保持指向现役 bundle（部署契约要求把入口切换
  当独立审批步骤）。线上 `agent.stickland.top` 在切换前仍是修复前行为——本报告 §1 的记录
  正是该状态；切换后即为 §3.3 验证的行为。
- **provider/网络错误仍是原样英文**（如重试时本地静态服务器返回 `501 …`）：
  属 provider 错误面，不在本次“金库流程”范围，未改（避免越界改错误归一化）。
- `UNKNOWN_KEY` 句子里保留了 `「模型与网关」` 指路，未新增跳转按钮（该面板已有 key 输入
  与保存路径，且解锁后“重新保存即可”已验证生效）。

## 5. 结论

- “可选”→ 如实表述；首次使用/发送时一步引导（发送时拦截，不丢消息）。
- 错误中文、单点出现、按钮直达对应面板（初设 or 解锁按探测自动选）。
- 与行为矛盾的“内存里可用”已删除。
- typecheck + build:wave3 通过；真机浏览器 1280/540 各一轮 + 已存在金库解锁闭环一轮全绿。

分支信息：base `origin/beta` @ `f87044b`；本 lane 单一提交（head 见
`git ls-remote origin fix/one-agent-vault-flow-20261214`，交接时同步给出完整 hash）。
只推该分支，未合入 beta/main，未切换线上入口。

OA-VAULT-FLOW-20261214-DONE
