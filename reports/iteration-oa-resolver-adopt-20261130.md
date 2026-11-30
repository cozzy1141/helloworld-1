# OA-P1-14C 第三片：provider 调用点采用 credential resolver

- 分支：`oa-secret-resolver-adopt-20261130`，基线 `main` @ `1d81a8ccfb24025b77bf0f036c3ef3672b1b038c`。
- 可复用件从 `oa-secret-vault-wiring-20261130` @ `327256821fb087c61e2751c3c15292e0da88ecba` 单文件取得：
  `host-credentials.ts`、`host-bridge.ts`、`secret-vault.ts`、`oa_secret_vault_wiring.test.ts`、`run_oa_secret_vault_wiring.sh`、`tests/fixtures/oa-vault-wiring/host-bridge-baseline.ts`。未整分支 merge；未改 crypto 参数、bridge 顺序/能力、UI、package.json 依赖。
- 默认不切换：`OA_SECRET_SOURCE` 未设置或 `env` 时行为与改动前逐项等价；`vault` 需用户拍板部署。

## 1. 现状审计（先读后改）

审计命令（在 `main` 上执行，输出为空）：

```
grep -rn "process.env.\(OPENAI\|ANTHROPIC\|API_KEY\|.*_KEY\|BASE_URL\)" src/ | head -40
git grep -n "process.env.\(OPENAI\|ANTHROPIC\|API_KEY\|.*_KEY\|BASE_URL\)" main -- src/   # 0 matches
```

结论：仓库中**没有** `process.env` 的模型供应商密钥读取点（0 个）；env 名列表为空（∅）。
真实密钥来源是浏览器 localStorage `oa-wave3-settings-v1` 的 `apiKey` 字段。
`OA_SECRET_SOURCE` 是本片引入的**源选择开关**，不是密钥名。

| # | 文件:行（main） | 读取/传递内容 | env 名 | 缺 key 时失败语义 |
|---|---|---|---|---|
| 1 | `src/providers/settings.ts:101,111,112` | `storage.getItem("oa-wave3-settings-v1")` → `apiKey`，解析失败/字段缺失 → `""` | 无 | 静默空串，不抛错 |
| 2 | `src/app/wave3-app.tsx:378` | `active = {...settings}` 组装 provider 调用参数 | 无 | 沿用空串 |
| 3 | `src/app/wave3-app.tsx:385` | `active.apiKey.trim()` 决定状态文案 | 无 | 静默 `未配置 API key` |
| 4 | `src/app/wave3-app.tsx:392` | `if (!active.apiKey.trim())` 早退，不发模型请求 | 无 | 静默返回，不抛错 |
| 5 | `src/app/wave3-app.tsx:413,428,499` | `safeError(..., active.apiKey)` 脱敏 | 无 | 不依赖 key 是否存在 |
| 6 | `src/app/wave3-app.tsx:474` → `src/agent/turn.ts:69` → `src/providers/gateway-stream.ts:109` | `apiKey` 传入 `getApiKey` / 请求头 | 无 | 由 #4 早退拦截；无独立校验 |
| 7 | `src/app/wave3-app.tsx:812,813` | 表单写入 `settings.apiKey`（输入点，非读取调用点） | 无 | 空输入即 `""` |

真实需要改的调用点计数：**1 个**（`onSend` 的 provider 组装，含 6 处使用）；下游 2 处为透传。
`src/execution/host-bridge.ts` 的 `credentialKey` 已是注入点，本片未改其 origin/capability/probe 顺序。

## 2. 改法

- 新增 `src/providers/credential.ts`：`resolveProviderCredential()` 是唯一密钥读取缝。
  - `env`（默认/未设置）：用 `createCredentialResolver()` 读取由 settings 值注入的 env 映射条目；`UNKNOWN_KEY` 被翻译回基线空串，**不读 `process.env` 的密钥值、不抛错**。
  - `vault`：仅从已 unlock 的 vault 按 `credentialKey`（默认 `OA_PROVIDER_API_KEY`）取值；
    env 映射即使存在也不读，锁/未知 key/存储错误直接抛 `CredentialResolutionError`。
  - 返回明文仅到调用点内存；错误消息为 code-only，无日志、无序列化、无持久化。
- `src/app/wave3-app.tsx`（仅 provider 组装逻辑，无 UI 文案、无 `src/ui/**`/`public/**`/bundle 改动）：
  `onSend` 中新增一次 `await resolveProviderCredential(...)`，把结果写回局部 `active.apiKey`；失败复用既有 `生成失败：${message}` 呈现路径，`safeError` 照旧脱敏，不发 provider 请求。
  `Wave3AppOptions`/`Wave3Services` 增加可选 `credentialResolver`、`credentialKey`（宿主注入，默认缺席）。
- 新增测试 `tests/oa_secret_resolver_adopt.test.ts`、基线夹具
  `tests/fixtures/oa-resolver-adopt/provider-baseline.ts`、运行器 `tests/run_oa_secret_resolver_adopt.sh`。
  无新增 npm 依赖，`package.json` 未动。

## 3. env 默认路径等价表

基线夹具逐行复刻 `main` 的 `safeError`/`active` 语义，A1–A3 用同一输入对比新旧结果。

| 场景 | 基线（main） | 本片（默认 env） | 证据 |
|---|---|---|---|
| `OA_SECRET_SOURCE` 未设置，key = 普通字符串 | 原样返回 | 原样返回，且注入 env 的同名值不覆盖 | A1 |
| key = 含空白字符串 | 原样返回；`trim()` 判定为不可发送 | 同左 | A1 |
| key = `""` / 字段缺失 | 静默 `""`，早退不发请求，无抛错 | `UNKNOWN_KEY` 被翻译为 `""`，同一早退 | A2 |
| `OA_SECRET_SOURCE=env` | 与未设置一致 | 与未设置一致 | A3 |
| `process.env` 中的密钥值 | 从不读取 | 从不读取（仅 `OA_SECRET_SOURCE` 参与源选择） | A1/C1 |
| provider / model / baseUrl / 重试 / 超时 | 原默认值 | 未改（仍 `deepseek/deepseek-flash`、原 gateway URL） | diff 审计 |
| 错误文案脱敏 | `safeError` 替换为 `[redacted]` | 同一函数、同一调用参数 | F1 |

vault 模式（仅显式开启）：未知 key → `UNKNOWN_KEY`（env 含同名 key 也不读）；未 unlock → `VAULT_LOCKED`；
无注入存储 → `STORAGE_FAILURE`；非法 source → `INVALID_SECRET_SOURCE`。均无回退、无明文外泄。

## 4. 测试输出（原文数字）

`bash tests/run_oa_secret_resolver_adopt.sh`（tsc + node --test）：

```
1..9
# tests 9
# suites 0
# pass 9
# fail 0
# cancelled 0
# skipped 0
# todo 0
```

覆盖：A1/A2/A3 默认 env 等价与缺 key 错误语义、B1 vault 成功、C1 未知 key fail-closed 且不读 env、
C2 无存储 fail-closed、D1 未 unlock、E1 无 `credentialKey` 的旧桥调用点仍走 env、F1 无明文泄漏。
`tsc -p tsconfig.json` 与 `tsc -p tsconfig.app.json` 均通过。

回归：`bash tests/run_oa_secret_vault_wiring.sh` → `# tests 10 / # pass 10 / # fail 0`。
`bash tests/run_oa_wave3_full_suite.sh` → `# tests 238 / # pass 238 / # fail 0`
（改动前同环境基线 `# tests 229 / # pass 229 / # fail 0`，差值即新增 9 例）。
全量 runner 的 tsc 仍报 5 条**改动前已存在**的测试类型 nit（fetch_lint、providers_metering×2、vendor_models_dev、worker_proxy），与基线逐条一致；项目 tsconfig 通过，runtime 全绿。

## 5. 未做 / 风险

- 未把默认切成 `vault`：是否启用、何时启用、vault key 命名与注入方式仍需用户拍板（部署决策）。
- 未做 passphrase 生命周期、UI 解锁与 vault 写入界面；vault 模式下本片只支持宿主注入 resolver。
- 未碰 UI：无 `public/**`、`src/ui/**`、bundle 或界面文案变化；UI 三方合并仍 hold，未动 `oa-ui-*`。
- 未碰 ACP / subagent；未改 `secret-vault` crypto 参数（PBKDF2 310000 / AES-GCM-256 / 16B salt / 12B IV / 严格 AAD）。
- 风险：`OA_SECRET_SOURCE=vault` 时抛错会使该轮生成失败而非使用空串；这是有意的 fail-closed，需要宿主先注入已 unlock 的 resolver；丢失 passphrase 的密钥不可恢复。
- 风险：浏览器端 `process.env` 不存在，env 模式等价于“无源开关”，密钥仍在 localStorage；
  本片没有改变这一点，也没有把密钥搬到服务端。

OA-14C3-RESOLVER-ADOPT-DONE
