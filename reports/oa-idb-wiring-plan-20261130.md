# OA-CS04 接线前的调用点审计与改法（2026-11-30，先于代码）

基线（先 `git ls-remote` 实测，不假定头）：
- `refs/heads/main` = `1d81a8ccfb24025b77bf0f036c3ef3672b1b038c`
- `refs/heads/oa-idb-worker-20261130` = `b1b4cacbf6506a8f8f77272cc74457fd59ccdba6`
- `refs/heads/oa-idb-wiring-20261130` 远端不存在（本轮新建）

定点只读输入（不做分支合并）：`src/execution/idb-adapter.ts` @ `b1b4cacb`、`reports/oa-idb-worker-design-20261130.md` @ `b1b4cacb`、`src/execution/capability-snapshot.ts` @ `f06f9ce00063c1055f6795eb47b2573a063392d5`（仅 `--depth 1` 取分支）、`src/execution/secret-vault.ts` @ `327256821fb087c61e2751c3c15292e0da88ecba`。全部按字节原样 pin，不做加密参数/接口修改。

## 设计稿结论与可行校验

1305 设计稿 §2/§4 的契约差异成立：原 `SnapshotStorage` 是同步 `getItem(): string|null` / `setItem(): void`，`defaultSnapshotStorage()` 无 `localStorage` 时直接抛错；IDB 后端全 async，quota 结果必须 await。用内存缓存 + 异步 flush 造同步门面会在 `setItem` 返回时还不知道配额/事务结果，违反 fail-closed，因此本轮**不提供同步门面**；采用设计稿 §4 的第二种写法：快照函数直接接受 async `get/put`，另开显式异步函数，原同步函数与接口保持字节不变。

设计稿在真实调用点可落地，无阻塞：main 上并不存在 `SnapshotStorage` 源文件（它在未合并的 1282 分支）；因此本轮按前几 slice 的既有做法把该文件**原样 pin 到本分支**，只新增兄弟模块，不编辑它。Worker 侧没有 `localStorage`，注入 `createIdbAdapter({ factory: indexedDB })` 即可；页面侧同样可注入。

## 需要改的调用点（全部为新增的显式异步路径）

1. `takeCapabilitySnapshot()`（pinned，纯函数，不改）产出的 `CapabilitySnapshot` → 新增 `saveSnapshotAsync(snapshot, storage)`：`isCapabilitySnapshot()` 严格校验后 `await storage.setItem(SNAPSHOT_STORAGE_KEY, JSON.stringify(snapshot))`，不返回假成功。
2. 新增 `loadSnapshotAsync(storage)`：`await storage.getItem(SNAPSHOT_STORAGE_KEY)`；缺记录返回 `null`，JSON/校验/解密/读取失败一律抛 `SnapshotStorageError`，绝不像同步版那样把坏数据吞成 `null`。
3. 新增 `createIdbSnapshotStorage(options)`：把 1305 的 `createIdbAdapter` 的 `get/put` 接到 async `getItem/setItem`；`null` 仍是“键不存在”，`IdbAdapterError` 原样上抛（尤其 `IDB_QUOTA_EXCEEDED`）。这是页面与 Worker 的真实存储路径。
4. 新增 `createVaultSnapshotStorage(options)`（可选加密层）：把 pinned `secret-vault.ts` 的 `createVault` 架在同一 async 存储之上；`lock()` / 未解锁 → 抛错，缺 key → 抛错，AAD/GCM/信封错误 → 抛错，底层 quota 错误透传；只写 AES-GCM 信封，不写明文，日志只含错误码。KDF/AES-GCM 参数与 vault 文件保持 pin 值（仅 Node 回测注入低迭代数，生产默认不变）。
5. 新增页面/Worker 证据调用点：在真 Chromium 中通过 `await saveSnapshotAsync/loadSnapshotAsync` 走 put/get；evict 由低阈值 IDB 适配器触发；quota 用 1305 同款 `DOMException("QuotaExceededError")` 故障注入。

## 保持同步、原样不动的调用点

- `src/execution/capability-snapshot.ts` 中 `SnapshotStorage`、`defaultSnapshotStorage()`、`saveSnapshot()`、`loadSnapshot()` 的签名与行为（包括同步读取坏数据返回 `null` 的既有语义）保持字节不变；现有同步调用方不需要也不允许静默迁移。
- `src/execution/secret-vault.ts` @ `3272568` 字节不变；不改 KDF/AES-GCM/迭代数/AAD/信封。
- `src/execution/idb-adapter.ts` @ `b1b4cacb` 字节不变；驱逐策略（写后 LRU、256 条/4 MiB、estimate 仅记录）不重新设计。
- 不碰 `src/ui/**`、`public/**`、`package.json`（本轮连 test 脚本也不追加，复用 `tests/run_*.sh`）、bundle、host-bridge、ACP、subagent。零新增 npm 依赖。

## 验证门槛

- Node ≥6 例：IDB 异步正常读快照、覆盖写、evict、quota 拒绝且旧快照不变、锁定拒绝、缺 key/解密失败拒绝、同步路径回归。
- `npm run typecheck:app` exit 0。
- 真 Chromium 证据 JSON：page 与 Worker 的 `results.put/get/evict/quota` 全 true，`browser` 写实测版本；故障注入不写明文。
