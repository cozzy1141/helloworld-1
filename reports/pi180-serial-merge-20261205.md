# pi 1.8.0 串行合入报告

- 远端：https://github.com/stickland1101/colab-lab.git
- main-writer：colab-lab；后端落点：GitHub main；租约：colab-lab-pi180merge-20261205
- 独占目录：/work/colab-lab-pi180merge-20261205
- 基线 main：31c03b772b4e1e79b24e2e9ff643e192859d47c9
- 合入顺序：feat/pi-180-upgrade-20261204 @ 3464200d4e886cb97662e6c6a7095ed10ec581e5
- 其次：fix/pi-acp-180-bundle-20261204 @ a03c7baed553f6c17014db6246157d5f11238f02

## 段 0：Gate0 与分支骨架

Gate0 已通过：凭据双路径检查成功并以权限 600 写入 ~/.config/git/credentials；
credential.helper 已设为 store；显式远端 ls-remote rc=0。
远端核对：main=31c03b772b4e1e79b24e2e9ff643e192859d47c9，
feat=3464200d4e886cb97662e6c6a7095ed10ec581e5，
fix=a03c7baed553f6c17014db6246157d5f11238f02，
prep=3bd74dfc17d3bde65f3f6e5ff79d1abef400be17。

仓库采用 tree:0 + sparse + no-checkout 取仓，未使用共享根 /work/colab-lab，
未使用 blob:none，未执行全量 fetch。当前分支 merge/pi180-serial-20261205，
已从基线 main 建立；本段提交后推送并通过显式 URL 回读自证。

后续门：独立复核两步 merge-tree、串行两次 --no-ff merge、pin/树差异核对、
双侧全量 pytest 对称性、推 main、GHCR manifest、ACP 冒烟、regime 事件与终稿。

## 段 1：merge-tree 独立复核

公共合并基：fb149d8a193d82524cb031b013185a65538039f6。
main × feat：`git merge-tree --write-tree --messages main feat`，rc=0，
候选树=7548b42f652b38ac39712fcd388196ca2e69d336，冲突输出为空。
候选 × fix：以候选树建立临时双父候选提交后运行同命令，rc=0，
复合树=43b3aaddc2a8f4d594e41d88c27b337248ce576e，冲突输出为空。
两棵树与预演给定值一致；未发现冲突，继续串行真实合入。

## 段 2：第一步真实合入 feat

已在 `merge/pi180-serial-20261205` 执行 `git merge --no-ff`
`3464200d4e886cb97662e6c6a7095ed10ec581e5`。
第一 merge commit：`49770e3b2882697a07e9d209b516811e2d3a03a5`；
其树 `b2954c3f222513b522b8fbb49cdf2d75226250ea`。
与候选树 `7548b42f...` 的文件差异只有本 lane 报告
`reports/pi180-serial-merge-20261205.md`。

第一步 pin 核查：`harness/executor_lease.py` 与 `kaggle/bootstrap.py`
均含 pi 1.8.0；此时 bundle 销钉仍为基线旧值（各一处），符合串行顺序；
当前未出现冲突标记。下一步合入 fix 并核对四处最终 pin。

## 段 3：第二步真实合入 fix 与最终树核对

已执行 `git merge --no-ff`
`a03c7baed553f6c17014db6246157d5f11238f02`。
第二 merge commit：`fd9023f37494b0edfa032a000f440aabffbd9563`；
其树 `b644a15fc2c838966f57246e41b3f210554ec076`。
与预演复合树 `43b3aaddc2a8f4d594e41d88c27b337248ce576e` 的差异只有本 lane
报告 `reports/pi180-serial-merge-20261205.md`。

最终 pin 核查通过：`harness/executor_lease.py` 与 `kaggle/bootstrap.py`
各含 pi 1.8.0；`harness/artifacts-colab.json` 与 `harness/modelscope_lease.py`
各含完整 bundle SHA-256 `a5d0223886245cfc848efdfd2057c275423e028fd4d13c914c00f6e19326630b`；
旧 `c3834966` 命中为 0。当前树未出现冲突标记。

## 段 4：双侧测试对账

基线 worktree `/tmp/pi180-wt-main`（31c03b7）与候选 worktree
`/tmp/pi180-wt-candidate`（2eeb2a8）均完成全量 `pytest -q`：各
1197 passed、25 failed；失败集对称差为 0，候选无新增失败。共同失败集如下：
`tests/test_admin_app.py::AdminHTTPTest::test_check_optional_deps_reports_status`；
`tests/test_colab_auth.py::GetCredentialsTest::test_expired_creds_refresh_and_store`、
`test_expired_without_refresh_token`、`test_get_account_token_no_token`、
`test_get_account_token_refreshes`、`test_get_account_token_valid`、
`test_install_patches_both_modules`、`test_valid_creds_no_refresh`；
`tests/test_config.py::NamedAccessorsTest::test_defaults_with_clean_env`；
`tests/test_env_report.py::CollectHostTest::test_keys_present`、`test_runtime_quirks_keys`；
`tests/test_login_finish.py::MainArgsTest::test_empty_arg_returns_2`、
`test_no_args_returns_2`、`test_url_without_code_returns_2`；
`tests/test_login_start.py::PkceTest::test_charset_and_length`、`test_pair_consistent`、
`test_random_each_time`、`test_redirect_uri`；
`tests/test_remote_runner.py::RunCodeTest::test_execute_failure_still_releases`、
`test_success_releases`；
`tests/test_run_remote.py::MainTest::test_main_artifact_written`、
`test_main_remote_failure_rc`、`test_main_returns_remote_rc`、`test_no_args_returns_2`、
`test_template_executes_locally`。失败原因为两侧共同的环境依赖缺少
`mcp_server_colab_exec` 等，未由本 lane 引入。

pin 定向子集（`test_kaggle_lease.py test_claim.py test_executor_lease.py`）
两侧均通过：165 passed（基线 30.46s，候选 32.26s）。
推 main 硬门：全量失败集对称差=0，pin 子集双侧全绿，允许进入推前复核。

## 段 5：推 main 前门与推送

推送前重新读取显式远端 URL，确认 `refs/heads/main` 仍为
`31c03b772b4e1e79b24e2e9ff643e192859d47c9`；基线未被移动。
本分支包含两个真实 merge commit：
`49770e3b2882697a07e9d209b516811e2d3a03a5`（feat）与
`fd9023f37494b0edfa032a000f440aabffbd9563`（fix）。
满足双侧测试对账硬门后，将以快进方式把当前 merge 分支推到远端 main；
推送后以显式 URL 回读 main，并做两个 merge commit 的祖先检查。

## 段 6：main 与 GHCR 证据

已将 `merge/pi180-serial-20261205` 快进推到 main；推送前 main 仍为
`31c03b772b4e1e79b24e2e9ff643e192859d47c9`，推后显式 URL 回读为
`f7b8da4dd0467b8e420e7a90fbb658bc23fc5948`。两个 merge commit 均通过祖先检查。

GHCR 匿名 registry manifest 证据：tag `f7b8da4` 可解析，OCI index digest
为 `sha256:530a14de1ca7653bdf639efdae7937d6dc19146624c3ddc44d1ec2c7f7b4a71e`；
`latest` 回读同一 digest，linux/amd64 子 manifest 可解析，镜像 config label
`org.opencontainers.image.revision` 为完整 main SHA。镜像标签符合 docker.yml 的
`latest` + `<short-sha>` 规则。环境没有 docker，未执行 docker pull、容器重启或
容器 healthy 声明；这些动作交给部署侧按 handoff 判据执行。

## 段 7：bundle 校验、ACP 冒烟与部署 handoff

从 bundle URL 下载的 `/tmp/pi-acp-pkg-a5d02238.cjs` sha256 为
`a5d0223886245cfc848efdfd2057c275423e028fd4d13c914c00f6e19326630b`，`node --check`
通过。使用本地 npm 安装的 pi 1.8.0 与该 bundle 启动 ACP 驱动；initialize 成功，
但 session/new 返回 `Authentication required: Configure an API key or log in with
an OAuth provider`，因此裸 prompt 与 bash 工具 prompt 均未达到 end_turn。ACP 冒烟门
失败，不能宣称运行时冒烟通过。

部署侧 handoff 判据：新镜像 digest 可解析且与 Actions 记录一致；容器 healthy；
新租约 bootstrap 下载 bundle 后 sha256 等于 `a5d02238...26630b`；ACP 裸 prompt
和 bash 工具 prompt 都返回 end_turn 且含助手文本；全部满足后，才把生产 pin 从
1.5.2 切到 1.8.0并重启生产容器。本租约未执行生产 pin 切换或容器重启。

## 段 8：sentinel regime 事件与回滚

`harness/sentinel.py` 提供代码级 `record_event`/`regime_event` 登记面。
本报告随 merge 分支提交 `reports/pi180-serial-regime-event.jsonl`，记录
`pi 1.5.2 -> pi 1.8.0`、bundle `a5d02238...26630b`、时点、租约和新 main 头；
该文件是合入证据，不代表部署侧运行时生存日志已经写入。生产切换完成后由部署侧
按同一登记机制写运行时事件。

若 ACP 或部署 handoff 失败，回滚面为按当前 main 的两个 merge commit 反向提交，
回到 `31c03b772b4e1e79b24e2e9ff643e192859d47c9`；判据是 `git merge-base --is-ancestor`
两 merge commit 与目标回滚头均核对，并确认生产 pin 恢复 1.5.2。当前因 ACP
凭据缺失，报告末行采用 PARTIAL。

- 后端落点：GitHub `main`
- 租约：`colab-lab-pi180merge-20261205`

COLAB-PI180-MERGE-PARTIAL
