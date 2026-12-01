# OA vault 写侧补契约 · W1/W2 明文 localStorage 写点修复（实施 lane）

> 分支 `oa-vault-write-contract-20261201`，从 `main @ 1d81a8cc` 切出，只推分支、不合 main、不部署。
> 事实基础：轨迹 1496（`oa-vault-localstorage-trace-20261201 @ 4fdcb10d`，marker
> `OA-VAULT-LOCALSTORAGE-TRACE-DONE`）定性 W1/W2 两个明文写点；读取侧 14C2/14C3
> （`oa-secret-vault-14c2-20261130 @ 1312`）只覆盖 `onSend` 读取侧。
> 契约正文：`reports/oa-vault-write-contract-v1.md`（v1，与 14C2 同口径）。
> 结论：**W1/W2 均以「重定向」落地**（秘密改走会话内存 `SecretSink`，不再写 localStorage），
> 两个写点都**没有**退回「明文 + 明示风险」，也没有 `BLOCKED` 写点。
> 刻意未做：加密落盘接线（原因见 §5，不伪造完成）。

## 1. 结论摘要

| 写点 | 文件:行（改前） | 改法 | 状态 |
|---|---|---|---|
| W1 整个 `AppSettings`（含 `apiKey`）写盘 | `src/providers/settings.ts:120` | 落盘载荷改为公开投影 `{provider,modelId,baseUrl}`；`apiKey` → `SecretSink`；旧明文迁移+就地擦除 | ✅ 已修复 |
| W2 含 `authHeader.value` 的配置写盘 | `src/mcp/serverConfig.ts:200` | 落盘载荷改为 `{id,name,url,authHeader?:{name}}`；值 → `SecretSink`；旧明文迁移+整体重写擦除 | ✅ 已修复 |

- 新增 `src/execution/secret-sink.ts`：会话内存 sink（同步、`Map`、`toJSON() → {}`），
  两个写点共用；写盘前有 `payloadCarriesSecret` 纵深断言，命中则**放弃写入**。
- 不切默认：`OA_SECRET_SOURCE` 仍为 `env`；未动 resolver、未动 Pyodide、未动 MCP 鉴权门。

## 2. 改动前后对照

### W1 `src/providers/settings.ts`

改前（`main`，第 118–124 行，明文写点）：

```ts
export function saveSettings(settings: AppSettings, storage: SettingsStorage | undefined = browserStorage()): void {
  try {
    storage?.setItem(SETTINGS_KEY, JSON.stringify(settings));   // ← 含 apiKey 明文
  } catch {
    // Private-mode storage failures must not break the turn.
  }
}
```

改后（`saveSettings` 第 189–204 行 + `persistedSettings` 第 124–126 行）：

```ts
export function persistedSettings(settings: AppSettings): PersistedAppSettings {
  return { provider: settings.provider, modelId: settings.modelId, baseUrl: settings.baseUrl };
}

export function saveSettings(settings, storage = browserStorage(), secrets = defaultSecretSink()): void {
  const apiKey = typeof settings.apiKey === "string" ? settings.apiKey : "";
  if (apiKey) secrets.put(SETTINGS_CREDENTIAL_KEY, apiKey);   // ← 秘密只进内存
  else secrets.remove(SETTINGS_CREDENTIAL_KEY);
  const payload = JSON.stringify(persistedSettings(settings)); // ← 无 apiKey 字段
  if (payloadCarriesSecret(payload, apiKey)) return;           // ← 纵深断言
  try { storage?.setItem(SETTINGS_KEY, payload); } catch { /* 私密模式不阻断回合 */ }
}
```

`loadSettings()` 同样改造：`apiKey` 只从 sink 取；若读到旧载荷里有 `apiKey` 字段，
先把值放进 sink、再把同一键 `oa-wave3-settings-v1` 覆写为公开投影（第 165–180 行）。

diff 摘要：`git diff --numstat` → `src/providers/settings.ts` +97 / −17
（含文档注释与新增公开投影）。新增导出：`PersistedAppSettings`、`persistedSettings()`；`loadSettings` /
`saveSettings` 各加一个可选尾参 `secrets`（既有调用点零改动）。

### W2 `src/mcp/serverConfig.ts`

改前（`main`，第 198–205 行，明文写点）：

```ts
private persist(): void {
  try {
    this.storage.setItem(this.key, JSON.stringify(this.configs));  // ← 含 authHeader.value
  } catch { /* ... */ }
  this.notify();
}
```

改后（`persist()` 第 277–293 行 + `persistable()` 第 222–229 行）：

```ts
private persistable(config: McpServerConfig): PersistedMcpServerRecord {
  return { id: config.id, name: config.name, url: config.url,
           ...(config.authHeader ? { authHeader: { name: config.authHeader.name } } : {}) };
}

private persist(configs: McpServerConfig[] = this.configs): void {
  const payload = JSON.stringify(configs.map((c) => this.persistable(c)));   // ← 只有 header 名
  const carries = configs.some((c) => c.authHeader && payloadCarriesSecret(payload, c.authHeader.value ?? ""));
  if (carries) { this.notify(); return; }                                   // ← 放弃写入
  try { this.storage.setItem(this.key, payload); } catch { /* ... */ }
  this.notify();
}
```

配套：`add()` 第 311–313 行把值写进 sink；`update()` 第 338–346 行在 header 改名/删除时清理旧键；
`remove()` 第 359–363 行删服务器同时删 sink 条目；`read()` 第 231–275 行从 sink 取回值并对旧明文
做「入 sink + 整体重写」迁移；`hydratePersistedRecord()`（第 157–182 行）允许「有 header 名、
无值」的持久化记录（刷新后的正常态），不改表单校验语义（`validateMcpServerConfig` 仍要求填值）。
`maskMcpSecret()` 文案由「已保存在本机 localStorage」改为「仅在本次会话内存」。

diff 摘要：`git diff --numstat` → `src/mcp/serverConfig.ts` +142 / −35。
`McpServerConfigStore` 构造函数新增可选第三参 `secrets`（默认 `defaultSecretSink()`）；
既有 `new McpServerConfigStore(storage[, key])` 调用点零改动。

### 其它改动（性质：文案 / 断言 / 测试，无行为变更）

| 文件 | 改动 | 理由 |
|---|---|---|
| `src/ui/McpServerConfig.tsx` | 2 处用户可见文案 + 1 处文件头注释：「鉴权值只保存在本机 localStorage」→「只保存在本次会话内存（不写入 localStorage），刷新后需重新填写」 | **纪律例外，见 §7**：原文案在修复后会变成假声明 |
| `src/app/wave3-app.tsx` | 2 处用户可见文案：「API key（只存 localStorage）」→「只存本次会话内存」 | 同上 |
| `tests/mcp_ui.test.ts` | 旧断言 `storage.raw().includes("test-token")`（"secret must be persisted in localStorage only"）翻转为 `!includes(...)`，并新增「header 名仍在 localStorage」 | 旧断言编码的正是被修复的缺陷 |
| `tests/fixtures/i4-integration/harness.ts` | 检查项 `secret-localstorage-only` → `secret-not-in-localstorage`（`!storage.raw().includes(SECRET)`）；mask 文案断言同步更新 | 同上 |

新增文件：

- `src/execution/secret-sink.ts`（写侧唯一秘密容器 + 纵深断言）
- `tests/oa_vault_write_contract.test.ts`（12 个用例）
- `tests/oa_vault_write_scan.mjs`（真产物驱动的 localStorage 全键扫描）
- `tests/run_oa_vault_write_contract.sh`（独立 runner，照 `run_oa_wave7_mcp_ui_backtest.sh` 形态）
- `reports/oa-vault-write-contract-v1.md`（契约正文）

## 3. 契约条款（摘要，正文见 `reports/oa-vault-write-contract-v1.md`）

1. **适用范围（封闭清单）**：秘密类值只有两条 —— `AppSettings.apiKey`（逻辑键
   `OA_PROVIDER_API_KEY`）、MCP 鉴权头的值（逻辑键 `OA_MCP_AUTH_HEADER.<serverId>.<header>`）。
   非秘密：`provider/modelId/baseUrl`、MCP `id/name/url/header 名` 照旧持久化。
2. **明文不得落 localStorage**：落盘载荷只能来自类型层就无秘密字段的公开投影
   （`PersistedAppSettings` / `PersistedMcpServerRecord`）。
3. **秘密合法形态三种**：会话内存 / 14C2 加密信封 / 不存在；sessionStorage、Cookie、
   IndexedDB 平文、URL、日志、错误信息、键名同样禁止。
4. **不得静默降级**：不允许「明文 + 注释/文案提示风险」；写盘前 `payloadCarriesSecret`
   命中即**放弃写入**（fail-closed），不写出可疑载荷。
5. **生命周期跟随配置**：W2 改名/删头/删服务器同步删 sink 条目；W1 存空 key 即删条目。
6. **迁移**：旧明文在读取时入 sink 并就地覆写擦除（幂等、无网络）。
7. **加密落盘算法与密钥来源（已定义，未接线）**：AES-256-GCM；密钥 = 用户口令经
   PBKDF2-HMAC-SHA256（310000 迭代、16B 随机盐）派生、`extractable:false`；12B 随机 IV；
   AAD 绑定 `context/v/kdf/hash/epoch/iterations/salt/iv/逻辑键名`；**口令与派生密钥永不持久化**。
8. **范围外**：不切 `OA_SECRET_SOURCE`（仍 `env`）、不改 UI 交互、不接 Pyodide、不碰 1528 鉴权门。

## 4. localStorage 扫描证据（改前 / 改后，原文）

扫描工具：`tests/oa_vault_write_scan.mjs`（用 `tsc` 编译真实 `src/` 产物，注入假
`localStorage`，跑 `saveSettings()` + `McpServerConfigStore.add()`，再全键扫描）。
仅使用占位符：`sk-FAKE-W1-PLACEHOLDER-NOT-A-REAL-KEY` /
`mcp-FAKE-W2-PLACEHOLDER-NOT-A-REAL-KEY`，**没有任何真实密钥**。

改前（`main @ 1d81a8cc` 产物，`/tmp/oa-scan-before`）：

```
scan build: /tmp/oa-scan-before
storage entries (2):
  oa-wave3-settings-v1 = {"provider":"deepseek","modelId":"deepseek-flash","baseUrl":"https://jpn.cdn.moxuna.com/v1","apiKey":"sk-FAKE-W1-PLACEHOLDER-NOT-A-REAL-KEY"}
  oa.mcp.servers.v1 = [{"id":"scan_server","name":"Scan Server","url":"https://scan.example.test/mcp","authHeader":{"name":"X-Scan-Key","value":"mcp-FAKE-W2-PLACEHOLDER-NOT-A-REAL-KEY"}}]
W1 (settings apiKey) plaintext localStorage keys: ["oa-wave3-settings-v1"]
W2 (mcp authHeader.value) plaintext localStorage keys: ["oa.mcp.servers.v1"]
result: PLAINTEXT FOUND
```

改后（本分支产物，`/tmp/oa-scan-after`，`node tests/oa_vault_write_scan.mjs /tmp/oa-scan-after` 退出码 0）：

```
scan build: /tmp/oa-scan-after
storage entries (2):
  oa-wave3-settings-v1 = {"provider":"deepseek","modelId":"deepseek-flash","baseUrl":"https://jpn.cdn.moxuna.com/v1"}
  oa.mcp.servers.v1 = [{"id":"scan_server","name":"Scan Server","url":"https://scan.example.test/mcp","authHeader":{"name":"X-Scan-Key"}}]
W1 (settings apiKey) plaintext localStorage keys: []
W2 (mcp authHeader.value) plaintext localStorage keys: []
result: CLEAN — no secret-class plaintext in localStorage
```

源码级 grep（改前 / 改后同一命令）：

```
# 改前
$ grep -n "setItem" src/providers/settings.ts
120:    storage?.setItem(SETTINGS_KEY, JSON.stringify(settings));
$ grep -n "setItem" src/mcp/serverConfig.ts
200:      this.storage.setItem(this.key, JSON.stringify(this.configs));

# 改后
$ grep -n "storage?.setItem" src/providers/settings.ts
175:        storage?.setItem(SETTINGS_KEY, scrubbed);          # 迁移擦除（无 apiKey）
200:    storage?.setItem(SETTINGS_KEY, payload);              # payload = persistedSettings()
$ grep -n "this.storage.setItem" src/mcp/serverConfig.ts
288:      this.storage.setItem(this.key, payload);            # payload = persistable() 投影
```

## 5. 为什么没做「加密落盘」（如实记录，不是 BLOCKED）

两个写点**都能**用重定向修掉，所以按「首选重定向」执行，加密落盘未接线，原因三条：

1. `src/execution/secret-vault.ts`（14C2，`oa-secret-vault-14c2-20261130 @ 1312`）**不在
   `main`**（已核实：`git ls-tree -r HEAD | grep -i vault` 无输出；vault 只在
   `oa-14c4-rollup-20261130` 等未合并分支上）。本 lane 按纪律从 `main @ 1d81a8cc` 切出，
   主干没有该模块，硬接会成为跨分支依赖。
2. 14C2 vault 的 `put/get` 是 **async**，而 W1/W2 的写点是同步提交
   （`saveSettings`、`McpServerConfigStore.persist`）；改成 async 需要 UI 侧提交流程配合
   —— 属「碰 UI」，本切片明确范围外。
3. 口令输入/解锁生命周期是 UI + 产品决策（14C2 契约 §5 同样把它留在切片外）。

因此 `SecretSink` 有意保持「同步 + 内存」，把异步 vault 适配留给后续切片；契约 §5 已把
算法、密钥来源、信封格式、AAD 字段写死，后续接线不需要再拍方案。

## 6. 测试结果（本分支实测）

| 门禁 | 命令 | 结果 |
|---|---|---|
| 应用类型检查 | `npm run typecheck:app` | ✅ 通过（无输出错误，exit 0） |
| 新写侧契约套件 | `bash tests/run_oa_vault_write_contract.sh` | ✅ 12/12 pass |
| MCP UI 套件（含翻转后的断言） | `bash tests/run_oa_wave7_mcp_ui_backtest.sh` | ✅ 6/6 pass |
| 全量 Wave3 套件 | `bash tests/run_oa_wave3_full_suite.sh` | ✅ 231/231 pass, 0 fail（exit 0） |
| 产物构建 | `npm run build:wave3` | ✅ built in 27.24s（产物已清理，未入库） |
| 明文扫描（真产物） | `node tests/oa_vault_write_scan.mjs /tmp/oa-scan-after` | ✅ CLEAN，exit 0 |

新套件 12 个用例覆盖：

1. W1 写后 localStorage 无 `apiKey` 明文且载荷无 `apiKey` 字段；同会话可读回；
2. W1 换新 sink（模拟刷新）后 `apiKey === ""`，非秘密设置仍在；
3. W1 存空 key 清 sink 条目；
4. W1 旧明文载荷迁移 + 就地擦除 + 幂等；
5. W2 写后无 `value` 明文/无 `"value"` 字段；同会话新实例可读回；新会话读不到；
6. W2 旧明文记录迁移 + 擦除；
7. W2 改 header 名 / 删服务器同步清 sink；
8. 全周期写后全键扫描无明文；
9. 公开投影结构断言 + `payloadCarriesSecret` 正向/反向；
10. sink 单元（含 `JSON.stringify(sink) === {}`、空值即删、非法键抛错）；
11. `configureSecretSink` 还原钩子 / `resetSecretSink`；
12. `maskMcpSecret` 文案不再声称 localStorage。

执行环境说明：首次跑全量套件时本 clone 的 sparse-checkout 未含 `worker/`、`skills/`、
`eslint-rules/`，出现 8 个 failed（缺目录导致），补齐 sparse-checkout 后 **231/231 全绿**；
即 8 个 failed 与本次改动无关（同一命令、同一分支、仅补齐目录）。

## 7. 残留项与风险

1. **纪律例外（文案级）**：`src/ui/McpServerConfig.tsx`（3 处）与 `src/app/wave3-app.tsx`
   （2 处）只改**用户可见字符串与文件头注释**，无 props/状态/交互/样式变更。理由：这些文案
   原文写「鉴权值/API key 只存 localStorage」，修复后会变成假声明，属「误导性明示」，
   与本任务「不得以明示风险代替修复」的红线同源。**若控制面认为文案也不许碰，可单独回滚
   这 5 处字符串，功能修复不受影响**（回归断言只依赖 `maskMcpSecret` 与存储行为）。
2. **跨刷新可用性（有意的功能退让）**：API key 与 MCP 鉴权值刷新后不再存在，需重填。
   这是「不落盘」的直接代价，已在契约 §4 明写为**已知不防**项。若产品要求跨刷新保存，
   唯一允许的方向是 §5 的加密落盘（需要 14C2 合入 + UI 提交流程），不得回退明文。
3. **刷新后编辑 MCP 服务器会报错要求重填**：`update()` 在值已丢失时触发
   `「填写了鉴权头名称时必须同时填写值」`。行为是 fail-closed 且可解释，但体验上是一次
   报错而非引导；彻底修需要 UI 文案/交互配合（范围外）。
4. **UI 遮罩不区分「有值 / 值未加载」**：`src/ui/McpServerConfig.tsx:29` 用常量
   `maskMcpSecret("saved")` 渲染，刷新后即使值未加载也显示「仅在本次会话内存」。
   运行时数据是正确的（`authHeader.value === ""`），仅显示层面不精确。
5. **`read()` 迁移是整体重写**：迁移时会把本来就无法通过校验的非法记录一并丢弃
   （它们此前也不可见）。已在契约 §3 记录。
6. **i4 集成 harness 未执行**：`tests/fixtures/i4-integration/harness.ts` 的断言已按新契约
   改写，但它需要 `worker/` + 真实 MCP server + `run.sh` 环境（另案耗时流程），本 lane
   **未运行**该 harness，其结论**待核实**。它不在 `tests/*.test.ts` 全量套件内。
7. **不含任何真实密钥**：测试与扫描全部使用 `sk-FAKE-*` / `mcp-FAKE-*` 占位符；
   本报告、契约、源码、commit 中均无 token，凭据未写入任何文件。

## 8. 复跑方式

```bash
git clone --depth 1 --filter=tree:0 --sparse --no-checkout <repo> oa-vaultw && cd oa-vaultw
git sparse-checkout set --cone src tests reports docs scripts test worker skills eslint-rules
git checkout oa-vault-write-contract-20261201
npm ci
npm run typecheck:app
bash tests/run_oa_vault_write_contract.sh
bash tests/run_oa_wave7_mcp_ui_backtest.sh
bash tests/run_oa_wave3_full_suite.sh
# 明文扫描：先 tsc 编译 src 到临时目录（含 JSON fixture 拷贝），再
node tests/oa_vault_write_scan.mjs <编译产物目录>
```

OA-VAULT-WRITE-CONTRACT-DONE
