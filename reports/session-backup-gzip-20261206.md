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
