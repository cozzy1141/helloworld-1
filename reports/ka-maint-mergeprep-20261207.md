# KA-maint 合入预备报告 — reports/ka-maint-mergeprep-20261207.md

- Lane: 分支-only 预演；禁写 main、禁部署、禁改凭据面；合入排串行队列，待 KA-monitor 落地后由合入刀执行。
- 显式远端（未从租约文件/历史报告推断）: `https://github.com/stickland1101/colab-lab.git`
- 候选（证据保留，未动）: `fix/colab-bootstrap-maint-20261206` @ `905566da0609c42b733712d93759ab0aebfa2228`
- 预演分支: `fix/colab-bootstrap-maint-20261206-r2` @ `3e5812251d3f98b40828ff6ffe541df07791d57d`（push 后 ls-remote 回读）
- 终稿 marker: 文末最后一行。

## Seg0 — Gate0 回读与基线漂移

Gate0 操作（凭据值永不输出、不入报告）:

- `mkdir -p ~/.config/git`；`cp /work/credstage/.git-credentials ~/.config/git/credentials` 及 `~/.git-credentials`；`chmod 600` 两处；`git config --global credential.helper store`。
- 自证：`GIT_TERMINAL_PROMPT=0 git ls-remote https://github.com/stickland1101/colab-lab.git <refs>` **rc=0**。

ls-remote 回读原文（开工与收尾一致）:

| ref | 回读值 |
|---|---|
| `refs/heads/main` | `647e54a09af7df7083854e130689b650dfa9d42d`（KA-monitor 已合入，与任务书一致） |
| `refs/heads/fix/colab-bootstrap-maint-20261206` | `905566da0609c42b733712d93759ab0aebfa2228`（与任务书一致；原分支保留，未 force-push） |
| `refs/heads/fix/colab-bootstrap-maint-20261206-r2` | `3e5812251d3f98b40828ff6ffe541df07791d57d`（r2 push 后回读） |

- 骨架先行：r2 = main@aad9398c + 空骨架提交 `73159e1` 先推送（rc=0），之后才 rebase 动代码。
- 基线漂移说明：r2 的 rebase 基线与双侧测试基线均为 **aad9398c 时代的 main**（merge-base(905566d, aad9398c) = `11ea578d2f64b4b2aa631f9b6ca573024006eb4c`）。准备期间 main 前进到 `647e54a`（KA-monitor 合入：4 文件 +520/−36，其中 `harness/executor_lease.py` +205、`tests/test_executor_lease.py` +183）。
- 合入刀前提已是 `647e54a`：刀必须把 r2 rebase 到 `647e54a`，并在 `harness/executor_lease.py` 导入段保留双侧导入——main 侧 `import provider_status as pstatus` 与候选侧 `import serve_client`。实测 `647e54a` 与 `aad9398c` 的 executor_lease.py 导入段逐行 identical（diff 验证，KA-monitor 未新增顶层 import），故该要求即「双侧导入保留」。
<!--SEG-->
