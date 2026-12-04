# Admin 租约池区 —— 实现报告（feat/admin-leased-pools-20261204）

状态：完成。完成标记：ADMIN-POOLS-DONE（见文末）。

分支只推，未合 main，未部署；启用门未改动。密钥/token 明文未进入代码、报告、提交信息。

## 目标与范围

admin UI 新增「租约池」区，覆盖 kaggle / modelscope / survival 三池：只读快照卡片 +
停租约 / 接班 / 哨兵开关控制 + 账号导入（探针先行）。全部新 API 走既有会话鉴权
（未登录 401、POST 必带 CSRF 头）并写审计日志。

## 新增模块与 API 清单

`harness/admin_pools.py`（stdlib-only，路径全部可注入）：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/pools/kaggle` | Kaggle 池快照（卡片/账号/预算/哨兵/生存日志） |
| GET | `/api/pools/modelscope` | ModelScope 池快照 |
| GET | `/api/pools/survival` | 生存池快照（走内存 LeaseManager + 生存日志尾部） |
| POST | `/api/pools/{provider}/{lease_id}/stop` | 停租约（survival 走 LeaseManager.stop） |
| POST | `/api/pools/{provider}/{lease_id}/takeover` | 接班：标 draining 让位（survival 走 mark_draining） |
| POST | `/api/pools/{provider}/{lease_id}/sentinel` | 哨兵开关 `{"enabled": bool}`，标记文件 + 池记录双写 |
| POST | `/api/accounts/import` | 单条 `account` 或批量 `accounts`，探针先行，凭据只落 0600 文件，响应永不回显 token |

审计事件：`pool_stop` / `pool_takeover` / `pool_sentinel` / `account_import`（只记数量与 slug）。

## UI 结构（admin_ui.html「租约池」页签）

- 移动优先卡片网格（`auto-fill minmax(300px,1fr)`），三列池各自成卡。
- 卡片字段：人话状态 pill（在线/排队/让位/丢失…）、排队时长、预算条（used/limit，
  ≥70% 琥珀、≥90% 红）、哨兵徽标、REGISTER 三件套（推送距今/截止倒计时/超时上限）、
  探活失败与最近错误。
- 控制按钮（接班 / 哨兵开关 / 停租约）全部 `confirm()` 二次确认后才提交。
- 生存池卡片下附生存日志小表（最近 12 条 JSONL 非敏感字段）。
- 导入表单：provider 选择 + 单条（slug/username 或 site/token）+ 批量（每行一个 JSON），
  提交后展示逐条结果（只含 slug/token_file，无凭据）。
- 轮询：`refresh()` 每 3s 在 pools 页签时自动 `refreshPools()`。

## 标记文件双格式兼容结论

- 读取兼容两种格式：旧 `{"lease_id": "..."}` 与 SNT-3 `{"leases": {id: {...}}}` 字典
  （`normalize_marker`，语义与 feat/snt3-sentinel-slots-20261204 的 sentinel.py 一致）；
  published 列表形态的 `leases` 也能解析。
- 写回统一用 `leases` 字典格式（原子写），旧 `lease_id` 字段不再保留；
  哨兵开关 = 字典内增删该租约条目。round-trip 单测覆盖：旧格式可读 → 开哨兵写字典 →
  关哨兵摘除 → 快照不再标哨兵。

## 控制器/服务改动清单

- `harness/admin_app.py`：`import admin_pools`；App 新增 `pools_paths` / `pool_probe` 可注入参数；
  新增 `pool_snapshot/pool_stop/pool_takeover/pool_sentinel/pool_import` 方法；ROUTES 49→56（7 条新路由，全部 needs_auth=True）；
  路由层对 import 的 provider 做前置 400 校验。
- `harness/admin_pools.py`：全模块为本分支新增（路径/标记双格式/池读取/卡片聚合/控制操作/导入）。
- `harness/admin_ui.html`：新增 nav 按钮、`tab-pools` 区、卡片 CSS、渲染与导入 JS。
- `tests/test_admin_app.py`：路由表白名单同步（49→56、新增正则示例）。
