# colab-proxy upstream foldback 合入报告（2026-12-06）

状态：**DONE**（Gate0 PASS；以 521a165 为基线 rebase 复演零冲突；双侧全量对账失败集逐名对称差 0；FF 合入 main 成功，本报告为其后单独入仓的报告提交；只合入、未部署）

- 任务：colab-lab colab-proxy upstream foldback 合入刀，串行 main 唯一写者，只合入不部署。
- 显式远端（未从租约文件推断）：`https://github.com/stickland1101/colab-lab.git`
- 候选实现：`harness/colab-proxy-keepalive.sh` 从 `backends.json` 动态推导 upstream
  （控制面 hostpatch 已实证，foldback 把同推导回仓；sched/启用门/probe/spec 未动）。
- 纪律：禁止强推（全程未用 force-push）；不部署、不拉镜像、不重启控制器/容器；
  不写密钥进报告/分支；测试失败先串行复跑辨 flake 的条款本刀未触发（见 §3，无额外失败）。

## Gate0（PASS，rc=0 才继续）

| 项 | 结果 | 证据 |
| --- | --- | --- |
| 凭据落位 | PASS | `mkdir -p ~/.config/git` 后复制 `/work/credstage/.git-credentials` 到 `~/.config/git/credentials`（chmod 600），`git config --global credential.helper=store`；凭据值未打印进报告/提交/消息 |
| `git ls-remote` 显式远端 | PASS rc=0 | HEAD/main=`521a165684e962d375bc0dc4d2dc4127927e8464`，候选 `fix/colab-proxy-upstreams-20261206`=`6b0a2d24480d5f686559407f0e28bb8b21f2367a`，与派发前提（521a165 / 6b0a2d2）逐字一致，无漂移 |
| 取仓方式 | PASS | `git clone --filter=tree:0 https://github.com/stickland1101/colab-lab.git /work/colab-lab-foldback-merge`（干净独立克隆，不污染租约检出 `/work/colab-lab`，后者无 `.git`） |
| 骨架先推 | PASS | `merge/colab-proxy-foldback-20261206` 骨架提交 `8253dcd1c6235b95c4abcd1527930e682bc1dc72`（本报告骨架版）先推远端并回读，之后才做复演/对账/合入（骨架会话曾被取消中断，本会话在骨架已推 @`4d02700` 状态下直接续接核验，未重推骨架） |
| 执行环境 | 记录 | Python 3.13.18，pytest 8.4.2；双侧同解释器/同参数/同文件清单串行重跑 |

## 1. 拓扑、候选面与头链

- 基线：合入前 `origin/main` @ `521a165684e962d375bc0dc4d2dc4127927e8464`
  （plug-provider 合入已落地，`merge-base(main, candidate)=5f5372eb287f4116f7eb0561044ca5aa2b9c23a3`）。
- 候选原链（基于 5f5372e）：`cfa40c080fb7cba56e34c0da920e7a0aa09f895c`（骨架）
  -> `f1439015b5b6e09ed6765f28fd18bde848472a22`（动态推导实现）
  -> `6b0a2d24480d5f686559407f0e28bb8b21f2367a`（post-push 回读）。
- 合入分支链（候选三笔 rebase 到 521a165 之上，前置合入骨架一笔）：
  `521a1656…` -> `8253dcd1c6235b95c4abcd1527930e682bc1cd72`（merge 骨架）
  -> `c5b57b94a33bf001a3f1285b4a420c9afd4ad087`（候选骨架，rebase 后）
  -> `9b37abe420b0de7e764bf354541be9a67a70b507`（动态推导，rebase 后）
  -> `4d02700be4989a648f2bb1c4b7a31f9045914092`（post-push 回读，rebase 后）
  -> 本报告提交（FF 推 main 之后单独入仓，只增本报告一文件；终头以 §5 回读/完成消息为准）。
- 候选面（`git diff --stat 521a165..4d02700`，@4d02700 时点）：**4 文件，+491/−19**
  - M `harness/colab-proxy-keepalive.sh`（删静态六行 upstream 表，启动前从
    `$HOME/.config/bridge/backends.json` 动态推导 `--upstream`，推导为空则 abort 不启动）
  - M `tests/test_keepalive_scripts.py`（删静态表断言，新增动态推导/空推导 abort 测试）
  - A `reports/colab-proxy-upstreams-foldback-20261206.md`（候选报告）
  - A `reports/colab-proxy-upstreams-merge-20261206.md`（本合入报告，骨架版，终版即本文件）
  - plugs 面（521a165 相对 5f5372e 的 harness/provider* 等文件）不在本次 diff 内，未被触碰。

## 2. Rebase 复演 + merge-tree 复演（推 main 前）

| 项 | 实测 |
| --- | --- |
| Rebase 复演 | 合入分支即候选三笔以 521a165 为基线、合入骨架为中间提交的 rebase 结果（上方头链），rebase 后候选三笔作者日期保留、committer=`colab-lab merge`；本会话独立复核：候选文件树与 rebase 头逐字一致（keepalive 脚本/keepalive 测试/候选报告三文件 diff 为空） |
| merge-tree 复演 | `git merge-tree --write-tree --name-only origin/main origin/fix/colab-proxy-upstreams-20261206` rc=0，输出树 `5624e150e9e3be40e53c749078dc0c3ab0744fd0`，无冲突路径 |
| 树差核对 | merge-tree 树 vs 合入分支头 `4d02700` 的 diff 仅 `reports/colab-proxy-upstreams-merge-20261206.md`（+25 行骨架），即合入分支树 = merge-tree 结果 + 骨架报告，代码/测试面零漂移 |

文本冲突 0，与派发预期一致（plug 合入只动 plug 面）；语义面由 §3 双侧全量 + §4 定向封口，不以文本干净单独裁决。

## 3. 双侧全量对账（基线 vs 合入候选，同环境同步重跑，推 main 前）

方法：同一克隆、同一解释器、同一参数串行两边各跑一遍全量
`python3 -m pytest <60 个 tests/test_*.py 文件清单> -q -p no:cacheprovider -rf`
（文件清单两边相同：候选未新增测试文件，仅改 `test_keepalive_scripts.py`）。
判据唯一：`FAILED` 行节点 id 排序后失败集对称差 = 0。原始逐段日志留执行器过程证据
`/tmp/colab-proxy-merge-evidence/`，不进 git。

| 侧 | 提交 | 结果 | 耗时 |
| --- | --- | --- | --- |
| 合入候选 | `4d02700be4989a648f2bb1c4b7a31f9045914092` | **26 failed, 1347 passed**（1373 tests，rc=1） | 677.72s |
| 基线 | `521a165684e962d375bc0dc4d2dc4127927e8464` | **26 failed, 1346 passed**（1372 tests，rc=1） | 928.90s |

- **失败集逐名对称差 = 0**（候选独有 []、基线独有 []，两边 26 名逐字相同，见下清单）。
  通过数差 +1 = 候选净新增 keepalive 测试数（总数 1373 vs 1372）。
- 与派发预期计数（基线 25F/1347P）的偏差说明：本租约环境双侧同名多一条
  `test_account_prep.py::AccountPrepDryRunTest::test_proxy_coverage_gap_reported`（历史
  plug 25F 基线无此条），致双侧同为 26F、实测通过数相应 −1；该条双侧同名实证，
  非候选引入，按「基线预期 25F/1347P，实测为准」记录。无候选独有失败，
  故未触发「额外失败串行复跑辨 flake / 停步不硬合」条款。
- 26 条失败类目（双侧相同）：`test_colab_auth` 7 / `test_run_remote` 5 /
  `test_login_start` 4 / `test_login_finish` 3 / `test_env_report` 2 /
  `test_remote_runner` 2 / `test_account_prep` 1 / `test_admin_app` 1 /
  `test_config` 1；根因均为本环境既有可选依赖缺失等（如 `ModuleNotFoundError`），
  与候选 diff 无关。

失败集清单（基线与候选逐字相同，共 26）：

```
FAILED tests/test_account_prep.py::AccountPrepDryRunTest::test_proxy_coverage_gap_reported
FAILED tests/test_admin_app.py::AdminHTTPTest::test_check_optional_deps_reports_status
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_expired_creds_refresh_and_store
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_expired_without_refresh_token
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_get_account_token_no_token
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_get_account_token_refreshes
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_get_account_token_valid
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_install_patches_both_modules
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_valid_creds_no_refresh
FAILED tests/test_config.py::NamedAccessorsTest::test_defaults_with_clean_env
FAILED tests/test_env_report.py::CollectHostTest::test_keys_present
FAILED tests/test_env_report.py::CollectHostTest::test_runtime_quirks_keys
FAILED tests/test_login_finish.py::MainArgsTest::test_empty_arg_returns_2
FAILED tests/test_login_finish.py::MainArgsTest::test_no_args_returns_2
FAILED tests/test_login_finish.py::MainArgsTest::test_url_without_code_returns_2
FAILED tests/test_login_start.py::PkceTest::test_charset_and_length
FAILED tests/test_login_start.py::PkceTest::test_pair_consistent
FAILED tests/test_login_start.py::PkceTest::test_random_each_time
FAILED tests/test_login_start.py::PkceTest::test_redirect_uri
FAILED tests/test_remote_runner.py::RunCodeTest::test_execute_failure_still_releases
FAILED tests/test_remote_runner.py::RunCodeTest::test_success_releases
FAILED tests/test_run_remote.py::MainTest::test_main_artifact_written
FAILED tests/test_run_remote.py::MainTest::test_main_remote_failure_rc
FAILED tests/test_run_remote.py::MainTest::test_main_returns_remote_rc
FAILED tests/test_run_remote.py::MainTest::test_no_args_returns_2
FAILED tests/test_run_remote.py::MainTest::test_template_executes_locally
```

## 4. 定向测试 + 语法（候选树）

- 定向 keepalive+colab_proxy：`python3 -m pytest tests/test_keepalive_scripts.py tests/test_colab_proxy.py -q -p no:cacheprovider -rf`
  = **29 passed**（rc=0；两测：19.02s 与推 main 前复测 25.72s，结果一致，与派发期望 29 逐字一致）。
- 语法：`bash -n harness/colab-proxy-keepalive.sh` = **OK**（rc=0）。

## 5. FF 合入 main + 报告入仓 + 终局回读

- 推前漂移复核：`git ls-remote` 回读 `main=521a165…`、`merge/colab-proxy-foldback-20261206=4d02700…` 均未漂移。
- **一次 FF 推 main**：`git push origin HEAD:refs/heads/main`（HEAD=`4d02700be4989a648f2bb1c4b7a31f9045914092`）
  rc=0，远端输出 `521a165..4d02700 HEAD -> main`，fast-forward，**未用 force-push**。
  推后立即 `ls-remote` 回读（代码合入终局）rc=0：
  `refs/heads/main=4d02700be4989a648f2bb1c4b7a31f9045914092`（= 合入分支头），
  `refs/heads/merge/colab-proxy-foldback-20261206=4d02700…` 同值，
  `refs/heads/fix/colab-proxy-upstreams-20261206=6b0a2d24480d5f686559407f0e28bb8b21f2367a` 未动。
- 本报告为 FF 推 main **之后**单独入仓的报告提交，只改本报告一文件、不混入代码面；
  其后 main 头 = 本报告提交（报告内不自引用终头，沿历次合入刀惯例），
  终局 `ls-remote` 回读（main / merge 分支 = 本报告提交 SHA）见本刀完成消息。
- 回滚参照：合入前 main `521a165…` 与候选原头 `6b0a2d2…` 在远端保留，可据此回退本次合入；本刀未顺带改任何代码。

## 6. 范围外（只登记，不执行）

- 未部署、未拉镜像、未重启控制器/容器、未做 host sync、未做 keepalive relaunch drill；
  未改 sched/启用门/probe/spec。部署与 host sync + keepalive relaunch drill 由监督在收割后执行 GHCR 车。

COLAB-PROXY-FOLDBACK-MERGE-DONE
