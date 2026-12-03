# OA OBS-1 旧文案修正刀 — oa-obs1-copyfix-20261203

- 日期：2026-12-03（UTC）
- 仓库：`stickland1101/one-agent`，workdir `/home/collin/one-agent`（租约独占目录 `/work/oa-obs1-r2`）
- 分支：`oa-obs1-copyfix-20261203`（**branch-only，全程不写 main、不重建上架**）
- 基线：`main @ 095b674d1b251110b62382947baef946fcc11369`（Gate0 实测，未漂移）
- 报告：本文件（段0 骨架先 push；段1 前必须已 push）

## 0. Gate0 接棒自证

本轮续刀（R2）环境已恢复，Gate0 一次通过：

| 项 | 实测 | 结果 |
|---|---|---|
| `git ls-remote` rc | `rc=0`（`refs/heads/main` = `095b674d1b251110b62382947baef946fcc11369`） | PASS，与派发钉值相等 |
| 凭据 | `credential.helper=store --file=/work/credstage/.git-credentials`，helper 静默判定 PRESENT_NONEMPTY（全程未 `cat/echo` 凭据内容） | PASS |
| 独占克隆 | `git clone --filter=tree:0 --no-checkout --sparse` → `/work/oa-obs1-r2` | PASS |
| sparse cone | `src tests skills public worker reports scripts eslint-rules`（含 `scripts`/`eslint-rules`，避免 2619 稀疏假红） | PASS |
| 续分支 | `git checkout -b oa-obs1-copyfix-20261203 b89fe3e` → HEAD=`b89fe3e65824fc349bd40047f95f34e3a38adb2e` | PASS |
| 段0/段1 登记在分支上 | `git show --stat b89fe3e` → `reports/oa-obs1-copyfix-20261203.md` 已存在（骨架） | PASS |

禁面：不推 main、不改 `public/` 与上架面、不碰 A4 面（`secret-sink` / `secret-redaction` / worker 128 上限 / `CREDENTIAL_SHAPES`，字节级零改动）。

## 1. 同族「env 默认」表述全仓登记（终稿）

### 1.1 事实基准（现行语义，用于判定）

`src/execution/host-credentials.ts:88-96`：

```ts
export function resolveSecretSource(env = envOf({})): SecretSource {
  const raw = env[OA_SECRET_SOURCE_KEY] ?? "vault";   // ← 默认 vault
  ...
}
```

同文件 `:6-14` 已写明 `vault: DEFAULT` / `env: 显式 legacy 回滚路径`。
即：**默认 = `vault`；`env` 仅在显式设置时生效**。任何「env 默认」表述均与该基准矛盾。

### 1.2 STALE 项（本刀修正，共 4 处 / 3 文件）

| # | 文件:行 | 原文（逐字） | 性质 |
|---|---|---|---|
| S1 | `src/ui/SnapshotStoragePanel.tsx:9` | `` * `OA_SECRET_SOURCE=env` credential default. `` | 注释断言 env 为 credential default |
| S2 | `src/ui/SnapshotStoragePanel.tsx:102` | `"密钥来源 OA_SECRET_SOURCE=env（默认，本面板不改变）；密钥明文不读入面板、不渲染、不落 localStorage。"` | `READ_ONLY_KEY_POLICY` 常量串，渲染进面板 UI |
| S3 | `src/ui/VaultUnlockPanel.tsx:258` | `未拿到 vault 句柄：口令面板不显示，凭据路径保持 env 默认（未降级、未静默改写）。` | JSX 文案（`data-testid="vault-unlock-hint"`） |
| S4 | `src/app/wave3-app.tsx:1025` | `未注入时面板显示 VAULT-UNAVAILABLE，凭据路径保持 env 默认。` | JSX 注释 |

S1/S2 与 2549 登记一致；S3/S4 与 2652 同族面结论一致（行号、原文逐字复核相符）。
**自相矛盾证据**：`VaultUnlockPanel.tsx:16-17` 与 `vault-session.ts:22` 已写 "never a silent env downgrade" / "its default is now `vault`"，与 `:258` 同一文件内直接冲突 —— 证明 `:258` 是漏改而非有意的旧语义。

### 1.3 合法保留项（**不改**，判定依据）

| 文件:行 | 原文 | 保留理由 |
|---|---|---|
| `src/execution/host-credentials.ts:9-14` | `vault: DEFAULT` / `env: one-version rollback path: set OA_SECRET_SOURCE=env (and rebuild)` | 显式回滚路径说明，语义正确 |
| `src/app/entry-secret-source.ts:12` | `` * in by `vite.config.ts` (`OA_SECRET_SOURCE=env npm run build:wave3` is `` | 构建**命令示例**（回滚构建），非默认声明 |
| `src/execution/host-credentials.ts:67-68` | `Defaults to env.OA_SECRET_SOURCE, which itself defaults to vault` | 已正确 |
| `src/providers/credential.ts:6-13` | `OA_SECRET_SOURCE="env": the explicit legacy fallback` | 显式回滚，语义正确 |
| `src/ui/VaultUnlockPanel.tsx:16-18,67,75` | `never a silent env downgrade` / `fail-closed，不会回退到 env 读取` | **fail-closed 表述，纪律禁止弱化** |
| `src/ui/VaultUnlockPanel.tsx:17`、`src/execution/vault-session.ts:22` | `its default is now \`vault\`` | 已正确 |
| `src/app/main.tsx:11` | `→ default \`vault\`` | 已正确 |

### 1.4 测试断言面

全仓 `tests/` 扫描 `env 默认` / `env默认` → **0 命中**（无测试逐字断言 stale 文案）。
但存在 **2 处断言依赖旧 UI 串**，段2 需同步改（见 1.5）。

### 1.5 需同步更新的测试断言（2 处，同文件）

| 文件:行 | 现断言 | 说明 |
|---|---|---|
| `tests/oa_s3_vault_panel.test.tsx:138` | `assert.ok(html.includes("OA_SECRET_SOURCE=env"), "env credential default not stated")` | 断言面板把 env 当默认 |
| `tests/oa_s3_vault_panel.test.tsx:317` | `assert.ok(html.includes("OA_SECRET_SOURCE=env"), "env credential default changed")` | 同上（wave3 shell 挂载） |

说明：这两条断言的**意图**（"本面板不改变密钥来源"）是对的，但字符串把"来源=env 且为默认"当成了正确值。修改方式：改断言为**新文案**（默认 vault + 本面板不改变），并追加一条"不得再出现 `OA_SECRET_SOURCE=env（默认`"的反向断言，保证回归不会把旧文案写回来。

### 1.6 其他面

- `worker/`、`skills/`：`env 默认` **0 命中**，无需改动。
- `public/`：`public/assets/wave3-app-BZUnn3qe.js`（committed bundle）含 `env 默认（未降级、未静默改写）。` —— 属**构建产物**，按纪律**不提交 public 改动**；段3 仅做"重建后 0 命中"断言。
- `src/**/*.js`（`log-api.js`/`logger.js`/`index.js`）：`env 默认` **0 命中**，无镜像副本需改。

OA-OBS1-COPYFIX-PARTIAL
