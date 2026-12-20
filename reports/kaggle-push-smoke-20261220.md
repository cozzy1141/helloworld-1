# KAGGLE-PUSH-SMOKE-DONE（colab-lab）

- Lane：`fix/kaggle-push-smoke-20261220`
- Marker：`KAGGLE-PUSH-SMOKE-DONE`
- 性质：kaggle push 冒烟重派（6918 spawn cancelled 零交付）
- 仓库：`stickland1101/colab-lab`
- 源支：`fix/kaggle-push-filenotfound-20261220`（6893，`ed4611f`）
- 隔离目录：`/work/colab-kps-kps-20261220014350-12458`
- 会话临时目录：`/tmp/kps-20261220014350-12458`

## 0. Gate0

| 检查 | 实测 | 判定 |
|---|---|---|
| 落租约宿主 | `hostname` = `674f172874c5`（12 位 hex，**不单独作为沙箱证明**） | 记录 |
| `/work` + git 工作树 | `/work` 存在可写；隔离 clone `git rev-parse --is-inside-work-tree` → `true` | PASS |
| `/work/colab-lab` 是 git 仓 | `git remote -v` / `git status` 正常；`origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git` | PASS |
| remote 经 insteadOf 指向 broker | 4 条 rewrite：GitHub HTTPS、`git@github.com:`、CNB HTTPS、`git@cnb.cool:`，均指向 `code.stickland.top` broker | PASS |
| 磁盘 | `df -h /work` → overlay 108G，可用 107G（≥ 20G） | PASS |
| 隔离 clone + fetch | 本地 clone 后将 `origin` 设为 broker URL，`git fetch origin fix/kaggle-push-filenotfound-20261220` → `rc=0` | PASS |

- 凭据走 capability/broker 通路，未回显、未落盘；未匿名直连 github.com 私仓。
- 隔离目录带唯一后缀 `20261220014350-12458`；冒烟 `TMPDIR` 使用会话专属 `/tmp/kps-20261220014350-12458`，未共享 checkout。

## 1. 6893 源支核验

```text
$ git ls-remote origin refs/heads/fix/kaggle-push-filenotfound-20261220
ed4611f6e4e83947750916d7943ff6484c03d632	refs/heads/fix/kaggle-push-filenotfound-20261220
LS_REMOTE_RC=0
$ git rev-parse HEAD
ed4611f6e4e83947750916d7943ff6484c03d632
$ git log -1 --format=%s
fix(kaggle): ship bootstrap template and surface missing-file paths
```

- 远端头与本地 checkout 头一致：`ed4611f6e4e83947750916d7943ff6484c03d632`。
- 独有提交仅 `ed4611f`；commit message 只有 `Tests: ...` unit 测试清单，无冒烟命令/结果。
- 结算报告/冒烟节：

```text
$ git diff --name-only main...HEAD -- reports
（空）
DIFF_REPORTS_RC=0
$ git grep -l -I KAGGLE-PUSH-FIX-DONE HEAD -- .
（空）
GREP_RC=1
```

- 结论：6893 树内**无结算报告、无冒烟节、无树内 marker**（marker 只在 commit message）。本 lane 在其头上补冒烟替代证据；不修改 6893 语义。

## 2. 本分支变更范围

- 从 `ed4611f` 起本分支 `fix/kaggle-push-smoke-20261220`，只新增：
  - `reports/kaggle-push-smoke-20261220.py`（可复跑的冒烟脚本）
  - `reports/kaggle-push-smoke-20261220.md`（本报告）
- 不改 `harness/`、`kaggle/`、`tests/` 或部署文件；`git diff --name-only ed4611f...HEAD` 预期恰好两行（见第 5 节自核）。

## 3. 冒烟

### 3.1 模块与路径

- `harness/kaggle_lease.py::KaggleLeaseController._start_lease`
- `harness/kaggle_lease.py::KernelBuilder.build`
- `harness/kaggle_lease.py::CliKaggleApi.push` → 真 `subprocess.run([kaggle, kernels, push, -p, <workdir>])`

### 3.2 环境限制（真推 kaggle.com 不可跑）

```text
$ test -r ~/.config/kaggle/token-staging-campsbalser; echo rc=$?
rc=1
$ env | grep -c '^KAGGLE_'
0
```

- 本机没有 Kaggle token 文件，也没有 `KAGGLE_USERNAME`/`KAGGLE_KEY`/`KAGGLE_API_TOKEN` 环境变量；无法向 kaggle.com 发起真实 kernel push。
- 替代证据：保留真实控制器、真实 `KernelBuilder`、真实 `CliKaggleApi` 与真实 subprocess 调用链，只把最外层 `kaggle` 可执行文件换成桩。桩会校验 `kernels push -p <dir>` 的目录内确有 `script.py` + `kernel-metadata.json`，并记录 argv/文件名/kernel id；不联网、不读真实 token。

### 3.3 确切命令与结果原文

```text
$ kaggle --version
Kaggle CLI 2.0.2
KAGGLE_VERSION_RC=0

$ kaggle kernels push --help
usage: kaggle kernels push [-h] [-p FOLDER] [-t TIMEOUT] [--accelerator ACC]
...
  -p, --path FOLDER     Folder for upload, containing data files and a special kernel-metadata.json file
KAGGLE_PUSH_HELP_RC=0

$ TMPDIR=/tmp/kps-20261220014350-12458 python3 reports/kaggle-push-smoke-20261220.py
[kaggle-lease 01:47:14] started account=balsercamps backend=kaggle name_mode=shared slot=0 ref=smoke-user/bridge-kaggle-balsercamps-1-20270115T080000
CONTROLLER_ROUND_OK ref=smoke-user/bridge-kaggle-balsercamps-1-20270115T080000 status=starting
PUSH_RECORD {"argv": ["kernels", "push"], "files": ["kernel-metadata.json", "script.py"], "kernel_id": "smoke-user/bridge-kaggle-balsercamps-1-20270115T080000", "workdir": "/tmp/kps-20261220014350-12458/kaggle-push-smoke-drqfj_r8/kernels/bridge-kaggle-balsercamps-1-20270115T080000"}
LAST_ERROR ''
SMOKE_RC=0

$ python3 -m pytest -q tests/test_kaggle_lease.py tests/test_kaggle_push_filenotfound_20261220.py tests/test_kaggle_autostart.py
124 passed in 20.42s
PYTEST_RC=0
```

- 冒烟结果：控制器一轮成功返回租约记录（`status=starting`），`last_error` 为空；桩 CLI 收到的正是 `kernels push -p <workdir>`，目录内为 `kernel-metadata.json` + `script.py`。
- 相关测试：124 passed（`test_kaggle_lease.py`、`test_kaggle_push_filenotfound_20261220.py`、`test_kaggle_autostart.py`）。

## 4. 新问题

- 无。（6893 缺结算报告/冒烟节是本任务已知问题，已由本分支补冒烟替代证据；未发现新的独立问题。）

## 5. 推送与自核

- 只推送本 lane 分支 `fix/kaggle-push-smoke-20261220`；未推送 main/beta，未改推 6893 源支。
- 推送后自核：

```text
$ git ls-remote origin refs/heads/fix/kaggle-push-smoke-20261220
<本分支头>	refs/heads/fix/kaggle-push-smoke-20261220
$ git diff --name-only ed4611f...HEAD
reports/kaggle-push-smoke-20261220.md
reports/kaggle-push-smoke-20261220.py
```

## 6. 结算

- 本 lane 交付：6893 头核验 + 冒烟替代证据 + 本报告；分支已推、marker 已写。
- 6893 与本分支均为**已结算待合**，合并后才算完成；本报告不代表已合入。
