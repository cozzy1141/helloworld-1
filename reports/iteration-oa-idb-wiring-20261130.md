# OA-CS04 接线迭代报告：异步 IndexedDB → SnapshotStorage（2026-11-30）

**分支** `oa-idb-wiring-20261130`，从 `main @ 1d81a8ccfb24025b77bf0f036c3ef3672b1b038c` 切出（用独立 worktree，未动其它 lane 的工作树）。开始时实测 `git ls-remote --heads origin`：`main=1d81a8cc…`、`oa-idb-worker-20261130=b1b4cacb…`、远端无本分支。未合 main、未部署、未 force-push、零新增 npm 依赖，未碰 `src/ui/**` / `public/**` / `package.json` / bundle。

## 1. 设计先行与调用点审计

先定点读取 1305 的设计稿 `reports/oa-idb-worker-design-20261130.md` @ `b1b4cacb`，并在写实现代码**之前**落盘 `reports/oa-idb-wiring-plan-20261130.md`（单独首个 commit `8b59a1f`）。结论：

- 原同步 `SnapshotStorage`（`getItem(): string|null` / `setItem(): void`）不能硬塞内存缓存 + 异步 flush：`setItem` 返回时无法等待 quota/事务结果，会违反 fail-closed；不提供同步门面。
- 采用设计稿 §4 的第二种写法：快照函数在新增的显式异步函数里直接接受 async `get/put`；同步函数与接口保持原样。
- `main` 本身没有 `SnapshotStorage` 源文件（在未合并的 1282 分支），按前几个 slice 的既有做法**按字节 pin**，只新增兄弟模块，不改 pin 文件。

### 改动的调用点（全部显式异步）

1. `takeCapabilitySnapshot()`（pinned 纯函数）→ `await saveSnapshotAsync(snapshot, storage)`：严格校验后写入 async 存储。
2. `await loadSnapshotAsync(storage)`：缺记录 `null`；JSON/schema/解密/读取失败一律抛错，不像同步版那样吞成 `null`。
3. `createIdbSnapshotStorage()`：1305 `createIdbAdapter` 的 `get/put` 接到 async `getItem/setItem/removeItem`，`IdbAdapterError` 原样上抛。
4. `createVaultSnapshotStorage()`（可选加密层）：pinned vault 架在同一 async 存储上；locked / 缺 key / AAD-GCM 失败 / 配额拒绝均抛错，底层 `IDB_QUOTA_EXCEEDED` 原样透传（不包成“成功”或空值）。
5. 页面/Worker 证据调用点全部 `await` 上述异步函数；页面与 DedicatedWorker 都注入 `indexedDB` 工厂，无 `localStorage` 依赖。

### 保持同步、字节不变的调用点

`SnapshotStorage` 接口、`defaultSnapshotStorage()`、`saveSnapshot()`、`loadSnapshot()`（含同步读取坏数据返回 `null` 的遗留语义）保持原样；`settings.ts` / `taskStore.ts` / `schedules.ts` 的 localStorage 守卫不动；vault 的 KDF/AES-GCM 参数不动。

## 2. 落地文件与 pin 溯源

| 文件 | 来源 / 状态 |
| --- | --- |
| `src/execution/idb-adapter.ts` | 原样 pin 自 `b1b4cacb`，sha256 `155f8c131e06311e3fbf7733ce03c735e9f51183946161ca471e423586cf4239` |
| `src/execution/capability-snapshot.ts` | 原样 pin 自 `f06f9ce00063c1055f6795eb47b2573a063392d5`（定点 `--depth 1` fetch），sha256 `ae00b7be338217dc0795e40949c1cb2df9bc6892efb11e9ee6c37817c98a912f` |
| `src/execution/secret-vault.ts` | 原样 pin 自 `327256821fb087c61e2751c3c15292e0da88ecba`，sha256 `b2b9ed3d605950138f63806a1d3a9aca99e5f19c92ff8e08aa2d4c9be2412202`；生产 KDF 仍为 PBKDF2-HMAC-SHA256 / 310000 次 / SHA-256 salt 混合 / AES-GCM-256 / 16B salt / 12B IV / 严格 AAD |
| `src/execution/snapshot-storage-async.ts` | 新增：异步接口 + IDB 适配器 + vault 包装器 + `saveSnapshotAsync/loadSnapshotAsync` |
| `tests/oa_idb_wiring.test.ts` / `tests/run_oa_idb_wiring.sh` | 新增：12 个 Node 用例；结构化 fake IDB，无新依赖 |
| `tests/oa_idb_evidence_wiring_20261130.mjs` / `reports/oa-idb-evidence/idb-wiring-evidence.json` | 新增：真 Chromium 页面 + Worker 证据 |
| `reports/oa-idb-wiring-plan-20261130.md` | 新增：实现前调用点审计 / 改法 / 保持同步清单 |

修复 pin 文件的 sha256 与远端源逐字节一致（命令 `git show <sha>:<path> | sha256sum`），14C 第二切片 vault 模块零改动。浏览器证据里注入 `iterations: 2000` 只用于缩短回测时间，**生产默认值未改**。

## 3. fail-closed 语义

| 情况 | 结果 |
| --- | --- |
| 未解锁 / `lock()` 后再读写 | `SnapshotStorageError("SNAPSHOT_LOCKED")`，不触碰存储 |
| 索引存在但逻辑 key 不存在 | `SNAPSHOT_KEY_MISSING`，不回退到别的快照 |
| 错误口令 / 篡改密文 / AAD/版本/epoch 错误 | `SNAPSHOT_DECRYPT_FAILED`，错误消息只含代码，无明文 |
| vault 索引缺失或损坏 | `SNAPSHOT_INDEX_INVALID`，不重建为空索引 |
| IDB 配额拒绝 | 原 `IdbAdapterError("IDB_QUOTA_EXCEEDED")` 透传（从 vault 的 `STORAGE_FAILURE.cause` 解包），旧快照不变、无内存假成功 |
| IDB 不可用 / open 失败 / 读事务失败 | 原 `IdbAdapterError` 上抛，不返回空快照 |
| 写入前快照 schema 非法、读回 JSON/schema 非法 | `SNAPSHOT_INVALID_DATA`，不写盘、不降级空值 |

`createIdbSnapshotStorage.getItem()` 的 `null` 仅表示“记录不存在”；任何事务/解密失败都不是 `null`。错误信息只含错误码与固定短语；证据 JSON 只记录码、计数、时间戳与布尔值，不写明文快照或口令。

## 4. Node 验证

`bash tests/run_oa_idb_wiring.sh`（`tsc` 发 ESM 到 `/tmp/oa-idb-wiring-build`，`node:test` 运行）：

```
1..12
# tests 12
# suites 0
# pass 12
# fail 0
# cancelled 0
# skipped 0
# todo 0
```

覆盖：异步 save/load 往返与覆盖写；缺记录 `null`；按条数 LRU 驱逐；quota 拒绝保留旧快照且抛 `IDB_QUOTA_EXCEEDED`（含日志无明文断言）；锁定拒绝（零写入）；缺 key 拒绝；错口令解密失败；篡改密文解密失败；非法快照/坏 JSON fail-closed；同步路径回归（`saveSnapshot/loadSnapshot` 原行为，坏数据仍返回 `null`，无 localStorage 仍抛错）；IDB 不可用/打开失败；IDB 记录中无明文。`npm run typecheck:app` exit 0。

## 5. 真 Chromium 证据

复用 1305 脚本模式（`ts.transpileModule` 类型剥离 → Node HTTP 服务，COOP=same-origin / COEP=require-corp / no-store → Playwright 页面 + `type:"module"` DedicatedWorker），每次在浏览器内真实 IDB 与 WebCrypto 完成异步快照读写。`node tests/oa_idb_evidence_wiring_20261130.mjs` 原文输出：

```
[pass] WIR-01 page: async saveSnapshot/loadSnapshot through real IDB
[pass] WIR-02 page: vault-encrypted snapshot in IDB, no plaintext at rest
[pass] WIR-03 page: locked/missing-key/decrypt failures throw, never empty
[pass] WIR-04 page: LRU eviction through the async snapshot storage
[pass] WIR-05 page: quota fault on real IDB rejects, old snapshot intact
[pass] WIR-06 worker: async saveSnapshot/loadSnapshot through real IDB
[pass] WIR-07 worker: vault-encrypted snapshot in IDB, no plaintext at rest
[pass] WIR-08 worker: locked/missing-key/decrypt failures throw, never empty
[pass] WIR-09 worker: LRU eviction through the async snapshot storage
[pass] WIR-10 worker: quota fault on real IDB rejects, old snapshot intact
# cases 10
# pass 10
# fail 0
OA-CS04-IDB-WIRING-BROWSER-DONE
SCRIPT_EXIT=0
```

证据文件 `reports/oa-idb-evidence/idb-wiring-evidence.json`：`browser = "available"`、`chromium_version = "159.0.8154.6"`（实测）、UA = `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.8154.6 Safari/537.36`、headless。`results.put/get/evict/quota/fail_closed` 的 page 与 worker **全部 true**。页面与 Worker 的加密快照均读回 `capturedAt=3`，IDB 各 2 条记录（信封 + 索引）不含明文标记；`maxEntries=2` 时驱逐前 3 条、删除最旧 `mid`、剩 `["new1","new2"]`；quota 故障注入在真实 IDB 写事务上抛 `DOMException(QuotaExceededError)` → `IDB_QUOTA_EXCEEDED`，旧快照 `capturedAt=6` 未变、记录数 2。锁定/缺 key/错口令分别为 `SNAPSHOT_LOCKED` / `SNAPSHOT_KEY_MISSING` / `SNAPSHOT_DECRYPT_FAILED`。

## 6. 未做与风险

- 未把异步函数接到 UI 调用点（UI lane hold，且 14C 快照模块尚未合入 main）；本分支只提供可复用的显式异步路径与 Worker/页面调用样例。同步调用方原样保留，不存在悄悄迁移。
- quota 用注入 `QuotaExceededError` 验证错误映射，不是真实磁盘打满；`navigator.storage.estimate()` 仍只作记录，不驱动驱逐。
- 加密层复用 in-memory passphrase；口令生命周期/解锁 UX 属产品决策，本轮无 UI 改动。
- 多 tab 同时写同一 key 的跨上下文互斥不在本适配器职责内（沿用 1305 设计 §5 的风险说明）。

## 7. 复跑

```
cd <worktree>
bash tests/run_oa_idb_wiring.sh
npm run typecheck:app
node tests/oa_idb_evidence_wiring_20261130.mjs
```

浏览器脚本每次覆盖本报告引用的证据 JSON；随机端口会变化。

OA-CS04-IDB-WIRING-DONE
