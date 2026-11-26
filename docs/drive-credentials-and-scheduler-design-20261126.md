# Drive 凭证统一 + 管理页面 + 调度层设计

日期：2026-11-26。背景：Drive Phase 0 已通（vault 备份跑通，账号 cozzy1147，crypt 远端 colab-lab-backup）。本设计把三件事落成一体：凭证合进一个文件、管理页面、调度层。

## 1. 现状

| 凭证 | 位置 | 格式/保护 |
|---|---|---|
| Drive OAuth（client_id/secret/token） | `~/.config/rclone/rclone.conf` `[gdrive]` | 明文 + 0600，scope drive.file |
| Drive crypt 密码 | `~/.config/colab-lab/crypt-password.txt`、`crypt-password2.txt` | 明文 + 0600 |
| Colab 凭证 | `~/.config/colab-lab/vault.json` + `master.key` | AES-256-GCM，条目名 `域/用途`，10 条 |

vault 现有条目（只列名，不含值）：`admin/password`、`admin/secret`、`admin/web-password`、`bridge/acp-remote`、`cloudflare/api-token`、`colab/account/cozzy1141`、`colab/account/cozzy1147`、`colab/account/cozzy1149`、`colab/account/primary`、`colab/oauth`。

管理页面：`harness/admin_app.py`（BaseHTTPRequestHandler 单文件）+ `harness/admin_ui.html`（单页，tabs：账号/调度/任务/日志/设置）。账号 tab 已有 Colab OAuth 添加流程（发起授权 → 粘贴回跳 URL → 完成），路由形如 `_route_oauth_start` / `_route_oauth_finish` / `_route_account_test` / `_route_account_delete`。

调度：`harness/scheduler.py` 是 Colab 租约调度（Account / eligibility / rank / backoff），不管 Drive。Drive 目前只有 vault 备份 cron（每 30 分钟）+ 手动；设计文档 `~/workspace/colab-drive-storage-design-20261126.md` §5 的 T1–T5 未落成组件。

## 2. 统一凭证文件：一个文件，分割开来

**唯一事实来源是 vault.json。** Drive 与 Colab 都放进 vault，用条目前缀分割，`drive/` 与 `colab/` 就是分界线。rclone.conf 降级为“生成物”，不再手写。

新增 Drive 条目：

- `drive/oauth`：Drive OAuth client + token。字段：`client_id`、`client_secret`、`access_token`、`refresh_token`、`expiry`（RFC3339）、`scope`（`drive.file`）、`account`（邮箱，如 `cozzy1147@gmail.com`）。对应现在 rclone.conf `[gdrive]` 的全部内容。meta 标 `source`（`rclone-migration` 或 `admin-ui`）、`account`。
- `drive/crypt`：crypt 远端密码。字段：`password`、`password2`。对应现在的两个 crypt-password.txt。
- `drive/account/cozzy1147`（可选）：Drive 账号元数据。字段：`email`、`quota_total`、`quota_used`、`note`。供管理页面展示；配额由 `rclone about` 实时查，不必强求进 vault。

物化（materialize）：新增一个物化步骤，从 vault 生成 rclone.conf（0600），含 `[gdrive]`（type=drive、client_id、client_secret、scope、token）与 `[colab-lab-backup]`（type=crypt、remote=`gdrive:colab-lab-backup`、password、password2，rclone 写入时自行 obscure）。实现位置二选一，优先复用现有代码：

- 首选：在 `cred.py` 加子命令（例如 `cred.py materialize-rclone`），或在 `vault_backup.py` 加 `--materialize-rclone`；`vault_backup.py` 启动时若 rclone.conf 缺失则自动物化。
- rclone.conf 不再作为凭证来源；`vault_backup.py` 的 `_check_config`（0600 校验）保留。

迁移（一次性，由实施会话执行）：

1. 从现 rclone.conf 读 `[gdrive]` 的 client_id / secret / token，写入 vault `drive/oauth`（meta `source=rclone-migration`，`account=cozzy1147`）。
2. 从两个 crypt-password.txt 读密码，写入 vault `drive/crypt`。
3. 旧 rclone.conf 与 crypt-password.txt 先备份为 `.bak`（不立即删除，留作回滚）。
4. 用 vault 重新生成 rclone.conf，跑 `rclone lsd gdrive:` + `rclone about gdrive:` + `python3 harness/vault_backup.py status` 验证一致（token 有效、配额 15 GiB、备份 in sync）。
5. 验证通过后，删除明文 crypt-password.txt（vault 已是唯一来源）；rclone.conf 保留（rclone 运行时要读），但视为生成物。

安全：vault 本身 AES-256-GCM + master.key 0600；rclone.conf 0600；物化与备份过程不把 secret 打到日志；`cred.py list` 只显示条目名与 meta，不显示值（已是现状，保持）。

## 3. Drive 凭证管理页面

位置：`admin_ui.html` 新增 tab “Drive”（与 账号/调度/任务/日志/设置 并列）；`admin_app.py` 新增对应路由。复用 Colab 账号 tab 的模式，不另起一套鉴权与样式。

功能：

- 列表：显示 Drive 账号（email、quota 已用/总量、token 到期时间、状态 ok/expired）、crypt 远端状态、vault 备份状态（上次备份时间、sha256、in sync）。
- 添加：OAuth 流程，复用 Colab 的 start/finish 模式。输入 client_id / secret（或直接用 vault `drive/oauth` 里已有的 client），生成授权链接，用户在浏览器授权后粘贴回跳 URL 的 code，后端换 token 存入 vault `drive/oauth`，并物化 rclone.conf。
- 测试：调 `rclone about gdrive:` / `rclone lsd gdrive:` 验证连通与配额，页面显示结果。
- 删除/吊销：从 vault 删除 `drive/oauth`（前端二次确认），并清空 rclone.conf 的 `[gdrive]` 段。
- crypt 密码轮换：重新生成 password / password2，更新 vault `drive/crypt` 并物化 rclone.conf。

后端路由（`admin_app.py`，仿照 `_route_account_*` / `_route_oauth_*` 的命名与鉴权）：

- `GET /api/drive/status` → `{account, quota, token_expiry, backup_state, crypt_ok}`
- `POST /api/drive/oauth/start` → `{auth_url}`（body：client_id、client_secret，或空表示用 vault 已有 client）
- `POST /api/drive/oauth/finish` → `{ok, account}`（body：redirect_url 或 code）
- `POST /api/drive/test` → `{ok, quota, error?}`
- `POST /api/drive/crypt/rotate` → `{ok}`
- `POST /api/drive/revoke` → `{ok}`（二次确认由前端做）

鉴权与审计：复用现有 admin 会话（与账号 tab 相同）；所有写操作记审计日志（`admin_app.audit`）。

## 4. Drive 调度层设计（2026-11-26 修订：不接轮转，重心是存储）

目标：把存储设计文档 §5 的触发器落成一个可测试、可观测的组件，重心是**怎么把数据存在 Drive 上**。**调度层不与租约轮转联动**：不感知租约、不接 `rotation_controller`、不在轮转前后做强制同步或恢复。轮转丢数据的问题由“控制面本地始终是真源 + Drive 是异地副本”的存储模型本身兜底，而不是由调度层去追轮转事件。

组件：新增 `harness/drive_scheduler.py`（或 `drive_sync.py`，名义由实施定，职责如下）。不改动 `scheduler.py` 的 Colab 租约调度；不改动 `rotation_controller.py`（不加 SyncData 钩子）。

触发器（Trigger，只有三个）：

- T1 定时：每 30 分钟。跑 vault 备份（已通）+ 数据同步（Phase 2 才有数据同步；本阶段先接 vault 备份）。
- T2 里程碑：爬取 / 回测完成时，由调用方显式触发一次同步（函数调用，不经过 cron）。
- T5 手动：管理页面 / CLI 手动触发。
- （删除）T3 轮转前强制同步、T4 轮转后恢复：**不要做**。调度层不监听轮转。

存储（重心，本层真正要设计的东西）：

- 布局：Drive 上一个顶层目录（如 `colab-lab-backup/`，crypt 远端之下）分两类内容：
  - `vault/`：vault.json 密文 + `history/<stamp>/vault.json`（已实现，见 `vault_backup.py`，只追加）。
  - `data/`（Phase 2）：业务数据快照。内容寻址布局：`data/blobs/<sha[:2]>/<sha256>` 存文件内容（同一 sha256 只存一份），每个快照一个目录 `data/snapshots/<YYYYMMDDTHHMMSSZ>-<rand>/` 只放 `manifest.json`（记录每个文件的相对路径、字节、sha256、行数、指向的 blob）。未变整棵树的重复同步不发布新快照。
- manifest：每个快照自带 `manifest.json`，列出该快照内每个文件的相对路径、字节数、sha256、行数（parquet/jsonl 适用时）。manifest 是快照的自描述，恢复时先读 manifest 再校验。
- latest 指针：`data/latest.json` 只由控制面更新，内容是 `{snapshot: <目录名>, manifest_sha256, updated_at}`。读取方只认 latest.json 指到的快照，不直接扫目录。更新 latest.json 是“发布”一个快照的最后一步，必须是原子写（先写临时文件再 rename）。
- 只追加、不原地改：快照目录一旦写完就不再改；新数据产生新快照，不覆盖旧快照。删除只由 GC 做。
- 内容寻址去重（Phase 2 已实现）：同一份文件内容（同一 sha256）只存一份于 `data/blobs/`，快照 manifest 用相对路径 + blob sha 引用；未变文件不重复上传，整棵树未变时不发布新快照。
- 配额与 GC：监控 Drive 用量，到 5G 评估对象存储；GC 保留最近 7 个快照（按 latest.json 与快照时间），删快照前先确认它不是 latest 指到的那一个；`prune_blobs` 只删没有任何存活快照引用的 blob。同步前用 `rclone about` + 本次增量做投影，超过 5 GiB 阈值告警并默认拒绝写入（`--allow-over-quota` 可越过，但持续标记告警）。

状态与观测：

- 状态文件 `~/.local/state/colab-lab/drive-sync.json`：上次同步时间、触发来源（T1/T2/T5）、结果（ok/fail）、失败次数、最后错误（截断）、最新快照名。
- 失败退避：连续失败退避（复用 `scheduler.py` 的 `backoff_seconds` 思路，不重复造轮子）。
- 日志进 `vault-backup.log` / `drive-sync.log`；管理页面 Drive tab 展示上次同步与状态。

与现有组件的关系：

- `vault_backup.py`：仍负责 vault.json 的备份（Phase 0 已通）；调度层复用它的 `Rclone` 与状态文件格式，不重复造轮子。
- `scheduler.py`：Colab 租约调度不动。
- `rotation_controller.py`：**不动**，不加 SyncData 注入点，不在轮转前后调调度层。

Phase 划分：

- Phase 0（已完成）：vault 备份通道。
- Phase 1（本设计 + 实施）：凭证统一 + 管理页面 + 调度层骨架（T1 + T5 + 状态/观测 + 存储布局与 manifest/latest 骨架）。
- Phase 2：数据同步（`/work/okx/data`）+ 存储完善（manifest 校验、GC、配额告警）。**不含轮转联动。**

## 5. 实施顺序与验收

1. 凭证统一：迁移（§2 步骤 1–5）+ 物化 + 验证备份仍通（`vault_backup.py backup` + `status` in sync）。
2. 管理页面：后端路由 + 前端 tab + 测试（添加/测试/删除走通一遍）。
3. 调度层：`drive_scheduler.py` + T1/T5 + 状态文件 + 管理页面展示。
4. 验收：
   - `cred.py list` 显示 `drive/*` 与 `colab/*` 分区，Drive 条目齐全；
   - rclone.conf 由 vault 生成，`rclone lsd gdrive:` 与 `vault_backup.py status` 正常；
   - 管理页面可添加 / 测试 / 删除 Drive 凭证；
   - 调度层 T1 每 30 分钟跑通且状态文件更新；T5 手动触发可用。
   - 不动 Colab 凭证与现有租约调度；不改 main 分支以外的既有行为；测试 `test_vault_backup.py` 与新增测试通过。
