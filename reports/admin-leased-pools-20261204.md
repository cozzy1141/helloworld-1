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
