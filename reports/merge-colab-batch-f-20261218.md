# MERGE-COLAB-BATCH-F-20261218：kaggle-proactive-reclaim@a9e2b51 合入 beta（已祖先，no-op）

- 分支：`fix/merge-colab-batch-f-20261218`
- Marker：`MERGE-COLAB-BATCH-F-DONE`
- 性质：merge 类（合入目标 `beta`）；未直推 `main`，未删除任何分支，未部署/重启。
- 仓库：`stickland1101/colab-lab`
- 源分支：`fix/kaggle-proactive-reclaim-20261218@a9e2b51dec1ab98f602b4c3530eb9af1359cd756`（6203）
- 目标 `beta` 起点/终点：`bb2dd012d1391dd273deaa06afab97085e2f3bfa`（批 D 合入后）
- 隔离目录：`/tmp/colab-batch-f-keeper2333/colab-lab`（全套 clone，不改共享 checkout）
- 会话临时目录：`/tmp/colab-batch-f-keeper2333/`
- 批次边界：本批只合 6203 kaggle proactive reclaim，不合其他在飞分支。

## Gate0

| 检查 | 实测 |
|---|---|
| hostname | `1844bb7872ad`（执行容器 ID；workspace 控制面 `control_host=hcss-ecs-47d5`，同批 D 判法，未单独据此判沙箱） |
| `/work` | 存在；`df -h /work` → 可用 `104G`（>20G 门槛，未拒绝） |
| 目标 checkout | `/work/colab-lab`：`git rev-parse --show-toplevel` → `/work/colab-lab` |
| origin | `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git` |
| insteadOf | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof` 覆盖 `https://github.com/` 与 `git@github.com:`；另有 cnb 同形 rewrite |
| credential helper | `!cred-git-helper` |
| capability 绑仓 | `BRIDGE_CRED_LEASE=lease-cred-colab-lab-20261216`（colab-lab 专属租约） |
| 共享 checkout | `/work/colab-lab/.git/index.lock` 存在且有其他 git 进程在跑；未触碰、未删除，全部操作在隔离 clone 内 |

结论：Gate0 通过，未 BLOCKED，未零写退出。

## ls-remote（合并前）

`git ls-remote origin refs/heads/beta refs/heads/fix/kaggle-proactive-reclaim-20261218 refs/heads/fix/merge-colab-batch-f-20261218`：

```text
bb2dd012d1391dd273deaa06afab97085e2f3bfa	refs/heads/beta
a9e2b51dec1ab98f602b4c3530eb9af1359cd756	refs/heads/fix/kaggle-proactive-reclaim-20261218
```

- 目标支头与任务给定 `a9e2b51` 一致；beta 与任务给定 `bb2dd01` 一致。
- `fix/merge-colab-batch-f-20261218` 尚不存在（无旧检查点）。

## 祖先核

```text
$ git merge-base --is-ancestor a9e2b51 origin/beta; echo $?
0
$ git merge-base a9e2b51 origin/beta
a9e2b51dec1ab98f602b4c3530eb9af1359cd756
```

- `a9e2b51` 已是 `beta@bb2dd01` 的祖先 → 按任务要求 **no-op**。
- 引入点：`4e5f595 Merge branch 'fix/kaggle-proactive-reclaim-20261218' into beta`（早于批 D）。
- `git branch -r --contains a9e2b51` → `origin/beta`、`origin/fix/kaggle-proactive-reclaim-20261218`、`origin/fix/merge-colab-batch-d-20261218`。

## Merge

```bash
git checkout -b beta origin/beta            # HEAD bb2dd01
git merge --no-ff --no-edit \
  -m "Merge fix/kaggle-proactive-reclaim-20261218 (a9e2b51) into beta" a9e2b51
# Already up to date.
```

- 结果：`Already up to date.`，HEAD 仍为 `bb2dd01`，未产生 merge commit。
- 冲突：0；无跳过项。
- 本支 `fix/merge-colab-batch-f-20261218` 基于 `bb2dd01`，仅新增本报告提交。

## 冒烟（真实入口，非仅 unit）

环境：`Python 3.13.18`，隔离目录 `/tmp/colab-batch-f-keeper2333/colab-lab`。

### 1) 统一入口分发

```text
$ python -m harness
用法：python3 -m harness <tool> [args...]
可用工具：
  admin
  bridge-executor
  deploy-cf
  env-report
  bench
  login-start
  login-finish
  probe
  run-remote
  gpu-run
  waf
  cred
  vault-backup
  proxy
  kaggle-lease
  kaggle-autostart
  modelscope-lease
各工具也可直接跑：python3 harness/<tool>.py [args...]
rc=2
```

（无参数走 usage 分支，rc=2 为既定行为；分发入口可用。）

### 2) env-report 真实采集

```text
$ python -m harness env-report --skip-net --quiet --out /tmp/colab-batch-f-keeper2333/env-smoke.json
rc=3
```

```text
json_ok schema= colab-lab/env_report/1 host= 1844bb7872ad verdict= {'gpu_name': None, 'is_gpu_runtime': False, 'torch_cuda_ok': False, 'usable': False}
```

（JSON 已落盘且可解析；rc=3 是“非 GPU runtime”的既定判定，不是崩溃。）

### 3) cred doctor

```text
$ python -m harness cred doctor
[info ] master_key  无密钥文件（口令模式）
[warn ] vault       /tmp/.config/colab-lab/vault.json 还不存在
rc=0
```

### 4) probe 入口参数面

```text
$ python -m harness probe --help
usage: probe_assign.py [-h] [--token TOKEN] [--token-file TOKEN_FILE]
                       [--accelerator ACCELERATOR] [--list-only] [--allocate]
                       [--out OUT]

read-only probe of Colab /tun/m/*

options:
  -h, --help            show this help message and exit
  --token TOKEN         OAuth access token（或 COLAB_TOKEN）
  --token-file TOKEN_FILE
  --accelerator ACCELERATOR
                        T4=免费档 / L4、A100=付费档
  --list-only           只列现有分配（默认行为）
  --allocate           真的发起分配；会在账号上留下一个 runtime
  --out OUT
rc=0
```

### 5) unit 佐证（不单独计为冒烟）

```text
$ python -m pytest tests/test_harness_main.py -q
.......                                                                  [100%]
7 passed in 0.70s
```

## 结算

- 祖先核：`a9e2b51` 已祖先 → no-op；beta 未移动（`bb2dd01` 保持不变）。
- 冲突：0，无跳过。
- 推送：beta 一次（no-op）+ 本支一次。
- 新问题：无。
