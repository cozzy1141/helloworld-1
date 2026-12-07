# bootstrap artifact sha 失配硬失败守卫（fix/bootstrap-sha-hardfail-20261207）

## Seg0（接续Gate0证据 + 接续盘点）

- Gate0 已完成：`~/.config/git` 建目录、从 `/work/credstage/.git-credentials` 复制凭据到 `~/.config/git/credentials` 并 chmod 600、配置 `credential.helper store`（凭据值未输出）。
- Gate0 实测：`GIT_TERMINAL_PROMPT=0 git ls-remote https://github.com/stickland1101/colab-lab.git main refs/heads/fix/bootstrap-sha-hardfail-20261207` rc=0。
- Gate0 头：`main=dc74195cdfed473781b60b1f895a13bd3025b001`（与任务前提一致，无漂移）；`branch=417fd4312d4cd2c5089ce6d8b4a82276dee9e762`（与续接前提一致）；远端显式指定，未读租约文件。
- 接续工作区：`/work/colab-lab/wt-sha-hardfail-20261207` 已从分支头 `417fd43` 隔离重建；`git status --short --branch` 干净；未触碰 main 树。以下旧稿中的 `aad9398c` 基线记录已被本段 Gate0 实测值取代。
- T1 初盘：分支头 `417fd43 fix(bootstrap): artifact sha mismatch/missing hard-fail guard` 已推送，改动面 `harness/artifacts-colab.json`、`harness/colab_templates.py`、`harness/provider_bootstrap.py`（+128/-12）。
- T1 初盘：报告残稿见 `62532a1`（skeleton seg0）与本文件旧稿，文末仍为 `BOOTSTRAP-SHA-HARDFAIL-PARTIAL`；尚未定稿。
- T1 初盘缺口：确定性 sha 失配/一致/pin 漂移测试、测试文件先行 checkpoint、双侧 rc/对称差对账、trial merge、定稿报告与完成 marker 均待本轮补齐。
- 纪律保持：仅写接续分支；不合 main、不部署、不重启控制器/推 kernel、不做 Kaggle/魔搭写操作、不打印任何密钥或 token 明文。

## Seg1（T1 完整盘点）

- 盘点方法：`git show --stat/--format=fuller 417fd43` 读实现差异；`git log` 定位残稿 `62532a1`；全文读取本文件；工作区隔离路径 `wt-sha-hardfail-20261207` 与远端头一致且 clean。
- 已完成：`harness/colab_templates.py` 的 Colab kernel 模板已把 sha 失配改为 `fatal-sha-mismatch expected=… actual=…`，`ensure_artifacts` 对 `fatal-`/`required-` 调用 `fail()` 非零退出；声明 sha 的所有工件均受守卫。
- 已完成：同文件新增适配器识别（`class/role=adapter` 或 known names）、落点缺失检查（`required-missing`/`fatal-missing`），避免“状态成功但文件不存在”静默放行。
- 已完成：`harness/provider_bootstrap.py` 的 kernel-blocking 模板加入同款硬失败（`_hard_fail` → `SystemExit(1)`），`render_kernel_blocking` 把 `required`/`class` 透传进ARTIFACTS。
- 已完成：`harness/artifacts-colab.json` 两个 adapter 条目补 `class=adapter`；sha 一致路径仍走 cached/cache-hit/downloaded，普通可选工件下载异常仍不阻断。
- 缺失：无任何确定性测试覆盖失配硬失败/一致通过/pin 漂移/required 透传；无测试文件先行 checkpoint。
- 缺失：双侧全量 pytest 与 rc/passed/failed/skipped/失败集对称差未做；trial merge 未做；报告第 1–4 节仍为占位，marker 仍为 PARTIAL。
- 缺失：旧稿基线仍写 `aad9398c`，需以 Seg0 实测 main `dc74195…` 为准并在 T5 定稿中说明。

- 分支：`fix/bootstrap-sha-hardfail-20261207`；Gate0 前提 main = `dc74195cdfed473781b60b1f895a13bd3025b001`（开工 `ls-remote` 实测一致）；T3 期间远端 main 漂移到 `a7833ecd60c99b6e43f7f16821721e755b4d8156`（session-backup gzip 合并，改动面无交集），见 Seg3c/Seg4。
- 远端（显式）：`https://github.com/stickland1101/colab-lab.git`（未从租约文件推断）。
- Gate0：`mkdir -p ~/.config/git` + 凭据从 `/work/credstage/.git-credentials` 复制到 `~/.config/git/credentials`（0600，值不输出）；`git ls-remote <远端> refs/heads/main` rc=0 自证；骨架提交先推。
- 背景：2026-12-06 pin 非原子窗口事故 —— bootstrap 下载 artifact sha 校验失败被静默跳过（`required=false`），新鲜租约缺适配器导致 initialize 全灭。根治：sha 失配必须硬失败。
- 工作区说明：本 lane 全程使用隔离 worktree `/work/colab-lab/wt-sha-hardfail-20261207`，另建 base/trial 临时树；未 checkout 或写入 main 树。

## 1. 机制总结（失配行为梳理）

- 事故机理：2026-12-06 pin 非原子窗口里，下载内容与声明 sha 不符时旧模板返回 `sha-mismatch` 并被可选工件语义吞掉；新鲜租约缺适配器，initialize 全灭。
- 旧行为：`ensure_artifacts` 只聚合 `required-` 错误；`sha-mismatch` 非 fatal；适配器靠 `required=false` 之外的字段无法保证硬失败。
- 新行为：任何声明 sha 的工件失配都返回 `fatal-sha-mismatch expected=… actual=…`；`ensure_artifacts` 把 `fatal-`/`required-` 汇总后 `fail()` 非零退出。
- 新行为：`class/role=adapter` 或已知 adapter 名一律 required；落点缺失报 `required-missing`，状态声称成功但文件缺失报 `fatal-missing`；sha 一致仍走 cached/cache-hit/downloaded，可选非适配器下载异常仍不阻断。
- 两条执行路径同步：Colab kernel bootstrap 模板与 kernel-blocking provider bootstrap 均内置同款守卫，后者渲染时透传 `required`/`class`。

## 2. 改动面

- `harness/artifacts-colab.json`：两个 adapter 条目补 `class=adapter`。
- `harness/colab_templates.py`：新增 adapter/required/missing 判定与 fatal 状态；`ensure_artifacts` 硬失败聚合。
- `harness/provider_bootstrap.py`：`render_kernel_blocking` 透传 `required`/`class`；kernel-blocking 模板加 `_hard_fail` 守卫。
- `tests/test_bootstrap_sha_hardfail.py`：6 条确定性测试（失配/一致/pin 漂移/渲染透传）。
- `reports/bootstrap-sha-hardfail-20261207.md`：Seg0–Seg4 证据链与本定稿。

## 3. 测试证据

- T2 定向：`python3 -m pytest -q tests/test_bootstrap_sha_hardfail.py` 最终 `rc=0`，`6 passed in 0.46s`；测试文件先推送（`e27fdb3` → 断言修正 `3ce40eb`）再运行，假数据注入、精确断言、无 sleep/retry/Skip。
- T2 覆盖：Colab kernel 与 kernel-blocking 两条路径的失配硬失败、一致通过；真实 adapter pin 漂移明确报 `expected/actual`；渲染产物透传 `class/required`。
- T3 双侧：base `rc=1` / `25 failed, 1397 passed, 8 skipped`；branch `rc=1` / `25 failed, 1384 passed, 8 skipped`；失败集 `diff -u` 与 `comm -3` 原文均为空，`symdiff=0`。
- T3 红项分类：21 条 `script-error`（`ModuleNotFoundError: mcp_server_colab_exec`）与 4 条 `test-failure`（`AssertionError`），两侧相同；25 节点隔离重跑两侧均 `25 failed`、隔离 `comm -3` 为空，flake 被证伪。
- T4 trial merge：前提 `dc74195…` 与漂移后 main `a7833ecd…` 均 `rc=0`、无冲突；改动面 3M+2A（见 Seg4）。

## 4. 合入后新租约 bootstrap 预期行为变化、残余风险与回滚法

- 预期行为：新租约遇 sha 失配、pin 漂移或适配器落点缺失时 bootstrap 非零失败，控制面把租约标失败；不再静默跳过；sha 一致路径与可选非适配器异常语义保持。
- 残余风险 1：分支基点 `aad9398c` 缺 premise main `dc74195…` 后合入的 19 个 main-only 测试，正式合入后应在完整 main 套件上复验；T4 已证明无冲突。
- 残余风险 2：Gate0 后 main 漂移到 `a7833ecd…`（session-backup gzip 合并）；已追加该头的 trial merge，改动面无交集；全程未写 main。
- 残余风险 3：基线环境缺 `mcp_server_colab_exec`，另有 HOME/Python 版本/`/content` 断言红项；两侧对称相同，非本修复引入。
- 残余风险 4：上游 pin 非原子发布会让新租约按设计硬失败；发布侧需保证 pin 与产物原子一致。
- 回滚法：对合入提交执行 `git revert`；或把 `harness/artifacts-colab.json`、`harness/colab_templates.py`、`harness/provider_bootstrap.py` 恢复到修复前 blob，再按需移除测试/报告。无部署、无控制器状态需回滚。
- 回滚代价：恢复旧 `sha-mismatch` 静默语义，2026-12-06 事故风险回归。

## Seg2（T2 确定性测试证据）

- 测试文件 `tests/test_bootstrap_sha_hardfail.py` 先行 checkpoint：初版 `e27fdb367e0345f785a0e5703f1549b296533f0d`，断言收紧修正 `3ce40eb48ed989ad593cb5244ab2d2eb4e5957f0`；均先 push 再运行，两次 push 后 `ls-remote` 回读一致。
- 首次定向运行 `python3 -m pytest -q tests/test_bootstrap_sha_hardfail.py` rc=1（5 passed / 1 failed）：失败为测试断言把空 class 的非 adapter 也算入 required 集合，属测试写法过宽；仅改测试断言后重跑，实现代码未改。
- 最终定向运行 rc=0，`6 passed in 0.46s`，无 failed/skipped/xfail；证据日志 `/work/colab-lab/t2-targeted-rerun.log`。
- 假数据注入：全部 `_download`/`download` 被本地函数替换，URL 为 `.invalid`，无网络、无 sleep、无 retry、无 Skip、无放宽断言。
- Colab kernel 模板：fake artifact `sha256` 声明 `0*64`、载荷实际 sha 不同 → `SystemExit(1)`，stdout 含 `artifact 安装硬失败`、`fake-adapter:fatal-sha-mismatch expected=… actual=…`，manifest 状态以 `fatal-sha-mismatch` 开头，落点未创建；不静默返回旧 `sha-mismatch`。
- Colab kernel 模板：声明 sha 等于载荷 sha → `ensure_artifacts()` 精确返回 `{'fake-adapter': 'downloaded'}`，落点字节与载荷一致且无 `__BRIDGE_ERROR__`。
- kernel-blocking 模板：同样覆盖失配硬失败（`expected=1*64`、实际 sha 精确断言）与一致通过；pin 漂移测试取真实 `claude-agent-acp` 条目，把 pin 改为 `f*64` 并注入实际载荷，错误明确含 `expected=f*64 actual=<实际 sha>`。
- 渲染透传：从渲染脚本 `ARTIFACTS` 字面量断言两个 adapter 均有 `class=adapter`，且渲染定义段 `_is_required_artifact` 对二者返回真（即使 `required=False`）。

## Seg3a（T3 双侧全量：运行与计数）

- 双侧工作树：base `wt-sha-hardfail-20261207-base` @`dc74195cdfed473781b60b1f895a13bd3025b001`，branch `wt-sha-hardfail-20261207` @`33cf40e691360b0d2ba068ce7e6a4368949eb6bf`；运行前均 clean。
- 同机同解释器：`/usr/bin/python3`，`Python 3.13.18`，`pytest 8.4.2`；双方均用 `python3 -m pytest -q`。
- 脱离运行：`setsid sh -c 'cd <dir> && python3 -m pytest -q > <log> 2>&1; echo $? > <rc>'`，每 5s 轮询 rc 文件与日志尾部，待进程自然结束。
- baseline `rc=1`；summary `25 failed, 1397 passed, 8 skipped in 811.34s (0:13:31)`；日志 `/work/colab-lab/t3-baseline.log`，rc 文件 `/work/colab-lab/t3-baseline.rc`。
- branch `rc=1`；summary `25 failed, 1384 passed, 8 skipped in 398.90s (0:06:38)`；日志 `/work/colab-lab/t3-branch.log`，rc 文件 `/work/colab-lab/t3-branch.rc`。
- `--collect-only -q`：baseline 1430、branch 1417；差额 -13 = 分支基点 `aad9398c` 尚未包含 premise main `dc74195…` 后合入的 19 个 main-only 测试，加本轮新增 6 个测试；两侧失败集未受此影响。
- 失败集文件：`/work/colab-lab/t3-recon/baseline-failures.txt` 与 `branch-failures.txt`，均由 `grep '^FAILED ' <log> | sort` 生成，各 25 条。

## Seg3b（T3 失败集对称差原文）

两侧 `FAILED` 行逐字相同（pytest -q 终端截断原因）：

```text
FAILED tests/test_admin_app.py::AdminHTTPTest::test_check_optional_deps_reports_status
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_expired_creds_refresh_and_store
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_expired_without_refresh_token
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_get_account_token_no_token
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_get_account_token_refreshes
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_get_account_token_valid
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_install_patches_both_modules
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_valid_creds_no_refresh
FAILED tests/test_config.py::NamedAccessorsTest::test_defaults_with_clean_env
FAILED tests/test_env_report.py::CollectHostTest::test_keys_present - Asserti...
FAILED tests/test_env_report.py::CollectHostTest::test_runtime_quirks_keys - ...
FAILED tests/test_login_finish.py::MainArgsTest::test_empty_arg_returns_2 - M...
FAILED tests/test_login_finish.py::MainArgsTest::test_no_args_returns_2 - Mod...
FAILED tests/test_login_finish.py::MainArgsTest::test_url_without_code_returns_2
FAILED tests/test_login_start.py::PkceTest::test_charset_and_length - ModuleN...
FAILED tests/test_login_start.py::PkceTest::test_pair_consistent - ModuleNotF...
FAILED tests/test_login_start.py::PkceTest::test_random_each_time - ModuleNot...
FAILED tests/test_login_start.py::PkceTest::test_redirect_uri - ModuleNotFoun...
FAILED tests/test_remote_runner.py::RunCodeTest::test_execute_failure_still_releases
FAILED tests/test_remote_runner.py::RunCodeTest::test_success_releases - Modu...
FAILED tests/test_run_remote.py::MainTest::test_main_artifact_written - Modul...
FAILED tests/test_run_remote.py::MainTest::test_main_remote_failure_rc - Modul...
FAILED tests/test_run_remote.py::MainTest::test_main_returns_remote_rc - Modul...
FAILED tests/test_run_remote.py::MainTest::test_no_args_returns_2 - ModuleNot...
FAILED tests/test_run_remote.py::MainTest::test_template_executes_locally - M...
```

- `diff -u t3-recon/baseline-failures.txt t3-recon/branch-failures.txt` 原文：空（无输出，rc=0）。
- `comm -3 t3-recon/baseline-failures.txt t3-recon/branch-failures.txt` 原文：空（无输出，rc=0）；门禁 symdiff=0。

## Seg3c（T3 红项分类、flake 证伪与 main 漂移）

- 红项分类（两侧完全一致）：`script-error` 21 条，均为 `ModuleNotFoundError: No module named 'mcp_server_colab_exec'`（可选依赖未安装，环境/脚本导入失败）；日志中同一异常行出现 21 次。
- 红项分类（两侧完全一致）：`test-failure` 4 条，均为 `AssertionError`：`test_admin_app` 的 optional deps 状态、`test_config` 的 HOME `/tmp/.config` vs `/root/.config`、`test_env_report` 的 Python 3.11 前缀假设、`test_env_report` 的 `/content` 不存在假设。
- 红项均非本次 bootstrap sha 改动引入：失败节点两侧逐字相同，`diff`/`comm -3` 对称差为空；新加 6 条 T2 测试在双侧全量中均通过。
- flake 证伪：把全量失败集 25 个节点原样取出，在 base 与 branch 两个隔离 worktree 各重跑一次（同机同解释器）；base `rc=1` / `25 failed in 2.32s`，branch `rc=1` / `25 failed in 2.97s`。
- 隔离重跑的 `comm -3 isolated-baseline-failures.txt isolated-branch-failures.txt` 原文：空（无输出，rc=0）；同一 blob 在不同隔离树中稳定失败，flake 假设被证伪。日志 `/work/colab-lab/t3-flake-{baseline,branch}.log`。
- main 漂移说明：Seg3a push 后的 `ls-remote` 回读显示远端 main 从 Gate0 实测 `dc74195…` 前进到 `a7833ecd…`（session-backup gzip merge；改动面 `harness/session_backup_cron.sh` 与两份报告，和本次 bootstrap 三文件无交集）。T3 仍按 Gate0 锁定的前提 `dc74195…` 完成；T4 追加对 `a7833ecd…` 的 trial merge 复核，全程未写 main。

## Seg4（T4 trial merge）

- 方法：从分支 repo 建两个临时 detached worktree，执行 `git merge --no-commit --no-ff <branch-head>`；branch head = `88d383b38abfc4f7131d08d5d82ff32c0dc4bc78`；只试合不提交、不 push。
- 前提 trial：`wt-sha-hardfail-trial-dc74195` @`dc74195cdfed473781b60b1f895a13bd3025b001`，`rc=0`，输出 `Automatic merge went well; stopped before committing as requested`。
- 前提 trial 冲突清单：空（`git diff --name-only --diff-filter=U` 无输出）。
- 前提 trial 改动面（`git diff --cached --name-status`）：`M harness/artifacts-colab.json`、`M harness/colab_templates.py`、`M harness/provider_bootstrap.py`、`A reports/bootstrap-sha-hardfail-20261207.md`、`A tests/test_bootstrap_sha_hardfail.py`。
- 漂移复核 trial：`wt-sha-hardfail-trial-a7833ecd` @`a7833ecd60c99b6e43f7f16821721e755b4d8156`（Seg3c 回读到的当前 main），`rc=0`，输出同上；冲突清单空。
- 漂移复核改动面：与前提 trial 完全相同的 3M+2A 五个文件；当前 main 新增的 session-backup 文件未与本次改动面相交。
- 原始合并日志：`/work/colab-lab/t4-merge-dc74195.log`、`/work/colab-lab/t4-merge-a7833ecd.log`。
- 纪律：两个 trial 均为 detached 临时树；未 checkout main、未提交、未 push、未写远端 main。

BOOTSTRAP-SHA-HARDFAIL-DONE
