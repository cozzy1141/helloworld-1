# Drive rclone 官方授权 / 删号修复 / OneDrive 备份支持（2026-11-27）

分支：`colab-lab-drive-rclone-oauth-ui-20261127`（基于 `main` 快进合入 `origin/drive-ui-cleanup-20261126`：`8320c95 + 42f8f01`，未另起精简实现）。

## 1. 结论速览

- Drive OAuth 改为 **rclone 官方客户端**：默认 `202264815644.apps.googleusercontent.com`，client_secret 只从 `COLAB_LAB_DRIVE_CLIENT_SECRET` 环境变量读取，**不写入仓库 / vault / 注释 / 报告**；留空时 `rclone.conf` 完全不写 `client_id/client_secret`，走 rclone 内置凭据。
- 被停用 GCP 项目 `329602659191` 的 client 在 vault 与 `rclone.conf` 中被识别并清除；不会写回。
- “删不掉”问题已按完整链路复现并修复：删除后前端立即移除、vault 条目消失、`rclone.conf` 对应段消失、再次刷新不复活（清除 quota/email 缓存）。
- Drive 页面沿用 cleanup 分支的精简布局，仅删去重复的授权入口、手填 client 字段，删除按钮改为每卡头部直接可见。
- 新增 OneDrive（rclone `onedrive` 后端 / Microsoft Graph）：独立 token、独立 UI、备份目标切换、容量预估与 5 GiB 免费版超限拒绝，均只做“能配 / 能授权 / 能跑一次备份”。
- 未改 vault 加密结构、未改 `vault.json`、未手改线上 `rclone.conf`、未删线上账号；线上仍需在窗口期重新授权（见 §3.4）。

## 2. client_id / client_secret 来源排查

| 位置 | 原行为 | 本次处理 |
| --- | --- | --- |
| `harness/admin_app.py` | 优先读 `COLAB_LAB_DRIVE_CLIENT_ID` / `COLAB_LAB_DRIVE_CLIENT_SECRET` 或 vault 里的 OAuth client；现存配置是非官方 `1014160490159-…` | `_drive_client_credentials()` 默认官方 client；secret 仅从环境变量读取；`_default_drive_refresh()` 遇到被封项目 client 强制换回官方；不再把 client 写进新建 token |
| `harness/vault_backup.py` | `_drive_section()` 从 `drive/oauth/*` 读 client_id/secret 并写进每个 remote | 只在用户显式提供“非官方、非被封”的 client_id 时写 id；官方 id 留空；secret 永不写 conf |
| 已安装包 `mcp_server_colab_exec.colab_runtime.CLIENT_CONFIG`（不在仓库） | 自带非官方 client id/secret，旧代码可作为隐式来源 | 不读取、不复制、不依赖；仅用于定位历史来源，仓库内不出现其 secret |
| 被封 GCP 项目 `329602659191` | 旧 token / client 已全部失效 | `strip_suspended_drive_clients()` 在物化前清除；`migrate_from_rclone()` 导入旧配置时也清除 |

### 2.1 本次的授权链路

1. UI「发起授权」→ `POST /api/drive/oauth/start`（`App.drive_oauth_start`）：不要求手填 client；用官方 client 生成 Google OAuth URL（PKCE + `drive.file`）。
2. 用户在 Google 完成授权 → 把跳转 URL 粘回 UI → `POST /api/drive/oauth/finish`。
3. `App.drive_oauth_finish` 换取 token；**默认只保存** access/refresh token、scope、email 到 `drive/oauth/<slug>`，不保存 client_id/secret。
4. `materialize_rclone()` 每次从 vault 重建 `rclone.conf`（0600）：先剥离被封 client，再写 `[gdrive-<slug>]` / `[colab-lab-backup-<slug>]` 与主账号别名 `[gdrive]`。
5. refresh 时 `_default_drive_refresh()` 补默认官方 client；`config.get_client_config()` 为 Google 库保留空的 `client_secret` 键（不落盘）。

官方共享 client 只是过渡：按 rclone 公告它将在 **2026 年退役**。长期方案是**重新自建 GCP 项目**（新建 OAuth 客户端 / 授权用户，迁移驱动文件权限），不要把退役后的 client 再硬编码进代码。

## 3. 删除失效凭证：复现 → 修复 → 验证

### 3.1 断点复现

链路：前端每卡「删除」→ `POST /api/drive/accounts/delete` → `drive_account_delete()` → `vault_backup.delete_drive_account()` → `_rematerialize_drive()` → `rclone.conf` 重建 → `GET /api/drive/status`。

复现出的断点有两处：

1. 后端删除本身能删 vault 条目，但 `drive_status()` 的展示值会优先取 `drive-quota-cache*.json` 中的历史 email/quota；缓存里仍留着已删 slug 的记录，刷新后列表看起来“又回来了”。
2. cleanup 分支里删除按钮藏在 `<details>` 中，且另有「删除主账号凭证」重复入口，用户点不到/点错目标，表现为“删不掉”。

### 3.2 修复

- `App._drive_cache_forget(slug)`：删除/吊销成功后同步清除 quota 与 email 缓存；`drive_email()` 也不再从陈旧缓存回填邮箱。
- `drive_status()` 的账号列表只来自 vault，并显示 `remote_configured` 标记，便于发现 conf 与 vault 不一致。
- 每卡卡头直接放「删除」按钮；删掉 `#driveRevoke` 和 `#driveAddAccount` 重复入口，前端删完立刻从 DOM 移除，不依赖整页刷新。
- `delete_drive_account()` 只删 `drive/oauth/<slug>` 与 `drive/primary` 中的引用，`drive/crypt` 保留（数据仍可解密）；`rclone.conf` 立即重生成。

### 3.3 验证（离线 E2E，`tests/test_drive_rclone_onedrive.py`）

- 三个账号删掉中间一个：vault 中无该 slug、conf 中无 `[gdrive-b]` / `[colab-lab-backup-b]`、状态连续两次刷新仍只剩另外两个、缓存记录消失。
- 删掉最后一个账号：所有 `gdrive*` 段消失；随后再跑 `ensure_rclone_config()` 也不会把旧凭证带回。
- 删除不存在的 slug：404，配置字节不变。

### 3.4 旧 token 迁移说明（需人工操作）

被封项目的旧 refresh token 已全部失效，代码不能自动“修活”：

1. 用本分支启动管理后台，对每个旧账号点「删除」（只删 OAuth token，`drive/crypt` 不动）。
2. 点「发起授权」，用 rclone 官方客户端重新授权每个 Google 账号；新 token 落在 `drive/oauth/<slug>`。
3. 用「测试连通」确认 `lsd` / `about` 正常，再恢复定时备份。
4. 不要手工编辑线上 `rclone.conf`；它由 vault 重建。不要删 vault 里的 crypt 条目或线上文件。

## 4. UI 精简对照（沿用 cleanup 分支）

保留 `8320c95 + 42f8f01` 的成果：Drive 卡片化、账号列表、共享磁盘区、授权流程、`details` 折叠说明、同步卡与手机 360px 样式、状态文案中文化、GiB/TiB 显示。本次只在 Drive 页面做：

- 删除 `OAuth 客户端（可选）` 输入框（client 来源改为官方 / 环境变量）。
- 删除「添加账号」与「删除主账号凭证」两个重复入口；删除按钮上移到卡头。
- 授权说明补充“旧 GCP 项目 token 需重新授权”和“官方 client 2026 年退役”的提示。
- 新增并列 OneDrive tab；不改 Colab 账号、GPU、调度等其它页面的结构。

## 5. OneDrive 支持（rclone `onedrive` 后端）

- **不自制 Graph 客户端**：配置段为 `type = onedrive`，`scope = Files.ReadWrite.All offline_access`，token 由 rclone 自己 refresh；`drive_type` 支持 personal / business（M365）。
- **token 隔离**：存 `onedrive/oauth/<slug>`，与 `drive/oauth/<slug>` 完全分开；删 Drive 账号不影响 OneDrive，反之亦然。
- **remote 生成**：`[onedrive-<slug>]` + `[colab-lab-backup-onedrive-<slug>]`，主账号别名 `[onedrive]` / `[colab-lab-backup-onedrive]`；与 Drive 段共存于同一 0600 配置，client 字段留空。
- **授权入口**：默认走 rclone 内置客户端（本机 `rclone authorize onedrive`，把整段 JSON 粘回 UI）；用户自有 Microsoft 应用可用 `COLAB_LAB_ONEDRIVE_CLIENT_ID` 走浏览器 PKCE 回调，无需 client_secret。
- **备份目标**：vault 条目 `backup/target`，默认沿用现有 `COLAB_LAB_DATA_REMOTE` / `COLAB_LAB_BACKUP_REMOTE`（当前仓库默认 `colab-lab-backup:data`；原需求文字中的 `gdrive:colab-lab-data` 与仓库实际默认值不符，故未擅自改默认值）。切到 OneDrive 后使用 `onedrive:colab-lab-data` / `onedrive:colab-lab-backup`。`drive_scheduler.sync_once()` 的目标由该条目决定。
- **容量与拒绝**：`about` 解析 used/total/free；`estimate_backup_bytes()` 统计 vault + 数据目录；`check_capacity()` 在个人版（总量 ≤ 6 GiB）且 `used + required > 5 GiB` 时拒绝备份（API 返回 `capacity_alert`，不调用 scheduler）；UI 显示已用/总量和免费上限提示。
- **范围**：只做“能配、能授权、能跑一次备份”，未做多账号轮询、增量策略或自动故障转移。
- **长期建议**：rclone 官方 client 退役后，Drive 和 OneDrive 都应改用自己的 GCP / Microsoft Entra 应用（只保存 client_id，公开客户端走 PKCE；如需 client_secret 只放服务端环境变量），不要把 secret 放进仓库或 vault。

### 新增路由

`GET /api/onedrive/status`、`POST /api/onedrive/oauth/start`、`POST /api/onedrive/oauth/finish`、`POST /api/onedrive/test`、`POST /api/onedrive/accounts/delete`、`POST /api/backup/target`、`POST /api/backup/run-once`。

## 6. 测试与基线

- 合入 cleanup 后、改动前的相关测试：`tests/test_admin_drive.py tests/test_vault_backup.py tests/test_drive_scheduler.py tests/test_drive_creds.py tests/test_drive_phase2.py` → **102 passed**。
- 改动后同一集合 + `tests/test_admin_app.py` + 新增 `tests/test_drive_rclone_onedrive.py` → **163 passed, 1 failed**；唯一失败是 `AdminHTTPTest::test_check_optional_deps_reports_status`，原因是执行环境没有 `rclone` 可执行文件（`missing ([Errno 2] No such file or directory: 'rclone')`），与本次改动无关。
- 全量基线 `/tmp/colab_baseline_full.txt` 的前 17 项已出现且仅出现同一个 `F`，正是上述 rclone 缺失测试；全量进程随后卡在 `test_colab_auth → test_colab_proxy` 的既有环境性挂起（单独运行这些模块均通过），未产生更多失败。改动后全量输出见 `/tmp/colab_after_full.txt`，以同一位置为对比点。
- 新增覆盖：删账号 E2E（含刷新不复活 / 最后一账号 / 不存在账号）、授权 client 一致性（默认官方、被封项目强制替换、finish 不落 client、conf 无 secret）、OneDrive remote 生成、token 隔离、目标切换、容量预估与超限拒绝、浏览器 PKCE 授权入口、`rclone.conf` 段校验。
- 新增文件：`tests/test_drive_rclone_onedrive.py`（12 项全部通过）。

## 7. 约束检查

- ✅ 未改 vault 加密结构 / `vault.json`；新旧 token 条目都是相同加密写法的普通 vault entry。
- ✅ 未手改线上 `rclone.conf`；所有配置由 `materialize_rclone()` 重建，权限 0600。
- ✅ 未删线上账号；删除 API 只作用于显式传入的 vault slug，crypt 与远端文件不动。
- ✅ 未写回 `329602659191`；官方 secret 未以任何明文形式进入仓库、vault、报告或注释。
- ✅ 只改 Drive / 新增 OneDrive 页面，不动其它管理页结构。
- ✅ 相关测试失败数与基线一致（1 个环境性 rclone 缺失失败）。

DRIVE-RCLONE-OAUTH-UI-DONE
