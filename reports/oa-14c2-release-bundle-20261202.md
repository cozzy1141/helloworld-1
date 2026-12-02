# 14C2 上架刀 — public 闭包重建 + 入口切换 + 新闭包真机复跑

- 工作分支: `oa-14c2-release-bundle-20261202`（本轮唯一写 main 者）
- 独占克隆: `/work/one-agent/lane-14c2release-20261202-130337`（`--filter=tree:0` + sparse cone；**未用** blob:none）
- 范围: **只做 bundle 上架**（重建 `public/**` + 切 `public/index.html` 入口 + 部署产物入仓 + 新闭包真机复跑）；
  **不做 vault 部署切换**（`OA_SECRET_SOURCE` 保持 env 默认、env 兜底不动；部署切换为后续独立刀，含回滚）
- 不碰接线面：不改 `src/app/wave3-app.tsx` 传参、不改 S3 面板语义
- 开工 UTC: 2026-12-02T13:06:27Z
- 末行 marker: `OA-14C2-RELEASE-BUNDLE-DONE` / `-PARTIAL`

## §0 开工自证与环境

| 项 | 实测 |
|---|---|
| `git ls-remote refs/heads/main` | `8c82244b6b2f28533c4b960b75a62566685c1e07` — 与派发值一致（无漂移） |
| 工作分支开工前 | `refs/heads/oa-14c2-release-bundle-20261202` 不存在（新建，无占用） |
| 本地 HEAD | `8c82244b6b2f28533c4b960b75a62566685c1e07`（checkout `-b` 自 main） |
| 取树方式 | `git clone --filter=tree:0 --sparse`；`git sparse-checkout set src worker tests public scripts skills prompts eval .github eslint-rules reports` |
| sparse cone 含 `skills/` | **是**（`skills/` 与 `eslint-rules/`、`scripts/` 均在 cone 内，套件 fixture 需要） |
| 运行位置 | **Colab 租约 remote 侧**（workdir `/work/one-agent`，folderId 31）；无 `COLAB_RELEASE_TAG`/`/etc/colab` 标记，经 codeg workspace bridge 在租约执行器上运行（非 local） |
| 后端 | `PI_PROVIDER=gptload` / `PI_MODEL=deepseek-flash`（会话实际取值，如实登记） |
| 纪律 | `gc.auto=0`、`maintenance.auto=false`；无 gc/repack/prune/fsck；普通 push（禁 force）；凭据只经 `credential.helper=store` |

（各门禁结果分段追加并 push；本节先落开工自证。）

## §G1 谱系与改动面 — PASS（只 public/** + 入口 + 报告）

- 基线 main（开工/构建前两次 `ls-remote`）：`8c82244b6b2f28533c4b960b75a62566685c1e07`，无漂移。
- 本刀改动面（`git diff HEAD --name-status`，HEAD = 上架前 main 树）：
  - `D public/assets/wave3-app-*.js` **14 个**旧闭包块（旧入口 + 13 个被替换块）
  - `A public/assets/wave3-app-*.js` **14 个**新闭包块（新入口 + 13 个新块）
  - `M public/index.html` **1 行**（入口 `wave3-app-DalPTGS5.js` → `wave3-app-CIj6jIZg.js`）
  - `A reports/oa-14c2-release-bundle-20261202.md`（本报告）
- 非 public 面改动：`git diff HEAD --name-only | grep -v '^public/'` = **NONE**；`src/**`、`worker/**`、`package*.json`、`vite.config.ts`、`tsconfig*.json`、`wrangler.toml`、`eslint.config.mjs`、`schema.sql`、`.github`、`.gitignore` 文件级 diff **0**。
- 未动接线面：`src/app/wave3-app.tsx`、S3 面板 4 文件 blob 与 main **SAME**（未改传参/语义）。
- 未做部署切换：`OA_SECRET_SOURCE` 默认 env 未改；env 兜底未改（G6 窗口期说明见后）。

## §G2 重建可复现 + 闭包 prune — PASS

### 决定论构建（同一树、同一 `node_modules`，两次独立重建）

| 项 | 第 1 次 | 第 2 次 | 判定 |
|---|---|---|---|
| `tsc -p tsconfig.app.json --noEmit` | rc=0 | rc=0 | PASS |
| `tsc -p tsconfig.json --noEmit` | rc=0 | — | PASS |
| `npm run build:wave3` | rc=0（21.7s） | rc=0 | PASS |
| 新入口 | `wave3-app-CIj6jIZg.js` 1,001,179 B | 同 | 同名同长 |
| 入口 sha256 | `12def61681d30602…c9f9513d8` | 同值 | **逐字节同** |
| 14 个新增产物逐文件 sha256 | 快照 | 同 14 行 | **14/14 逐字节同** |

> 决定论口径：两次构建之间 `git clean` 清掉全部未跟踪产物后重建，产物集合与每个文件的 sha256 完全一致（entry blob sha 两次一致）。

### 新闭包

- 从新入口递归重算（正则到不动点）：**18 chunks / 2,179,024 B**（旧闭包 18 / 2,158,928 B）。
- 共享中枢 4 块保留未删：`client-TztknZZ0`、`openai-prompt-cache-h_V5PL7P`、`openrouter-cost-Dn0t07DV`、`sanitize-unicode-cmozpu7l`。
- 旧闭包独有 **14 块 / 1,762,204 B** 全部 `git rm`：旧入口 `DalPTGS5` + 13 个被替换块。
- prune 后 `public/assets/wave3-app-*.js` = **18**，闭包外 wave3-app 块 = **0**，闭包内引用缺失 = **0**（dangling 0）。
- OBS-A：`public/assets/index-*.js` **35 个 legacy 块保留未动**（只登记，不混入本次清理）；`catalog-data-v3.js`、`pi-tiktoken.js`、`providers/` 等白名单同样未动。

### 新闭包内容守恒

| 检查 | 计数 |
|---|---|
| `vault-unlock-panel`（新入口 / 全闭包） | **2 / 2**（≥1，14C2 面板已进 bundle） |
| A4 error testid：`settings-save-error` | 1 |
| A4 error testid：`mcp-config-error` | 1 |
| A4 error testid：`mcp-call-result`（error/ok 两分支） | 2 |
| A4 error testid：`mcp-failures` | 1 |
| 14C2 错误面：`vault-unlock-error` / `vault-unlock-session-error` | 1 / 1 |
| S3 面板：`snapshot-vault-panel` | 1 |
| idle 口径：`15*60*1e3` / `9e5` | 1 / 3（`idleTimeoutMs` 计算链在） |
| `OA_SECRET_SOURCE`（仅字符串引用，默认仍 env） | 2 |

### 入口 404 / 旧块口径

- `public/index.html` 唯一引用新入口；旧入口 `wave3-app-DalPTGS5.js` 已从树中删除，源站按既有 `handleAsset` 口径返回 **404 + `Cache-Control: no-store`**（57A 收窄的缓存头；真机/静态服务复验见 G4）。
- `index.html` 其余行（含 CSP 相关外部脚本、CSS 引用）零改动。

## §G3 双树套件对账 — PASS（新 FAIL=0）

| 树 | 命令 | tests | pass | fail | skip | rc |
|---|---|---|---|---|---|---|
| 基线 `8c82244` | `tests/run_oa_wave3_full_suite.sh` | 484 | 483 | **0** | 1 | **0** |
| 上架树 `b531417`（本分支构建后） | 同上 | 484 | 483 | **0** | 1 | **0** |

- 基线日志 `/tmp/g3-base-suite.log`（94.25s），上架树日志 `/tmp/g3-release-suite.log`（91.10s）；两树**新增 FAIL = 0**。
- 唯一 skip 为既知残留 `BLOCKED-CODEKNIFE`（A4 R-c 金丝雀），两树同一条、非新增；未用 skip 掩盖任何新红。
- 断言口径：本节只登记**标量**（tests/pass/fail/skip/rc 与逐条 `ok/not ok` 计数），无抽样、无模糊匹配；上架树套件在 `public/**` 重建 + 入口切换后的提交 `b531417` 上运行。
- sparse cone 含 `skills/` 与 `eslint-rules/`，套件 fixture 未因缺目录跳过。

## §G4 新闭包真机（agent-browser）— PASS

### 环境与口径

| 项 | 实测 |
|---|---|
| 浏览器 | `agent-browser 0.45.0`，Chrome `158.0.8127.91`（headless），Node `v22.23.4` |
| 被测产物 | **已提交闭包** `public/assets/wave3-app-CIj6jIZg.js`（1,001,179 B），静态服务器 `127.0.0.1:8812` 直服 `public/`；**未用 Vite dev server** |
| 静态服务 | `node /tmp/oa-static-server.mjs <clone>/public 8812`；404 响应 `Cache-Control: no-store` |
| skills | 已先跑 `agent-browser skills get core` 与 `get dogfood`（`/tmp/ab-skill-core.txt` 272 行、`/tmp/ab-skill-dogfood.txt` 224 行） |
| 截图 | `reports/evidence-oa-14c2-release-bundle-20261202/`（10 张，见各相） |

**六相口径（关键，先说明再报结果）**：产品入口按设计**不注入 resolver**（部署仍 `env`），因此 committed bundle 默认只能证明“面板已入包 + `unavailable` 态正确”，无法从产品 UI 直达六相。为满足“对 committed bundle 跑”的要求，真机测试在**运行时**把测试 resolver 注入 `services.credentialResolver`（`createWave3Services` 既有的 host seam 参数，源/构建**零改动**），触发一次正常 React 重渲染后，六相全部由**已提交 bundle 内**的 `vault-session` + `VaultUnlockPanel` 代码执行；口令学用真 `PBKDF2-SHA256(310k)` + `AES-GCM`，DOM / localStorage 均未出现口令或明文哨兵。bundle 内 `secret-vault` 真信封路径不在本门禁重复（2110 V3 已覆盖），本门禁考的是上架闭包里的 UI/状态机与错误面。

### 14C2 六相（committed bundle）

| # | 相 | 操作 | 实测（标量/DOM/snapshot） | 判定 |
|---|---|---|---|---|
| 1 | 错口令锁死 | 注入 host resolver（source=vault）→ 输错口令提交 | `status=locked`；错误文案 `口令错误`；`sessionError=false`；`lastFailure=UNLOCK_FAILED` / `lastFailureResolverCode=DECRYPT_FAILED`；`passphraseResident=false`；`lastLockReason=manual`；body 无口令/哨兵；`localStorage.length=0` | PASS |
| 2 | 正确解锁 | 输入正确口令提交 | `status=unlocked`；文案 `vault: 已解锁 · 空闲 15 分钟自动锁定`；`idleTimeoutMs=900000`；`expiresAt` 已置；`passphraseResident=true`；无 error/sessionError | PASS |
| 3 | NO_VERIFIER | 换空 vault resolver → 正确口令提交 | `status=locked`；文案 `无法校验口令：vault 内没有可用于校验的条目（fail-closed，未解锁）`；`lastFailure=NO_VERIFIER`；`passphraseResident=false`；`sessionError=false` | PASS |
| 4 | O1 两文案互斥 | 解锁后外部重封（换口令）→ 触发一次凭据读 | 读抛 `DECRYPT_FAILED` → `status=locked`；`sessionError=凭据解密失败，会话已回锁，请重新解锁`；`error=null`；`lastLockReason=read-failed`；`passphraseResident=false`；随后再输错口令 → `error=口令错误`、`sessionError=null`、`lastLockReason=manual`（两文案互斥） | PASS |
| 5 | 手动回锁 | 正确解锁 → 点 `立即锁定` | `status=locked`；`passphraseResident=false`；`expiresAt=null`；`lastLockReason=manual`；再次读凭据 `VAULT_LOCKED` | PASS |
| 6 | idle 900000 | 正确解锁后读 snapshot/文案 | `idleTimeoutMs=900000`；`expiresAt-now=898375 ms`（约 900000 减去等待）；文案含 `空闲 15 分钟自动锁定`；`passphraseResident=true` | PASS |

截图对应：`g4-14c2-phase1-wrong-pass-locked.png`、`g4-14c2-phase2-unlocked.png`、`g4-14c2-phase3-no-verifier.png`、`g4-14c2-o1-relock-read-failed.png`、`g4-14c2-phase5-relocked.png`、`g4-14c2-phase6-idle-900000.png`。

### S3 面板三相（真 IndexedDB，非 mock）

| 相 | 操作 | 实测 | 判定 |
|---|---|---|---|
| empty | 删除 `oa.capability-snapshot.14c.v1` → 点“重新读取” | `data-phase=empty`；`rows=0`；文案 `尚未保存过快照…`；后端 `IndexedDB KV（页面 / Worker）`；加密 `未加密：快照 JSON 明文写入 KV（无信封）`；密钥策略仍 `OA_SECRET_SOURCE=env` | PASS |
| ready | 写入 1 条合法 capability snapshot → 重新读取 | `data-phase=ready`；`rows=1`；行状态 `unsupported`；摘要 `可用 0 · 降级 0 · 不支持 6`；后端/加密/密钥策略同 empty | PASS |
| error | 写入损坏 JSON → 重新读取 | `data-phase=error`；`rows=0`（**不回退为空态**）；`snapshot-panel-error-code=SNAPSHOT_INVALID_DATA`；文案 `读取快照失败（SNAPSHOT_INVALID_DATA）…` | PASS |

截图：`g4-s3-phase-empty.png`、`g4-s3-phase-ready.png`、`g4-s3-phase-error.png`；测完已删除记录并刷新回 empty。

### 旧入口 / 删除块 / 注册表 / 零报错

| 检查 | 实测 |
|---|---|
| 新入口 | `GET /assets/wave3-app-CIj6jIZg.js` → **200**，`1001179` B |
| 旧入口 | `GET /assets/wave3-app-DalPTGS5.js` → **404**（`no-store`） |
| 14 个被 prune 块 | **14/14 → 404**（old entry + 13 个 R 替换块旧路径） |
| legacy `index-*.js` | **35 个保留**且由静态服务器正常直服（OBS-A：只登记不清理） |
| MCP registry 面 | `data-testid=mcp-tools` 存在，文案 `MCP tools (Streamable HTTP via Worker) · 0 tools · 未注册 MCP 工具…只读硬护栏已启用`；`mcp-failures` 无失败。0 tools 为本次静态运行未接 Worker MCP server 的预期，**注册表面存在** |
| 页面错误 | `agent-browser errors` = **0**（全流程含注入期） |
| console | `agent-browser console` = **0** 条 |
| 网络 | 干净加载 10 个请求 **10/10 = 200**（document + 3 assets + CSS + `/api/logs/ingest`）；无 4xx/5xx |

## §G5 回滚等价 + 推送自证 — PASS

- 产品上架提交 `b531417` 的父 `43a2969` 相对基线 `8c82244` 仅 **A** 报告文件（`reports/oa-14c2-release-bundle-20261202.md`），产品树未动。
- `public/` 树：基线 = 父 = `fe91b0254503…`；上架后 = `d969adcc0689…`（仅此一处产品差异）。
- 非 public/reports：`git diff --quiet 8c82244 b531417 -- ':!public' ':!reports'` → **rc=0**（src/worker/config 零 diff）。
- 回滚等价（反向应用到临时 index）：`git diff --binary b531417 8c82244 | git apply --cached` → 写出 tree `927d08eeb186…`，与 `8c82244^{tree}` **完全相同** → **revert_equals_baseline=YES**（含报告/证据在内整体回退即合并前 main 树；仅产品回退则 `git checkout 8c82244 -- public` 即回到基线闭包）。
- 推送：普通 `git push`，**无 force**；推送前 `main=8c82244b6b2f…`，分支 `oa-14c2-release-bundle-20261202=b531417be621…`。push 后自证见 §G5b（落盘证据 `g5-push-after.txt`）。

## §G6 风险登记（窗口期）

1. **窗口期语义**：本刀只上架 bundle，**不做 vault 部署切换**。新闭包里 14C2 解锁 UI 已可见，但产品入口仍不注入 resolver，默认部署继续 `OA_SECRET_SOURCE=env`；真机默认页实测 `data-vault-status=unavailable`（截图 `g4-product-default-vault-unavailable.png`），不会出现“可解锁”假象，也不会静默把 env 凭据切到 vault。
2. **可达性**：默认部署下解锁入口不可达（`unavailable`）；六相仅在 host seam 注入 resolver 的测试态成立。部署切换（含 resolver 注入、vault 初始化、回滚）是后续独立刀；在切换前，用户可见“vault 不可用”属预期窗口态。
3. **S3 面**：面板 `keySourceLabel` 明示 `OA_SECRET_SOURCE=env`，只读、不读密钥、不写快照；本轮未改 S3 语义与 `wave3-app.tsx` 传参。
4. **OBS-A 遗留**：35 个 legacy `index-*.js` 仍在树中（本刀只登记不清理），不影响新入口，但增加仓库/部署体积；清理应另开刀并单独证 404/回滚。
5. **回滚成本**：产品回滚 = 恢复 `public/` 到 `8c82244`（闭包 18/2,158,928 B），报告/证据为纯文档；整体 revert 已验证与基线树逐字节等价。
6. **体积**：新闭包 18 块 / 2,179,024 B，较旧闭包 +20,096 B；入口 1,001,179 B。相对 OBS-A 的 35 块 legacy 属小头。

### §G5b 推送自证（实测）

- push 前：`main = 8c82244b6b2f…`；分支 `oa-14c2-release-bundle-20261202 = e6d7a2bc51aa…`（报告/证据提交）。
- fast-forward 预检：`git merge-base --is-ancestor 8c82244 e6d7a2b` → YES。
- 命令与输出：`git push origin e6d7a2b:main` → `8c82244..e6d7a2b  e6d7a2b -> main`（普通 push，无 `+`、无 `--force`）。
- push 后 `git ls-remote`（落盘 `reports/evidence-oa-14c2-release-bundle-20261202/g5-push-after.txt`）：

```
e6d7a2bc51aaac7b7ba040470196d619b81218b1	refs/heads/main
e6d7a2bc51aaac7b7ba040470196d619b81218b1	refs/heads/oa-14c2-release-bundle-20261202
```

- 在 main 新头 `e6d7a2b` 上复算整体回滚：反向应用到临时 index → tree `927d08eeb186…`，与基线 `8c82244^{tree}` **相同** → **final_revert_equals_baseline=YES**。
- 本 §G5b 所在提交为**纯文档/证据 addendum**，产品 `public/` 树与 `e6d7a2b` 完全相同；其推送仍是普通 fast-forward，main 最终 = 本分支 HEAD。

## 最终判定

- G1 改动面：PASS（只 `public/**` + 1 行入口 + 报告/证据；src/worker/config 0 diff）
- G2 重建/闭包：PASS（双建逐字节同 sha；dangling 0；旧 14 块 404；14C2 面板与 A4 testid 全在；35 legacy 保留）
- G3 双树套件：PASS（484/483/0/1，两树 rc=0，新 FAIL=0）
- G4 新闭包真机：PASS（六相 + S3 三相 + 404 矩阵 + 零 console/error + 10/10 200）
- G5 回滚等价：PASS（反向应用 tree 与基线同哈希；普通 push）
- G6 风险登记：PASS（窗口期/可达性/S3/legacy/体积已登记）

OA-14C2-RELEASE-BUNDLE-DONE
