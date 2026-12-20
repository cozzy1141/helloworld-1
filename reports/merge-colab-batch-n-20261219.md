# MERGE-COLAB-BATCH-N-20261219：kaggle shaping 复核报告合入 beta

- marker：`MERGE-COLAB-BATCH-N-DONE`
- 仓库：`stickland1101/colab-lab`
- 源分支：`fix/colab-kaggle-shaping-verify2-20261219` @ `7ceed323d4ccf4475a56cf99ea099fb568a5e5f9`
- 目标：`beta`，合并前 `b1a242c474c94534ec59952f097ee4c25afc575e`
- 合并提交：`443c88ba7a7862ee36377587bca0d21061580a58`
- 隔离目录：`/work/colab-merge-n-20261219-005045`
- 会话临时目录：`/tmp/lane-merge-colab-n/`

## 0. Gate0

| 检查 | 实测 |
|---|---|
| hostname | `bb6a8bee2929`（12 位 hex，非 `hcss-ecs-47d5`） |
| `/work` | 存在且可写；目标仓 `/work/colab-lab` 为 git 工作区（`git rev-parse --is-inside-work-tree` = `true`），12 位 hex 主机名未单独作为沙箱证据 |
| 磁盘 | `overlay 108G ... 105G avail`（>20G，未拒绝开工） |
| insteadOf | 隔离 clone 内含 `https://github.com/`、`git@github.com:` → `https://code.stickland.top/v1/cred/v1/git/git/github/`，以及 `cnb.cool` 同类 rewrite |
| 凭据 | `credential.helper !cred-git-helper`（capability 注入）；本报告不含任何凭据值 |
| 隔离 | 独立 clone + 独立 `/tmp` 会话目录；未在共享 checkout 上改动 |

结论：Gate0 **PASS**，未 BLOCKED。

## 1. 合并前核验（ls-remote 为准）

```
$ git ls-remote origin refs/heads/beta refs/heads/fix/colab-kaggle-shaping-verify2-20261219
b1a242c474c94534ec59952f097ee4c25afc575e  refs/heads/beta
7ceed323d4ccf4475a56cf99ea099fb568a5e5f9  refs/heads/fix/colab-kaggle-shaping-verify2-20261219
```

- 祖先/独有：`merge-base(beta, src) = b1a242c`；源支相对 beta **独有 1 个提交**（`7ceed32`），beta 相对源支独有 **0 个提交**。
- 内容：`git diff --name-status beta..src` 仅 `A reports/kaggle-shaping-verify2-20261219.md`（+151 行），本批只合报告文件，无代码改动。
- 冒烟查收：源支报告记录 shaping 72h 回测两周期 `min online=3`、空窗 0；pytest 子集 47 passed；CLI status `rc=0`，`smoke-list` 因 token 缺失 `rc=3`（生产项 UNKNOWN）。
- 冲突预判：该文件在 beta 不存在，属新增文件；6394 colab 整提集成在飞，若其同样新增此路径才会冲突，届时按任务要求跳过报告文件。本次 `ort` 合并 **无冲突**。

## 2. 合并与推送

```
$ git merge --no-ff -m 'merge: fix/colab-kaggle-shaping-verify2-20261219@7ceed32 into beta (batch N)' \
    origin/fix/colab-kaggle-shaping-verify2-20261219
Merge made by the 'ort' strategy.
 reports/kaggle-shaping-verify2-20261219.md | 151 +++++++++++++++++++++++++++++
 1 file changed, 151 insertions(+)
 create mode 100644 reports/kaggle-shaping-verify2-20261219.md
merge_rc=0
```

beta 只 push 一次：

```
$ git push origin beta:beta
   b1a242c..443c88b  beta -> beta
push_rc=0
```

推送后自核：

```
$ git ls-remote origin refs/heads/beta
443c88ba7a7862ee36377587bca0d21061580a58  refs/heads/beta
```

## 3. 合并后冒烟（真跑，非仅 unit/build）

### 3.1 pytest 相关子集

```
$ python3 -m pytest -q tests/test_kaggle_stagger_sim.py tests/test_kaggle_stagger_plan_20261218.py \
    tests/test_kaggle_shaping_conflict_20261218.py tests/test_kaggle_stagger_phase_20261215.py \
    tests/test_kaggle_stagger.py tests/test_kaggle_lead_stagger_20261215.py
47 passed in 479.37s (0:07:59)
pytest_rc=0
```

结果：**PASS**。

### 3.2 CLI status 真执行

模块 `harness/kaggle_lease.py`：

```
$ python3 harness/kaggle_lease.py --state-dir /tmp/lane-merge-colab-n/state \
    --lease-file /tmp/lane-merge-colab-n/lease.json status
status_rc=0
```

关键输出（脱敏，无凭据）：

```
"stagger": {"enabled": true, "desync": true, "expiry_override": true,
            "min_push_gap_s": 14400,
            "accounts": {"balsercamps": {"effective_interval_s": 14400,
              "slot_phase_s": [0, 14400, 28800, 43200, 57600],
              "gate_reason": "cold_start"}}}
```

结果：**PASS**（进程真实启动并返回完整 JSON 快照）。

### 3.3 三态

| 项 | 状态 | 证据 |
|---|---|---|
| pytest 子集 | **PASS** | 47 passed，rc=0 |
| CLI status | **PASS** | rc=0，stagger 快照完整 |
| Kaggle 生产 API / 生产回测 | **UNKNOWN** | `smoke-list` rc=3，stderr：`账号 balsercamps 的 token 文件不可用，跳过只读冒烟`；无生产 token，未冒充 PASS |

本批仅新增报告文件，未修改代码模块；上述冒烟按任务要求执行。

## 4. 源支清理

```
$ git push origin --delete fix/colab-kaggle-shaping-verify2-20261219
 - [deleted]         fix/colab-kaggle-shaping-verify2-20261219
delete_rc=0
```

结果：**删除成功**（源支已完全合入 beta）。

## 5. 新问题

无。

## 6. 结论

1. 报告支 `7ceed32` 已以 merge commit `443c88b` 合入 beta，内容仅新增 shaping 复核报告。
2. beta 新头 `443c88b` 经 `ls-remote` 自核一致，beta 仅 push 一次。
3. 合并后 pytest 子集与 CLI status 均 PASS；生产回测因 token 缺失保持 **UNKNOWN**。
4. 源支已删除。
