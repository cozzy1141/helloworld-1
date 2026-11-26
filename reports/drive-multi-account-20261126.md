# Google Drive 多账号支持（2026-11-26）

分支：`drive-multi-account-20261126`（基于 `2244b3c`，未合 main、未部署）

## 目标

让 colab-lab 的 Drive 备份支持多个 Google 账号：每个账号一份独立凭证、一个独立 rclone remote；
备份/加密同步仍然固定走"主账号"，切换主账号不改变 drive_scheduler 的同步语义
（加密 remote 仍是 `gdrive:colab-lab-backup`，`latest.json` 与 GC-keep-7 未动）。

## 改动文件

### `harness/vault_backup.py`

- 新增常量：`DRIVE_ACCOUNT_PREFIX = "drive/oauth/"`、`DRIVE_PRIMARY_ENTRY = "drive/primary"`、
  `LEGACY_DEFAULT_SLUG = "cozzy1147"`。
- 新增工具函数：
  - `drive_slugify()` / `drive_slug_from_email()`：邮箱 local part → 小写 slug（`[a-z0-9._-]`，截断 40）。
  - `drive_account_slugs(vault)`：列出所有 `drive/oauth/<slug>`。
  - `resolve_primary_slug(vault)`：优先读 `drive/primary`，缺失回退 `cozzy1147`，再回退排序后第一个。
  - `set_drive_primary(vault, slug)`：写 `drive/primary`（非密钥条目），未知 slug 抛 `BackupError`。
- 迁移：`migrate_drive_oauth(vault)` 把遗留 `drive/oauth` 迁到 `drive/oauth/<slug>`，
  迁完删除旧键；只在没有分账号条目时执行，幂等。cozzy1147 的旧凭证迁到
  `drive/oauth/cozzy1147` 并被设为主账号，不会丢。
- `materialize_rclone`：
  - 没有分账号条目时（纯遗留状态）仍走原渲染路径，生成的 `[gdrive]` / `[colab-lab-backup]`
    字节级不变（`test_materialize_writes_0600_and_roundtrips` 锁住）。
  - 有分账号条目时渲染每账号 `[gdrive-<slug>]` + `[colab-lab-backup-<slug>]`（共享 `drive/crypt`），
    末尾再追加 `[gdrive]` / `[colab-lab-backup]` 作为**主账号的别名段**，保证 `gdrive:` /
    `colab-lab-backup:` 这条 drive_scheduler 同步链不断。
  - `ensure_rclone_config` 同样把任意 `drive/oauth/<slug>` 视为"已配置"。
- `migrate_drive()` 写入分账号条目，并返回 `slug` / `primary`。
- `delete_drive_account(vault, slug)`：删除账号，主账号被删时自动改指剩余的第一个（没有则清空标记）。

### `harness/admin_app.py`

- `drive_status()` 返回 `accounts: [{slug, email, has_oauth, token_expiry, token_expired, primary}]`
  与 `primary`，同时保留旧字段（`account/has_oauth/quota/...`）供老页面使用。
  每个账号的 quota 用各自的 remote 查询（主账号 `gdrive:`，其余 `gdrive-<slug>:`）。
  status JSON 不含任何 token / secret（测试专门断言）。
- `drive_oauth_start(..., account="", slug="")`：state 里带上 account/slug，
  同一邮箱重复授权会覆盖原账号；slug 撞车但邮箱不同则加 `-2` 后缀。
- `drive_oauth_finish(...)`：用 userinfo 解析邮箱作为账号名，解析不到时用用户填写的邮箱，
  仍然为空则报 `drive_account_unknown` 并拒绝写入——**绝不写空账号**。
  新账号写入 `drive/oauth/<slug>`；若当前没有主账号则自动设为主账号。
- 新增接口（均写审计日志）：
  - `POST /api/drive/accounts/delete` → 删除指定账号（未知 slug 返回 404）。
  - `POST /api/drive/accounts/primary` → 切换主账号（未知 slug 返回 404），并重生成 rclone.conf。
- `/api/drive/test` 支持 `slug` 参数：非主账号探测 `gdrive-<slug>:`，返回 `slug` / `remote`。

### `harness/admin_ui.html`

- Drive 标签页按 `accounts` 渲染多张账号卡，沿用 GPT-Load 风格（暖灰深色 + coral `#ff4f1f`）。
- 每张卡：账号邮箱、slug、主账号/普通账号标记、token 状态、quota 进度条、用量文字；
  卡片底部操作行：`测试` / `设为主账号`（主账号卡不显示）/ `删除`（二次确认）。
- 卡片头新增 `添加账号` 按钮：清空邮箱输入并聚焦，提示填写新账号邮箱后点 `发起授权`。
- 顶部汇总改成 `N 个账号 · 主账号 <邮箱> · ...`。
- 授权说明、吊销按钮（`删除 / 吊销主账号凭证`）、维护提示都改成 `drive/oauth/<slug>` 口径。

### 测试

- `tests/test_drive_creds.py`：新增/更新 6 个用例——遗留迁移到 `drive/oauth/<slug>`、
  无邮箱时回退默认 slug、多段 rclone.conf（含别名段与主账号 remote 指针）、
  主账号解析顺序、删除账号重指主账号。
- `tests/test_admin_drive.py`：新增 8 个多账号用例——status 触发迁移、`accounts` 数组、
  删除接口、删除未知账号 404、设主账号重写别名、设未知主账号 404、
  吊销指定账号不影响其他、`accounts` 数组不含密钥；UI 布局测试加入
  `driveAddAccount`、`添加账号` 文案与 `data-drive-test/primary/delete` 标记。
- `tests/test_admin_app.py`：`RoutesTableTest` 的路由条数断言 39 → 41
  （新增 `/api/drive/accounts/delete`、`/api/drive/accounts/primary`）。

## 验证方式

```bash
# 本分支相关（全绿）
python -m pytest tests/test_drive_creds.py tests/test_admin_drive.py -q   # 13 + 22 通过
python -m pytest tests/test_admin_app.py -q                               # 50 通过（含路由表 41 条）
# 全量（分批跑，逐项结果见下）
PATH=/tmp/bin:$PATH python -m pytest -q ...
ruff check harness tests                        # 通过
black --check harness tests                     # 69 files unchanged
node --check（抽出 admin_ui.html 内联 <script>）  # 语法通过
```

全量套件共 597 个用例，本分支上 **587 通过**，其余 10 个与本分支无关，
且全部在未改动的 main（2244b3c）worktree 上复现：

- `test_env_report.py` 2 个：断言 Python 为 3.11、`/content` 不存在——
  本 executor 是 Python 3.13 的 Colab 运行时，`/content` 必然存在。
- `test_run_remote.py` 5 个：环境里的 `mcp` 是 2.x（FastMCP 改名），
  与 `mcp-server-colab-exec==0.1.0` 不兼容；main 上同样 7 个失败。
- `test_colab_proxy.py::test_stop_closes_live_connections` 1 个：在 main 上同样挂起（超时 rc=124）。
- `test_executor_lease.py::test_concurrent_stop_only_one_worker` 1 个：并发竞态，
  单独重复 5 次 2 失败 3 通过（flaky），该文件与本分支无关。

执行环境说明：本 executor 原本既没有 `rclone`，也没有 `mcp-server-colab-exec`
（`pyproject.toml` 已声明），导致 `test_check_optional_deps_reports_status`
失败。验证时临时装了 `mcp-server-colab-exec==0.1.0`，并把 rclone v1.68.1
静态二进制放到 `/tmp/bin`（仅验证用，未进仓库、未改依赖声明）。

## 主账号是谁

主账号默认是 **cozzy1147**（遗留账号，迁移后成为 `drive/oauth/cozzy1147`）。
之后可在面板上任意把别的账号设为"主账号"：设置写入 vault 的非密钥条目 `drive/primary`，
rclone.conf 里 `gdrive` / `colab-lab-backup` 别名段随之指向新的主账号；
drive_scheduler 的同步目标随之切换，但同步逻辑（latest.json、GC-keep-7）不变。

## 用户在面板上添加第二个账号

1. 打开管理面板 → Drive 标签页。
2. 点卡片头的 **添加账号**（邮箱输入框会被清空并聚焦）。
3. 在 `账号邮箱` 里填新账号的 Google 邮箱，点同一张卡片上的 **发起授权**，按提示在浏览器完成
   Google 授权，把回调地址粘回输入框点完成。
   - 若 userinfo 能解析出邮箱，第 3 步里填的邮箱会被真实邮箱覆盖；
   - 若解析不到且没填邮箱，会明确报错、拒绝写入空账号。
4. 完成后新账号以 `drive/oauth/<slug>` 出现为新卡片，remote 为 `gdrive-<slug>`。
   若这是第一个分账号且 vault 里没有 `drive/primary`，会自动成为主账号；否则是普通账号，
   可在卡片上点 **设为主账号** 切换。

## 推送状态

增量提交都在本地分支 `drive-multi-account-20261126` 上：

- `6cfcd46` vault 分账号 + rclone 多段
- `072a627` status `accounts[]` + 删除/设主账号接口
- `6b991b8` UI 多卡 + 添加账号入口
- `416a14a` 删除未使用的 `_account_slug_for`
- `d005cdf` 路由表条数断言随新增接口更新
- （报告本身单独提交）

`git push` 目前被环境阻塞：executor 上没有可用的 GitHub 凭证
（`fatal: could not read Username for 'https://github.com'`），控制面 MCP 桥也不可用。
凭证一旦可用，直接 `git push -u origin drive-multi-account-20261126` 即可。

DRIVE-MULTI-DONE
