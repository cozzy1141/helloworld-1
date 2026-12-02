# OA-S3-VAULT-PANEL · S3-B 只读面实施报告

分支 `oa-s3-vault-panel-20261202` · 基底 main `77a019e`（开工 ls-remote 实测，无漂移）· 分支-only，未推 main

## 0. 开工自证与执行环境

| 项 | 值 |
|---|---|
| 开工 UTC | 2026-12-02T07:30:11Z |
| 基线 main（ls-remote 实测） | `77a019ecc82952086cedd5945cd8b319c0f3f9ff` |
| 开工自证提交 | `9be4dc1`（先 push 后开工） |
| 独占克隆 | `/work/one-agent/lane-s3-panel-20261202T0729Z`（原租约）；续跑于 `/work/one-agent/lane-s3-panel-20261202T0729Z-cont`（旧租约传输中断后从远端分支续，未重做已完成工作） |
| 后端 | Colab 租约（remote，容器 host `a4acd1769806`，`/content` 存在）；会话迁移后 `PI_PROVIDER=gptload`、`PI_MODEL=deepseek-flash`（任务书名义 pi-remote + hy4-flash-free；实际取值如实登记，未落 local） |
| 截断/GC | 所有命令输出 `head -c` 截断；`git config gc.auto 0` |

## 1. 文件面避让（开工先查，事实台账）

- A4 刀 `oa-a4-writefail-visible-20261202 @ 7589d10` 改动面实测：仅 `reports/oa-a4-writefail-visible-20261202.md`（20 行，纯报告，尚无代码面）。本刀 0 触碰。
- 14C2 刀 `oa-14c2-vault-ui-20261202 @ 37dd775` 改动面实测：`reports/oa-14c2-vault-ui-20261202.md`、`src/app/wave3-app.tsx`(+4)、`src/execution/vault-session.ts`、`src/ui/VaultUnlockPanel.tsx`、`tests/vault_unlock_ui.test.tsx`。
  - 本刀 **未改** `vault-session.ts` / `VaultUnlockPanel.tsx` / `tests/vault_unlock_ui.test.tsx`；只读引用其导出 `ENVELOPE_VERSION` / `KDF_ID` / `HASH_ID`（`src/execution/secret-vault.ts`，非 14C2 新增文件，属既有模块常量，用途=信封口径展示，不改语义）。
  - `wave3-app.tsx` 为 14C2 与本刀共同落点，但锚点不同：14C2 插 import（BudgetGate 后）+ `wb-sidebar-bottom`；本刀插 import（SessionTree 后）+ 面板 section（MCP 工具 与 终端 之间）。二者无同行冲突。
- 本刀改动面（全部为新增/插入）：`src/ui/SnapshotStoragePanel.tsx`（新建）、`tests/oa_s3_vault_panel.test.tsx`（新建）、`src/app/wave3-app.tsx`（+6 行纯插入）、本报告。
- 禁区核对：`main.tsx` / `worker/**` / `snapshot-storage-async.ts` / vault 写路径 / 写失败处理文件 —— 0 改动（`git diff main --name-only` 核验为空）。

## 2. 数据面（只读消费，0 语义改动）

- 消费方式：`createIdbSnapshotStorage`（页面侧 IDB KV 适配器）+ `loadSnapshotAsync` + `AsyncSnapshotStorage` 类型，全部来自 `src/execution/snapshot-storage-async.ts` 既有导出。
- **新增导出 0**：`snapshot-storage-async.ts` 一行未改，签名/语义/同步门面 `capability-snapshot.ts` 均未动（274 行 / 10 导出保持不变）。
- 写路径 0：面板不调用 `setItem` / `removeItem`，不创建快照；用例断言 `writes` 计数不增（读操作前后 `kv.writes` 相等，含列表态 `writes === 0` 断言）。
- 锁定优先于读取：vault 适配器未解锁时，模型直接返回 locked 且 **不发起任何 getItem**（用计数 fake 断言 `kv.reads === 0`），密文信封在解锁前不被触碰。
- 后端默认：`OA_SECRET_SOURCE=env` 不变，面板不读写凭据；浏览器默认只 `new` 一个只读 IDB 适配器（不 open、不写入），无 IndexedDB 的环境显式落 `unavailable`，不伪造空态。

## 3. 实施内容（S3-B 最小案）

新建 `src/ui/SnapshotStoragePanel.tsx`（509 行）：

1. **快照列表**：`id`（逻辑存储键 `oa.capability-snapshot.14c.v1`）/ 采集时间（ISO）/ 大小（明文 JSON UTF-8 字节 + 人类可读）/ 状态（可用·降级·不支持计数聚合）。当前存储面为单逻辑键，列表如实最多 1 行，不虚构多条。
2. **单条元数据详情**：id、采集时间（ISO + ms）、大小（并注明信封落盘略大）、状态聚合、`schemaVersion`、`hostContractVersion`、`hostVersion`（缺失显式「未知（未上报）」）、能力条目数。**只显元数据，不显载荷**：不 dump capability 条目内容、不 dump 原始 JSON。
3. **存储后端与加密状态明示**：
   - `indexeddb` → 「IndexedDB KV（页面 / Worker）」+「未加密：快照 JSON 明文写入 KV（无信封）」
   - `vault+async` → 「vault + async 适配器（加密信封）」+「AES-GCM 信封：仅密文信封落盘，明文只存在于内存」+ 信封版本 `oa-secret-vault/1`、KDF `PBKDF2-HMAC-SHA256 / SHA-256`
   - 自定义适配器（无 `kind` 声明）→「未声明：自定义适配器不报告加密状态（不作未加密假设）」，锁状态亦标「未声明」——不把未知当明文。
   - 密钥行只写策略：「密钥来源 OA_SECRET_SOURCE=env（默认，本面板不改变）；密钥明文不读入面板、不渲染、不落 localStorage」；密钥/口令/密文字节一律不进 DOM。
4. **状态面全显式**：`loading` / `unavailable` / `locked` / `empty` / `error` / `ready` 六相，各自 `data-testid="snapshot-panel-<phase>"` 与一句明确文案。
   - 空态：`尚未保存过快照：键 oa.capability-snapshot.14c.v1 无记录。`
   - 错误态：保留 `SnapshotStorageError.code`（或适配器 code / Error.name），渲染错误码元素 + 脱敏后消息（`scrubPersistedText` + 200 字符截断），并明说「面板不回退为空态，错误保持可见」。
   - 锁定态：`vault 未解锁：不读取密文信封。解锁入口由 vault 解锁 UI 提供，本面板不自建解锁流程。`（与 14C2 解锁 UI 口径一致，不自建解锁）。适配器抛 `SNAPSHOT_LOCKED` 亦映射回 locked 相，不当作普通错误。
5. **挂载（纯插入，行号登记）**：`src/app/wave3-app.tsx`
   - L59 import `SnapshotVaultPanel`（锚点：`SessionTree` import 之后）
   - L1226–L1229 面板 section：`data-testid="snapshot-vault-section"`、`aria-label="快照与存储"`，位于「MCP 工具」与「终端」两个 `wb-panel-section` 之间（1929 口径的 1226/1227 位置按 main 77a019e 重新定位后的等效落点）
   - 合计 +6 行，无删除、无改写既有行（`git diff main --numstat`：`6 0`）。
6. **UI 口径**：按真实功能排版（后端/加密/锁/密钥策略 → 状态 → 列表 → 元数据详情 → 「重新读取」按钮），无装饰性填充文案；窄屏安全：列表外层 `overflow-x:auto` + `<table table-layout:fixed>`、全字段 `word-break`，窄屏不溢出（用例直接断言这两个样式存在）。
