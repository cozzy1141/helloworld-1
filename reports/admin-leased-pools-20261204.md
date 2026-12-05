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

## 测试对账

定向单测 `tests/test_admin_leased_pools.py`（9 例，全部通过，本环境实跑）：

- 未鉴权：7 条新路由全部 401 `unauthenticated`（无会话 + 无 CSRF）。
- fixture 解析：kaggle 快照卡片字段（人话状态/排队 12s/预算 3/10/REGISTER 5400s/旧标记哨兵识别）；
  modelscope 与 survival 快照。
- 标记 round-trip：旧 `lease_id` → 开哨兵写 `leases` 字典 → 关哨兵摘除 → 快照复核。
- 控制操作：接班 draining、停租约 stopped、未知租约 404、审计事件落盘；survival 走 StubLeaseManager。
- 导入：非法 provider 400、缺参 400；探针失败 422 且不落盘；成功落 0600 token 文件、
  账号配置与响应均不含 token 明文、审计 `account_import`；批量混合结果 + 校验失败不探针。

双侧全量对账（同环境、同命令 `pytest tests/ -q`，本回合实跑）：

| 侧 | 结果 | 失败集 |
| --- | --- | --- |
| 分支 feat/admin-leased-pools-20261204 | 66 failed / 1142 passed | 见下 |
| main fb149d8（基线） | 66 failed / 1133 passed | 基线既有失败（含 test_run_remote 缺模块等环境项） |

失败集对称差 = 0（comm -3 为空）；分支比 main 多出的 9 个 passed 即本分支新增定向单测。

## 部署后 agent-browser 复验清单

1. 登录后 nav 出现「租约池」，点击进入三池卡片正常渲染（移动视口 390px 单列）。
2. 卡片上人话状态/预算条/REGISTER 三件套与 `GET /api/pools/*` 返回一致。
3. 哨兵徽标与标记文件（`leases` 字典）一致；开/关哨兵后卡片徽标即时变化。
4. 停租约/接班按钮弹二次确认，确认后状态变化且审计日志出现对应事件。
5. 导入单条 + 批量：探针失败的条目显示失败原因、不落盘；成功条目只显示 token_file 路径，
   页面源码与网络响应均搜不到 token 明文；磁盘 token 文件权限 0600。
6. 未登录访问任一新 API 返回 401；POST 缺 CSRF 头返回 403。

ADMIN-POOLS-DONE
