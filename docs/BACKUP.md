# 凭证库异地备份（Google Drive / rclone）

## 边界：备份，不是实时主库

`harness/cred.py` 的 `vault.json` 仍然是**唯一真源**。Drive 上只放它的密文副本，
用来防“本机磁盘坏 / 配置目录被误删 / 手滑清空”。

不建议把 Drive 当实时主库，原因不是“Drive 不能用”，而是它不提供这个语义：

| 约束 | 后果 |
|---|---|
| Drive API 没有原子 CAS、`If-Match` 条件写、POSIX rename 或锁 | `put()` 的 load-modify-save 在多写者下会丢凭据 |
| 读 A 号的 token 需要 A 号的 Drive 权限 | 每号存自己 = OAuth 自举循环；集中存一个控制号 = 单点 |
| 外部 OAuth 应用在 Testing 状态 refresh token 7 天过期；服务账号没有 Drive 配额、不能拥有文件；免费 Gmail 不能建共享盘 | 无人值守链路会周期性断 |
| 消费级 Drive 不是 E2EE | 上传前必须已加密，密钥不能同放 Drive |
| Drive 是文件同步服务，不是数据库 | 离线/限流/延迟会直接卡住取号与刷新 |

因此本方案是：**本地写 → 密文快照 → rclone 上传 → 下载回验 → 历史版本**。
`vault_backup.py` 的恢复默认也不覆盖线上仓库，只有显式 `--in-place` 才替换。

## 一次性配置

安装 rclone 后，用一个**专用** Drive 账号/目录做备份（不要和 Colab 执行账号混用）：

```bash
# 1) Drive 后端。scope=drive.file 只看本应用创建/打开的文件，权限更小。
rclone config create gdrive drive scope=drive.file

# 2) 可选：在 Drive 上再套一层客户端加密（隐藏文件名 + 防御性加密）。
#    vault.json 本身已是 AES-256-GCM；crypt 的口令必须离线另存。
rclone config create colab-lab-backup crypt \
  remote=gdrive:colab-lab-backup \
  filename_encryption=standard directory_name_encryption=true

# 3) rclone.conf 里有 Drive 的 refresh_token，权限必须是 0600。
chmod 600 ~/.config/rclone/rclone.conf

# 4) 告诉脚本用哪个远端。不设则默认 colab-lab-backup:vault。
export COLAB_LAB_BACKUP_REMOTE=colab-lab-backup:vault
```

`rclone.conf` 里是 Drive 的 OAuth token；`vault.json` 的 `master.key` **永远不要**
放进去，也不要在 `rclone` 命令里出现。脚本会拒绝把 `master.key`、`.rotate.bak`、
`.pre-restore` 当备份源。

> 如果不用 rclone crypt，Drive 上看到的是 `vault.json` 这个文件名；内容仍是
> AES-256-GCM 密文。用 crypt 则文件名和目录名也会被加密。

## 日常命令

```bash
# 看会执行什么，不调用 rclone
python3 harness/vault_backup.py backup --dry-run

# 备份；本地未变化且远端一致时跳过
python3 harness/vault_backup.py backup

# 强制重传（例如怀疑远端被删/被换）
python3 harness/vault_backup.py backup --force

# 本地 / 远端 / 上次成功上传的状态
python3 harness/vault_backup.py status
python3 harness/vault_backup.py status --json

# 恢复到新文件（默认 <vault>.restored，不碰线上仓库）
python3 harness/vault_backup.py restore --to /tmp/vault.restored.json

# 灾难恢复：替换线上 vault。会先写 vault.json.pre-restore（0600）
python3 harness/vault_backup.py restore --in-place --force

# 历史目录清理（默认不删；先确认再执行）
python3 harness/vault_backup.py backup --prune-history-days 90
```

默认路径：

```text
~/.config/colab-lab/vault.json                          # 本地真源
~/.config/colab-lab/master.key                          # 只在本机/离线介质
~/.local/state/colab-lab/vault-backup.json              # 上次成功上传的 sha256
~/.local/state/colab-lab/vault-backup.lock              # cron flock
```

可用 `--vault`、`--key-file`、`--state-file`、`COLAB_LAB_CONFIG`、`COLAB_LAB_STATE` 覆盖。
远端可以是任意 rclone 后端（Drive / S3 / B2 / WebDAV），不限于 Drive。

## cron

```cron
# cron 的 PATH 很短；rclone 装在 ~/.local/bin 时要显式加进去
PATH=/usr/local/bin:/usr/bin:/bin:/home/collin/.local/bin
COLAB_LAB_BACKUP_REMOTE=colab-lab-backup:vault

# 每 30 分钟；flock 防止两轮重叠
*/30 * * * * /home/collin/colab-lab/harness/vault_backup_cron.sh >> "$HOME/.local/state/colab-lab/vault-backup.log" 2>&1
```

`vault_backup_cron.sh` 做三件事：`umask 077`、`flock -n` 防重叠、把参数原样传给
`vault_backup.py backup`。上一轮没跑完时本轮直接跳过（rc=1），不会在 Drive 上产生
两个写者。cron 不继承你 shell 里的 `COLAB_LAB_BACKUP_REMOTE`，所以要么在 crontab
里写一行（如上），要么让 remote 正好叫默认的 `colab-lab-backup`。`RCLONE_BIN` 同理。

> 多台机器不要同时写同一个远端路径。Drive 没有跨客户端锁；`flock` 只保护本机。
> 真要双写，应让每台机器写不同的 `--remote` 子目录，恢复时人工选。

## 恢复演练（建议每季度做一次）

```bash
# 1) 备份
python3 harness/vault_backup.py backup

# 2) 恢复到临时文件
python3 harness/vault_backup.py restore --to /tmp/vault.restore.json --force

# 3) 用现有密钥逐条解密（doctor 会检查权限/KDF/每一条）
COLAB_LAB_CONFIG=/tmp/restore-check python3 harness/cred.py \
  --vault /tmp/vault.restore.json --key-file ~/.config/colab-lab/master.key doctor --strict

# 4) 确认条目数与账号数一致
python3 harness/vault_backup.py status
```

恢复校验失败时**不会写目标文件**：脚本会先把远端文件下到 0700 临时目录，
`_parse_vault_bytes` 检查结构，再用 `Vault` 逐条解密；任一条失败就中止。

## 密钥托管（最重要的一条）

备份的密文只有配合 `master.key`（或口令模式下的 `COLAB_LAB_PASS`）才能恢复：

* **不要**把 `master.key` 上传到同一个 Drive、同一份备份、同一个云盘。
* 至少留一份离线副本：纸面/密码管理器/离线 U 盘；或者改用口令模式
  （`COLAB_LAB_PASS` + `cred.py init`），口令由人保管。
* 用 rclone crypt 时，crypt 口令同样要离线另存；丢了它，备份就是一堆随机字节。
* `cred.py rotate` 会换 `master.key`。旋转后旧的 `.rotate.bak` 不要把新仓库和旧密钥
  配错；备份脚本拒绝上传 `.rotate.bak`，但你自己也不要手动传。

## 这个方案防什么 / 不防什么

**防**：

* 本机 `~/.config/colab-lab` 被误删、磁盘损坏；
* 仓库文件被误提交/日志打包/同步到云盘（上传的是密文）；
* 远端被换/被截断（上传后下载回验 sha256，失败不更新状态）；
* rclone 配置权限过宽（直接拒绝，要求 0600）；
* 把明文 `token.json` 误当仓库上传（结构校验缺少 `version/kdf/entries` 就拒绝）；
* 恢复时覆盖线上仓库（默认写 `.restored`；`--in-place` 才替换并留 `.pre-restore`）。

**不防**：

* 能读本机 home 的 root、能读进程内存的本地攻击者；
* 同时拿到 Drive 密文 + `master.key` 的攻击者；
* Drive 账号被封（备份还在，但需要换远端/重新授权）；
* 多机并发写同一个远端路径（Drive 没有跨客户端锁）；
* 把 `results/`、上传代码、日志一起备份（本工具只处理 `vault.json`）。

## 故障排查

| 现象 | 处理 |
|---|---|
| `找不到 rclone` | 安装 rclone，或 `--rclone /path/to/rclone`；cron 里注意 PATH |
| `rclone 配置权限过宽` | `chmod 600 ~/.config/rclone/rclone.conf` |
| `rclone copyto 失败（rc=...）` | 先 `rclone lsd <remote>:` 确认远端/授权；403 多半是配额或 scope |
| `上传后校验失败` | 远端被中间层改写/截断；`--force` 重传；必要时检查 rclone crypt 配置 |
| `不是 colab-lab 凭证库` | `--vault` 指错了文件（比如明文 `token.json`） |
| `decrypt check` 失败 | 用了旧/错的 `master.key`；恢复 `.rotate.bak` 或找回对应密钥 |
| `目标已存在` | 换 `--to`，或确认后加 `--force` |
| 备份一直 `unchanged` 但远端被删 | `--force`；`status` 会显示远端不可读 |

## 代码与测试

* `harness/vault_backup.py` — backup / restore / status，rclone 只走 argv。
* `harness/vault_backup_cron.sh` — cron 入口（flock + umask）。
* `tests/test_vault_backup.py` — 30 项：只传密文、拒绝密钥/明文、跳过未变化、
  先传后验、历史版本、损坏远端、错误密钥、默认不覆盖、`--in-place` 留副本、
  dry-run 不调用 rclone、配置权限、状态文件、恢复不改共享目录权限。
