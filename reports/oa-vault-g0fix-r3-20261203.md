# OA vault 入口常量 G0 修复 — oa-vault-g0fix-r3-20261203

- 日期：2026-12-03（UTC）
- 仓库：`stickland1101/one-agent`，workdir `/home/collin/oa-r3-13371`（独占 `tree:0` 稀疏取树）
- 分支：`oa-vault-entryfix-20261203`（**branch-only，全程未写 main**）
- 续跑基线：`main @ a4350826`，分支头 `9c3c6c5`（README 见 §0）
- 报告：本文件；证据：`reports/evidence-oa-vault-g0fix-r3-20261203/`

## 0. 接棒自证（Gate0 一次判定）

单条 bash 完成 Gate0，未做循环探针：

```
git config --global credential.helper "store --file=/work/credstage/.git-credentials"
GIT_TERMINAL_PROMPT=0 git ls-remote https://github.com/stickland1101/one-agent.git refs/heads/main
→ a435082686eaea0d15413359b1e3fe36adec0f6b  refs/heads/main   (rc=0)
```

- `main = a4350826`（== 派发钉值）；`oa-vault-entryfix-20261203 = 9c3c6c5c9982eab8a5ad59f98c2e340b7aba052d`（== 续跑检查点 `9c3c6c5`）。
- 取树：`git init` + `core.sparseCheckout=true` + `sparse-checkout set --no-cone '/*' '!node_modules'`，`git fetch --depth=1 origin main oa-vault-entryfix-20261203`；目录独占（`/home/collin/oa-r3-13371`），未与其他 lane 共享。
- 凭据只经 helper 静默使用，全程无 `cat/echo/ls` 凭据内容。
- 读完分支已有进度（`9c3c6c5` 只含段0 骨架 + 两次接力自证，**无实现提交**），本轮只做未竟段，未重做已 push 段。

## 1. G0 缺陷确认（代码级，已不复现）

修复前 `src/app/main.tsx:14`：

```ts
const SECRET_SOURCE: SecretSource = "env" as SecretSource;
```

- 入口常量硬编码 `env`，短路 `src/execution/host-credentials.ts` 里已落地的
  `resolveSecretSource()`（`env[OA_SECRET_SOURCE_KEY] ?? "vault"`）。
- 后果：产物默认走 env 明文分支；`OA_SECRET_SOURCE` 未设置时 vault 模式不可达，
  “默认 vault” 只在 resolver 层成立、在入口层不成立（切换未生效）。
- 安全面：vault 侧一直 fail-closed 无回退（不泄露），缺陷是**切换未生效**，不是泄露。

## 2. 段1 实施：入口读注入 → 最终默认 vault

新增 `src/app/entry-secret-source.ts`（单一、可测的入口读取点）：

| 顺序 | 来源 | 说明 |
|---|---|---|
| 1 | `window.__OA_SECRET_SOURCE__` | 运行时注入，无需重建（部署壳/HTML 可设） |
| 2 | `__OA_BUILD_SECRET_SOURCE__` | 构建期 `OA_SECRET_SOURCE`，由 `vite.config.ts` `define` 烘焙；`OA_SECRET_SOURCE=env npm run build:wave3` 即一版回滚 |
| 3 | `process.env.OA_SECRET_SOURCE` | 非 Vite 环境（Node/测试）兜底 |
| 4 | 未设 | `resolveSecretSource` 的默认 `vault` |

- 非法值（如 `plaintext`）→ `CredentialResolutionError:INVALID_SECRET_SOURCE`，**绝不回退 env**（fail-closed）。
- 空串/非字符串注入视为“未注入”，不让杂散全局把源钉死。
- `main.tsx` 改为 `const SECRET_SOURCE: SecretSource = resolveEntrySecretSource();`，
  其余接线（`buildVaultWiring(SECRET_SOURCE)`、`if (SECRET_SOURCE !== "vault")` 的 env
  回滚分支）逐字保留；`vite.config.ts` 只新增 `define`（`index.html` 未动，切换审批面不在本刀）。

证据：`g1-diff.txt`。typecheck：`tsc -p tsconfig.app.json` rc=0、`tsc -p tsconfig.json --noEmit` rc=0（`g1-typecheck-*.txt`）。

## 3. 段1 产物断言（重建产物，非源码）

`npm run build:wave3` rc=0 → 新 entry `public/assets/wave3-app-BZUnn3qe.js`（1,002,756 B），
另有 13 个随之重哈希的 chunk（`public/assets/wave3-app-*.js`，合计 1.8 MB）。

`tests/oa_vault_entry_bundle_assert.py --js <bundle> [--expect vault|env]`：

| 断言 | default(vault) 构建 | rollback(env) 构建 |
|---|---|---|
| `??"env"` 出现次数 | **0** | **0** |
| `SECRET_SOURCE="env"` 常量 | 0 | 0 |
| `??"vault"` 默认字面量 | 1 | 1 |
| `__OA_SECRET_SOURCE__` 运行槽 | 1 | 1 |
| `INVALID_SECRET_SOURCE` fail-closed | 1 | 1 |
| 烘焙开关 | `i0("")`（→ vault） | `i0("env")`（→ env 回滚） |
| 结果 | **PASS 6/6** | **PASS 7/7** |

证据：`g3-bundle-assert-default.txt`、`g3-bundle-assert-env.txt`
（rollback 构建产物 `/tmp/oa-r3-envbuild/assets/wave3-app-4ttXsTbM.js`，**未入库**）。

> `public/index.html` 仍指线上 bundle `wave3-app-Hnct_aZD.js`：入口 bundle 切换属部署审批面，
> 本刀只交可用的新产物与断言，不改线上引用。

## 4. 段1 套件：双侧对照 FAIL=0

同命令 `tests/run_oa_wave3_full_suite.sh`（`tsc` 一次性 emit → `node --test`），两侧树专属 `OUT`：

| 树 | tests | pass | fail | skipped | rc |
|---|---|---|---|---|---|
| 修复树（本分支 HEAD） | 518 | 517 | **0** | 1 | **0** |
| 基线 `a4350826`（`git worktree` 干净树） | 512 | 511 | **0** | 1 | **0** |

- 新增 6 例 `tests/oa_vault_entry_source_g0.test.ts`（E1 unset→vault / E2 window 注入优先 /
  E3 env 与 process.env / E4 非法值 fail-closed / E5 杂散注入忽略 / E6 `main.tsx` 常量回归护栏），
  两侧差 `518-512 = 6` 与新增数一致；两树 `not ok` 行数均为 0。
- `skipped 1` 两树同源（既有用例）。
- 证据：`g2-suite-fixed.txt`、`g2-suite-baseline.txt`。

## 5. 段1 自证 push

- 仅推 `refs/heads/oa-vault-entryfix-20261203`，普通 push（非 force）。
- 推后 `git ls-remote` 复核：分支头 == 本地 HEAD；`main` 仍 `a4350826`（未漂移）。

## 6. 段2 真机抽验（agent-browser，租约内装，独立成段）

装置：租约内 `npm i -g agent-browser`（0.45.0）+ `agent-browser install --with-deps`
（Chrome `158.0.8127.107`，含 `libatk` 等运行库，首次 `shop` 报 `exit 127` 即此因，装后自愈）。
按纪律先 `agent-browser skills get core`（272 行）再 `skills get dogfood`（224 行），之后才驱动。

被测：**本分支真实构建产物**（非 harness、非模块注入）。两个预览根由租约本地静态服
（附桩 `/api/*` → 200/204，使网络面可判定）提供，预览 `index.html` 与端口均为构建辅助件，**未入库**：

| 端口 | 产物 | 入口 source |
|---|---|---|
| 8951 | `public/assets/wave3-app-BZUnn3qe.js` | 默认（vault） |
| 8952 | `/tmp/oa-r3-envbuild/assets/wave3-app-4ttXsTbM.js` | `OA_SECRET_SOURCE=env` 回滚构建 |

| # | 相 | 操作 | 实测 | 判定 |
|---|---|---|---|---|
| A | 默认启动 | 8951 干净 profile 加载 | `boot` 已移除、`#app` 挂载 1 子节点；`data-vault-status=locked`、`data-phase=locked`（vault 接线生效；修复前同树为 `unavailable`）；console **0**、pageerror **0**、network 全 2xx（Document/Script/CSS/favicon 200，`/api/logs/ingest` 204×2） | PASS |
| B | 运行时注入 | 在 **env 构建** 上 init-script 设 `window.__OA_SECRET_SOURCE__="vault"` | `vaultStatus=locked`、`phase=locked` → 运行槽确实被入口读取且**优先于**构建期 env；console/errors 0 | PASS |
| C | 回滚等价（产物级） | 8952 env 构建，无注入 | `vaultStatus=unavailable`、面板文案「本部署未启用 vault 源……凭据路径保持 env 默认（未降级、未静默改写）」、`phase=empty`（明文 KV 路径）→ **与修复前 env 接线逐面一致**；console/errors 0、network 全 2xx | PASS |
| D | 非法值 fail-closed（消融） | init-script 设 `__OA_SECRET_SOURCE__="plaintext"` | `#app` 子节点 **0**（未挂载任何明文路径）、`vault` 面板不存在、pageerror `CredentialResolutionError: credential resolution failed: INVALID_SECRET_SOURCE` → **不回退 env** | PASS（预期报错=安全行为） |
| E | 真任务（线上产物内） | 8951 上展开「vault 解锁」→ 填合成口令 → 提交（走真 IDB + 真 KDF/AES-GCM） | 仍 `locked`；`error=无法校验口令：vault 内没有可用于校验的条目（fail-closed，未解锁）`；输入框已清空（len 0）；`passphraseLeakInDom=false`；`localStorage=[]`、`sessionStorage=[]`；console 0 / errors 0 / network 全 2xx | PASS |

截图（sha256[0:12]）：`g0-a-vault-default-locked.png` 7148a84961cf、`g0-b-window-inject-vault.png` 8cef5293e174、
`g0-c-rollback-env-unavailable.png` f081342c3a0a、`g0-d-real-task-failclosed.png` d5896e7796c2。

另：PLAN 已删入口仍不存在（`邀请 / 专家中心 / 连接器 / 资料库` 在 DOM 文本中均为 `false`）。
证据：`g3-browser.txt`、`g3-real-task.txt`。

> 真机口径说明：本刀验的是**入口源选择**，不是 vault 加解密能力（后者已由 `oa-vault-deploy-switch` 六相覆盖）。
> 干净 profile 的 vault 为空，正确结果就是 `NO_VERIFIER` fail-closed；本相重点在「确实走进 vault 路径」
> 与「不走明文兜底」，而非解锁成功。

## 7. 段2 自证 push

- 仅推 `refs/heads/oa-vault-entryfix-20261203`，普通 push（非 force）。
- 推后 `git ls-remote` 复核：分支头 == 本地 HEAD；`main` 仍 `a4350826`（未漂移）。

## 8. 边界与登记

1. **入口常量面收敛**：`SECRET_SOURCE` 仍是**模块级只读常量**（读一次、不随页面变化重解析）；
   运行时改 `window.__OA_SECRET_SOURCE__` 需刷新生效——与“部署切换”语义一致，本刀不引入热切换。
   入口在非法值下**整体不挂载**（相 D）：这是 fail-closed 的刻意选择（宁可空白也不静默走明文），
   运维侧应保证注入值只取 `env` / `vault` / 未设。
2. **UI 文案滞后（登记，不改）**：`src/ui/SnapshotStoragePanel.tsx:102` 仍写
   `密钥来源 OA_SECRET_SOURCE=env（默认，本面板不改变）`，默认切 vault 后该句已不准确；
   该串被 `tests/oa_s3_vault_panel.test.tsx:138/317` 钉住，属 S3 面板拷贝面，留给面板刀单改（本刀不动，避免与写者 lane 抢面）。
3. **`index.html` 未切**：线上引用仍 `wave3-app-Hnct_aZD.js`；新 entry `wave3-app-BZUnn3qe.js` 已入库待审批切换。
4. **密钥纪律**：真机仅用合成口令 `oa-g0fix-synthetic-passphrase`（非真实密钥），未落盘到仓库/日志；
   `localStorage`/`sessionStorage` 空、DOM 无口令泄漏（相 E）。
5. **`main` 未写**：全程 branch-only；若 `main` 在 1958 合入刀期间前进，本分支按既有惯例 rebase 后登记（本刀结束时 `main` 仍 `a4350826`）。

OA-VAULT-G0FIX-DONE