# session-backup: gzip codeg.db 快照报告 (2026-12-06)

分支：`fix/session-backup-gzip-db-20261206`（基于 `origin/main` 11ea578；
骨架空提交 95f433d，代码提交 917da31）。
范围：只改 `harness/session_backup_cron.sh`；不合 main、不部署、不改
crontab、不动控制面现有快照。

## 改动

1. sqlite backup 先写临时文件 `$out/.codeg.db.tmp`，再 `gzip -9 -c` 输出
   `$out/codeg.db.gz`，成功后删临时文件（与手工 gzip 快照的 `.gz` +
   MANIFEST 格式一致）。
2. 压缩失败（`gzip` 非零退出）：删半成品 `.gz`，把临时文件转正为明文
   `$out/codeg.db`，并向 stderr/日志输出 `ERROR: gzip codeg.db failed; ...`，
   不丢备份，整轮快照仍成功。
3. MANIFEST 循环由 `codeg.db` 改为 `codeg.db.gz codeg.db
   pi-colab-sessions.tar.gz`，记录实际存在文件的 sha256 与字节数，
   文件名与落盘文件一致。
4. 脚本头注释补恢复说明：`gunzip` 到临时文件 → sqlite3
   `PRAGMA integrity_check` 为 `ok` → 再替换目标库（明文回退快照同样先校验）。
5. 未改：KEEP 保留策略、`latest` 原子更新（`ln -sfn` + `mv -Tf`）、
   rsync `--link-dest` 硬链接段、Colab 拉取段、`SKIP_DB` 语义。

验证环境：`HOME=/tmp/fakehome-session-backup-gzip-20261206`（自建小库：
`conversation` 2000 行重复文本 + `meta` 的 `gzip-ok-20261206` marker），
`.pi/agent/sessions`、`.claude/projects` 为空目录；
`COLAB_LAB_SESSION_BACKUP_COLAB=0`，ROOT 指向
`/tmp/*-root-session-backup-gzip-20261206`，未碰控制面数据。

## 基线对照（改动前脚本，同一 fakehome，一轮）

```text
rc=0
backup ok: /tmp/base-root-session-backup-gzip-20261206/20261206-063631 (1.6M apparent)
created=20261206-063631
5d578fcd5606949a3323a93cbff71a195e77010b89ddd070a0ff79f51ac268f2  1642496  codeg.db
claude-projects: 0 files
pi-sessions: 0 files
plain codeg.db EXISTS
codeg.db.gz absent (baseline)
```

## 新脚本第一轮（KEEP=2）

```text
rc=0
backup ok: /tmp/new-root-session-backup-gzip-20261206/20261206-063658 (52K apparent)
latest=/tmp/new-root-session-backup-gzip-20261206/20261206-063658
-rw------- 1 root root  33K Dec  6 06:36 codeg.db.gz
799ad47b67e103d2a02a0cb9ab0802a9a7c94de4e397a18fbabffa41ce50febd  32782  codeg.db.gz
ASSERT codeg.db.gz EXISTS OK
ASSERT no plaintext codeg.db OK
ASSERT no tmp remains OK
```

## 完整性与 MANIFEST 一致性（第一轮快照）

```text
actual_sha=799ad47b67e103d2a02a0cb9ab0802a9a7c94de4e397a18fbabffa41ce50febd actual_bytes=32782
manifest_sha=799ad47b67e103d2a02a0cb9ab0802a9a7c94de4e397a18fbabffa41ce50febd manifest_bytes=32782
ASSERT MANIFEST sha+bytes MATCH OK
5d578fcd5606949a3323a93cbff71a195e77010b89ddd070a0ff79f51ac268f2  /tmp/restored-codeg.db
integrity_check: ok
rows: 2000
marker: gzip-ok-20261206
sample: conversation-1999
```
说明：`gunzip -c codeg.db.gz > /tmp/restored-codeg.db` 后用 python sqlite3
读回；解压文件 sha 与基线明文 `codeg.db` 的 sha 相同，数据一致。

## KEEP=2 回收与 latest（再跑两轮，共三轮）

KEEP=2 需第三轮才超过保留份数，故连跑第 2、3 轮（间隔 >1s 换时间戳）：

```text
rc2=0
backup ok: /tmp/new-root-session-backup-gzip-20261206/20261206-063719 (52K apparent)
after run2: 20261206-063658 20261206-063719 latest -> .../20261206-063719
rc3=0
backup ok: /tmp/new-root-session-backup-gzip-20261206/20261206-063724 (52K apparent)
after run3 (KEEP=2): 20261206-063719 20261206-063724 latest
snapshot count (dirs): 2
latest=/tmp/new-root-session-backup-gzip-20261206/20261206-063724
ASSERT latest has codeg.db.gz OK
ASSERT latest no plaintext OK
```
