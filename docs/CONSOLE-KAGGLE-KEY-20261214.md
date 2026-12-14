# 控制台租约页：Kaggle 分区 + Kaggle key 添加（20261214）

分支 `fix/console-kaggle-leases-key-20261214`，基线 beta（259b511）。
只改控制台读展示与凭据写入，不改调度/租约生命周期，不部署。

## 1. 租约显示：当前在场首屏，历史折叠

现状：`kaggle-lease-state.json` 里积了 143 条历史（lost 87 / stopped 51），
`/api/pools/kaggle` 原样把所有卡都下发，顶部是 12-04 的 lost，当前 5 台 active
被埋掉。

改法（后端分区，前端只渲染）：

- `harness/admin_pools.py::lease_sections(cards, now)` 是**唯一**的
  “当前/历史”过滤 + 排序 + 计数实现：
  - `active/warm/starting/queued/draining/stopping` → `current`；
  - `lost/stopped/failed/expired/closed/deleted` → `history`；
  - 未知/空状态用 `expires_at`/`remaining_s` 兜底（未过期算在场）。
  - 排序：current 按状态优先级（active 最前）→ 剩余时间倒序 → 启动时间倒序；
    history 按 `updated` 倒序（最近的在前）。
- 快照与聚合都带三个字段：`current_leases`、`history_leases`、`lease_counts`
  （`{current, history, active, by_status}`）。`leases` 保留原顺序，兼容旧调用方。
- 卡片新增 `slot/submitted/pushed_at/updated/failure_reason`；
  页面显示槽位、提交/启动/到期、排队时长与失败原因。
- 租约记录与卡片另含激活/回收时间：`activated_at`、`reclaimed_at`、
  `reclaim_reason`、`alive_s`（由 `build_card` 换算，缺失字段保持 0/null，
  旧记录不伪造）；控制台租约表显示激活时间、存活时长与回收时间/原因。
- UI：`renderPools` 只用 `current_leases` 铺首屏，`history_leases` 放进
  `<details>` 折叠，历史卡不渲染 stop/takeover/sentinel（终态操作会 404）。

### 与在飞 lane `fix/console-lease-list-current-first-20261214` 的集成

两个 lane 同页面，但**过滤/排序/计数只有这一份实现**：

- 该 lane 要改口径（例如“在场”定义、排序键、计数措辞），改
  `admin_pools.lease_sections()` 与其 `counts` 即可，不要在前端或路由里再写过滤。
- 前端消费点只有 `admin_ui.html::renderPools` 的 `colHtml`：
  `p.current_leases / p.history_leases / p.lease_counts`。
  若该 lane 也改这段，冲突解以“字段协议不变、只动渲染”为准。
- 基线上该 lane 尚未推提交（`git ls-remote` 无此分支），所以这里没有依赖它。

## 2. Kaggle key 添加

### 存储（复用现有结构，不另造平行存储）

- 账号元数据：`harness/kaggle-accounts.json`（`accounts[]`，含 slug/username/
  `token_file`/enabled/限额）。**key 值从不写进这个文件**。
- 凭据值：沿用现有 `token_file` 路径（默认 `~/.config/kaggle/token-<slug>`，
  测试/部署可用 `PoolPaths.token_dir` 覆盖），由
  `admin_pools.write_token_file()` 写入：父目录 `0700`、文件 `0600`、`fsync`。
- 消费方不变：`kaggle_lease.load_kaggle_credentials()` 支持裸 key / `user:key` /
  `kaggle.json` 三种格式；这里写裸 key，username 留在账号配置里。

### 输入

`POST /api/pools/<provider>/accounts`（provider 当前只接受 `kaggle`）：

- `{"username": "...", "key": "...", "slug": "可选"}`；
- 或 `{"kaggle_json": {...} | "<json 文本>"}`（上传文件由前端读成文本发来，
  服务端解析 username/key；`kaggle.json` 上限 8 KiB）。
- slug 缺省由 username 派生（小写、非 `[a-z0-9_-]` 折叠为 `-`）。

### 校验选型：失败不落盘（fail closed）

先跑探针 `https://www.kaggle.com/api/v1/kernels/list`（Basic username:key）：

- 通过 → 才写 0600 token 文件 + upsert 账号行；
- 失败（凭据假/网络不可达）→ **不写 token 文件、不写账号行**，返回
  `422 {ok:false, error_code:"probe_failed", detail:<异常类名>}`。

理由：池会拿落盘凭据直接拉起 kernel，留下 invalid 行会让调度器持续用坏凭据
失败；管理员重试成本低于坏行长期污染。响应/审计只有 `ok/slug/username/detail`，
从不含 key；探针异常只回异常类名（与既有 `default_probe` 口径一致）。

### 其他操作

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/pools/<provider>/accounts` | 列表：slug / username / enabled / credential_ok / status_text；不含 key |
| POST | `/api/pools/<provider>/accounts` | 添加（先校验，失败不落盘） |
| POST | `/api/pools/<provider>/accounts/<slug>/toggle` | 启用/禁用（`{"enabled": bool}`），不动凭据文件 |
| POST | `/api/pools/<provider>/accounts/<slug>/test` | 用已落盘凭据再校验，只回 ok/detail |
| DELETE | `/api/pools/<provider>/accounts/<slug>` | 删账号行 + 白名单目录内的凭据文件（符号链接/目录/目录外路径不动） |

`/api/pools` 新增 `account_providers`（当前为 `["kaggle"]`），UI 用它填平台下拉，
`admin_ui.html` 里不写死 provider 字面量（沿用 `test_plug_admin_ui` 的 grep 门禁）。

### 安全边界

- 凭据不回显：接口响应、账号列表、审计、日志、页面 DOM 都没有 key；
  前端 key 输入在成功/失败/异常三条路径都会清空。
- 凭据不下发 lane、不写 git：本 lane 只改配置/0600 文件；`kaggle-accounts.json`
  仍只含路径。
- 测试全部用假探针与 mock key，不碰真实凭据与网络。
