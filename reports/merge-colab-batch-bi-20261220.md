# MERGE-COLAB-BI-DONE（colab-lab）

- Lane：`fix/merge-colab-batch-bi-20261220`
- Marker：`MERGE-COLAB-BI-DONE`（本 lane 已处理并交付报告；合入为 **HOLD**）
- 仓库：`stickland1101/colab-lab`
- 目标：`beta`（合入前/后均为 `a8628aa406dec2d0d9597be4e5ef099d77c77d17`；本 lane 未推送 beta）
- 源支：`fix/kaggle-push-filenotfound-20261220`（任务提示号 6893，头 `ed4611f6e4e83947750916d7943ff6484c03d632`）
- 隔离目录：`/work/colab-merge-bi-0803`（唯一后缀 `0803`；未在共享 `/work/colab-lab` 合入）
- 会话临时目录：`/tmp/lane-0803-01a290cb/`（会话专属后缀 `01a290cb`）

## 0. Gate0

| 检查 | 实测 | 判定 |
|---|---|---|
| 落点宿主 | `hostname` = `afbe9b6af194`（12 位 hex，**不单独作为沙箱证明**）；不等于控制面 `hcss-ecs-47d5` | 记录 |
| `/work` + 工作树正面证实 | `/work` 存在且 `test -w` 通过；隔离 clone `git rev-parse --is-inside-work-tree` → `true`，`git status` 正常 | PASS |
| remote 经 insteadOf 指向 broker | 全局 4 条 insteadOf（GitHub HTTPS / `git@github.com:` / CNB HTTPS / `git@cnb.cool:`）+ `credential.helper=!cred-git-helper`；未匿名克隆私仓、未直连 github | PASS |
| 磁盘 | `df -h /work` → overlay 108G，可用约 103G（≥ 20G） | PASS |
| 隔离 clone | `git clone https://github.com/stickland1101/colab-lab.git /work/colab-merge-bi-0803` → `rc=0`（经 broker rewrite） | PASS |

- 凭据走 capability/broker 通路，未回显、未落盘真实凭据。

## 1. 源支核验（合入前）

```text
$ git ls-remote origin refs/heads/beta refs/heads/main \
    refs/heads/fix/kaggle-push-filenotfound-20261220
a8628aa406dec2d0d9597be4e5ef099d77c77d17  refs/heads/beta
ed4611f6e4e83947750916d7943ff6484c03d632  refs/heads/fix/kaggle-push-filenotfound-20261220
2f16d16886bf9765b53e27245c3e960fae5a104a  refs/heads/main
LS_REMOTE_RC=0
```

| 检查 | 实测 |
|---|---|
| 祖先 | `git merge-base --is-ancestor <src> origin/beta` → `rc=1`（非祖先） |
| 独有/落后 | `git rev-list --left-right --count origin/beta...<src>` → `67	1`（beta 独有 67，源支独有 1；源支落后 beta 67） |
| merge-base | `2f16d16886bf9765b53e27245c3e960fae5a104a` |
| 独有提交 | `ed4611f fix(kaggle): ship bootstrap template and surface missing-file paths` |
| 净改动 | 8 文件 `+387 -28`：`harness/kaggle_autostart.py`、`harness/kaggle_lease.py`、`Dockerfile`、`docker/entrypoint.sh`、`docs/DEPLOY.md`、`.cnb.yml`、2 个测试文件 |
| 冲突预判 | `git merge-tree --write-tree origin/beta <src>` → `rc=0`，tree `2201f04e94ba7cd99dda56af291ffd0e4ca886d6`，**0 冲突** |

### 冒烟节查收 → **缺失**

```text
$ git diff --name-only origin/beta...<src> -- reports
（空）
$ git log --oneline origin/beta..<src> -- reports
（空）
$ git grep -l -I 'KAGGLE-PUSH-FIX-DONE' <src>
rc=1（marker 只在 commit message，不在树内）
```

- 源支独有提交未新增任何报告文件；commit message 仅列 `Tests: ...`（unit 测试清单），无冒烟命令/结果。
- 结论：代码本身可合（0 冲突），但按「缺冒烟不合」→ **不合入**。

## 2. 合入结果

- **未执行** `git merge` / `git push`。beta 头保持 `a8628aa`。
- 原因：源支无冒烟节（仅有 unit 测试清单），无法确认该 lane 已按交付口径完成；不合入是最小风险动作。

## 3. 冒烟（补充：在源支 `ed4611f` 上真跑，未合入）

说明：以下仅用于评估源支质量，**不替代**源支自己的冒烟节，也未在合后树运行。

pytest（源支改动涉及的 3 个测试文件）：

```text
$ python3 -m pytest -q -p no:cacheprovider \
    tests/test_kaggle_push_filenotfound_20261220.py \
    tests/test_kaggle_autostart.py tests/test_kaggle_lease.py
........................................................................ [ 58%]
....................................................                     [100%]
124 passed in 159.90s (0:02:39)
PYTEST_RC=0
```

`kaggle_autostart`（修改模块，启动/关键路径/接口真调用）：

```text
$ python3 -m harness kaggle-autostart --help
... --loop ... --loop-iterations ...
HELP_RC=0

$ python3 -m harness kaggle-autostart --dry-run --json \
    --state-dir /tmp/lane-0803-01a290cb/as1/state --lease-file .../kaggle-lease.json
{"action": "would_launch", "controller_alive": false, "controller_pids": [], ...}
ONCE_RC=0   # dry-run 只检查不拉起

$ python3 -m harness kaggle-autostart --dry-run --json --loop --loop-iterations 2 --interval 1 ...
LOOP_RC=0   # 2 轮，均输出 ALERT/JSON

# 单实例锁：后台 loop（3 轮）持锁，前台第二次调用：
[kaggle-autostart] another instance holds the lock; skip
SECOND_RC=0  FIRST_RC=0
```

`kaggle_lease`（修改模块，启动/接口真调用）：

```text
$ python3 -m harness kaggle-lease --help
KL_HELP_RC=0

$ python3 -m harness kaggle-lease --state-dir /tmp/lane-0803-01a290cb/kl-state status
{"now": ..., "leases": [], "started": 0, "budget": {...}, "secret_channel": "dataset", ...}
KL_STATUS_RC=0

$ python3 -c 'KernelBuilder(bootstrap_path=<missing>, root=...).build(...)'
CAUGHT FileNotFoundError errno= 2 filename= /tmp/lane-0803-01a290cb/no-such-bootstrap.py
STR: [Errno 2] bootstrap 不存在: '/tmp/lane-0803-01a290cb/no-such-bootstrap.py'
KL_BUILD_RC=0   # 期望异常被捕获，路径已随异常带出
```

## 4. 源支删除尝试

- **未尝试**。删除协议要求先证明源支 tip 已是目标分支实时 tip 的祖先；本 lane 未合入，不具备删除条件。
- 源支 `fix/kaggle-push-filenotfound-20261220`（`ed4611f`）保留。

## 5. beta 头与判定

- beta（`git ls-remote` 实测）：`a8628aa406dec2d0d9597be4e5ef099d77c77d17`（未变）。
- 合后冒烟/三态：**UNKNOWN**（未合入，未在合后树运行）。
- 合入判定：**HOLD / 未合入（缺源支冒烟节）**；冲突预判本身为 0 冲突。

## 6. 新问题

- 源支 `fix/kaggle-push-filenotfound-20261220`（任务 6893）有代码与测试，但**没有结算报告/冒烟节**；建议源 lane 补报告后再重跑本 merge 任务。
- 其他：无。

## 7. 结算

- 未推送 beta；仅推送本 lane 报告支 `fix/merge-colab-batch-bi-20261220`（含本报告）。
- marker `MERGE-COLAB-BI-DONE` 已写入本报告；`lane_notify`：`milestone`（`MERGE-COLAB-BI-HOLD`，seq 1），推送后 `done`。
- 源支保留，待补冒烟节后合入。
