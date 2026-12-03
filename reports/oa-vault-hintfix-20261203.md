# VAULT env 回滚态 hint 语义修复 — oa-vault-hintfix-20261203

- 状态：**DONE**（分支-only；禁写 main、禁碰 `public/`）
- 基线：`main @ dbe61f9171a7459c7548833d0be2209d004d23b0`（派发钉值）
- 分支：`oa-vault-hintfix-20261203`（从 `dbe61f9` 切出）
- 代码/测试提交：`bfb31e63202ed27565b461ccf828e19bc4fee9e6`
- 独占克隆：`/work/oa-hintfix-1`（`--filter=tree:0 --no-checkout --sparse`；`public/` 只读纳入仅为跑全量套件用，零提交改动）
- 凭据：`credential.helper = store --file=/work/credstage/.git-credentials`（值不外泄）

## 0. Gate0 自证

| 项 | 实测 | 判定 |
|---|---|---|
| 凭据 helper | `store --file=/work/credstage/.git-credentials` | PASS |
| 凭据文件 | `/work/credstage/.git-credentials` 存在（权限 600） | PASS |
| `git ls-remote HEAD` | `dbe61f9171a7459c7548833d0be2209d004d23b0`，rc=0 | PASS |
| 续跑核头 | 远端 `oa-vault-hintfix-20261203` = `bfb31e6`，rc=0 | PASS |
| 远端 main 观测 | 派发 `dbe61f9`；本刀全程未写 main | 记录 |

## 1. 缺陷复述（2693 第6步实测 FAIL）

同一屏自相矛盾（`dbe61f9`）：

| 元素 | 旧文案 | 语义 |
|---|---|---|
| `statusLine("unavailable")` 横幅 | `VAULT-UNAVAILABLE（本部署未启用 vault 源）` | env 回滚态 |
| `vault-unlock-hint`（unavailable） | `…凭据路径保持 vault 默认（fail-closed，不回退 env…）。` | vault 态 |

`d475275` 把 hint 单边改成 vault 版并钉死护栏，导致回滚态「横幅说未启用 vault 源 / hint 说不回退 env」并存，回滚态准确性丢失。

## 2. 修复（源码语义）

### 2.1 hint / 横幅按**实际 secret source** 条件化

`src/ui/VaultUnlockPanel.tsx`：

- 新增可选 `secretSource?: SecretSource`；有效源 = `resolver?.source ?? secretSource ?? "vault"`
  （注入的 resolver 恒为 vault 形态，故优先；env 回滚态无 resolver，用宿主解析出的 entry 源）。
- `statusLine(snapshot, source)` 的 `unavailable` 分支：
  - env 源：`VAULT-UNAVAILABLE（本部署未启用 vault 源：env 回滚态）`
  - vault 源：`VAULT-UNAVAILABLE（vault 源已启用但未拿到句柄，fail-closed）`
- `vault-unlock-hint` 的 `unavailable` 分支按源二选一（互斥）：
  - vault 源：`未拿到 vault 句柄：口令面板不显示，凭据路径保持 vault 默认（fail-closed，不回退 env、未静默改写）。`
  - env 源：`本部署为 env 回滚态（显式 OA_SECRET_SOURCE=env）：口令面板不显示，凭据走环境变量读取，未启用 vault。未静默改写。`

`src/app/wave3-app.tsx`：

- 用与 app 入口同序的 `resolveEntrySecretSource()`（window → build flag → process.env → vault 默认）解析部署实际源并传给面板；解析异常 fail-safe 回 `vault`。
- 仅影响文案选择，不切换接线；resolver 注入面不变。注释同步。

**两态互斥**：vault 文案含「不回退 env」，env 文案不含；env 文案含「env 回滚态」，vault 文案不含。

### 2.2 未触碰面

- 未改入口常量/未切默认：`resolveEntrySecretSource()` 原样调用，`SECRET_SOURCE` 未改；`main.tsx` 零 diff（Pyodide lockin P2 护栏原样通过）。
- `public/`、`worker/` 零改动（本地构建在 `/tmp` 副本完成，仓库 `public/` 无写入）。

## 3. 护栏测试（双态断言）

- `tests/vault_unlock_ui.test.tsx` V8：旧单边「vault 钉死」改为条件断言——
  - vault 态：`未拿到 vault 句柄` / `凭据路径保持 vault 默认` / `fail-closed` / `不回退 env`；断言不含 `env 回滚态`、不含 `env 默认`。
  - env 态：`未启用 vault 源` / `env 回滚态` / `凭据走环境变量读取`；断言不含 `不回退 env`、不含 `凭据路径保持 vault 默认`、不含 `env 默认`。
  - resolver 仍优先（`secretSource="env"` + vault resolver → 已锁定）。
- `tests/oa_s3_vault_panel.test.tsx`：3 处反向护栏（`vault_unlock_ui:382`、`oa_s3_vault_panel:140/323`）按「env 是显式回滚、不是默认」语义保留；shell 挂载用例补默认 vault 态断言（含 vault hint、不含 `env 回滚态`）。
- 用例数不变：`vault_unlock_ui` 20/20、`oa_s3_vault_panel` 12/12；两文件合跑 **32/32 PASS**。

## 4. 全量双侧 + 双 tsc

| 树 | tests | pass | fail | skipped | rc |
|---|---|---|---|---|---|
| 基线 `dbe61f9`（`/work/oa-base-dbe`） | 543 | 542 | **0** | 1 | 0 |
| 修复树 `bfb31e6` | 543 | 542 | **0** | 1 | 0 |

失败集 diff = **0**（两侧均空）。

双 tsc（修复树）：`tsc -p tsconfig.json --noEmit` rc=**0**；`tsc -p tsconfig.app.json --noEmit` rc=**0**。

## 5. 合法面 / A4 面字节同（sha256 实测）

| 文件 | sha256（fix = base） | 判定 |
|---|---|---|
| `src/execution/secret-sink.ts` | `bcfbe9e70dbb42d3c7b76cbccf52c62b37c13d925776a6d6a5ed66951663aef9` | SAME |
| `src/execution/secret-redaction.ts` | `bb2e8c3f9c158d5b15d680d45b251e398e594365df5387f05ec33ed21169d12a` | SAME |
| `src/execution/secret-vault.ts` | `b2b9ed3d605950138f63806a1d3a9aca99e5f19c92ff8e08aa2d4c9be2412202` | SAME |
| `src/app/entry-secret-source.ts` | `8d50889a84012703eacabd863a7cf5ec0b0571c139ebb74c2babab0b77cf6c29` | SAME |
| `src/execution/host-credentials.ts` | `5c4a3aef7645dd1d76ef872d55ae65e7e73382f6737c6f653c8bda80e1d77518` | SAME |

计数：`MAX_EVER_SEEN_VALUES = 128` = 1、`const CREDENTIAL_SHAPES` = 1（均不变）。

改动面（vs `dbe61f9`，`reports/` 除外）：`src/ui/VaultUnlockPanel.tsx`、`src/app/wave3-app.tsx`、`tests/vault_unlock_ui.test.tsx`、`tests/oa_s3_vault_panel.test.tsx`；无 `public/**`、无 `worker/**`。

## 6. 真机面（agent-browser 0.45.0 + Chrome 158 headless）

本地双构建（隔离 `/tmp` 副本，仓库 `public/` 未被写入）：

| 构建 | `OA_SECRET_SOURCE` | 入口 | 构建 |
|---|---|---|---|
| vault | 未设（默认 vault） | `assets/wave3-app-D5t6gSbX.js` | rc=0 |
| env | `env` | `assets/wave3-app-CqQKm_9h.js` | rc=0 |

两 bundle 均含两态文案分支（运行时条件选择）。

| 态 | 实测屏幕文案 | console/errors | 非 2xx 请求 | 截图 |
|---|---|---|---|---|
| 默认 vault（app） | `vault: 已锁定`（健康 vault 注入句柄，故不显示 hint） | 0 / 0 | 0 | `vault-state-panel.png` |
| env 回滚（app） | 横幅 `VAULT-UNAVAILABLE（本部署未启用 vault 源：env 回滚态）`；hint `本部署为 env 回滚态（显式 OA_SECRET_SOURCE=env）：…凭据走环境变量读取，未启用 vault。` | 0 / 0 | 0 | `env-rollback-panel.png` |
| vault 源 + 缺句柄（补充组件 harness，非 app 屏） | 横幅 `VAULT-UNAVAILABLE（vault 源已启用但未拿到句柄，fail-closed）`；hint `未拿到 vault 句柄：…凭据路径保持 vault 默认（fail-closed，不回退 env…）。` | 0 / 0 | 0 | `vault-unavailable-hint-panel.png` |

> 可达性说明：健康 vault 部署 `buildVaultWiring("vault")` 恒注入 resolver+session，故 app 屏为「已锁定」而非 `VAULT-UNAVAILABLE`；vault 源缺句柄分支无法在健康 app 上自然出现，用 `/tmp` 补充 harness（同一 `VaultUnlockPanel` 源，`resolver={null} secretSource="vault"`）真 Chrome 验证，harness 不提交。env 回滚态即 2693 报错场景，已实测修复。

截图（脱敏，仅面板文案，无口令/密钥）：
`reports/oa-vault-hintfix-20261203/{env-rollback-panel.png,vault-state-panel.png,vault-unavailable-hint-panel.png}`

## 7. push 自证

```
$ git ls-remote --heads origin oa-vault-hintfix-20261203
bfb31e63202ed27565b461ccf828e19bc4fee9e6	refs/heads/oa-vault-hintfix-20261203
```

代码/测试提交 `bfb31e6` 已 push；本报告随后 push 到同一分支（最终头以 push 后 `ls-remote` 实测为准）。

OA-VAULT-HINTFIX-DONE
