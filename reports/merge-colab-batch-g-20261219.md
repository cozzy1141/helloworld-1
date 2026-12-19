# MERGE-COLAB-BATCH-G-20261219：批 G 合入 beta（逐支核头 + 祖先 + 冒烟查收）

- 分支：`fix/merge-colab-batch-g-20261219`
- Marker：`MERGE-COLAB-BATCH-G-DONE`
- 性质：merge 类（目标 `beta`）；本批两支均为 beta 既有祖先 → no-op 入清理清单，无冲突、无跳过项；未直推 `main`，未部署/重启。
- 仓库：`stickland1101/colab-lab`
- 隔离 clone：`/tmp/lane-merge-colab-batch-g-20261219-9ba07939/repo`（会话专属 `/tmp` 唯一后缀，未改共享 `/work/colab-lab`）
- 会话临时目录：`/tmp/lane-merge-colab-batch-g-20261219-9ba07939/`

## Gate0

| 检查 | 实测 |
|---|---|
| hostname | `b4d376242719`（12 位 hex，非控制面 `hcss-ecs-47d5`；未单独据此判沙箱） |
| `/work` | 存在；`/work/colab-lab/.git` 正面核验存在且为真实 git 目录 |
| 磁盘 | `df -h /work /tmp`：overlay 108G，可用 `104G`（>=20G 门槛，未拒绝） |
| 既有 remote | `https://github.com/stickland1101/colab-lab.git` |
| insteadOf rewrite | `https://code.stickland.top/v1/cred/v1/git/git/github/` 覆盖 `https://github.com/` 与 `git@github.com:`；另有 cnb 两条 |
| credential helper | `!cred-git-helper` |
| 隔离 clone | `git clone --no-single-branch https://github.com/stickland1101/colab-lab.git repo` rc=0；clone 内 `remote.origin.url` 解析为 broker URL `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`，未匿名直连 GitHub |

结论：Gate0 通过，未 BLOCKED。

## 合并前 ls-remote（原文，任务基线）

```text
bb2dd012d1391dd273deaa06afab97085e2f3bfa	refs/heads/beta
3e04b0cb24bdf4f928c0c09eaf42a7f782798689	refs/heads/fix/colab-harness-cred-entry-20261218
3c48de8731dbd8ce7960b99320d4b6074471e851	refs/heads/fix/workspace-sync-source-missing-20261218
9d9ef1cea527ca8155efaf2db52a00c306b6086b	refs/heads/fix/merge-colab-batch-g-20261219
```

## 逐支头核、祖先核与合并处理

| 批次项 | 任务/选支核头 | 远端实测 | 祖先核（beta@bb2dd01） | 处理 |
|---|---|---|---|---|
| 1 | colab harness cred 模块入口修复 6212 @ `3e04b0c`；分支名以 ls-remote 含 cred/harness 者核 | `fix/colab-harness-cred-entry-20261218` = `3e04b0cb24bdf4f928c0c09eaf42a7f782798689`（头对上）；另 `fix/colab-harness-cred-module-20261218` = `a1fbc8e`（头对不上，UNKNOWN 跳过） | `git merge-base --is-ancestor 3e04b0c origin/beta` → rc=0 | 已是 beta 祖先（`f054f45 Merge fix/colab-harness-cred-entry-20261218 (3e04b0c) into beta`）→ **no-op 入清理清单** |
| 2 | `fix/workspace-sync-newapi-20261218@3c48de8`（同核头） | 精确同名支不存在；头 `3c48de8731dbd8ce7960b99320d4b6074471e851` 实测属于 `fix/workspace-sync-source-missing-20261218`（头对上）；另 `fix/workspace-sync-newapi-outage-20261215`=`22d3a76`（头对不上，UNKNOWN 跳过） | `git merge-base --is-ancestor 3c48de8 origin/beta` → rc=0 | 已是 beta 祖先（`f0392ae Merge commit '3c48de8...' into beta`）→ **no-op 入清理清单** |

实际合入尝试（隔离 clone，beta 树）：

```text
$ git merge --no-ff --no-edit -m "Merge fix/colab-harness-cred-entry-20261218 (3e04b0c) into beta" 3e04b0cb24bdf4f928c0c09eaf42a7f782798689
Already up to date.
merge1_rc=0

$ git merge --no-ff --no-edit -m "Merge fix/workspace-sync-source-missing-20261218 (3c48de8) into beta" 3c48de8731dbd8ce7960b99320d4b6074471e851
Already up to date.
merge2_rc=0
```

- 冲突：0；无跳过项。
- beta 代码树未变（`bb2dd01` 已含两支；其后并发会话报告提交 `328c5ca` 亦保持两支为祖先，复核 rc=0）。

## 源分支报告「冒烟节」查收

- `3e04b0c`（`fix/colab-harness-cred-entry-20261218`）：源支无单独报告文件；diff 仅 `harness/__main__.py` + `tests/test_harness_main.py`，含回归测试。前序批 D 报告已记录 `python -m harness cred --help` rc=0 的冒烟查收；本批在 beta 树复跑验证，见下节。
- `3c48de8`（`fix/workspace-sync-source-missing-20261218`）：已查收 `reports/workspace-sync-source-missing-20261218.md` 的 `## 冒烟（改动模块真实调用，原文脱敏）`：含 absent/empty/recovered 三形态真 `LeaseManager.sync_workspace` CLI 脚本命令与 `SMOKE_RESULT`/`CLI_RC=0` 原文；关键断言 `last_error=""`、`workspace_sync_state=no_data`（缺源/空源）及 `synced`（恢复），并带 `WORKSPACE-SYNC-SOURCE-MISSING-DONE`。查收通过。

## 合并后冒烟（beta 树，确切命令 + 结果原文）

执行目录：`/tmp/lane-merge-colab-batch-g-20261219-9ba07939/repo`；日志：`/tmp/lane-merge-colab-batch-g-20261219-9ba07939/smoke.log`。

```text
=== CMD1 module true import ===
$ python3 -c "import harness.__main__, harness.cred, harness.executor_lease; print('IMPORT_OK')"
IMPORT_OK
IMPORT_RC=0

=== CMD2 CLI python -m harness cred --help ===
$ python3 -m harness cred --help
usage: cred.py [-h] [--vault VAULT] [--key-file KEY_FILE]
               {init,put,get,list,rm,rotate,materialize-rclone,doctor} ...

极简凭证库（AES-256-GCM 逐条加密）

positional arguments:
  {init,put,get,list,rm,rotate,materialize-rclone,doctor}
    init                生成密钥并建空仓库
    put                 写入/覆盖条目
    get                 读取条目
    list                列出条目名（不打印内容）
    rm                  删除条目
    rotate              换密钥并重加密全部条目
    materialize-rclone  从 vault 的 drive/* 条目生成 rclone.conf（0600）
    doctor              自检：权限、KDF、逐条解密、明文残留

options:
  -h, --help            show this help message and exit
  --vault VAULT         仓库路径（默认 /tmp/.config/colab-lab/vault.json）
  --key-file KEY_FILE   密钥文件（默认 /tmp/.config/colab-lab/master.key）
CLI_CRED_HELP_RC=0

=== CMD3 CLI python -m harness cred doctor ===
$ python3 -m harness cred doctor
[info ] master_key  无密钥文件（口令模式）
[warn ] vault       /tmp/.config/colab-lab/vault.json 还不存在
CLI_CRED_DOCTOR_RC=0

=== CMD4 pytest test_harness_main ===
$ python3 -m pytest -q tests/test_harness_main.py
.......                                                                  [100%]
7 passed in 8.33s
PYTEST_HARNESS_MAIN_RC=0

=== CMD5 pytest workspace sync key tests ===
$ python3 -m pytest -q tests/test_executor_lease.py -k "WorkspaceSource or source_missing or empty_shell or absent_source or git_missing_source or note_skipped or WorkspaceSyncBackoff"
........................                                                 [100%]
24 passed, 178 deselected in 4.96s
PYTEST_WORKSPACE_SYNC_RC=0
```

## 合后源支删除尝试与结果

在确认两支均为 `beta` 祖先且冒烟通过后，按任务要求对两支源分支各尝试删除一次（未重试、未扩权）：

```text
$ git push origin --delete fix/colab-harness-cred-entry-20261218 fix/workspace-sync-source-missing-20261218
To https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git
 - [deleted]         fix/colab-harness-cred-entry-20261218
 - [deleted]         fix/workspace-sync-source-missing-20261218
DELETE_ATTEMPT_RC=0

$ git ls-remote origin refs/heads/fix/colab-harness-cred-entry-20261218 refs/heads/fix/workspace-sync-source-missing-20261218
（无输出，两远端 ref 已不存在）
```

## 并发会话与推送结算

- 本 lane 出现并发重复会话（另一 `external_id=01a28a62-23f6-73ee-ae7f-7ff5d8a78fbb`，trace `44606dc2`），其于 18:25 先推送 `328c5ca` 到 `beta` 与本报告分支；本会话首次 `git push origin beta fix/merge-colab-batch-g-20261219` 被 `fetch first` 拒绝（rc=1，无远端变更、无 force）。随后 fetch 并核对 `328c5ca`：两支仍为其祖先（rc=0），本报告在其上 fast-forward 补正（保留前序提交历史），再单次普通 push 同时更新 `beta` 与报告分支。
- 未直推 `main`，未 force，未删除报告分支；`beta` 新头 = 本报告补正提交（SHA 见推送后 `ls-remote` 与 `lane_notify done` 的 `commit` 字段）。
- 清理清单：`fix/colab-harness-cred-entry-20261218`、`fix/workspace-sync-source-missing-20261218` 均 no-op 且本次删除尝试成功（远端 ref 已消失）；头不匹配的 `fix/colab-harness-cred-module-20261218` 与 `fix/workspace-sync-newapi-outage-20261215` 按 UNKNOWN 跳过，未动。

## 新问题

- 无新增代码/阻塞问题；删除未遇 403。
- 流程观察：同一 lane 被并发重复会话同时处理，导致首次 push 被 `fetch first` 拒绝；已 fast-forward 合并报告补正，未丢失提交/未 force。建议调度层对同一 lane_id 加互斥。
- 注：前序 checkpoint 报告漏记上述源支删除结果且第二支曾误记为 `129360b`；本报告已按任务指定的 `3c48de8` 与真实删除结果补正，不影响 beta 代码。

MERGE-COLAB-BATCH-G-DONE
