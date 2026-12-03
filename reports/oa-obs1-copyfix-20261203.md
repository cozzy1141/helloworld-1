# OA OBS-1 旧文案修正刀 — oa-obs1-copyfix-20261203

- 日期：2026-12-03（UTC）
- 仓库：`stickland1101/one-agent`，workdir `/home/collin/one-agent`（租约独占目录 `/work/oa-obs1-r2`）
- 分支：`oa-obs1-copyfix-20261203`（**branch-only，全程不写 main、不重建上架**）
- 基线：`main @ 095b674d1b251110b62382947baef946fcc11369`（Gate0 实测；收尾复测仍为同一 SHA，**未漂移**）
- 提交：`b89fe3e`（段0 骨架）→ `a9bc442`（段1 登记）→ `d475275`（段2 修正）

## 0. Gate0 接棒自证

本轮续刀（R2）环境已恢复，Gate0 一次通过：

| 项 | 实测 | 结果 |
|---|---|---|
| `git ls-remote` rc | `rc=0`（`refs/heads/main` = `095b674d1b251110b62382947baef946fcc11369`） | PASS，与派发钉值相等 |
| 凭据 | `credential.helper=store --file=/work/credstage/.git-credentials`，helper 静默判定 PRESENT_NONEMPTY（全程未 `cat/echo` 凭据内容） | PASS |
| 独占克隆 | `git clone --filter=tree:0 --no-checkout --sparse` → `/work/oa-obs1-r2` | PASS |
| sparse cone | `src tests skills public worker reports scripts eslint-rules`（含 `scripts`/`eslint-rules`，避免稀疏假红） | PASS |
| 续分支 | `git checkout -b oa-obs1-copyfix-20261203 b89fe3e` → HEAD=`b89fe3e65824fc349bd40047f95f34e3a38adb2e` | PASS |
| 段0/段1 登记在分支上 | `git show --stat b89fe3e` → 骨架报告已存在；段1 登记已 push 为 `a9bc442` | PASS |

禁面：不推 main、不改 `public/` 与上架面、不碰 A4 面（`secret-sink` / `secret-redaction` / worker 128 上限 / `CREDENTIAL_SHAPES`）。

## 1. 同族「env 默认」表述全仓登记（终稿）

### 1.1 事实基准（现行语义）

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
| S2 | `src/ui/SnapshotStoragePanel.tsx:102` | `"密钥来源 OA_SECRET_SOURCE=env（默认，本面板不改变）；密钥明文不读入面板、不渲染、不落 localStorage。"` | `READ_ONLY_KEY_POLICY`，渲染进面板 UI |
| S3 | `src/ui/VaultUnlockPanel.tsx:258` | `未拿到 vault 句柄：口令面板不显示，凭据路径保持 env 默认（未降级、未静默改写）。` | JSX 文案（`data-testid="vault-unlock-hint"`） |
| S4 | `src/app/wave3-app.tsx:1025` | `未注入时面板显示 VAULT-UNAVAILABLE，凭据路径保持 env 默认。` | JSX 注释 |

S1/S2 与 2549 登记一致；S3/S4 与 2652 同族面结论一致（行号、原文逐字复核相符）。
**自相矛盾证据**：`VaultUnlockPanel.tsx:16-17` 与 `vault-session.ts:22` 已写 "never a silent env downgrade" / "its default is now `vault`"，与 `:258` 同一文件内直接冲突 —— 证明 `:258` 是漏改，而非有意的旧语义。

### 1.3 合法保留项（**未改**）

| 文件:行 | 原文 | 保留理由 |
|---|---|---|
| `src/execution/host-credentials.ts:9-14` | `vault: DEFAULT` / `env: one-version rollback path: set OA_SECRET_SOURCE=env (and rebuild)` | 显式回滚路径说明，语义正确 |
| `src/app/entry-secret-source.ts:12` | ``(`OA_SECRET_SOURCE=env npm run build:wave3` is`` | 构建**命令示例**（回滚构建），非默认声明 |
| `src/execution/host-credentials.ts:67-68` | `Defaults to env.OA_SECRET_SOURCE, which itself defaults to vault` | 已正确 |
| `src/providers/credential.ts:6-13` | `OA_SECRET_SOURCE="env": the explicit legacy fallback` | 显式回滚，语义正确 |
| `src/ui/VaultUnlockPanel.tsx:16-18,67,75` | `never a silent env downgrade` / `fail-closed，不会回退到 env 读取` | **fail-closed 表述，纪律禁止弱化** |
| `src/ui/VaultUnlockPanel.tsx:17`、`src/execution/vault-session.ts:22` | `its default is now \`vault\`` | 已正确 |
| `src/app/main.tsx:11` | `→ default \`vault\`` | 已正确 |

### 1.4 测试断言面

全仓 `tests/` 扫描 `env 默认` / `env默认` → **0 命中**（无测试逐字断言 stale 文案）。
存在 **2 处断言依赖旧 UI 串**，已在段2 同步修改（见 2.2）。

### 1.5 其他面

- `worker/`、`skills/`：`env 默认` **0 命中**。
- `src/**/*.js`（`log-api.js`/`logger.js`/`index.js`）：**0 命中**，无镜像副本需改。
- `public/assets/wave3-app-BZUnn3qe.js`（committed bundle）：含旧文案 —— 属**构建产物**，按纪律**不提交 public 改动**；合入后重建另刀（见 §3.3、§4）。

## 2. 文案修正（段2）

### 2.1 改动清单（4 处源码 + 2 个测试文件）

| 文件:行 | 修正后文案 |
|---|---|
| `src/ui/SnapshotStoragePanel.tsx:9` | `* OA_SECRET_SOURCE credential default (\`vault\`; this panel never opts back into the legacy \`env\` rollback path).` |
| `src/ui/SnapshotStoragePanel.tsx:102` | `"密钥来源 OA_SECRET_SOURCE（默认 vault，本面板不改变）；密钥明文不读入面板、不渲染、不落 localStorage。"` |
| `src/ui/VaultUnlockPanel.tsx:258` | `未拿到 vault 句柄：口令面板不显示，凭据路径保持 vault 默认（fail-closed，不回退 env、未静默改写）。` |
| `src/app/wave3-app.tsx:1025` | `未注入时面板显示 VAULT-UNAVAILABLE，凭据路径保持 vault 默认（fail-closed，不回退 env）。` |

**fail-closed 未弱化**：S3/S4 由「未降级、未静默改写」升级为「fail-closed，不回退 env」——语义更强，与 `VaultUnlockPanel.tsx:16-18/67/75` 的既有 fail-closed 表述一致。`:67`「当前部署未接入 vault（fail-closed，不会回退到 env 读取）」与 `:75`「fail-closed，未解锁」**一字未动**。

### 2.2 测试断言同步（只改/新增护栏，不删用例）

| 文件:行 | 变更 |
|---|---|
| `tests/oa_s3_vault_panel.test.tsx:138` | 旧 `includes("OA_SECRET_SOURCE=env")` → 新 `includes("OA_SECRET_SOURCE（默认 vault")` + 反向断言「不得再出现 `OA_SECRET_SOURCE=env（默认`」 |
| `tests/oa_s3_vault_panel.test.tsx:317→321` | 同上（wave3 shell 挂载面） |
| `tests/vault_unlock_ui.test.tsx:379-382` | **新增** 3 条护栏：hint 须含「凭据路径保持 vault 默认」/「fail-closed」/ 不得含「env 默认」 |

用例数未增删（543 条不变），仅断言内容变化。

### 2.3 禁面核验

- **A4 面字节级零改动**：`git diff --stat -- src/execution/secret-sink.ts src/execution/secret-redaction.ts src/execution/secret-vault.ts worker/` → **空**。
- SHA256 指纹对齐（HEAD vs worktree）：
  - `secret-redaction.ts`：`bb2e8c3f9c158d5b` = `bb2e8c3f9c158d5b`
  - `secret-sink.ts`：`bcfbe9e70dbb42d3` = `bcfbe9e70dbb42d3`
- `public/**`：`git diff --stat -- public/` → **空**（无提交改动）。

## 3. 验证（段3）

### 3.1 双 tsc

| 命令 | 基线（b89fe3e） | 修正后（d475275） |
|---|---|---|
| `tsc -p tsconfig.json --noEmit` | rc=0 | **rc=0** |
| `tsc -p tsconfig.app.json --noEmit` | rc=0 | **rc=0** |

### 3.2 全量单测（`tests/run_oa_wave3_full_suite.sh`，`node --test`）

| 树 | tests | pass | fail | skipped | rc |
|---|---|---|---|---|---|
| 基线 `b89fe3e` | 543 | 542 | **0** | 1 | 0 |
| 修正后 `d475275` | 543 | 542 | **0** | 1 | 0 |

**新增 FAIL=0**；用例总数不变（543），无 pre-existing 用例被删/改名。

### 3.3 产物断言

- 旧文案在 `src/` + `tests/` 的**渲染/断言之外**命中 = 0；仅剩 2 处为**反向护栏**（`!html.includes("OA_SECRET_SOURCE=env（默认")`），属有意保留。
- `?? "vault"` 计数：**HEAD=1 / WORKTREE=1**（`src/execution/host-credentials.ts`），**不变**。
- 构建：`vite build --outDir /tmp/oa-obs1-dist`（rc=0，33.66s，**输出到临时目录，未写 `public/`**）。
  - **本次新 emit 的 72 个 chunk：旧文案命中 0**；新入口 `wave3-app-0yoHwZ7I.js` 含新文案（`凭据路径保持 vault 默认（fail-closed，不回退 env、未静默改写）。` 与 `OA_SECRET_SOURCE（默认 vault，本面板不改变）`），fail-closed「不会回退到 env 读取」仍在。
  - 唯一残留命中：`wave3-app-BZUnn3qe.js` —— vite `publicDir` 从 `public/assets/` 原样拷入的**旧 committed bundle**，非本次构建产物。这正是「合入后重建另刀」的对象，本刀按纪律不提交 public 改动。

### 3.4 真机抽验（降级登记：agent-browser 不可用）

**环境事实**：本机无 `agent-browser`、无 Chrome/Chromium、无 playwright/puppeteer（`which agent-browser chromium` 全空；`/usr/local/bin` 无 browser 工具；npm 全局仅 corepack/npm）。派发要求的 `agent-browser` 腿**无法原样执行**，如实登记为降级。

**替代抽验（更接近真机的一档）**：用 `jsdom`（仓库 devDependency）**实际执行本次构建的入口 bundle** `wave3-app-0yoHwZ7I.js`（挂载 `#app`，React 真实渲染），读真实 DOM：

| 断言 | 结果 |
|---|---|
| 渲染后 `body.innerHTML` 长度 | 86,612（应用真实挂载，非空壳） |
| DOM 中 `env 默认` 命中 | **0** |
| `[data-testid="snapshot-key-policy"]` 实际文本 | `密钥来源 OA_SECRET_SOURCE（默认 vault，本面板不改变）；密钥明文不读入面板、不渲染、不落 localStorage。` |
| DOM 中 `OA_SECRET_SOURCE` 提及 | 1（面板策略行） |

即：**构建产物在真实 DOM 执行路径下旧文案 0 命中、新文案正确渲染**。
浏览器真机（CSP / 真 Chrome 渲染差异）本机不可验，留待合入后重建刀在有浏览器的环境补跑。

## 4. 合入任务书（给唯一写 main 串行刀）

1. **唯一写 main 串行**：本分支**未写 main**（`git push` 仅推分支；`refs/heads/main` 收尾复测仍 `095b674`）。合入由单一串行刀执行。
2. **rebase 到当刻 main**：当前 base `095b674` 是 `HEAD` 的祖先（`merge-base --is-ancestor` = yes）。合入前若 main 漂移，先 `git rebase origin/main`，并登记漂移前后 SHA。
3. **合入前核验清单**：
   - `git diff --stat 095b674..HEAD` 只应出现 6 个文件（3 源码 + 2 测试 + 1 报告）；出现 `public/**` 或 A4 面文件即中止。
   - A4 面 SHA256 必须仍为 `secret-redaction.ts bb2e8c3f9c158d5b` / `secret-sink.ts bcfbe9e70dbb42d3`。
   - fail-closed 表述 diff 不得减少（`:67`/`:75` 与 `:16-18` 应零改动）。
4. **合入后重建（另刀评估）**：`public/assets/wave3-app-BZUnn3qe.js` 仍含旧文案，需在合入 main 后按发布流程重建 `build:wave3`，并对新 committed bundle 复跑本报告 §3.3/§3.4 断言（旧文案 0 命中、新文案在 DOM 正确渲染）。**本刀不重建、不提交 public。**
5. **合入后回归**：全量套件期望 ≥543/542/0/1 rc=0；双 tsc rc=0。

## 5. 边界与未做项

- 未写 main、未改 `public/`、未触碰 A4 面、未改 fail-closed 语义。
- 未执行 `agent-browser` 真机腿（环境缺失，已降级为 jsdom 真实执行 bundle，见 §3.4）。
- 未做 public 重建（按派发要求留给合入后另刀）。

OA-OBS1-COPYFIX-DONE
