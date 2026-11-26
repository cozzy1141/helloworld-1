# Drive Tab 精简 + 「未记录邮箱」修复 + 首屏提速（2026-11-26）

分支：`drive-ui-cleanup-20261126`（基于 `c20cc11`，未合并 main、未部署、未 push）
改动文件：

- `harness/admin_app.py`（后端：状态缓存化、邮箱补全、OAuth finish 邮箱解析）
- `harness/admin_ui.html`（Drive tab 结构 + 样式）
- `tests/test_admin_drive.py`（测试）
- 本报告

未改动：`vault_backup.py`、`drive_scheduler.py`（同步语义保持不变）、其它 tab、`.commandcode/`。

## 1. UI 精简（只动 Drive tab）

删除 / 默认隐藏：

- 手填邮箱输入框 `#driveAccount`：邮箱一律由 Google userinfo 自动解析，UI 不再允许用户填写。
- 单独「打开授权页」按钮 `#driveOpenAuth` 与手填账号入口；「添加账号」现在直接复用卡头的「发起授权」。
- 首屏的四段说明文字、维护卡片：折叠进 `<details class="advanced">`（高级 / 维护、OAuth 客户端（可选）、说明、同步明细 / 说明）。
- client_id / client_secret 输入框保留在「OAuth 客户端（可选）」折叠区，仅在没有可复用 client 时才需要。
- crypt 轮换、删除主账号凭证从主视图移到「高级 / 维护」折叠区；单账号的测试 / 设为主账号 / 删除在每张卡的「详情」里。

保留：

- 账号卡片（邮箱、配额、token 状态、主账号标记）、添加账号入口、粘贴跳转 URL 框（仅授权流程中出现）。
- 同步卡首屏只有「上次同步摘要 + 立即同步」；同步明细表、dry-run、说明折叠。
- 全 tab 仍然只有一个「发起授权」按钮。

配额只显示一个数字：

- 根因：旧 `fmtBytes` 最高只到 MiB，15 GiB 被显示成 150.9 MiB 之类，和卡片数字量纲不一致。已补 GiB/TiB/PiB。
- 卡片默认只显示「已用 X」一个数（总量/剩余/更新时间放在 `title` 与「详情」里）；同步卡配额行与卡片同源（默认账号缓存），不再和 `sync.quota` 混用。

防双击：

- 「完成」点击后立即 `disabled = true` + 文案「处理中…」，用 `driveFinishing` 守卫；失败在 `finally` 恢复。与「立即同步」原有模式一致。「发起授权」也同样加了「打开中…」态。

## 2.「未记录邮箱」修复

### 2.1 新授权（finish 路径）

`drive_oauth_finish` 在 `fetch_token` 成功后**总是**调 Google userinfo 解析真实邮箱，然后：

1. 邮箱命中已有账号 → 原位覆盖该 slug（不新增重复账号）；
2. 否则用邮箱 local 部分派生 slug；
3. userinfo 失败/为空 → 用 slug 兜底（没有历史账号时沿用 `cozzy1147`），**绝不写空 account**。

写入 `drive/oauth/<slug>` 的 payload 与 meta 都是同一个非空 `account`，`/api/drive/status` 可直接读到。

### 2.2 已有记录（如现网 `cozzy1147` 缺邮箱）

选择「懒补全」而不是一次性脚本/新端点：`/api/drive/status` 发现某账号 `has_oauth` 但缺邮箱时，用已存凭证（必要时先用 refresh_token 换新 access_token 并回写）调 userinfo，拿到合法邮箱后写回 payload + meta。

这样做的理由：

- 用户无需做任何操作，也不需要重新授权；
- 不引入常驻服务或新接口，逻辑只在「记录真的缺邮箱」时触发；
- 每个账号按 6 小时节流（缓存里的 `email_checked_at`），补全成功后本地已有邮箱，后续加载不再联网；
- 失败静默跳过，不影响 status 返回，也不会破坏同步链路；
- 遗留单账号 `drive/oauth` 仍先迁移成 `drive/oauth/<slug>`（原有 `migrate_drive_oauth`，读兼容不变）。

**现网 cozzy1147 记录需要用户手动操作吗？不需要。** 部署后第一次打开 Drive tab（或任意触发 `/api/drive/status`）就会自动补全；若那一刻网络/凭证失败，6 小时后下次加载重试。若 refresh_token 已失效，则补全不会成功——这种情况需要重新授权一次（此时 2.1 的新路径保证写入真实邮箱）。

### 2.3 UI 兜底

记录确实没有邮箱时，卡片标题显示 slug（如 `cozzy1147`），不再出现「（未记录邮箱）」。

### 2.4 端到端实测（真实 HTTP，不只是注入 mock）

为确认「refresh → userinfo → 写回 vault」整条链路真的通，`App` 新增两个可覆盖的端点参数
（默认仍是 Google 官方 URL，生产行为不变）：

- `drive_userinfo_url`（默认 `https://www.googleapis.com/oauth2/v2/userinfo`）；
- `drive_token_url`（默认 `https://oauth2.googleapis.com/token`）。

新增 `AdminDriveWireTest`：起一个本地 `ThreadingHTTPServer` 冒充 Google（只替换端点），
其余全部走真实代码路径——真实 `urllib` 发请求、真实表单编码、真实 JSON 解析、真实 vault 加解密写盘。

1. **未过期 token**：种子账号缺邮箱 → `drive_status()` 后 vault payload + meta 都写入
   `wire@gmail.com`，本地服务确实收到 `Authorization: Bearer tok-old` 的 GET，且没有换票请求。
2. **过期 token**：种子账号 expiry 为 2000 年 → 先 POST `/token`（表单含
   `grant_type=refresh_token`、`refresh_token=ref-<slug>`、`client_id`），拿到新 token 后
   GET `/userinfo` 带 `Bearer tok-wire`，vault 里 access_token/expiry 已更新、邮箱已写入、
   status 的 `token_expired=false`。
3. **userinfo 返回 401**：不写任何邮箱、不抛异常，status 仍返回，卡片层用 slug 兜底。

结论：这条补全路径在本机经过真实 HTTP 往返验证可通过。唯一无法在此环境验证的是
Google 官方端点的网络可达性与 cozzy1147 的 refresh_token 是否仍有效（本执行机无外网），
这两点需要在真实面板上观察第一次加载后的 `email_checked_at` 与账号卡标题。

## 3. 首屏提速

根因（上轮实测）：旧 `drive_status` 每次同步跑 4+ 个 rclone 子进程（每账号 `lsd` + `about`，加 `vault_backup.status` 的 `lsjson --stat`，加快照 `lsf`），过期 token 还会在每个子进程里重新换票。真实面板：单账号约 4.49s / 4 次调用，双账号约 6.04s / 6 次调用。

现在的策略：

- `/api/drive/status` **只读本地 vault + 磁盘缓存，不再调用 rclone**。账号、主账号、token 过期与否全部来自本地字段；vault 备份 in-sync 用本地文件 sha 对照备份 state（也不再跑 `lsjson`）。
- 配额与快照数走缓存：点「测试」（卡片上的或高级区的）实时跑 `lsd` + `about` 并按 slug 写入缓存；主账号测试成功时顺带刷新一次快照数。缓存同时写内存和 `state_dir/drive_quota_cache.json`（0600，原子写），重启后首屏仍秒回。
- 缓存 TTL 600s：超过后 status 把 `quota_stale` 标 true 并在 UI 里提示「已过期 / 待刷新」，不会在加载时偷偷探测。
- 同步链路的 `drive_scheduler` 语义未改。

实测（本机，注入 FakeRclone 计数；真实子进程成本即被移除的那部分）：

| 场景 | 旧 | 新 |
| --- | --- | --- |
| status（双账号，首次） | 6.04s / 6 次 rclone | 2.06 ms / 0 次 |
| status（命中缓存） | — | 1.93 ms / 0 次 |
| 「测试」主账号 | 约 1.6s | 10.3 ms + 3 次 rclone（lsd/about/快照 lsf；真实网络另计） |

（本执行环境无外网、无 rclone 二进制，旧时间为上轮在真实面板测得的数字；新时间不含任何子进程，符合「首屏不跑 rclone」的目标。）

## 4. 手机紧凑布局（360px）

- `@media (max-width: 480px)`：卡片头强制单行（`flex-wrap: nowrap`），邮箱 `ellipsis` 截断，只留「邮箱 / 主账号 / token / 已用」；其余信息在「详情」展开。
- 卡片内边距 14/16px → 8/10px，列表间距、表格、输入框、提示文字同步收紧；卡头三个按钮平分一行。
- 说明类文字全部默认折叠，首屏只露必填与状态。

验证方式与限制：本执行环境没有 headless 浏览器（无 playwright/chromium/jsdom），**无法做像素级截图验证**。已用静态结构测试覆盖：480px 媒体查询存在、单行 `nowrap`、`ellipsis`、卡片 padding、细节默认 `hidden`、折叠区数量、DOM id 唯一；并用 `node --check` 校验内联 JS 语法。人工验证建议：Chrome DevTools 响应式模式选 360×740，确认单张卡高度 < 屏幕 1/4、无横向滚动、点「详情」可展开测试/设主账号/删除。

## 5. 测试

`tests/test_admin_drive.py` 新增/更新：

- OAuth finish：userinfo 解析出真实邮箱写入 payload+meta；userinfo 失败时 slug 兜底且 account 非空；同邮箱重复授权原位覆盖不新增。
- 已有记录补全：缺邮箱账号 status 自动补全并回写；遗留 `drive/oauth`（无邮箱）迁移后同样补全；过期 token 先 refresh 再 userinfo（注入 refresh，不联网）。
- 端到端真实 HTTP（`AdminDriveWireTest`，本地 stub 替代 Google）：未过期 token 直接 userinfo；过期 token 先真发 `/token` 表单换票再 userinfo；userinfo 401 时不写空邮箱、用 slug 兜底。见 2.4。
- 提速：status 返回本地状态且注入 runner 计数为 0；「测试」只刷新指定账号缓存、主账号配额与快照；缓存写盘后 status 秒回；备份 in-sync 纯本地判定。
- UI 结构：删除元素不存在、必需元素齐全、折叠区、手机样式、GiB 单位、id 唯一。

结果：`tests/test_admin_drive.py` 32/32 通过；`ruff`、`black` 通过。

全量套件：本机单进程跑 `python -m unittest discover -s tests` 会卡在联网测试上（下文说明），
因此按模块逐个跑完 36 个模块（`python -m unittest discover -s tests -p 'test_<module>.py'`，
每模块 120s 超时）。与本改动无关、且已在未修改的 `c20cc11`（临时 worktree）上复现的环境问题：

| 模块 | 现象 | 原因 | 在 c20cc11 复现 |
| --- | --- | --- | --- |
| `test_admin_app` | 1 失败：`test_check_optional_deps_reports_status` | 本机没装 rclone 二进制 | 是 |
| `test_config` | 1 失败：`test_defaults_with_clean_env` | 本环境 config 目录指向 `/tmp`，非 `Path.home()` | 是 |
| `test_env_report` | 2 失败 | 本机 Python 3.13（断言 3.11）、`/content` 存在 | 是 |
| `test_run_remote` | 5 错误 | 已装 `mcp` 2.x，`mcp.server.fastmcp` 已改名 | 是 |
| `test_colab_proxy` | 120s 超时（卡在真实网络连接） | 本执行机无外网 | 是（60s 即超时） |

`test_executor_lease` 在并行跑多进程时出现过一次 tearDown `Directory not empty` 清理竞态，
单独重跑（本分支与 c20cc11）均 68/68 通过。除此之外所有模块全绿。

## 6. 面板验证步骤

1. 打开管理页 → Drive 标签：首屏应立即出现（无 3–5s 卡顿），每张卡一行：邮箱 + 主账号 + token 状态 + 已用。
2. 点卡片「测试」：配额在数秒内出现并写入缓存；刷新页面后配额直接显示（`quota_stale=false`）。
3. 缺邮箱的历史账号：刷新一次后应显示真实邮箱（否则显示 slug，不会出现「（未记录邮箱）」）。
4. 点「发起授权」→ 完成授权 → 粘贴 URL → 点「完成」：按钮变「处理中…」且不可重复点击；成功后卡片显示从 Google 解析出的邮箱。
5. 手机（360px）：卡片单行、可展开详情、无横向滚动。

本次改动不含任何凭证、token 或密钥。


## 复核补记（控制面，2026-11-26 23:48 CST）

分支拉回控制面后复跑 `tests/test_admin_drive.py`：30/32，
`test_status_with_oauth_reports_local_state_without_rclone` 与
`test_status_without_oauth` 失败，断言首屏 quota 为 None，但返回了
13:46 全量同步落盘的 quota（used 150.9 MiB）。根因不是产品逻辑：
`drive_status` 会用上次同步落盘的 quota 给顶层配额兜底（本地读盘，
不跑 rclone，符合要求 3），而测试只隔离了 quota 缓存路径，没隔离
`drive_sync_state_path`，于是读到了控制面真实的
`drive-sync.json`。Colab 沙箱里没有这个文件，所以当时 32/32。
修复：两处 `aa.App(...)` 构造都补上隔离的 `drive_sync_state_path`
（临时目录内），与已隔离的 `_app_with_data` 一致。补完后控制面复跑
32/32。

DRIVE-UI-CLEANUP-DONE
