# session-backup gzip 合入刀报告（2026-12-07）

任务：colab-lab session-backup gzip 合入（只合入、不部署；GHCR 车由监督接力）。
派发：无二次派发；本执行端即 pi-remote lane，所有远端操作用显式 URL；凭据值未输出。
显式远端：`https://github.com/stickland1101/colab-lab.git`（未从租约文件推断）。
工作目录：`/home/collin/colab-lab` 在主控面；本执行端隔离目录 `/work/colab-lab/session-backup-gzip-merge`。
前提 main：`dc74195cdfed473781b60b1f895a13bd3025b001`（Gate0 实测一致，未漂移）。
候选：`fix/session-backup-gzip-db-20261206-r2` @ `7471ddd7f4712997233a8ded4c9447a1547ca905`。
准备：`prep/session-backup-gzip-mergeprep-20261207` @ `d9bc614d623be7260104ac35214c1eae290c3aa0`，
报告 `reports/session-backup-gzip-mergeprep-20261207.md`（往返 byte-identical、KEEP=8、回退复验、双侧 symdiff0 vs 旧 main、merge-tree rc=0）。
合入分支：`merge/session-backup-gzip-20261207`（自前提 main 切出）。
报告：`reports/session-backup-gzip-merge-20261207.md`（分段写入 main，每段 <=40 行，每段 push 后 ls-remote 回读）。

## Seg0 Gate0（PASS；ls-remote 头字节一致）

- `mkdir -p ~/.config/git`；`cp /work/credstage/.git-credentials ~/.config/git/credentials`；`chmod 600`；`git config credential.helper store`；凭据文件 mode=600，凭据值未打印。
- `git ls-remote <显式远端> main refs/heads/fix/session-backup-gzip-db-20261206-r2 refs/heads/prep/session-backup-gzip-mergeprep-20261207 refs/heads/merge/session-backup-gzip-20261207` rc=0。
- 实测头：main `dc74195cdfed473781b60b1f895a13bd3025b001`（与题设一致）；候选 `7471ddd7f4712997233a8ded4c9447a1547ca905`（一致）；prep `d9bc614d623be7260104ac35214c1eae290c3aa0`（一致）；合入分支。（创建前）不存在。
- 裁决：前提不漂移，Gate0 PASS，进入 M1。

## Seg1 M1 试合入（PASS）

- 自前提 main `dc74195` 切出 `merge/session-backup-gzip-20261207`；`git merge --no-ff --no-edit 7471ddd7...` → rc=0（`Merge made by the 'ort' strategy.`）。
- 冲突清单 `git diff --name-only --diff-filter=U` 为空，逐文件处置无需介入（无冲突）；合并树与首父 diff 恰为 `harness/session_backup_cron.sh`（+20/-3）、`reports/session-backup-gzip-20261206.md`（+122）。
- 试合入 commit：`4e52e23f415f497997703482bea3096b92bb9691`，双亲 `dc74195cdfed473781b60b1f895a13bd3025b001` 与 `7471ddd7f4712997233a8ded4c9447a1547ca905`。
- `git push origin merge/session-backup-gzip-20261207` 后 `ls-remote` 回读：`refs/heads/merge/session-backup-gzip-20261207 = 4e52e23f415f497997703482bea3096b92bb9691`（一致）。
- 合入树四件在位核对：`git diff r2 HEAD -- harness/session_backup_cron.sh reports/session-backup-gzip-20261206.md` 为空；逐项动态复跑见 Seg3/M2 定向抽查。
  - gzip：`gzip -9 -c "$tmp_db" > "$out/codeg.db.gz"`，成功删 `.codeg.db.tmp`。
  - MANIFEST：循环 `for f in codeg.db.gz codeg.db pi-colab-sessions.tar.gz` 按实际存在文件写 sha256+bytes。
  - KEEP=8：`KEEP=${COLAB_LAB_SESSION_BACKUP_KEEP:-24}` 与 `ls -1dt … | tail -n +$((keep+1))` + latest 保护原样（语义不变）。
  - 回退：gzip 非零退出时删半成品 `.gz`、明文 `codeg.db` 转正、stderr `ERROR: gzip codeg.db failed; keeping plaintext codeg.db …`。
