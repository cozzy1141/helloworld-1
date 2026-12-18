# MERGE-COLAB-BATCH-G-20261219：批 G 合入 beta（逐支核头 + 祖先）

- 分支：`fix/merge-colab-batch-g-20261219`
- Marker：`MERGE-COLAB-BATCH-G-DONE`
- 性质：merge 类（目标 `beta`）；逐支核头/祖先/冒烟后**无一支需要合并**（均已是 beta 祖先），未直推 `main`，未部署/重启。
- 仓库：`stickland1101/colab-lab`
- 隔离 worktree：`/tmp/wt-batchg-1797618179-20805`（唯一后缀 `batchg-1797618179-20805`，未复用共享 checkout）
- 会话临时目录：`/tmp/lane-batchg-1797618179-20805/`（冒烟原文均落此）
- 轮次：checkpoint 开始 `2026-12-18T18:22:59Z`；本报告约 `18:25Z`（<30 分钟）

## Gate0

| 检查 | 实测 |
|---|---|
| hostname | `7aca8f1dc8ea`（非 `hcss-ecs-47d5`） |
| `/work` | 存在（`drwxr-xr-x 9 root root ... /work`） |
| `/work/colab-lab/.git` | 正面核到：`drwxr-xr-x 8 root root ... /work/colab-lab/.git` |
| 磁盘 | `df -h /work`：`overlay 108G 3.6G 105G 4% /`（可用 105G > 20G） |
| remote.origin.url | `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`（broker/capability 形） |
| insteadOf | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/`；同前缀另覆盖 `git@github.com:`；另见 cnb 两条 |

结论：Gate0 通过，未 BLOCKED。未做匿名 clone（`.git` 已在；隔离 worktree 由现有仓创建）。

## ls-remote 复核（合并前原文，含目标相关支）

```
bb2dd012d1391dd273deaa06afab97085e2f3bfa	refs/heads/beta
3e04b0cb24bdf4f928c0c09eaf42a7f782798689	refs/heads/fix/colab-harness-cred-entry-20261218
a1fbc8e9e267fb67a582d70929deb194ff1bdfcf	refs/heads/fix/colab-harness-cred-module-20261218
22d3a7678cff736edb1c1de7bf59a8ef0dd12319	refs/heads/fix/workspace-sync-newapi-outage-20261215
3c48de8731dbd8ce7960b99320d4b6074471e851	refs/heads/fix/workspace-sync-source-missing-20261218
```

## 逐支核头 + 祖先

| 任务支 | 期望头 | ls-remote 实测 | 裁决 |
|---|---|---|---|
| harness cred 模块入口（6212） | `3e04b0c` | `fix/colab-harness-cred-entry-20261218` = `3e04b0c` | 头对，进入祖先核验 |
| 同上，其余含 cred/harness 的支 | `3e04b0c` | `fix/colab-harness-cred-module-20261218` = `a1fbc8e` | 头对不上，**UNKNOWN 跳过** |
| `fix/workspace-sync-newapi-20261218` | `3c48de8` | 该名字的支不存在；同族 `fix/workspace-sync-source-missing-20261218` = `3c48de8` | 按头匹配到 source-missing |
| 同上，其余 workspace-sync 支 | `3c48de8` | `fix/workspace-sync-newapi-outage-20261215` = `22d3a76` | 头对不上，**UNKNOWN 跳过** |

祖先核验原文：

```
$ git merge-base --is-ancestor 3e04b0cb24bdf4f928c0c09eaf42a7f782798689 origin/beta
rc=0
$ git rev-list --count 3e04b0cb24bdf4f928c0c09eaf42a7f782798689..origin/beta
7
$ git merge-base --is-ancestor 3c48de8731dbd8ce7960b99320d4b6074471e851 origin/beta
rc=0
$ git rev-list --count 3c48de8731dbd8ce7960b99320d4b6074471e851..origin/beta
20
$ git rev-parse origin/beta
bb2dd012d1391dd273deaa06afab97085e2f3bfa
```

- `3e04b0c`：rc=0，已是 beta 祖先 → no-op，入清理清单。
- `3c48de8`：rc=0，已是 beta 祖先 → no-op，入清理清单。
- 因此本次无 merge commit、无冲突；不存在“冲突跳过”的合入支。

## 冒烟（命令 + 结果原文）

在隔离 worktree（beta 代码树）执行，日志在 `/tmp/lane-batchg-1797618179-20805/`：

```
$ python3 -m harness env-report --help
usage: env_report.py [-h] [--out OUT] [--quiet] [--skip-net]

collect environment evidence

options:
  -h, --help  show this help message and exit
  --out OUT
  --quiet
  --skip-net
rc=0
```

```
$ python3 -c "import harness, harness.cred, harness.env_report; print(harness.__file__)"
/tmp/wt-batchg-1797618179-20805/harness/__init__.py
rc=0
```

```
$ python3 -m pytest -q tests/test_harness_main.py tests/test_gitcred_capability.py tests/test_gitcred_dead_lease_20261218.py tests/test_workspace_provision_per_repo_env_20261218.py
....................................................                     [100%]
52 passed in 3.03s
rc=0
```

## 源支删除

- 本次无合入支（均为 no-op），未执行删除；`3e04b0c`、`3c48de8` 入清理清单。
- `a1fbc8e`、`22d3a76` 头不匹配，标 UNKNOWN，不动。

## 推送 / beta 新头

- 单次 push：`git push origin HEAD:beta HEAD:fix/merge-colab-batch-g-20261219`（同时交付本报告与 marker；不推 `main`）。
- 推送前 beta：`bb2dd012d1391dd273deaa06afab97085e2f3bfa`。
- 推送后 beta 新头 = 本报告提交（见 `lane_notify` done 事件的 `commit` 字段）。

## 新问题

- 无新增阻塞问题。
- 非阻塞观察：`fix/colab-harness-cred-module-20261218`（`a1fbc8e`）与 `fix/workspace-sync-newapi-outage-20261215`（`22d3a76`）头与任务期望不符，已按规则标 UNKNOWN 跳过；任务所写 `fix/workspace-sync-newapi-20261218` 在远端不存在，匹配头落在 `fix/workspace-sync-source-missing-20261218`。

## 结算

- Gate0 通过；逐支核头 2 组，头匹配 2 支；祖先核验 2/2 rc=0；合入 0、冲突 0、no-op 2。
- 冒烟：CLI rc=0、真导入 rc=0、pytest `52 passed` rc=0。
- 单次 push 后 beta 含本报告与 marker；未推 `main`，未删除源支。

MERGE-COLAB-BATCH-G-DONE
