# MERGE-COLAB-BD-DONE（colab-lab）

- Lane：`fix/merge-colab-batch-bd-20261220`
- Marker：`MERGE-COLAB-BD-DONE`
- 仓库：`stickland1101/colab-lab`
- 目标：`beta`（合入前 `1b8195d0bcf2`；合入并推送后 `cf8d657b811d`）
- 隔离目录：`/work/colab-merge-20261219211544`（唯一时间戳后缀；未复用共享 checkout）
- 会话临时目录：`/tmp/lane-colab-merge-20261219211544/`

## 0. Gate0

| 检查 | 实测 | 判定 |
|---|---|---|
| hostname | `0cce0e110bf4`（12 位 hex，**不单独作为沙箱证明**） | 记录 |
| `/work` + 工作树正面证实 | `/work` 存在；`cd /work/colab-lab && git rev-parse --is-inside-work-tree` → `true`；`git status` → `## main...origin/main` | PASS |
| remote 经 insteadOf 指向 broker | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`；`git config --get-regexp insteadOf` 4 条（GitHub HTTPS / `git@github.com:` / CNB HTTPS / `git@cnb.cool:`）；未匿名直连 github.com | PASS |
| 磁盘 | `df -h /work` → overlay 108G，可用 107G（≥ 20G） | PASS |
| 隔离 clone | `git clone <broker-url> /work/colab-merge-20261219211544/repo`；全量取回 `refs/heads/*` 24 个远端分支 | PASS |

- 凭据走 capability broker，未回显、未落盘任何真实凭据。
- 会话迁移后上一隔离目录 `/work/colab-merge-20261219211030` 只剩 `.bridge-preserve`（`.git` 不在），本 lane 用新时间戳后缀重新 clone；共享 `/work/colab-lab` 未用于本 lane 的合入/推送操作。

## 1. 报告支核头、祖先、冒烟（合入前）

```text
$ git ls-remote origin refs/heads/beta refs/heads/fix/merge-colab-batch-bc-20261220 \
    refs/heads/fix/colab-beta-main-align2-20261219 refs/heads/fix/cleanup-colab5-20261219-fresh \
    refs/heads/fix/cleanup-colab19-20261220 refs/heads/fix/cleanup-colab16-20261220
1b8195d0bcf20964eb4f3f02aadb2fa9b21e87ca  refs/heads/beta
4738c1f2c00757b744132b44ab809717b0c94ea0  refs/heads/fix/cleanup-colab16-20261220
5a6421f24faef6283d2a9c9d280959fa6a7e4cd2  refs/heads/fix/cleanup-colab19-20261220
30476b045d581025c712482a9d260929c1df7bdb  refs/heads/fix/cleanup-colab5-20261219-fresh
2ce4126d10666ab1c53f4ca53d27bb4410fd2f90  refs/heads/fix/colab-beta-main-align2-20261219
c3c713b4915bb20a4e5e94f7a7a801080b947ee6  refs/heads/fix/merge-colab-batch-bc-20261220
```

| 源支 | 头 | 冒烟节 | beta 祖先（合入前） | 净改动 | 判定 |
|---|---|---|---|---|---|
| `fix/merge-colab-batch-bc-20261220` | `c3c713b` `MERGE-COLAB-BC-DONE` | 有，`冒烟判定：PASS`（pytest + CLI env-report/cred 真跑） | 非祖先；ahead=1 | `reports/merge-colab-batch-bc-20261220.md`（+125）仅报告 | **合入** |
| `fix/colab-beta-main-align2-20261219` | `2ce4126` `COLAB-BETA-MAIN-ALIGN2-DONE` | 有，§4 冒烟（pytest + CLI `--help`，rc=0） | 非祖先；ahead=2 | `reports/colab-beta-main-align2-20261219.md`（+133）仅报告 | **合入** |
| `fix/cleanup-colab5-20261219-fresh` | `30476b0` `CLEANUP-COLAB5-DONE` | 有，但仅 unit：`pytest tests/test_scheduler.py tests/test_supply_policy.py` | 非祖先；ahead=1 | `reports/cleanup-colab5-20261219.md` | **跳过（冲突）** |
| `fix/cleanup-colab19-20261220` | `5a6421f`，无 marker | **无冒烟节** | 非祖先；ahead=1 | `CLEANUP-COLAB19-20261220.md`（+24）仅报告 | **跳过（缺 marker/冒烟）** |
| `fix/cleanup-colab16-20261220` | `4738c1f`，无 marker | **无冒烟节**（`CLEANUP_REPORT.md` 仅一行扫描结论） | 非祖先；ahead=1 | `CLEANUP_REPORT.md` 仅报告 | **跳过（缺 marker/冒烟）** |

合入前 `git merge-tree --write-tree` 预检：

```text
fix/merge-colab-batch-bc-20261220   rc=0
fix/colab-beta-main-align2-20261219 rc=0
fix/cleanup-colab5-20261219-fresh   rc=1  CONFLICT (add/add): reports/cleanup-colab5-20261219.md
fix/cleanup-colab19-20261220        rc=0
fix/cleanup-colab16-20261220        rc=0
```

- `fix/cleanup-colab5-20261219-fresh`：beta 已有同名报告（blob `216f7ec`），add/add 冲突，按“冲突跳过”不合入。
- cleanup19 的“缺冒烟”与 BC 报告中的结论一致。

## 2. 合入结果

```text
$ git checkout -B beta origin/beta          # PRE=1b8195d
$ git merge --ff-only origin/fix/merge-colab-batch-bc-20261220
Updating 1b8195d..c3c713b
Fast-forward
 reports/merge-colab-batch-bc-20261220.md | 125 ++++++++++++++++++++++++++++++++
FF_RC=0

$ git merge --no-ff --no-edit origin/fix/colab-beta-main-align2-20261219
Merge made by the 'ort' strategy.
 reports/colab-beta-main-align2-20261219.md | 133 +++++++++++++++++++++++++++++
ALIGN_MERGE_RC=0

POST=cf8d657
```

- 合后 HEAD：`cf8d657b811d4a995f034185cf92ddaa3a273c00`。
- 冲突跳过清单：`fix/cleanup-colab5-20261219-fresh`（add/add，`reports/cleanup-colab5-20261219.md`）。实际合入过程 0 冲突。
- beta 推送（仅一次，首次即成功）：

```text
$ git push origin HEAD:beta
   1b8195d..cf8d657  HEAD -> beta
PUSH_BETA_RC=0

$ git ls-remote origin refs/heads/beta
cf8d657b811d4a995f034185cf92ddaa3a273c00  refs/heads/beta
```

## 3. 冒烟（合后）

模块：harness 主入口 / env 采集 / cred（本批仅报告文件，无代码改动；无前端改动）。

pytest 关键包：

```text
$ python3 -m pytest -q -p no:cacheprovider tests/test_harness_main.py tests/test_env_report.py tests/test_cred.py
2 failed, 32 passed in 23.82s
POSTMERGE_PYTEST_RC=1
```

- 失败为 `tests/test_env_report.py::CollectHostTest::test_keys_present`、`test_runtime_quirks_keys`：测试假设本机无 `/content`，实测 `content_dir_exists=True`。与 BC 报告记录的合前/合后基线（`2 failed, 32 passed`）完全一致，**非本批引入**。

CLI 真调用（会话专属临时目录，假值，不涉真实凭据）：

```text
$ python3 -m harness env-report --skip-net --quiet --out "$TMPD/env.json"
ENV_CLI_RC=3
schema=colab-lab/env_report/1
（rc=3 为代码文档化的“非 GPU runtime”退出码；CLI 真实启动并写出 env.json）

$ python3 -m harness cred --vault "$V" --key-file "$K" init      → CRED_INIT_RC=0
$ python3 -m harness cred --vault "$V" --key-file "$K" put smoke-entry --value fake-value --meta env=smoke → CRED_PUT_RC=0
$ python3 -m harness cred --vault "$V" --key-file "$K" get smoke-entry --mask → CRED_GET_RC=0
$ python3 -m harness cred --vault "$V" --key-file "$K" list      → CRED_LIST_RC=0
$ python3 -m harness cred --vault "$V" --key-file "$K" doctor    → CRED_DOCTOR_RC=0
```

冒烟判定：**PASS（带既有基线）**。三态：pytest `rc=1`（2 个既有宿主假设失败，与基线一致）；env-report `rc=3`（文档化非 GPU 退出码）；cred 全 `rc=0`。CLI 均真实启动并走关键路径；前端冒烟 N/A。

## 4. 源支删除尝试

| 源支 | 尝试 | 结果 |
|---|---|---|
| `fix/merge-colab-batch-bc-20261220` | `git push origin --delete fix/merge-colab-batch-bc-20261220` | `rc=0`，`- [deleted]` |
| `fix/colab-beta-main-align2-20261219` | `git push origin --delete fix/colab-beta-main-align2-20261219` | `rc=0`，`- [deleted]` |
| `fix/cleanup-colab5-20261219-fresh` | 未删 | 保留（冲突跳过，未合入） |
| `fix/cleanup-colab19-20261220` | 未删 | 保留（缺 marker/冒烟） |
| `fix/cleanup-colab16-20261220` | 未删 | 保留（缺 marker/冒烟） |

- 403/拒绝清单：**无**（两次删除均成功）。

## 5. 新问题

- 新问题：无（本节照实保留）。
- 观察：`fix/cleanup-colab5-20261219-fresh` 与 beta 已存在的 `reports/cleanup-colab5-20261219.md` 冲突；`fix/cleanup-colab19-20261220`、`fix/cleanup-colab16-20261220` 无 marker 且无冒烟节，按规则不合入。
- 观察：`tests/test_env_report.py::CollectHostTest` 两个失败依赖宿主是否存在 `/content`，建议后续改为按实际目录自适应。
- 环境：本会话发生一次迁移（旧租约传输中断），旧隔离 clone 只剩 `.bridge-preserve`，已用新唯一后缀重建；不影响本 lane 结论。

## 6. 结算

- beta 已推一次至 `cf8d657b811d`；`git ls-remote` 自核头与本地一致。
- `fix/merge-colab-batch-bd-20261220` 已推（本报告 + marker 提交）。
