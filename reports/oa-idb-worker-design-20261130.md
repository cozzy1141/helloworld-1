# OA-CS04 Worker 侧 IndexedDB 适配器 · 设计先行（2026-11-30）

本文件在写 `src/execution/idb-adapter.ts` **之前**完成。基线 `main @ 1d81a8ccfb24025b77bf0f036c3ef3672b1b038c`；不碰 UI / `public/**` / `package.json` / secret-vault / host-bridge / ACP / subagent。

## 1. 现状审计（三项）

1. **接口契约**：main 无单一 `StorageAdapter`。异步侧 `TaskPersistence`（`src/agent/taskStore.ts`）与 `CronPersistence`（`src/cron/schedules.ts`）均为 `load(): Promise<…>` / `save(): Promise<void>`，带 `kind` / `durable` 诊断字段；`VfsBackend`/`OpfsOps` 也全 async。同步侧 `McpStorageLike`、`SettingsStorage` 为 `getItem(): string|null` / `setItem(): void`。CS-04 原文指向的 `SnapshotStorage`（1282 pinned 分支 `f06f9ce`，**不在 main**）也是同步 `getItem/setItem`，`defaultSnapshotStorage()` 在无 `localStorage` 时直接抛错；配额/驱逐没有任何适配器负责，localStorage shim 反而静默降级到内存（`durable=false`）。
2. **Worker 的 `indexedDB`**：规范上 DedicatedWorkerGlobalScope 暴露 `indexedDB`（无 `localStorage`）；Node/构建环境没有该全局，因此工厂必须可注入、模块顶层不得访问 DOM。真浏览器 Worker 实测见 `reports/oa-idb-evidence/idb-evidence.json`。
3. **`localStorage` 挡路**：main 的直接调用都在 `typeof localStorage === "undefined"` 保护内（`serverConfig.ts`、`settings.ts`、`taskStore.ts`、`schedules.ts`），走 no-op / 内存降级；Worker 不会因此崩溃，但这些路径不会持久化。CS-04 的 `defaultSnapshotStorage()` 则是硬失败，Worker 必须显式注入存储。

## 2. 接口差异表

| 维度 | `SnapshotStorage`（CS-04 原接口） | main 异步存储契约 | 本轮新增 IDB KV 适配器 |
|---|---|---|---|
| 方法 | `getItem(key): string|null`，`setItem(key, v): void` | `load(): Promise<T>`，`save(T): Promise<void>` | `open/put/get/delete/list/clear`，全 `Promise` |
| 同步性 | 同步，无法等待 IDB 事务 | async | async（与 main 异步侧一致） |
| 缺记录 | `null` | `load` 空文档 | `get → null` |
| 错误语义 | 原样抛出存储异常 | VFS 抛错；localStorage shim 吞掉并降级 | 明确错误类型 `IdbAdapterError`（`code`），quota/open 失败必抛 |
| 配额/驱逐 | 无 | 无（逻辑事件上限不算配额） | 文档化 LRU + 双阈值，主动驱逐；quota 拒绝 fail-closed |
| Worker 可用 | 否（依赖 `localStorage`） | 取决于注入后端 | 是（`indexedDB` 工厂注入，Worker 内可跑） |

**结论**：原 `SnapshotStorage` 与 Worker/IDB **不兼容**，不能用 preload+内存缓存硬凑同步门面——`setItem` 无法同步等待 quota 结果，会违反 fail-closed。因此不改该接口、不改现有实现（它在未合并分支，也非本 lane 可改）。本轮只在 main 上**新增**与既有 async 契约同风格、互不影响的独立 KV 适配器；把它接进 CS-04 快照模块属于后续跨 lane 的最小改动（§4）。

## 3. 驱逐策略（实现前冻结）

- **策略**：write-time LRU（按记录 `updatedAt` 升序，即最久未**写入**的先删；同时间戳按 key 字典序，保证确定性）。读操作不刷新时间戳，避免读放大写。
- **阈值来源**：适配器自带默认常量 `maxEntries = 256`、`maxBytes = 4 MiB`（本 lane 选定，非浏览器配额），调用方可通过选项注入覆盖；`navigator.storage.estimate().quota` 是 origin 级数值，**只探测记录、不作为驱逐阈值**，避免把别的库占用算进本库。
- **触发点**：`put` 事务 `complete` 之后检查条目数与总字节数（UTF-8 序列化后的 value + key），超阈值则在独立 readwrite 事务里按 LRU 删除直到回到阈值内；删除事务失败同样抛错，不吞。`delete`/`clear` 不触发驱逐。
- **quota 拒绝**：IDB 写事务因 `QuotaExceededError` 失败时抛 `IdbAdapterError(code="IDB_QUOTA_EXCEEDED")`，不重试、不回退内存、不删用户数据；已有记录保持事务前状态。打开/升级失败抛 `code="IDB_OPEN_FAILED"`；无 `indexedDB` 抛 `code="IDB_UNAVAILABLE"`。
- **容量探测**：`estimate()` 调用 `navigator.storage.estimate()`；不可用/抛错时返回 `{available:false, error}`，永不抛未捕获异常。

## 4. 最小改法（后续 lane，本轮不做）

若将来把 CS-04 快照切到 IDB：把 `SnapshotStorage` 改成 `getItem(key): Promise<string|null>` / `setItem(key, value): Promise<void>`（或让快照函数直接接受本适配器的 async `get/put`），`saveSnapshot/loadSnapshot` 改 async 并在所有调用点 `await`；Worker 侧注入 `createIdbAdapter({ factory: indexedDB })` 后 `await adapter.put(SNAPSHOT_STORAGE_KEY, JSON.stringify(snapshot))`。**不**提供同步门面（内存缓存 + 异步 flush），因为 `setItem` 无法同步等待 quota 结果。收益是 quota 错误可 awaited；成本是所有 UI 调用点迁移，故不在本 lane 触碰。

## 5. 风险

- 未合并的 CS-04 快照模块仍用同步接口，Worker 持久化尚未真正打通（本轮只交付可复用后端 + 证据）。
- `estimate().quota` 是 origin 级估计，数值受浏览器/磁盘影响，不可跨机器比较。
- 注入的 fake IDB（Node）与浏览器内注入的 quota 故障只验证适配器错误路径，不等价于真实磁盘打满；真实 `estimate()` 数值与真实 IDB 事务在浏览器侧独立取证。
- 写后驱逐与并发 `put` 交错时，逐个事务串行化由调用方/IDB 事务保证；本适配器不对跨调用做全局互斥，需避免多个 tab 同时写同一 key。
