# bootstrap_failed_other 根因修复（分支-only lane，2026-12-11）

## 块 1 — Gate0 / 基线 / 工作区

- 任务：Colab `bootstrap_failed_other` 根因修复；只分支实施与报告，不合 main、不部署、不改控制面、不重启控制器、不动 Kaggle/ModelScope、不动并行池开关（保持默认关）。
- Gate0 步骤 1：`mkdir -p ~/.config/git` rc=0。
- Gate0 步骤 2：`/work/credstage/.git-credentials` → `~/.config/git/credentials`，`chmod 600` rc=0；`git config --global credential.helper store` rc=0。
- Gate0 步骤 3：`timeout 60 git ls-remote https://github.com/stickland1101/colab-lab.git HEAD` → `604652bc6b842f108a6c2c42c4f70c5a0bae6550`，**rc=0**（原样记录，未绕过）。
- 同名远端分支检查：`git ls-remote --heads ... refs/heads/fix/bootstrap-failed-other-20261211` rc=0 且无输出 → 远端不存在同名分支，本 lane 新建，未覆盖他人工作。
- 专属克隆：`/work/bootstrap-other-20261211102640`；`git clone --filter=tree:0 --no-checkout` rc=0；`git fetch origin --prune` rc=0；`git sparse-checkout set --cone .github artifacts docker docs harness kaggle notebooks patches reports results tests` rc=0；仓内无 `data/*` 路径，工作区亦无 `data/` 目录被 checkout。每个 git 子命令均带 `timeout`。
- 基线：派发时 fetch 到的 `origin/main` = `604652bc6b842f108a6c2c42c4f70c5a0bae6550`（同时等于远端 HEAD）。`merge-base --is-ancestor 32bf479 origin/main` rc=0；`merge-base --is-ancestor 8d814ed origin/main` rc=0。
- 分支：`fix/bootstrap-failed-other-20261211`，从上述基线新建；`git switch -c ... origin/main` rc=0。
- 报告纪律：每块 ≤40 行；逐块 commit+push，并在每块 push 后核远端分支头。CI 红不作为停工条件，以本地双侧测试证据为准（分支-only 工作不依赖 CI）。

## 块 2 — 任务一：失败分类与 "other" 分桶判定（修复前）

### 2.1 分类/截断代码位置（逐处：文件 + 函数）

| 位置 | 文件 | 函数/作用域 | 作用 |
| --- | --- | --- | --- |
| :241-249 | `harness/rotation.py` | 模块 `BOOTSTRAP_FAILURE_KINDS` / marker 常量 | 三类互斥关键字表：`no_live_kernel` → `staging_failed` → `other` |
| :262-277 | `harness/rotation.py` | `classify_bootstrap_failure(error, error_code="")` | 仅对 `error_code + error` 做小写关键字匹配，无关键字即 `other` |
| :1828 | `harness/rotation.py` | `_plan_rotation` | 发出 `Alert("successor_failed", ...)` |
| :286 / :290 | `harness/rotation_controller.py` | 模块 | `BOOTSTRAP_FAILURE_ALERT_PREFIX`、限频名单含 `successor_failed` |
| :1653-1655 / :1797 | `harness/rotation_controller.py` | `RotationController.__init__` / `_load_state` | 分因计数初始化 / 恢复 |
| :2503-2517 | `harness/rotation_controller.py` | `RotationController._update_bringup_backoff` | `kind = classify_bootstrap_failure(lease.error)`，计数并报 `bootstrap_failed_<kind>` |
| :277 / :869 | `harness/executor_lease.py` | 模块 / `_redact` | `MAX_ERROR_CHARS=4000`；脱敏后 `out[:MAX_ERROR_CHARS]`（保留头部，但输入已是尾巴） |
| :1589 | `harness/executor_lease.py` | `LeaseManager._publish` | `last_error` 再截 `[:MAX_ERROR_CHARS]` |
| :3104 | `harness/executor_lease.py` | `LeaseManager._bootstrap` | `rc!=0` 时用 `stdout[-2000:] + stderr[-2000:]` 拼错误 → 头部签名丢失 |
| :3214 | `harness/executor_lease.py` | `LeaseManager._bootstrap` | 异常路径写 `LEASE_FAILED` / `cause=bootstrap_failed` |
| :57 / :69 | `harness/providers.py` | 模块 / `redact` | 另一处 `MAX_ERROR_CHARS=500`，非 Colab bootstrap 主路径 |
| :131 / :710 / :1719 / :2203 | `harness/modelscope_lease.py` | 模块 / `public_row` / `StudioApiError.__init__` / `_start_lease` | ModelScope 侧截断，按边界不动 |

### 2.2 可达失败样本签名分布（非生产 112 次全量）

| 签名（原文节选） | 来源 | 基线分类 | 与 staging 预同步关系 |
| --- | --- | --- | --- |
| `bootstrap 失败：无 live kernel，无法校验 git staging` | `tests/test_rotation_controller.py:1323` | `no_live_kernel` | kernel 缺失优先，与 staging 状态无关 |
| `git_staging_missing: ls_remote_rc=128` | `tests/test_rotation_controller.py:1324` | `staging_failed` | staging/凭据类 |
| `__BRIDGE_ERROR__ gitcred staging failed: RuntimeError: gitcred staging missing: roots=['/work/credstage']` | `tests/test_executor_lease.py:483-488` | `staging_failed` | cell 内硬关卡；12-08 鸡生蛋已由 32bf479 预同步覆盖 |
| `RuntimeError: allocate 412` | `tests/test_rotation_controller.py:1325` | `other` | 与 staging 无关，外部 allocate 失败 |
| `__BRIDGE_ERROR__ BLOCKED: /work 可用 14.08 GiB < 20.00 GiB，拒绝启动 OKX lane` | `reports/colab-disk-gate-bootstrap-20261211.md:38` | `other` | 已移到 OKX lane 派发层，非本轮主路径 |
| `__BRIDGE_ERROR__ artifact 安装硬失败: fake-adapter:fatal-sha-mismatch ...` | `reports/bootstrap-sha-hardfail-merge-20261207.md:63` | `other` | 外部 bundle/sha，失败需明确可重试分类 |

**112 次生产签名分布：不可得，未编造。** 执行端 `find / -xdev` 未找到 `rotation.json` / `leases.json` / `lease*.json` 控制面状态文件；未查询控制面 API。缺：每条 `lease.error` 全文（尤其 head）、`finished` 首末时间、`account`、`error_code`、失败时刻 `__BRIDGE_GITCRED__` rc 与 `bootstrap_gitcred_presync` 日志。请控制面补这 112 条记录后再报真实占比；任务书只给出“第 112 次同类、退避 900s、17:29 CST 仍失败”。

### 2.3 "other" 分桶判定

**证实掩盖机制（非猜测具体生产签名）：** `fail()` 把根因打到 stdout（`harness/colab_templates.py:171-173,886-891`），而 `_bootstrap` 只拼两段尾巴；`_redact` 再保留这个拼接串的头部，真实 `__BRIDGE_ERROR__` / `RuntimeError: ...` 首行可能被丢，留下 IPython ultratb 的 `TypeError: object of ty` 尾巴（`tests/test_executor_lease.py:485-488` 即此形状）。`classify_bootstrap_failure` 只做关键字匹配 → 尾巴无 marker → `bootstrap_failed_other`。与 12-07/08 历史教训同型。结论：先修可观测性（保留异常类型 + 首行消息 + 关键帧，截断保留头部），再让分类可见；不得默认归因 credstage 回归。
