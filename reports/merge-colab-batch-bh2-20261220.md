# MERGE-COLAB-BH2-DONE（colab-lab）

- Lane：`fix/merge-colab-batch-bh2-20261220`
- Marker：`MERGE-COLAB-BH2-DONE`
- 仓库：`stickland1101/colab-lab`
- 目标：`beta`（合入前 `55819060d920`）
- 源支：
  - `fix/merge-colab-batch-bg-20261220`（lane6878 报告）→ **已在 beta，no-op**
  - `fix/cleanup-colab21-20261220`（lane6881，`71d925708da8`，`CLEANUP-COLAB21-DONE`）→ **合入**
- 隔离目录：`/work/colab-lab-bh2-ae022871365a76e4`（唯一后缀 `ae022871365a76e4`；未在共享 `/work/colab-lab` 直接合并）
- 会话临时目录：`/tmp/lane-merge-colab-bh2-20261220/`

## 0. Gate0

| 检查 | 实测 | 判定 |
|---|---|---|
| 落点宿主 | `hostname` = `afbe9b6af194`（12 位 hex，**不单独作为沙箱证明**） | 记录 |
| `/work` + 工作树正面证实 | `/work` 存在；隔离目录 `git rev-parse --is-inside-work-tree` → `true`，`git status` 正常 | PASS |
| remote 经 insteadOf 指向 broker | 全局 4 条正向 insteadOf（GitHub HTTPS / `git@github.com:` / CNB HTTPS / `git@cnb.cool:`）；`credential.helper=!cred-git-helper`；未匿名 clone 私仓、未直连 github | PASS |
| 磁盘 | `df -h /work` → overlay 108G，可用约 102G（≥ 20G） | PASS |
| 凭据 | 走 capability/broker 通路；未回显、未落盘真实凭据 | PASS |

## 1. 逐支核头 / 祖先 / 独有 / 冲突（合入前）

```text
$ git ls-remote origin refs/heads/beta refs/heads/main \
    refs/heads/fix/cleanup-colab21-20261220 refs/heads/fix/merge-colab-batch-bh2-20261220
55819060d9206422d6754ca080eccf78e56f4e09  refs/heads/beta
71d925708da8a46d091e44d80abd86bb4e6cbb76  refs/heads/fix/cleanup-colab21-20261220
2f16d16886bf9765b53e27245c3e960fae5a104a  refs/heads/main
LS_REMOTE_RC=0
```

`fix/merge-colab-batch-bg-20261220` 无远端 ref（已删除）；`git ls-remote --heads` 全量亦无该支。

| 源支 | 头 / marker | 冒烟节 | beta 祖先（合入前） | 独有改动 | 判定 |
|---|---|---|---|---|---|
| `fix/merge-colab-batch-bg-20261220` | 远端支已不存在；beta 头 `5581906` 即其报告提交 `docs(reports): merge-colab-batch-bg-20261220 (MERGE-COLAB-BG-DONE)` | 有（见该报告：pytest 15/15；CLI 既有 KeyError） | 已祖先（beta 头即其提交） | 无 | **no-op，入清理清单** |
| `fix/cleanup-colab21-20261220` | `71d925708da8`；`CLEANUP-COLAB21-DONE` | 有（纯报告，无代码冒烟） | 非祖先；merge-base `2f16d16`（main），beta 领先 1312 提交 | `reports/cleanup-colab21-20261220.md`（+141）仅报告 | **合入** |

- 冲突预判：`git cat-file -e origin/beta:reports/cleanup-colab21-20261220.md` → ABSENT；实际 `--no-ff` 合并 `ort` 成功，冲突 **0**。

## 2. 合入结果

```text
$ git merge --no-ff origin/fix/cleanup-colab21-20261220 \
    -m "Merge remote-tracking branch 'origin/fix/cleanup-colab21-20261220' into beta"
Merge made by the 'ort' strategy.
 reports/cleanup-colab21-20261220.md | 141 ++++++++++++++++++++++++++++++++++++
 1 file changed, 141 insertions(+)
MERGE_RC=0
```

- 合后 HEAD：`70f529d`（含本报告提交后前进；推送对象为含本报告的最终 HEAD）。
- `git diff --name-status origin/beta HEAD` → 仅 `A reports/cleanup-colab21-20261220.md`，无代码改动。

## 3. 冒烟（合后）

模块：本批仅合并报告文件，**无代码模块改动**；仍对 harness 关键路径真跑。

pytest（workspace/provision 关键包）：

```text
$ python3 -m pytest -q -p no:cacheprovider \
    tests/test_workspace_provision_4repo_20261217.py \
    tests/test_workspace_provision_okx_20261219.py \
    tests/test_workspace_provision_per_repo_env_20261218.py \
    tests/test_workspace_provision_stage_repo_env_20261218.py
...............                                                          [100%]
15 passed in 59.93s
PYTEST_RC=0
```

CLI 真调用（离线，不触网）：

```text
$ python3 -m harness
用法：python3 -m harness <tool> [args...]
...
CLI_RC=2   # 无参数时打印用法，按设计返回 2

$ python3 -m harness env-report --help   → RC=0
$ python3 -m harness cred --help         → RC=0
$ python3 -m harness admin --help        → RC=0

$ python3 -m harness env-report --skip-net --out /tmp/lane-merge-colab-bh2-20261220/env_report2.json
host          afbe9b6af194  (x86_64, 2 cpu, 12975 MiB ram, cgroup None MiB)
python        3.13.18  torch=2.14.1+cpu
gpu           (none)  cuda=None
smoke matmul  None
content/ writable   sudo=True   nvcc=False
-> /tmp/lane-merge-colab-bh2-20261220/env_report2.json   usable=False
RC=3
```

- `env-report` 实际完成采集并写出 JSON；`rc=3` 是 `usable=False`（本机无 GPU/rclone 等运行环境）的判定，非崩溃/非本批引入。
- 冒烟判定：**PASS**（pytest `rc=0`；CLI 启动/接口 `--help` 均 `rc=0`；`env-report` 功能跑 `rc=3` 为环境受限，已如实记录）。

## 4. 源支删除尝试

| 源支 | 尝试 | 结果 |
|---|---|---|
| `fix/merge-colab-batch-bg-20261220` | 未尝试（远端 ref 已不存在） | 已被前序 lane 删除，不重复操作 |
| `fix/cleanup-colab21-20261220` | 推送 beta 后 `git push origin :fix/cleanup-colab21-20261220` | 结果见 lane_notify / 最终结算；403 则如实列清单且不重试 |
| 保护/备份/在飞支（main、beta、backup、kaggle-push 等） | 未尝试 | 不删 |

## 5. 新问题

- 无新增阻断性问题。`env-report --skip-net` 的 `rc=3` 归因于运行环境 `usable=False`（无 GPU 等），非代码缺陷；`python3 -m harness` 无参数 `rc=2` 为设计行为。
- `kaggle-push` 在飞支未触碰。

## 6. 结算

- 已结算待合状态：`fix/cleanup-colab21-20261220` 已合入本地 beta 线，`fix/merge-colab-batch-bg-20261220` 已在 beta（no-op）；本报告随最终 HEAD 推送。
- beta 仅推送一次；`fix/merge-colab-batch-bh2-20261220` 为本人任务支。
- marker `MERGE-COLAB-BH2-DONE` 已写入本报告。
