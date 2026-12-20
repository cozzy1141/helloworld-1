# MERGE-COLAB-BK-DONE（colab-lab）

- Lane：`fix/merge-colab-batch-bk-20261220`
- Marker：`MERGE-COLAB-BK-DONE`
- 性质：merge 批 BK 重派（spawn 恢复探针 + 真任务；前序 6917/6920 spawn cancelled 零交付）
- 仓库：`stickland1101/colab-lab`
- 目标：`beta`（本 lane 合入前/后均为 `a8628aa406dec2d0d9597be4e5ef099d77c77d17`，未推送 beta）
- 隔离目录：`/work/colab-bk-20261220014116-12422`（唯一后缀 `20261220014116-12422`）
- 会话临时目录：`/tmp/colab-bk-20261220014116-12422`

## 0. Gate0

| 检查 | 实测 | 判定 |
|---|---|---|
| 落租约宿主 | `hostname` = `674f172874c5`（12 位 hex，**不单独作为沙箱证明**） | 记录 |
| `/work` + git 工作树 | `/work` 存在可写；隔离 clone `git rev-parse --is-inside-work-tree` → `true` | PASS |
| `/work/colab-lab` 是 git 仓 | `git status` / `git remote -v` 正常；`origin` = `https://github.com/stickland1101/colab-lab.git` | PASS |
| remote 经 insteadOf 指向 broker | 4 条 rewrite：GitHub HTTPS、`git@github.com:`、CNB HTTPS、`git@cnb.cool:`，均指向 `code.stickland.top` broker | PASS |
| 磁盘 | `df -h /work` → overlay 108G，可用 107G（≥ 20G） | PASS |
| 隔离 clone + fetch | 本地 clone 后 `origin` 设为 GitHub URL，经 insteadOf 重写到 broker；`git fetch origin beta + 候选支` → `rc=0` | PASS |

- 凭据走 capability/broker 通路，未回显、未落盘；未匿名直连 github.com 私仓。
- 本 clone 为 shallow（`git rev-parse --is-shallow-repository` → `true`）。按规则未执行 `--unshallow`；下文 beta 侧计数为可得历史下界，祖先/独有提交判定不受影响。

## 1. 候选逐支核验

`git ls-remote` 实测头：

```text
$ git ls-remote origin refs/heads/beta refs/heads/main \
    refs/heads/fix/merge-colab-batch-bi-20261220 \
    refs/heads/fix/kaggle-push-filenotfound-20261220
a8628aa406dec2d0d9597be4e5ef099d77c77d17  refs/heads/beta
2f16d16886bf9765b53e27245c3e960fae5a104a  refs/heads/main
83904bc4b8ec4ea5c1854ad1fafe1ddef86d620f  refs/heads/fix/merge-colab-batch-bi-20261220
ed4611f6e4e83947750916d7943ff6484c03d632  refs/heads/fix/kaggle-push-filenotfound-20261220
LS_REMOTE_RC=0
```

### 1.1 6912 `merge-colab-BJ` 报告支 → 支不存在，无可合

```text
$ git ls-remote origin 'refs/heads/fix/merge-colab-batch-bj-*'
（空，rc=0）
$ git ls-tree -r --name-only origin/beta reports/ | grep merge-colab-batch-b
reports/merge-colab-batch-ba-20261220.md
reports/merge-colab-batch-bb-20261220.md
reports/merge-colab-batch-bc-20261220.md
reports/merge-colab-batch-bd-20261220.md
reports/merge-colab-batch-bg-20261220.md
reports/merge-colab-batch-bh2-20261220.md
```

- 远端无 BJ 报告支，beta 中也无 BJ 报告；无内容可合。
- 非“已祖先 no-op”，是分支不存在，故未入清理清单。

### 1.2 6909 `merge-colab-BI` 报告支（`83904bc`）→ 继续 HOLD

```text
$ git merge-base --is-ancestor 83904bc a8628aa ; echo rc=$?
rc=1
$ git rev-list --left-right --count origin/beta...83904bc
0	1
$ git diff --stat origin/beta...83904bc
 reports/merge-colab-batch-bi-20261220.md | 134 +++++++++++++++++++++++++++++++
 1 file changed, 134 insertions(+)
```

- merge-base 即 beta 头 `a8628aa`；仅 1 个报告提交，非祖先。
- 该报告含补充冒烟节（第 3 节），但其结论为 HOLD，原因是依赖的 6893 源支缺结算报告/冒烟节。本 lane 复核 6893 后仍缺（见 1.3），故**继续 HOLD，不合入**。

### 1.3 6893 源支 `fix/kaggle-push-filenotfound-20261220`（`ed4611f`）→ 缺冒烟，不合

```text
$ git merge-base origin/beta ed4611f
2f16d16886bf9765b53e27245c3e960fae5a104a
$ git merge-base --is-ancestor ed4611f origin/beta ; echo rc=$?
rc=1
$ git rev-list --left-right --count origin/beta...ed4611f
1315	1
$ git diff --stat origin/beta...ed4611f
 .cnb.yml                                        |   1 +
 Dockerfile                                      |   4 +
 docker/entrypoint.sh                            |  28 ++++
 docs/DEPLOY.md                                  |  51 ++++----
 harness/kaggle_autostart.py                     |  86 ++++++++++++-
 harness/kaggle_lease.py                         |  28 +++-
 tests/test_kaggle_autostart.py                   |  55 ++++++++
 tests/test_kaggle_push_filenotfound_20261220.py | 162 ++++++++++++++++++++++++++++++++
 8 files changed, 387 insertions(+), 28 deletions(-)
$ git diff --name-only origin/beta...ed4611f -- reports
（空）
$ git grep -l -I 'KAGGLE-PUSH-FIX-DONE' ed4611f -- .
（空）; GREP_RC=1
```

- 独有提交仅 `ed4611f fix(kaggle): ship bootstrap template and surface missing-file paths`；commit message 只有 `Tests: ...` unit 测试清单，无冒烟命令/结果。
- 树内无报告文件，marker 只在 commit message，不在树内。
- 冲突预判（仅评估，未合入）：

```text
$ git merge-tree --write-tree origin/beta ed4611f
2201f04e94ba7cd99dda56af291ffd0e4ca886d6
MT_RC=0
```

- 0 冲突，但按「缺冒烟不合」→ **不合入**。

### 1.4 6917 / 6920 → 不合

- 任务标注 `spawn cancelled`、零交付、无内容可合；未执行 merge。

## 2. 合入结果

- **未执行** `git merge`，**未推送** beta。beta 头保持 `a8628aa406dec2d0d9597be4e5ef099d77c77d17`。
- 无候选满足合入条件：BI HOLD（依赖 6893 缺冒烟）、6893 缺冒烟、BJ 支不存在、6917/6920 cancelled。

## 3. 冒烟

- 本 lane 为纯报告改动（仅新增本报告），无源码改动，**无运行时冒烟**。
- 已执行的相关 CLI 校验：

```text
$ git ls-remote origin ...                  # rc=0，头见上文
$ git merge-base --is-ancestor ed4611f origin/beta   # rc=1，非祖先（预期）
$ git merge-tree --write-tree origin/beta ed4611f    # rc=0，0 冲突
$ git diff --name-only origin/beta...ed4611f -- reports  # 空，rc=0
$ git grep -l -I 'KAGGLE-PUSH-FIX-DONE' ed4611f -- .     # 空，rc=1，树内无 marker
```

- 合后冒烟三态：**UNKNOWN**（未合入，无合后树可跑）。

## 4. 源支删除尝试

- 未尝试：删除协议要求源支 tip 已是目标分支实时 tip 的祖先，本 lane 无合入分支。
- 403 清单：无（未发生删除请求）。
- 保留：`fix/kaggle-push-filenotfound-20261220`（`ed4611f`）、`fix/merge-colab-batch-bi-20261220`（`83904bc`）。

## 5. beta 头与判定

| 项 | 值 |
|---|---|
| beta 合前 | `a8628aa406dec2d0d9597be4e5ef099d77c77d17` |
| beta 合后 | `a8628aa406dec2d0d9597be4e5ef099d77c77d17`（未变） |
| 三态 | **UNKNOWN**（未合入） |
| 总判定 | **HOLD / 未合入** |

## 6. 新问题

- `fix/kaggle-push-filenotfound-20261220`（6893）有代码与测试，但**无结算报告/冒烟节**；建议源 lane 补报告与真冒烟后再重跑 merge。
- 6912 的 `merge-colab-BJ` 报告支在远端**不存在**；若应有交付，需重新推送或确认 cancelled。
- 其他：无。

## 7. 结算

- 仅推送本 lane 报告支 `fix/merge-colab-batch-bk-20261220`（一次）；未推送 main/beta。
- marker `MERGE-COLAB-BK-DONE` 已写入本报告；`lane_notify`：`milestone`（`MERGE-COLAB-BK-HOLD`），推送后 `done`。
- 源支均保留，待补冒烟/重推后处理。
