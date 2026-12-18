# Merge colab beta preflight report (2026-12-18)

- 分支：`fix/merge-colab-preflight-20261218`
- Marker：`MERGE-COLAB-PREFLIGHT-20261218-DONE`
- 性质：beta 合并 + 报告。未部署、未重启、未改配置、未删除源分支。
- 仓库：`stickland1101/colab-lab`（`origin` 经 broker `code.stickland.top` 重写）

## Gate0

| 检查 | 实测 |
|---|---|
| hostname | `0781f5da3ef9`（12 位 hex，非控制面 `hcss-ecs-47d5`；未单独据此判沙箱） |
| `/work` | 存在（`drwxr-xr-x 14 root root 4096`） |
| 目标仓 checkout | `/work/colab-lab` 可达，`git rev-parse --show-toplevel` 正常 |
| 磁盘 | `/work` 可用 104G（>20G 门槛） |
| 凭据 | `url.https://code.stickland.top/...github/.insteadOf` 已覆盖 `https://github.com/`，无需补 rewrite |

结论：Gate0 正面条件满足，继续。

## 合并前核对（ls-remote）

| ref | 远端实测 | 期望 |
|---|---|---|
| `refs/heads/beta` | `b52773cf5e86707a4e2089c4d21a9a2a0a4fb254` | `b52773c` |
| `refs/heads/fix/colab-beta-promote-preflight-20261218` | `70bcbdff8c56e412263b13569baffbd90d3099e0` | `70bcbdf` |
| `refs/heads/main` | `d61da98f3642e8a68e3d2792d5f79684a6e7a601` | `d61da98` |

- `git merge-base --is-ancestor main origin/beta` → `rc=0`（main 是 beta 祖先）。
- 源分支相对 beta 仅 1 个提交：`70bcbdf docs(preflight): beta promotion preflight audit report (GO, shaping conflict still open)`，diffstat 仅 `reports/colab-beta-promote-preflight-20261218.md`（+190）。

## 合并结果

- 隔离 worktree：`/work/colab-lab-lane-merge-colab-preflight-20261218035725-44112`（唯一后缀）。
- `git merge --no-ff --no-commit 70bcbdf` → `Automatic merge went well`，无冲突，未做任何强制解冲突。
- merge commit：`8aa74beaa59117a517a2d7d174397ed3929177f5`
  - parents：`b52773cf5e86707a4e2089c4d21a9a2a0a4fb254`（beta）+ `70bcbdff8c56e412263b13569baffbd90d3099e0`（源）
  - 提交信息含 `MERGE-COLAB-PREFLIGHT-20261218-DONE`
- 合后祖先核：`main`→`rc=0`；源 `70bcbdf`→`rc=0`。

## 相关 pytest 子集

```
$ python3 -m pytest -q tests/test_harness_main.py
......                                                                   [100%]
6 passed in 0.77s
```
rc=0。

## 冒烟

修改模块：无代码模块（本次仅新增报告文件）；仍对合并后的 harness CLI 做只读冒烟。

```
$ python3 -m harness cred --help
usage: cred.py [-h] [--vault VAULT] [--key-file KEY_FILE]
               {init,put,get,list,rm,rotate,materialize-rclone,doctor} ...
rc=0
```

```
$ python3 -m harness env-report --help
usage: env_report.py [-h] [--out OUT] [--quiet] [--skip-net]
rc=0
```

附注（如实记录，非本次合并引入）：顶层 `python3 -m harness --help` 返回 `rc=2`，输出用法提示 `用法：python3 -m harness <tool> [args...]`；因此以子命令 `--help`（rc=0）作为只读冒烟。

## 推送

- 单次 push：`git push origin refs/heads/beta:refs/heads/beta`（无 force）。
- 源分支未删除；推送后 `ls-remote` 复核源分支仍为 `70bcbdf`。
- 未直推 `main`，未部署、未重启。

## 新问题

无（顶层 `harness --help` rc=2 为既有用法行为，非本次合并引入）。
