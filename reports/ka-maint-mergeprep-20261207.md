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
## Seg1 — 冲突解决记录（merge-tree 证据原文）

- 预演前三方合并：`git merge-tree --write-tree aad9398c76d533cfe4dbb7fe60bfff38a0cc7933 905566da0609c42b733712d93759ab0aebfa2228` → **rc=1**，唯一冲突文件 `harness/executor_lease.py`，唯一冲突 hunk 为导入行（base 两侧皆无；main 侧 `import provider_status as pstatus` 来自漂移提交 `3e6e288`；候选侧 `import serve_client`）。
- rebase：29 个候选提交 replay 到 r2（= aad9398c + 骨架 `73159e1`）；冲突落在 `82ce795`，落地为 `2f25077`。解法 = 导入段双侧保留（isort 序，r2 树 L52–55 原文）：

      import config
      import provider_status as pstatus
      import serve_client
      import survival_log

- 引用点核对（r2 树内实际引用）：`serve_client.bridge_health` L1024、`serve_client.bridge_exec` L1039；`pstatus.publish_status` L1285。AST 核查：无未用 import（除 `__future__.annotations`）、无缺失 import；`harness/serve_client.py` 与 `harness/provider_status.py` 均在 r2 树内；`python3 -m py_compile harness/executor_lease.py` OK。
- 提交集核对：`git log --format=%s 11ea578d..905566d` 与 `73159e1..r2` 排序后 diff 为空（29/29，无丢失/重复/squash）。
- 合并树预演（r2 相对其基线 aad9398c）：`git merge-tree --write-tree aad9398c76d533cfe4dbb7fe60bfff38a0cc7933 3e5812251d3f98b40828ff6ffe541df07791d57d` → **rc=0**，输出树 `f11dcd4ac0b9e6e50f97489d8fa4d0533097a9bc`，且 `git rev-parse r2^{tree}` = 同一树 —— rebase 结果 ≡ merge-tree 结果，逐字节一致。
## Seg2 — 双侧全量对账（aad9398c 基线；本回合收尾未重跑，沿用已算完结果）

- 口径：隔离 worktree 同机同解释器（Python 3.13.18 / pytest 8.4.2）；62 个 `tests/test_*.py` × 2 侧逐文件交错执行，单文件 180s/侧上限，junit XML 留档；两侧 tests/ 文件集合 diff 为空。
- main 侧（aad9398c）：**1411 tests = 1319 passed / 84 failed / 8 skipped / 0 errors**；逐文件 rc：50 文件 rc=0、12 文件 rc≠0。
- r2 侧（3e58122）：**1423 tests = 1331 passed / 84 failed / 8 skipped / 0 errors**（+12 为候选在 `tests/test_executor_lease.py` 新增的测试，89→101）；逐文件 rc：50 rc=0、13 rc≠0（内含 1 个 flake，见下）。
- 失败集对称差：**0** —— 双侧失败 testcase ID 集合各 84 条且逐一相等（symmetric difference = ∅）。分类：junit failures=84、errors（脚本/收集错误）=0，双侧相同；84 均为租约环境缺可选依赖/凭据的测试失败，非代码回归。
- 非对称项核查：`tests/test_executor_lease.py` r2 侧首跑 1 failed（teardown `shutil.rmtree` Directory-not-empty flake），隔离重跑 **101 passed ×3**，官方补跑 junit rc=0（101 passed）；`tests/test_snt2_hazard_estimator.py` 双侧同超时 rc=124（>180s），900s 上限重跑双侧各 **9 passed**（main 505.76s / r2 472.93s）。
- merge-tree 预演 rc=0 与树相等证据见 Seg1（`f11dcd4a`）。
## Seg3 — 合入刀交接清单（本 lane 不执行合入、不写 main）

1. 前提：main = `647e54a09af7df7083854e130689b650dfa9d42d`（ls-remote 回读 rc=0）；候选 r2 @ `3e5812251d3f98b40828ff6ffe541df07791d57d`；原分支 `fix/colab-bootstrap-maint-20261206` @ `905566d` 保留作证据，禁 force-push。
2. 刀第一步：把 r2 rebase 到 `647e54a`（新分支）。试合入预演 `git merge-tree --write-tree 647e54a r2` → **rc=1**，冲突仅 `harness/executor_lease.py`（2 hunk：LeaseConfig 字段块 ~L272、`_restart_serve` 体 ~L2761）；**导入段自动合并且保留双侧导入**（`import provider_status as pstatus` + `import serve_client`）；`tests/test_executor_lease.py` 自动合并。rebase 后再跑 merge-tree 预演，预期 **rc=0**。
3. 开关默认关核验项（r2 树已核；刀在新 r3 上须复核同三处一致）：
   - `harness/executor_lease.py:268` — `bootstrap_blocking: bool = False`
   - `harness/executor_lease.py:279` — `blocking_maintenance_policy: str = "queue"`
   - `harness/admin_app.py:361` — `os.environ.get("BRIDGE_BOOTSTRAP_BLOCKING", "0")`（env 默认 "0"）
   - 运行时兜底：`_effective_maint_policy` 在 blocking 关时恒返回 `"queue"`。
4. 合入刀须在新基线重跑双侧全量（main@647e54a vs r3），失败集对称差=0 且 merge-tree rc=0 后再合入 main；本报告 Seg2 数字对应 aad9398c 基线，不得直接复用为 647e54a 口径。
5. 禁止项：本 lane 写 main、部署、改网关凭据、打印任何密钥/token/nonce 明文、把 relay token 写入任何文件。

KA-MAINT-MERGEPREP-DONE
