# one-agent · vault 部署切换合入刀（oa-vault-merge-20261203）

- 合入 lane 分支：`oa-vault-merge-20261203`（本轮唯一写 main 者，`[oa-vault-merge-20261203]`）
- 被合分支：`oa-vault-deploy-switch-20261202` @ `0883441bdecd2ffa21a5eefb7a7bab9439bca04a`
- 目标 main（合入前）：`861d1280cf66a2ec4c2b096b3b4d0481f31c11ee`（本地 + `ls-remote` 双钉一致）
- rebase 结果：`oa-vault-deploy-switch-rebased` @ `8a095718b97d668f6fbd95367e6b5bb481ad5f21`（= `8a09571`）
- **merge --no-ff 提交：`1332655`**（parents：`861d128`、`8a09571`；合并后 tree == `8a09571` tree `51bb6df…`）
- 日期：2026-12-03（UTC）　执行机：executor `ff346f7b693d`
- 结论：**OA-VAULT-MERGE-DONE**

---

## G1 — 被合分支 rebase 到 861d128（PASS，0 冲突）

- `merge-base(main, branch) = 5b3449c`；main 自该点前进（S3 接线合入），branch 改动 7 个文件。
- main 前进面与 branch 改动面 **零文件重叠** → rebase 6/6 提交全部干净重放，**0 冲突 / 0 逐 hunk 处置**。
- 切换面（实际生效内容，**非**注释）：`src/execution/host-credentials.ts` `resolveSecretSource` 默认 `?? "env"` → **`?? "vault"`**；`credential.ts` env 分支保留为显式回滚；`vault-session.ts` 文案；`VaultUnlockPanel.tsx` 仅注释。3 个测试文件同步默认 vault 口径。
- **S3 接线面零回退（硬约束）**：`src/app/host-vault-wiring.ts`、`src/execution/vault-snapshot-bridge.ts` 相对 main **零 diff**；`src/app/main.tsx`、`src/app/wave3-app.tsx` 相对 main **零 diff**（挂载点/传参面未动）。
- 证据：`reports/evidence-oa-vault-merge-20261203/g1-rebase.txt`。

## G2 — 套件双侧 + tsc（PASS，新增 FAIL=0）

命令：`tests/run_oa_wave3_full_suite.sh`（`tsc` 一次性 emit → `node --test tests/*.test.js`），两侧各用树专属 `OUT`。

| 树 | tests | pass | fail | skipped | rc |
|---|---|---|---|---|---|
| 基线 main `861d128` | 496 | 495 | **0** | 1 | 0 |
| 合入 rebased `8a09571` | 497 | 496 | **0** | 1 | 0 |

- 合入侧相对基线 **+1 pass**（新增 `A0 默认源 vault` 用例），两树 `not ok` 均为 0 → **新增 FAIL=0**。
- `tsc -p tsconfig.app.json`：基线 rc=0，合入 rc=0；另合入侧 `tsc -p tsconfig.json` rc=0（双 0）。
- 说明：任务书“≥499 pass 量级”为估算；实测 main 基线 496/495 已含 S3 接线新增测试（conv 2288 的 485/484 早于 S3 合入）。合入侧 496 pass、0 fail 即达标。
- 证据：`reports/evidence-oa-vault-merge-20261203/g2-suite.txt`、`suite-main.txt`、`suite-merged.txt`。

## G3 — 真机六相复跑（PASS，真 Chrome + build→/tmp）

- 装置：`agent-browser 0.45.0` / `Chrome 158.0.8127.107`（headless），真机驱动真实点击（toggle / fill / submit / 立即锁定）。
- 被测：**合入树的真实模块**——`VaultUnlockPanel` + `createVaultSession` + `createCredentialResolver` + `createVault`（真 `PBKDF2-SHA256(310k)` + `AES-GCM`）；harness 经既有 host seam 注入 resolver 时**不传 source**（走切换后默认 vault），存储为内存 Map（不落浏览器磁盘，`localStorage` 全程 0 key）；esbuild 产物在 `/tmp/h-0c90ccd0`（**build→/tmp**，未污染 `public/`）。
- 真实产品入口另建：`vite build --config vite.config.ts --outDir /tmp/oa-vite-build-0c90ccd0` → rc=0（built 1m28s），证明合入后 `src/app/main.tsx`（含 S3 接线 + 面板）仍可构建。

| # | 相 | 实测 | 判定 |
|---|---|---|---|
| 0 | 默认加载 | `defaultSourceUnset=vault`、`afterResolverSourceDefault=vault`、`defaultNoStorageOutcome=THROW:STORAGE_FAILURE`、`invalidSourceOutcome=THROW:INVALID_SECRET_SOURCE`、`idleConstantMs=900000`、`localStorage=[]` | PASS |
| 1 | 错口令锁死 | `locked`、`error=口令错误`、`UNLOCK_FAILED/DECRYPT_FAILED`、`lastLockReason=manual`、input 清空、leaks 全 false | PASS |
| 2 | 正确解锁 | `unlocked`、`idleTimeoutMs=900000`、`expiresAt` 置位、`passphraseResident=true` | PASS |
| — | vault 凭据读 | `providerRead={ok:true, valueMatchesSentinel:true, valueLength:33}` | PASS |
| 6 | idle 900000 | `remainingMs≈899958`、文案“空闲 15 分钟自动锁定” | PASS |
| 5 | 手动回锁 | `locked`、`expiresAt=null`、`lastLockReason=manual` | PASS |
| 4 | 读失败回锁（O1） | 外部重封 `rotate=1` → 读 `DECRYPT_FAILED` → `locked`、`sessionError=凭据解密失败，会话已回锁，请重新解锁`、`lastLockReason=read-failed` | PASS |
| 4b | O1 文案互斥 | 回锁后错口令 → `error=口令错误`、`sessionError=null`、`lastLockReason=manual`（两文案不同屏） | PASS |
| 3 | NO_VERIFIER | 空 vault → `lastFailure=NO_VERIFIER`、fail-closed 文案 | PASS |
| 前后/回滚 | env 对照 | 显式 env → 面板 `unavailable`（`source=env`），`beforeEnvResolveValue`/`rollbackProviderValue` 返回旧明文哨兵，逐字节等价 | PASS |

- 零报错：clean 加载 `console` 0、`errors` 0、`network` 全 200（Document/Script/favicon）。
- 截图：`reports/evidence-oa-vault-merge-20261203/g3-phase{1,2,3,4,4b,5,6}-*.png`、`g3-before-env-unavailable.png`、`g3-rollback-env-unavailable.png`。
- 证据：`g3-browser.txt`、`g3-product-build.txt`。

## G4 — 消融（PASS，真红→真绿 + revert 树逐字节等价）

- **真红**：`host-credentials.ts:91` `?? "vault"` → `?? "env"`（默认源改回 env）。定向 `oa_secret_resolver_adopt` + `oa_secret_vault_wiring`：20 tests / 18 pass / **2 fail**（`A0 default source is vault`、`W10 ...default is vault`），exit 1；全量套件同现 3 处 `not ok`（另含 `T2 ...14C2 UI unlock`）。
- **还原真绿**：`git checkout -- src/execution/host-credentials.ts` 后 `git diff --quiet HEAD` 通过、tracked 脏行 0，`git write-tree == HEAD^{tree} == 51bb6df…`（**revert 树逐字节等价**）；定向复跑 20/20 pass、0 fail。
- 注：全量套件在诱导失败后因某测试残留 idle `setTimeout` 未被清理，node 进程不退出（timeout 124）；改以 `--test-force-exit` 定向两文件取得干净的红/绿两态。
- 证据：`reports/evidence-oa-vault-merge-20261203/g4-ablation.txt`、`g4-ablate-red.txt`、`g4-revert-green.txt`。

## G5 — merge --no-ff 推 main（PASS）

- 推前双钉：`local main == remote main == 861d128`（未漂移）后才合入/推送。
- `git merge --no-ff oa-vault-deploy-switch-rebased` → 合并提交 **`1332655`**（parents `861d128`,`8a09571`；tree `51bb6df…` == rebased tree；S3 面相对 `8a09571` 零 diff）。
- 普通 push（无 force）；`ls-remote` 自证新头见 `reports/evidence-oa-vault-merge-20261203/g-final-push.txt`。

## 纪律自证

- 克隆：`git clone --filter=tree:0 --no-checkout` + sparse **cone 含 `skills/`**；**未使用 `blob:none`**。
- 全部 git 命令 `timeout 120`（克隆/推送为 110–115s 上限）。
- 独占目录含 conv/task id：`/tmp/h-0c90ccd0`、`/tmp/oa-*-0c90ccd0`（`BRIDGE_TASK_ID=0c90ccd0`）。
- 无 force-push；未碰 A4/OBS 面；未推 main 之外的分支头（main 单线推进）。
- 凭据不入输出：全程只用**合成**口令/哨兵做真机夹具，未写任何真实密钥。

## 边界与风险

1. 真机 harness 为**重建**（原 harness 未入库）：用合入树真实模块 + 内存 storage，默认不传 source 走到切换后 vault 路径；产品入口 `main.tsx` 的 storage resolver 由并行 S3 接线刀提供，本刀不改。
2. 数字口径：conv 2288 的“485/484”早于 S3 接线合入；当前基线 496/495、合入 497/496，delta +1。
3. 全量套件在**人为诱导**失败态下因残留 timer 不退出，属测试收尾问题，非产品缺陷；正常合入态全套 0 fail、进程正常。

OA-VAULT-MERGE-DONE
