# Iteration：Drive 凭证统一 + 管理页面 + 调度层骨架（Phase 1）

分支：`drive-credentials-20261126`（未合并 `main`）。设计依据：`docs/drive-credentials-and-scheduler-design-20261126.md`（§4 修订版：调度层**不接轮转**，重心是存储）。

## 改了什么

### 1. 凭证统一（设计 §2）

- **`harness/vault_backup.py`**
  - 新增 `drive/oauth`、`drive/crypt` 条目的物化：`materialize_rclone()` / `_render_rclone_conf()`，从 vault 生成 `rclone.conf`（原子写、0600，含 `[gdrive]` 与 `[colab-lab-backup]`）。
  - 新增 `ensure_rclone_config()`：`backup()` 在未显式指定 `--config`、默认 `rclone.conf` 缺失时自动从 vault 物化（没有 `drive/*` 条目则安全跳过）。
  - 新增一次性迁移 `migrate_drive()`：读旧 `rclone.conf` 的 `[gdrive]` + `crypt-password*.txt` → 写 vault → 备份原文件为 `.bak` → 从 vault 重新物化；`--delete-plaintext` 可选删除明文密码文件。
  - 新增 `parse_about()`：解析 `rclone about` 输出为字节数（供管理页 / 调度层复用）。
  - `_check_config()` 的 0600 校验保留，并抽出 `default_rclone_config()` 统一默认路径。
  - 新增 CLI：`vault_backup.py materialize`、`vault_backup.py migrate-drive`。
- **`harness/cred.py`**：新增 `cred.py materialize-rclone [--config]` 子命令（懒加载 `vault_backup`，不新增耦合）。
- 条目结构：`drive/oauth` = client_id/client_secret/access_token/refresh_token/expiry/token_type/scope/account；`drive/crypt` = password/password2。meta 记 `source`（`rclone-migration` / `admin-ui`）与 `account`。`cred.py list` 仍只显示条目名与 meta。

### 2. Drive 管理页面（设计 §3）

- **`harness/admin_app.py`**
  - 新路由：`GET /api/drive/status`、`POST /api/drive/oauth/start|finish|test|crypt/rotate|revoke`，复用现有 admin 会话鉴权 + `X-Colab-Lab` CSRF + `audit()`。
  - `App` 新方法：`drive_status / drive_test / drive_oauth_start / drive_oauth_finish / drive_crypt_rotate / drive_revoke`；注入式 `rclone_runner`、`drive_rclone_config`，便于离线测试。
  - OAuth 复用 Colab 的“发起授权 → 粘贴回跳 URL → 完成”模式（PKCE、`drive.file` scope），token 存入 vault 后物化 rclone.conf。
  - `drive_status` 返回 account、token 到期/是否过期、crypt 状态、配额（`rclone about`）、vault 备份 in-sync；**不回显任何 secret**。
- **`harness/admin_ui.html`**：新增 “Drive” tab（状态 + 添加/授权 + 测试 + crypt 轮换 + 删除/吊销），复用现有样式与 `api()`/`pill`/`toast`。轮换/删除有二次确认；轮换处明确提示会破坏已有 crypt 远端数据。

### 3. 调度层骨架（设计 §4 修订）

- **新增 `harness/drive_scheduler.py`**（不改 `scheduler.py`、不改 `rotation_controller.py`、无 SyncData 钩子、无 T3/T4）：
  - 触发器：T1（定时，`INTERVAL_S=30min`）、T2（`sync_once(trigger="t2")` 里程碑函数调用）、T5（手动/CLI）。
  - 存储：`data/snapshots/<stamp>-<rand>/`（只追加）+ 每快照 `manifest.json`（相对路径 / 字节 / sha256 / 行数）+ `data/latest.json` 原子发布（先传临时对象再 `moveto`）；读取只认 latest。
  - GC：保留最近 7 个快照，**永不删 latest 指向的那个**；配额 `rclone about` + 5 GiB 评估阈值。
  - 状态：`~/.local/state/colab-lab/drive-sync.json`（上次同步、触发来源、结果、连续失败、last_error、next_retry_at、latest_snapshot），复用 `vault_backup` 的状态读写格式；失败退避复用 `scheduler.backoff_seconds`（T1 在退避窗口内跳过，T2/T5 手动可强制重试）。
  - T1 先接 vault 备份；`--data-dir` 为 Phase 2 数据同步预留。
  - CLI：`once --trigger t1|t2|t5`、`status`、`gc`、`quota`。
- **新增 `harness/drive_scheduler_cron.sh`**：每 30 分钟跑 T1 的 cron 入口（flock 防重叠）。

### 4. 测试

- 新增 `tests/test_drive_creds.py`：物化内容/0600/往返、缺失条目报错、按需物化、迁移（含 `.bak`、`--delete-plaintext`）、`parse_about`、`cred materialize-rclone`。
- 新增 `tests/test_drive_scheduler.py`：快照 + manifest（行数/哈希）+ latest 原子发布 + GC（保护 latest）+ 配额、`sync_once` 成功/失败退避/T1 跳过/数据快照。
- 新增 `tests/test_admin_drive.py`：鉴权/CSRF、status（有/无 OAuth）、test 配额、crypt 轮换写配置、revoke 清 `[gdrive]`、oauth start 错误路径与授权 URL、status 不泄漏 secret。
- `tests/test_admin_app.py`：路由表条数 30 → 36（新增 6 条 Drive 路由）。

## 本机迁移与验证（已在 lab 执行）

- 迁移：`python3 harness/vault_backup.py migrate-drive --account cozzy1147@gmail.com`
  - 旧 `~/.config/rclone/rclone.conf` → `rclone.conf.bak`；两个 `crypt-password*.txt` → `.bak`；随后删除明文 crypt 密码文件（vault 为唯一来源）。
  - 新 `rclone.conf` 由 vault 生成，权限 `0600`，含 `[gdrive]` + `[colab-lab-backup]`。
- 验证结果：
  - `rclone lsd gdrive:` / `rclone about gdrive:`（Total 15 GiB）/ `rclone lsd colab-lab-backup:` 均正常（token 自动刷新、crypt 可读）。
  - `cred.py list` 显示 `drive/oauth`、`drive/crypt`（meta 含 `source`/`account`）。
  - `cred.py materialize-rclone --config /tmp/...` 生成的临时配置同样可 `rclone lsd gdrive:`（证明 vault 即真源）。
  - `vault_backup.py backup` → `uploaded, verified=True`；`vault_backup.py status` → `state: in sync`。
  - `drive_scheduler.py once --trigger t5` → `status=ok, vault_backup=unchanged`，状态文件已写；`status`/`quota` 输出正常。

## 测试结果

- 相关套件：`test_vault_backup.py test_drive_creds.py test_drive_scheduler.py test_admin_drive.py test_admin_app.py test_admin_extended.py` → **125 passed, 1 skipped**（skipped：OAuth 授权 URL 用例，因本机缺 `requests`）。
- 全量 `pytest`：**476 passed, 1 skipped**；另有 25 个**与本改动无关的既有失败**：
  - `ModuleNotFoundError: requests`（`test_colab_auth`、`test_login_*`、`test_remote_runner`、`test_run_remote`、`test_bridge_executor` 收集阶段）。
  - `test_config.py::test_defaults_with_clean_env`：本机 `HOME=/home/collin` 而 passwd 家目录为 `/home/node`，`Path.home()` 在清空 env 后行为差异（未改 `config.py`）。
- `ruff check` 通过；改动文件 `black` 已格式化。

## 如何验证（复现）

```bash
export PATH="$HOME/.local/bin:$PATH"
cd /home/collin/colab-lab

# 凭证
python3 harness/cred.py list | grep '^drive/'
rclone lsd gdrive: && rclone about gdrive:
python3 harness/vault_backup.py status        # state: in sync
python3 harness/drive_scheduler.py status

# 测试
python3 -m pytest tests/test_vault_backup.py tests/test_drive_creds.py \
  tests/test_drive_scheduler.py tests/test_admin_drive.py -q
```

管理页：`python3 harness/admin_app.py --port 8765` → 打开 “Drive” tab（status / 发起授权 / 测试 / crypt 轮换 / 删除）。

T1 cron（可选安装）：
```
PATH=/usr/local/bin:/usr/bin:/bin:/home/collin/.local/bin
*/30 * * * * /home/collin/colab-lab/harness/drive_scheduler_cron.sh \
  >> "$HOME/.local/state/colab-lab/drive-sync.log" 2>&1
```

## 遗留项

- **Phase 2**：业务数据同步（`/work/okx/data`）接入 `--data-dir`；内容寻址去重；manifest 恢复校验；配额告警。
- 本机缺 `requests`，Drive OAuth 的 `start/finish` 在运行态需 `pip install requests`（或安装完整 `requirements.txt`）才能走真实授权；迁移不依赖它，现有 token 由 rclone 自行刷新。OAuth 授权 URL 用例在缺 `requests` 时自动 skip。
- OAuth 完成时账号邮箱优先取前端入力，其次 `userinfo`（需 access token 有效），否则留空；`drive/account/<email>` 可选条目未创建（当前 account 记在 `drive/oauth` 的 meta）。
- `drive_crypt_rotate` 会更换 crypt 密码：对已有 crypt 远端数据是破坏性的，UI 已二次确认并要求仅在远端为空/已迁移时使用。
- 未改 `scheduler.py` / `rotation_controller.py`；调度层与租约轮转完全解耦（无 T3/T4）。
