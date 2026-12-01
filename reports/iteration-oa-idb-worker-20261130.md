# OA-CS04 补缺：Worker 侧 IndexedDB 适配器 + 真浏览器 put/get/evict/quota 证据

**分支** `oa-idb-worker-20261130`，从 `main @ 1d81a8ccfb24025b77bf0f036c3ef3672b1b038c` 切出；只 `--depth 1` 定点取 `oa-browser-evidence-20261130 @ cac3ed8575eafa002b7f121e5e25ade38828af5d` 的脚本与 `browser-evidence.json`，**未 merge 整分支**。未合 main、未部署、未 force-push、零新增 npm 依赖。

## 1. 现状审计（先于实现，三项结论）

1. **接口**：`main` 没有单一 `StorageAdapter`；异步侧 `TaskPersistence`（`src/agent/taskStore.ts`）/ `CronPersistence`（`src/cron/schedules.ts`）是 `load(): Promise<T>` + `save(): Promise<void>` 且带 `kind`/`durable`，CS-04 原文指向的 `SnapshotStorage`（1282 夹具，未合并分支）却是同步 `getItem(): string|null` / `setItem(): void`，配额与驱逐没有任何现有适配器负责，localStorage shim 反而静默降级到内存。
2. **Worker 的 `indexedDB`**：规范上 DedicatedWorker 有 `indexedDB`、无 `localStorage`；本轮真浏览器实测 Worker 内 `typeof indexedDB === "object"`、`typeof localStorage === "undefined"`、`navigator.storage.estimate` 为函数（IDB-09），Node/构建环境无该全局故工厂必须可注入。
3. **`localStorage` 挡路**：`main` 的直接调用均被 `typeof localStorage === "undefined"` 保护（`serverConfig.ts:73`、`settings.ts:58`、`taskStore.ts:185`、`schedules.ts:510`），Worker 里走 no-op/内存降级不会崩但也不持久化；CS-04 的 `defaultSnapshotStorage()` 无 localStorage 时直接抛错，必须注入存储。

结论取舍：CS-04 原同步接口与 IDB 的异步事务**不兼容**，同步门面会因无法等待 quota 结果而违反 fail-closed，故不改该接口、不硬塞；`main` 既有 async 存储契约与新 KV 后端兼容，因此只**新增**独立模块，不接进任何现有实现。差异表、最小改法与风险见 `reports/oa-idb-worker-design-20261130.md`，且驱逐策略在写代码前已冻结。

## 2. 实现说明

- 新文件 `src/execution/idb-adapter.ts`：无 import、模块顶层不碰 DOM；`createIdbAdapter({factory, storage, now, maxEntries, maxBytes, ...})` 返回 `open/put/get/delete/list/clear/estimate/lastEviction/close`，全 async，`kind="indexeddb"`、`durable=true`。
- 工厂与 `StorageManager` 可注入（`null` 表示禁用全局查找），因此同一份代码在页面、Worker、Node fake 下运行；覆盖写保留单条记录，`get` 缺失返回 `null`，`list` 按 `updatedAt` 升序。
- 错误语义：`IdbAdapterError.code ∈ {IDB_UNAVAILABLE, IDB_OPEN_FAILED, IDB_QUOTA_EXCEEDED, IDB_WRITE_FAILED, IDB_READ_FAILED, IDB_EVICTION_FAILED}`，原始异常保留在 `detail`；open 失败/quota 拒绝/事务失败一律抛出，**没有内存假成功、没有静默丢数据**。
- 驱逐（设计文档先行）：write-time LRU（最久未写入先删，同时间戳按 key 字典序），双阈值默认 256 条 / 4 MiB，来源为本 lane 常量且调用方可覆盖；`estimate().quota` 只记录不驱动驱逐；写入完成后检查并在独立事务中删除，`lastEviction()` 给出 before/after/removed 供证据核对。
- 容量探测：`estimate()` 返回 `{available, usage?, quota?, source:"navigator.storage.estimate"}`；`navigator.storage.estimate` 缺失或抛错时返回 `available:false, error`，不产生未捕获异常。
- 未触碰 `public/**`、`src/ui/**`、`src/app/**`、bundle、`package.json`、secret-vault / host-bridge / ACP / subagent，也未改 1282 的原始证据文件（只读取引用）。

## 3. Node 侧测试

命令：`bash tests/run_oa_idb_worker.sh`（`tsc` 发 ESM 到 `/tmp/oa-idb-worker-build`，`node:test` 运行；无 fake-indexeddb 等新依赖，用接口注入的结构化 fake）。

```
1..10
# tests 10
# suites 0
# pass 10
# fail 0
# cancelled 0
# skipped 0
# todo 0
```

覆盖：open+put+get、覆盖写、list+delete、clear、按条数驱逐、按字节驱逐、quota 拒绝抛 `IDB_QUOTA_EXCEEDED` 且旧值不变、open 失败抛 `IDB_OPEN_FAILED`（读也失败）、容量探测三种降级、无 `indexedDB` 抛 `IDB_UNAVAILABLE`。`npm run typecheck:app` 通过（exit 0）。

## 4. 真浏览器证据

复用 1282 同一脚本模式：`tests/oa_idb_evidence_20261130.mjs` 从源码 `ts.transpileModule` 类型剥离 → Node 内置 HTTP 服务（随机端口，COOP=same-origin / COEP=require-corp / no-store）→ Playwright（复用 npx 缓存 1.65.1，无新增依赖）→ 真 Chromium 页面 + `type:"module"` DedicatedWorker；机器可读输出 `reports/oa-idb-evidence/idb-evidence.json`（顶层 `browser` / `chromium_version` / `user_agent` / `results` / `cases`）。

原文输出：

```
[pass] IDB-01 page: real Chromium IDB put/get/overwrite/list/delete/clear
[pass] IDB-02 page: navigator.storage.estimate numbers + graceful degradation
[pass] IDB-03 page: LRU eviction under entry threshold (count before/after)
[pass] IDB-04 page: quota fault on real IDB write throws typed error, no fake success
[pass] IDB-05 worker: real Chromium DedicatedWorker IDB put/get/overwrite/list/delete/clear
[pass] IDB-06 worker: navigator.storage.estimate numbers + graceful degradation
[pass] IDB-07 worker: LRU eviction under entry threshold (count before/after)
[pass] IDB-08 worker: quota fault on real IDB write throws typed error, no fake success
[pass] IDB-09 worker scope facts: indexedDB available, localStorage absent
# cases 9
# pass 9
# fail 0
OA-IDB-BROWSER-DONE
SCRIPT_EXIT=0
```

关键数值：`browser = "available"`，Chromium `159.0.8154.6`，UA `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.8154.6 Safari/537.36`，headless。`results` 四项 put/get/evict/quota 的 page 与 worker **全部 true**。页面 `estimate()` quota = **10,737,491,968 bytes**（≈10 GiB）、usage = 73,728 bytes；Worker quota = **10,737,713,152 bytes**、usage = 294,912 bytes；注入 `storage:null` 两侧均 `available:false` 且无异常。驱逐 `maxEntries=2`：第 4 次 put 前 3 条 → 删除最旧的 `mid` → 后 2 条，剩 `["new1","new2"]`（页面与 Worker 一致）。quota：在真实 IDB 写事务上注入 `DOMException(QuotaExceededError)` → `IdbAdapterError.code=IDB_QUOTA_EXCEEDED`，旧值 `{"version":1}` 未变、新键 `null`、总条目 1，两侧一致（故障注入而非磁盘打满，见 §6）。

## 5. 未做

- 未把适配器接入未合并的 `SnapshotStorage`（同步接口需改 async + 迁移 UI 调用点，属跨 lane）；本轮交付可复用后端与证据，不硬造同步门面。
- 未做真实磁盘写满的 quota 压测（浏览器侧用真实 IDB 事务 + 注入 `QuotaExceededError`，Node 侧用 fake 覆盖错误语义）。
- 1282 原脚本与 `browser-evidence.json` 按任务只取脚本 + JSON 作溯源参考，未取其 fixtures，故未重跑原脚本；新脚本复用同一模式独立取证，不覆盖 1282 的证据文件。
- 未改 UI / bundle / `package.json`，未跑 UI 合并（beautify/cleanup 冲突仍 hold），未部署、未合 main。

## 6. 风险

- CS-04 原始同步接口仍未打通 Worker 持久化；若要求快照真正落 IDB，需按设计文档 §4 做 async 迁移。
- `estimate().quota` 是 origin 级瞬时估计，跨机器/磁盘不可比；本轮阈值刻意不取该值。
- 浏览器 quota 断言使用注入故障：验证的是适配器错误映射与 fail-closed，不等于真实磁盘耗尽行为。
- 页面与 Worker 各自随机 DB 名、独立条目；多 tab 同时写同一 key 的跨上下文互斥不在本适配器职责内。

## 7. 复跑

`cd <worktree> && bash tests/run_oa_idb_worker.sh && node tests/oa_idb_evidence_20261130.mjs`（浏览器需 `npx playwright install chromium`，本环境已就绪且无需 `install-deps`）。每次运行覆盖 `reports/oa-idb-evidence/idb-evidence.json`，随机端口会变化。因 §5 的同步接口接入未做，末行 marker 取 PARTIAL。

OA-CS04-IDB-WORKER-PARTIAL
