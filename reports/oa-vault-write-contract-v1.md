# OA vault 写侧契约 v1（本地密钥「绝不进 localStorage」）

> 基线：远端 `main @ 1d81a8cc`（`1d81a8ccfb24025b77bf0f036c3ef3672b1b038c`）。
> 事实来源：轨迹 1496（`oa-vault-localstorage-trace-20261201 @ 4fdcb10d`，marker
> `OA-VAULT-LOCALSTORAGE-TRACE-DONE`）确认的 2 条明文写点 W1/W2；读取侧契约见
> `oa-secret-vault-14c2-20261130 @ 1312`（`reports/oa-secret-vault-14c2-contract.md`）。
> 本契约与 14C2 同口径：秘密的「静态形态」只有三种——**会话内存**、**14C2
> AES-256-GCM 加密信封**、**不存**。明文 localStorage 不是合法形态。
> 实现：`src/execution/secret-sink.ts`（写侧）、`src/providers/settings.ts`（W1）、
> `src/mcp/serverConfig.ts`（W2）。回测：`tests/oa_vault_write_contract.test.ts`、
> `tests/oa_vault_write_scan.mjs`、`tests/run_oa_vault_write_contract.sh`。

## 1. 适用范围

「秘密类值」= 浏览器侧代表操作者凭据的字符串，当前清单（封闭，新增需改本契约）：

| 名称 | 逻辑键 | 来源 | 写点 |
|---|---|---|---|
| W1 provider API key | `OA_PROVIDER_API_KEY` | `AppSettings.apiKey` | `saveSettings()` / `loadSettings()` 迁移 |
| W2 MCP 鉴权头的值 | `OA_MCP_AUTH_HEADER.<serverId>.<header-name 小写>` | `McpAuthHeaderInput.value` | `McpServerConfigStore.add/update/remove` + 读侧迁移 |

逻辑键只含公开元数据（固定名 / 已 sanitize 的 server id / header 名），**不得**含秘密。

非秘密类值（同表列出以免误伤）：`provider` / `modelId` / `baseUrl`（W1）、MCP 的
`id` / `name` / `url` / 鉴权头**名称**（W2）。这些仍然照旧写 localStorage。

## 2. 硬约束（可被测试断言）

1. **明文不得落 localStorage。** 写侧持久化载荷只能由「公开投影」构造：
   `PersistedAppSettings = {provider, modelId, baseUrl}`、
   `PersistedMcpServerRecord = {id, name, url, authHeader?: {name}}`。
   类型上就没有秘密字段，`{...settings}` 这类整对象展开写盘属于回归。
2. **秘密的合法形态只有三种**：
   - 会话内存（`SecretSink`，默认实现 `MemorySecretSink`，`Map` in heap）；
   - 14C2 加密信封（仅当宿主注入已解锁 vault，见 §5，本切片默认未启用）；
   - 不存在（刷新后不再有，UI 要求重新填写）。
3. **不得静默降级。** 不允许「明文写 localStorage + 注释/UI 文案提示风险」；
   也不允许把秘密写进 sessionStorage、Cookie、IndexedDB 平文、URL、日志、错误信息、
   `localStorage` 键名、`JSON.stringify(sink)`。
4. **纵深防御。** 两个写点都保留运行时断言：若待写载荷仍包含该秘密字符串
   （`payloadCarriesSecret`），**放弃写入**而不是写出。
5. **生命周期跟随配置。** W2 的 `update()` 改 header 名或删 header、`remove()`
   删服务器时必须同步删除旧逻辑键；W1 保存空 key 时删除条目。

## 3. 读写路径语义（W1 / W2）

### W1 `src/providers/settings.ts`

- `saveSettings(settings, storage?, secrets?)`：秘密 → `secrets.put(OA_PROVIDER_API_KEY)`；
  localStorage 只写 `{provider, modelId, baseUrl, }`（无 `apiKey` 字段）。
- `loadSettings(storage?, secrets?)`：`apiKey` = `secrets.get(...) ?? ""`；刷新后为空串，
  UI 走既有「未配置 API key」分支（不改 UI 逻辑）。
- **迁移**：读到带 `apiKey` 字段的旧载荷时，先把明文放进内存 sink，再用同一键
  `SETTINGS_KEY` 覆写为公开投影（自愈，幂等）。迁移失败（存储不可写）不阻断会话。

### W2 `src/mcp/serverConfig.ts`

- `add()`：值进 sink，`persist()` 只序列化 `{id,name,url,authHeader:{name}}`。
- `update()`：header 名变化/删除时先删旧键再按需写入新键。
- `remove(confirmed)`：删服务器同时删 sink 条目。
- `read()`（构造时）：从 sink 取回值；取不到 → `authHeader.value === ""`，但
  `authHeader.name` 保留，因此「配置了鉴权头但值未加载」仍可分辨。
- **迁移**：旧记录含 `authHeader.value` 时，值放进 sink 并把该 key 下的数组整体重写为
  无值形态（幂等）。重写会丢弃本来就无法通过校验的非法记录（它们此前也不可见）。
- `maskMcpSecret()` 文案改为「仅在本次会话内存」，不再声称 localStorage。

### 刷新后的已知行为（有意为之，非缺陷）

值不再跨刷新存活：需要用户重填。**编辑一个值已丢失的服务器**时，`update()` 会因
`validateMcpServerConfig` 的「填写了鉴权头名称时必须同时填写值」而报错，提示用户重填。
这是 fail-closed 的期望行为，不是静默丢失。

## 4. 威胁模型（与 14C2 §1 同口径，只列差异）

能防：同源脚本/扩展/备份文件/存储导出只读到**元数据**（header 名、模型名），读不到值；
DevTools 里 `localStorage` 面板不再有可复制走的凭据。

不防：XSS 拿到同源执行权（值在内存与 React state 中，可被同源脚本读走）；
恶意扩展、物理控制、内存转储。**写侧修复不替代 origin 隔离与 CSP。**

不防（新的、必须明说的代价）：**跨刷新可用性**。本切片把「值持久化」换成「值不落盘」，
因此刷新 = 值丢失。若产品要求跨刷新保存，必须走 §5 的加密落盘，不能退回明文。

## 5. 加密落盘路径（已定义，本切片不接线）

当宿主注入**已解锁**的 14C2 vault 时，秘密应写入 vault 而非会话内存：

- 算法/密钥来源**完全复用** 14C2 契约：AES-256-GCM，密钥 = 用户口令经
  PBKDF2-HMAC-SHA256（默认 310000 迭代、16 字节随机盐）派生，`extractable:false`；
  12 字节随机 IV；AAD 绑定 `context/v/kdf/hash/epoch/iterations/salt/iv/逻辑键名`。
  **口令与派生密钥永不持久化**，不进 localStorage、不进仓库、不进报告。
- 落盘形态：`oa.secret-vault.14c2.v1.entry.<hex(key)>` 的**密文信封**（+ 索引键
  `oa.secret-vault.14c2.v1.index`），localStorage 里只有密文与公开元数据，符合本契约 §2。
- 为什么本切片不接线（如实记录，不伪造完成）：
  1. `src/execution/secret-vault.ts`（14C2，`oa-secret-vault-14c2-20261130 @ 1312`）
     **尚未合入 main**，本分支按纪律从 `main @ 1d81a8cc` 切出，主干上没有该模块；
  2. vault 的 `put/get` 是 **async**，而 W1/W2 的写点是同步调用
     （`saveSettings`、`McpServerConfigStore.persist`），接线需要在 UI 侧包一层
     async 提交流程 —— 属「碰 UI」，明确在本切片范围外；
  3. 口令输入/解锁生命周期本身是 UI + 产品决策（14C2 也把「口令生命周期」留在切片外）。
- 因此 `SecretSink` 接口刻意保持**同步 + 内存**，把 async vault 接线留给后续切片：
  后续只需实现一个 `SecretSink`（`put/get/remove/has/keys/clear`）适配 14C2 vault 的
  同步缓存视图，或用 async 包装器替换 `saveSettings`/`persist` 的提交时机。
  本切片落地的两个写点在两种实现下都成立：**任何实现都不允许写明文**。

## 6. 迁移（旧版本→本契约）

| 载体 | 旧形态 | 迁移动作 | 触发点 |
|---|---|---|---|
| `oa-wave3-settings-v1` | `{provider,modelId,baseUrl,apiKey}` | 明文入 sink，覆写为公开投影 | `loadSettings()` |
| `oa.mcp.servers.v1` | `[{...,authHeader:{name,value}}]` | 值入 sink，整体重写为 `{authHeader:{name}}` | `McpServerConfigStore` 构造 |

迁移是幂等、就地、无网络的；迁移后旧明文即从该键中消失（覆写而非追加）。
若浏览器存储不可写，迁移降级为「本次会话仍可用内存值」，下一次成功写入时自愈。

## 7. 范围外

- 不切默认：`OA_SECRET_SOURCE` 仍默认 `env`（14C3 现状不变）；本切片不动 resolver。
- 不改 UI 结构/交互、不接 Pyodide、不碰 MCP 鉴权门（1528 另案）。
- 不改 `taskStore`（任务内容）与 `cron/schedules`（计划内容）的既有持久化。
- 不做服务端密钥保管、跨设备同步、口令重置。

## 8. 验收断言（回归即回归）

1. `tests/oa_vault_write_contract.test.ts`：写后 localStorage 无 W1/W2 明文、载荷无
   秘密字段；同会话可读回、新会话读不到；迁移+擦除幂等；改名/删除同步清 sink。
2. `tests/oa_vault_write_scan.mjs`：以真实编译产物驱动两个写点后全键扫描，
   期望 `W1/W2 plaintext localStorage keys: []`。
3. `npm run typecheck:app` 干净；`tests/run_oa_wave3_full_suite.sh`、MCP UI 套件全绿。
