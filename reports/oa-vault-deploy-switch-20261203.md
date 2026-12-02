# one-agent · vault 部署切换刀（oa-vault-deploy-switch）

- 分支：`oa-vault-deploy-switch-20261202`（**仅分支，未合入 main**）
- 分支 HEAD：`891733d7`（续检查点，非重建副本）
- 基线 main：`5b3449cff3f48a8215021d4310b795825cf93969`（当刻 main）
- 日期：2026-12-03（UTC 收尾）
- 结论：**OA-VAULT-DEPLOY-SWITCH-DONE**（逐门 PASS，含回滚实证）

## 0. 续跑口径与复验

- **首派 cancelled 于租约事件**（2239），本次换法：续检查点。开工先 `git ls-remote` 核：
  - `refs/heads/oa-vault-deploy-switch-20261202 = 891733d77c49b82ac5ae43bf06ebdaf6c941dfa6`（= @891733d，命中）
  - `refs/heads/main = 5b3449cff3f48a8215021d4310b795825cf93969`（= 5b3449cf，命中）
- 克隆纪律：`git clone --filter=tree:0 --no-checkout --sparse --branch oa-vault-deploy-switch-20261202`，sparse `--no-cone` 集含 `skills/`（reports/scripts/src/tests/worker/public/eslint-rules 等），目录名唯一含 slug（`lane-vault-deploy-switch-20261202T192032Z`）。全部 git 命令 `timeout 120`。
- 读检查点报告段：`7e72fc8`（空提交·分支自证）+ `891733d`（真实改动，见 §1），分支本身**未提交报告**，故本报告为续做产物。
- 全程**未推 main、未碰 S3 接线挂载点**；密钥不落盘（本轮仅用合成哨兵/合成口令作真机夹具，非真实密钥）。

## 1. G1 — 切换内容（PASS）

提交 `891733d`「default secret source to vault, explicit env fallback」改动 7 个文件（`host-credentials.ts`/`vault-session.ts`/`credential.ts`/`VaultUnlockPanel.tsx` 为注释口径 + 3 个测试文件）：

- **默认源切 vault**：`resolveSecretSource` 由 `env[OA_SECRET_SOURCE] ?? "env"` 改为 `?? "vault"`（`src/execution/host-credentials.ts:91`）。未知值仍 fail-closed（`INVALID_SECRET_SOURCE`）。
- **env 兜底保留一版（回滚路径）**：显式 `OA_SECRET_SOURCE=env` 走既有明文注入路径，语义逐字节不变（`credential.ts` env 分支；测试 A1/A2/A3/E1 保留并以显式 env 选择器驱动）。
- **idle 超时保持 15 分钟**：`DEFAULT_VAULT_IDLE_TIMEOUT_MS = 15 * 60 * 1000`（= 900000）未改（`src/execution/vault-session.ts:41`）。
- **S3 接线挂载点零改动**：`git diff --quiet 5b3449c..HEAD -- src/app/wave3-app.tsx` → `rc=0`（`VaultUnlockPanel` 挂载点/`Wave3AppOptions.credentialResolver` 传参面未动）。`VaultUnlockPanel.tsx` 仅注释变更。
- typecheck：`tsc -p tsconfig.app.json` → `rc=0`（无诊断）。

证据：`reports/evidence-oa-vault-deploy-switch-20261203/g1-change.txt`。

## 2. G2 — 双树套件对账（PASS，新增 FAIL=0）

同命令 `tests/run_oa_wave3_full_suite.sh`（`tsc` 一次性 emit → `node --test tests/*.test.js`），两侧各用树专属 `OUT`：

| 树 | tests | pass | fail | skipped | rc |
|---|---|---|---|---|---|
| 新树 `891733d` | 485 | 484 | **0** | 1 | 0 |
| 基线 `5b3449c` | 484 | 483 | **0** | 1 | 0 |

- 新树 +1 为新增 `A0 默认 vault`（unset→vault；无 storage fail-closed；显式 env 回滚）用例；两树 `not ok` 行均为 0，新树 **FAIL=0、无新失败**。`skipped 1` 两树同源（既有）。

证据：`reports/evidence-oa-vault-deploy-switch-20261203/g2-suite.txt`。

## 3. G3 — 真机 vault 解锁六相（PASS，真 Chrome）

- 装置：`agent-browser 0.45.0` / `Chrome 158.0.8127.91`（headless），`--session vaultswitch`，UA `HeadlessChrome/158…`；先 `agent-browser skills get core` 再 `get dogfood`（版本内置，`/tmp/ab-skill-core.txt` 272 行、`/tmp/ab-skill-dogfood.txt` 224 行）。
- 被测：**本分支真实模块**（`VaultUnlockPanel` + `createVaultSession` + `createCredentialResolver` + `createVault`，真 `PBKDF2-SHA256(310k)` + `AES-GCM`），静态直服于 `127.0.0.1:8831`；storage 为内存 Map（不落浏览器磁盘，`localStorage` 全程 0 key）。真机驱动真实点击（toggle / fill / 点击提交按钮 ref / 点击“立即锁定” / harness-read / harness-rotate）。
- **六相口径**：本分支产品入口尚未注入 storage resolver（属并行的 S3 接线刀）。为在真机走到“切换后（默认 vault）”路径，测试经既有 host seam 注入 resolver 时**不传 source**，令 `resolveSecretSource` 走**新默认 vault**（这正是被验证的切换点），并以内存 storage + 真 KDF 支撑。源码/构建零改动。

| # | 相 | 操作 | 实测 | 判定 |
|---|---|---|---|---|
| 1 | 错口令锁死 | 输入错口令提交 | `data-vault-status=locked`；`error=口令错误`；`lastFailure=UNLOCK_FAILED`/`resolverCode=DECRYPT_FAILED`；`lastLockReason=manual`；`passphraseResident=false`；输入框已清空（len 0）；面板区无口令/哨兵泄漏；`localStorage=[]` | PASS |
| 2 | 正确解锁 | 输入正确口令提交 | `status=unlocked`；`statusText=vault: 已解锁 · 空闲 15 分钟自动锁定`；`idleTimeoutMs=900000`；`expiresAt` 已置；`passphraseResident=true`；“立即锁定”按钮出现 | PASS |
| 3 | NO_VERIFIER | 空 vault（无信封）+ 合格口令 | `status=locked`；`error=无法校验口令：vault 内没有可用于校验的条目（fail-closed，未解锁）`；`lastFailure=NO_VERIFIER`；未解锁 | PASS |
| 4 | 读失败回锁（O1） | 解锁后外部重封（rotate 换口令）→ 触发一次凭据读 | 读抛 `DECRYPT_FAILED` → `status=locked`；`sessionError=凭据解密失败，会话已回锁，请重新解锁`；`error=null`；`lastLockReason=read-failed`；`passphraseResident=false` | PASS |
| 4b | O1 两文案互斥 | 回锁后再输错口令 | `error=口令错误`；`sessionError=null`；`lastLockReason=manual`（旧回锁句消失，两文案不同屏） | PASS |
| 5 | 手动回锁 | 解锁后点“立即锁定” | `status=locked`；`expiresAt=null`；`passphraseResident=false`；`lastLockReason=manual` | PASS |
| 6 | idle 900000 | 解锁后读 snapshot | `idleTimeoutMs=900000`；`remainingMs≈899614`（约 15 分钟减等待）；文案含“空闲 15 分钟自动锁定”；`passphraseResident=true` | PASS |

另：解锁后真机**经 vault 读取提供方凭据** `providerRead={ok:true, valueMatchesSentinel:true, valueLength:23}`（切换后凭据来自已解锁 vault）。

证据：`reports/evidence-oa-vault-deploy-switch-20261203/g3-browser.txt` 及截图 `g3-phase1-wrong-pass-locked.png`、`g3-phase2-unlocked.png`、`g3-phase3-no-verifier.png`、`g3-phase4-read-failed-relock.png`、`g3-phase4b-o1-mutual-exclusion.png`、`g3-phase5-relocked.png`、`g3-phase6-idle-900000.png`。

## 4. G4 — 切换前后对照（PASS，真机）

真机同页 probe（真实模块计算）：

| 维度 | 切换前（显式 env / 旧默认） | 切换后（unset / 新默认） |
|---|---|---|
| `resolveSecretSource({})` | 旧代码 `env` | **`vault`** |
| resolver（带 storage、无显式 source）`.source` | — | **`vault`**（证明默认已切换） |
| 面板 `data-vault-status` | `unavailable`（`source=env`，提示“本部署未启用 vault 源”） | `locked`（可解锁） |
| 凭据来源 | settings/明文 env（`beforeEnvResolveValue=哨兵`） | 已解锁 vault（`providerRead.valueMatchesSentinel=true`） |
| 默认(vault)且无 storage | — | **fail-closed `STORAGE_FAILURE`**（证明默认确实改了，不再静默读 env） |

截图：`g3-before-env-unavailable.png`。

## 5. G5 — 回滚路径实证（PASS，真机）

回滚 = 显式 `OA_SECRET_SOURCE=env`（一版兜底）。真机实测：

- **切回 env 后凭据/解锁路径仍通**：`rollbackProviderValue` 返回与旧路径**逐字节相同的明文哨兵**（`resolveProviderCredential` env 分支），无需 vault 解锁即可取凭据——即回滚后旧部署行为完整可用。
- 同时面板对 env 源如实报 `unavailable`（`source=env`）：env 模式本无 vault 句柄，“vault 解锁”不适用，属**预期**而非失败；关键是凭据获取这一被保护的目标路径不受影响。
- 对照：默认(vault)+无 storage → `STORAGE_FAILURE`（fail-closed）；未知源 → `INVALID_SECRET_SOURCE`。三者共同证明“默认已切 vault、显式 env 可一键回滚、异常一律 fail-closed”。

截图：`g3-rollback-env-unavailable.png`；probe 见 `g3-browser.txt`。

## 6. G6 — idle 保持 15 分钟（900000）（PASS）

- 代码：`DEFAULT_VAULT_IDLE_TIMEOUT_MS = 15*60*1000 = 900000`（未改，`vault-session.ts:41`）。
- 真机：相 2/相 6 snapshot `idleTimeoutMs=900000`、`remainingMs≈899614`、`expiresAt` 置位、文案“空闲 15 分钟自动锁定”。

## 7. G7 — 零报错 / 网络（PASS）

干净加载（默认场景）：`agent-browser console`=**0**；`agent-browser errors`=**0**；`agent-browser network requests` 全部 **200**（Document + Script + favicon，无 4xx/5xx）。交互期面板执行零 `fetch`（校验/解锁全本地 KDF/AES-GCM）。

## 8. 边界与风险登记

1. **仅分支，不合 main**：按纪律本刀只做分支，合入排 S3 接线合入之后（届时预测树重算）。本分支单独运行产品入口时：默认 vault 但入口尚未注入 storage resolver（S3 刀提供）→ 提供方凭据 fail-closed（`STORAGE_FAILURE`）。这是“先分支、后随 S3 合入生效”的**预期窗口态**，非缺陷；真机六相通过 host seam 注入 storage 走到切换后路径（未改源码/构建）。
2. **S3 面未触碰**：`wave3-app.tsx` 挂载点零 diff（§1 自证）。
3. **密钥纪律**：全程只用**合成**口令/哨兵作真机夹具（非真实密钥）；未把任何真实密钥写入文件/prompt/报告；`localStorage` 与面板 DOM 均无口令/哨兵泄漏（每相 `appLeaks` 全 false）。
4. **回滚成本**：显式 `OA_SECRET_SOURCE=env`（+ 重建）即回到切换前明文路径，行为与本分支父 `5b3449c` 一致。

## 9. 推送自证（分段、仅分支）

- 目标：`refs/heads/oa-vault-deploy-switch-20261202`；**不推 main**、无 force。
- 分段：G1/G2 证据一提交、G3–G6 证据一提交、本报告一提交，各自普通 push（每次 push 后 `ls-remote` 自证，落盘见 `reports/evidence-oa-vault-deploy-switch-20261203/g-final-push.txt`）。
- main 保持 `5b3449c` 不动。

## 最终判定

- G1 切换内容：PASS（默认 vault / 显式 env 回滚 / idle 900000 / S3 挂载点零 diff / typecheck rc=0）
- G2 双树套件：PASS（485/484/0/1 vs 484/483/0/1，两树 rc=0，新 FAIL=0）
- G3 真机六相：PASS（错/对/NO_VERIFIER/读失败回锁 O1/手动回锁/idle 900000 + vault 凭据读）
- G4 切换前后对照：PASS（env→vault 默认源、面板可用性、凭据来源、fail-closed）
- G5 回滚实证：PASS（切回 env 凭据路径仍通、逐字节等价；env 下 vault 面板 unavailable 属预期）
- G6 idle 900000：PASS（常量 + 真机 snapshot）
- G7 零报错/网络：PASS（console 0 / errors 0 / 网络全 200）

OA-VAULT-DEPLOY-SWITCH-DONE
