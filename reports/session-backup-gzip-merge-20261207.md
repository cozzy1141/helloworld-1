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
