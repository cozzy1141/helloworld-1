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

## Seg2 M2 双侧全量对账（symdiff=0，PASS）

- 隔离 worktree 同机同解释器（Python 3.13.18 / pytest 8.4.2）：`premise` @ `dc74195cdfed473781b60b1f895a13bd3025b001` 与 `merged` @ `4e52e23f415f497997703482bea3096b92bb9691`。
- 命令：`python3 -m pytest tests -q -p no:cacheprovider -rf`，`setsid` 脱离运行 + 每 30s 轮询日志，两侧均完整收尾（678.20s / 686.71s）。
- 打印双侧 rc 与计数：premise rc=1，`25 failed, 1396 passed, 9 skipped`；merged rc=1，`25 failed, 1397 passed, 8 skipped`。passed/skipped 的 1 条差异来自两侧同一既有 flaky 节点归属变化；失败集逐名完全一致（25 条）。
- 失败集对称差原文（`grep '^FAILED ' … | sed 's/ - .*//' | sort` 后）：
  - `diff -u premise.failures merged.failures` → 无输出，`diff_rc=0`。
  - `comm -3 premise.failures merged.failures` → 无输出，`comm3_lines=0`。故门禁 symdiff=0。
- 原始 FAILED 集（双侧同 25 条，去尾缀；按文件分组）：
  - `test_admin_app.py::AdminHTTPTest::test_check_optional_deps_reports_status`  - `test_config.py::NamedAccessorsTest::test_defaults_with_clean_env`。
  - `test_colab_auth.py::GetCredentialsTest::{test_expired_creds_refresh_and_store,test_expired_without_refresh_token,test_get_account_token_no_token,test_get_account_token_refreshes,test_get_account_token_valid,test_install_patches_both_modules,test_valid_creds_no_refresh}`。
  - `test_env_report.py::CollectHostTest::{test_keys_present,test_runtime_quirks_keys}`。
  - `test_login_finish.py::MainArgsTest::{test_empty_arg_returns_2,test_no_args_returns_2,test_url_without_code_returns_2}`  - `test_login_start.py::PkceTest::{test_charset_and_length,test_pair_consistent,test_random_each_time,test_redirect_uri}`。
  - `test_remote_runner.py::RunCodeTest::{test_execute_failure_still_releases,test_success_releases}`  - `test_run_remote.py::MainTest::{test_main_artifact_written,test_main_remote_failure_rc,test_main_returns_remote_rc,test_no_args_returns_2,test_template_executes_locally}`。

## Seg3 M2 定向抽查与红项分类（PASS）

- 三例均在合入树 `4e52e23` 的 worktree、受控 fakehome（自建 sqlite 库 600 行 + marker）、不碰生产数据；同机同解释器。
- 例1 gzip 往返 byte-identical：`sqlite backup API` 明文与 `gzip -dc codeg.db.gz` 产物 sha256 一致（例值 `74dcfea34677a52a...`，实跑 `ASSERT gzip_roundtrip_byte_identical=PASS`）；`gzip -t` rc=0；MANIFEST 的 gz sha+bytes 与落盘一致；恢复库 `integrity_check=ok`、`rows=600`、marker 原样。
- 例2 KEEP=8：以 11 个不同秒级时间戳连跑 11 轮，快照数恰为 8（`20261207-123004 … 20261207-123011`），`latest -> …/123011` 在保留集内且未被删；8 份均含 `codeg.db.gz` + MANIFEST gz 行，bad=0。
- 例3 gzip stub 失败回退：临时 stub `/usr/local/bin/gzip` exit-1（脚本 `PATH=/usr/local/bin:/usr/bin:/bin` 优先命中），整轮 rc=0，stderr `ERROR: gzip codeg.db failed; keeping plaintext codeg.db …`；快照只含明文 `codeg.db`、无 `.gz`/半成品；MANIFEST 明文行 sha+bytes 一致；库 `integrity=ok`、`rows=600`、marker 原样；stub 已删除、真 gzip 恢复。
- 红项分类（全量 25 条，双侧同）：23 条为 `ModuleNotFoundError`/缺可选依赖或命令行依赖（script-error/环境），2 条 `test_env_report` 为 assertion 类既存环境红；均非候选 test-failure。无 flake 需证伪；未使用 sleep/retry/Skip/放宽断言；未改代码。
- 裁决：M1/M2 全绿（symdiff=0 + 三例 PASS），进入 M3。
EOF
cd /work/colab-lab/session-backup-gzip-merge
cat /tmp/sbgzip-seg3-append.md >> reports/session-backup-gzip-merge-20261207.md
wc -l reports/session-backup-gzip-merge-20261207.md
git add reports/session-backup-gzip-merge-20261207.md
git -c user.name='pi-remote merge' -c user.email='merge@local' commit -q -m 'docs(session-backup-gzip-merge): seg3 M2 targeted checks + red classification'
git push -q origin main
echo '--- ls-remote seg3 ---'
GIT_TERMINAL_PROMPT=0 git ls-remote 'https://github.com/stickland1101/colab-lab.git' refs/heads/main
echo "seg3_commit=$(git rev-parse HEAD)"
## Seg4 M3 合入 main（PASS）

- M3 前置：`git fetch origin main` 后 `origin/main = dc74195cdfed473781b60b1f895a13bd3025b001`（未漂移）；`git merge-base --is-ancestor dc74195 4e52e23` → fast_forward_check=PASS。
- 执行：`git push origin 4e52e23f415f497997703482bea3096b92bb9691:refs/heads/main` rc=0。
- 推送后 ls-remote 回读：`refs/heads/main = 4e52e23f415f497997703482bea3096b92bb9691`；`refs/heads/merge/session-backup-gzip-20261207 = 4e52e23f415f497997703482bea3096b92bb9691`（一致）。
- 证据分支保留：`refs/heads/fix/session-backup-gzip-db-20261206-r2 = 7471ddd7f4712997233a8ded4c9447a1547ca905`；`refs/heads/prep/session-backup-gzip-mergeprep-20261207 = d9bc614d623be7260104ac35214c1eae290c3aa0`；原始 `fix/session-backup-gzip-db-20261206`（f938e18…）亦未删改。
- 回滚点（前提 main 全 SHA）：`dc74195cdfed473781b60b1f895a13bd3025b001`。回滚方式：`git push origin dc74195cdfed473781b60b1f895a13bd3025b001:refs/heads/main`（需强制场景按管控流程），本次未执行。
- 禁止项遵守：未部署、未本地打包、未重启生产控制器/容器、未改网关凭据、未打印密钥/token；只写合入分支与 main 的合入/报告提交。

## 裁决

PASS。session-backup gzip（gzip 压缩 + MANIFEST + KEEP=8 保留 + gzip 失败回退明文）已合入 main @ `4e52e23f415f497997703482bea3096b92bb9691`；全量 symdiff=0、定向三例 PASS、main 回读一致。报告分段：Seg0 `d52b7580…`、Seg1 `e7b23b06…`、Seg2 `8dccd9ff…` → 格式修正 `66ff0fe8…`/`76ed1e77…`/`badfe566…`、Seg3 `07db9e90…`、本段回读后完成。

SESSION-BACKUP-GZIP-MERGE-DONE
