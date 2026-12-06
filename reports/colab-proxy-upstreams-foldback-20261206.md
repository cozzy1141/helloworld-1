# colab-proxy upstream 动态推导 foldback（2026-12-06）

状态：DONE（分支-only；未合 main、未推 main、未部署、未重启任何容器/代理进程）

- 分支：`fix/colab-proxy-upstreams-20261206`
- 基线：`origin/main` @ `5f5372eb287f4116f7eb0561044ca5aa2b9c23a3`（派发时 main=5f5372e，Gate0 回读一致，无漂移）
- 显式远端：`https://github.com/stickland1101/colab-lab.git`（仅用此显式 URL 克隆/取分支，未从租约文件推断远端；租约检出 `/work/colab-lab` 无 `.git`，工作克隆在 `/tmp/colab-lab-work`）
- 实际落点后端：本运行机 hostname=`bfc9cc765b0e`，runtime=pi（`PI_CODING_AGENT=true`），`HOME=/tmp`（租约 HOME）；产物落点 = GitHub 远端分支（非 main）。
- 纪律：codeg-mcp broker 已知失效，本 lane 全程用原生终端，未因 broker 报错停步；未打印任何密钥/token，backends.json 仅输出推导出的 name:端口 对。

## Gate0

| 项 | 结果 |
| --- | --- |
| `mkdir -p ~/.config/git` | ok（`HOME=/tmp`，目录原本不存在） |
| 凭据双路径 | `/work/credstage/.git-credentials`（397 bytes，未打印内容）复制到 `~/.config/git/credentials` 与 `~/.git-credentials` 双路径（各 397 bytes，chmod 600），并 `git config --global credential.helper store` |
| `git ls-remote https://github.com/stickland1101/colab-lab.git HEAD` | rc=0，回读 `5f5372e…`，与派发 main 一致 |
| 骨架先推 | 切分支后先推报告骨架提交 `cfa40c0`，`ls-remote refs/heads/fix/colab-proxy-upstreams-20261206` 回读同值、远端可见，之后才写代码 |

## 缺陷复述

`harness/colab-proxy-keepalive.sh` 旧版在启动行里写死静态 upstream 表
（`colab-a=127.0.0.1:19002` … `colab-f=127.0.0.1:19007`，共 a–f 六条）。
该表与控制面 `~/.config/bridge/backends.json` 漂移：a/e/f 端口已错位、
且缺 g/h/i 条目。后果：rotation 把 target 切到 `colab-h` 时，运行中的
代理 upstream 表里没有该名而拒收，19000 一度 503。

控制面 hostpatch 已实证修复：upstream 改为从
`~/.config/bridge/backends.json` 动态推导，代理以 a–i 全表重启后
19000=200。本 lane 只做 foldback——把同等动态推导写进仓库脚本，合入后
由监督同步宿主检出并做 keepalive relaunch drill，hostpatch 分歧随之消除。

## 实施（diff 摘要）

只改以下文件（骨架提交 `cfa40c0` 只含本报告骨架）：

| 文件 | 变更 |
| --- | --- |
| `harness/colab-proxy-keepalive.sh` | 删除静态 `--upstream` 六行；启动前（已运行 no-op 检查之后、`down -> start` 日志之前）用 `python3` heredoc 解析 `$HOME/.config/bridge/backends.json` 推导 upstream；更新失效注释，注明动态推导与 2026-12-06 漂移缺陷 |
| `tests/test_keepalive_scripts.py` | 删除旧静态表断言 `test_proxy_keepalive_covers_all_upstreams`（及 `_upstreams` 静态解析 helper）；新增动态推导 fixture 测试与空推导 abort 测试（见下） |
| `reports/colab-proxy-upstreams-foldback-20261206.md` | 本报告 |

脚本推导口径（与任务书逐条对应）：

- 兼容三种形态：顶层 list、`{"backends": [...]}`、dict（dict 值可为含 `url`
  的对象、url 字符串或端口整数，键作缺省 name；`{"backends": {...}}` 亦兼容）。
- 取 `name` 以 `colab-` 开头、且 `url` 含 `:19` 的条目；端口取 url 中冒号后的
  整数（再验端口以 `19` 开头），host 一律归一到 `127.0.0.1`（与旧静态表同口径）。
- 按 `name` 排序（同名取首条），逐条生成 `--upstream` 与
  `name=127.0.0.1:端口` 两个参数，组装为 bash 数组传入既有启动行。
- 推导为空（文件缺失/无效 JSON/无匹配条目）：向 `keepalive.log` 写一行
  `colab proxy abort: …` 日志，`exec 9>&-` 释放脚本已持有的 flock 锁，`exit 1`；
  绝不以空 upstream 启动代理。
- 其余行为不变：监听 `127.0.0.1:19000`、`--control`/`--status`/`--log-dir`
  路径、`--default-target colab-a`、`setsid nohup` 启动方式、子进程 `9>&-`、
  已运行则 no-op（pgrep 检查仍在推导之前）、flock 防重入。
- 不回显 `backends.json`：python 推导只 `print` 推导出的
  `name=127.0.0.1:端口` 行，文件缺失/无效时静默输出为空走 abort；其余字段
  （如 `token_file`）从不输出。测试以 `must-not-leak-marker` 字段断言了这一点。

## 测试证据

### 1. 语法

```
$ bash -n harness/colab-proxy-keepalive.sh
bash -n OK
```

### 2. 推导 fixture 自测（随分支提交，见 tests/test_keepalive_scripts.py）

测试方式：临时 HOME + stub 的 `pgrep`（恒报未运行）/ `setsid`（只记录参数
逐行写入捕获文件并退出，不 exec 真进程），在该环境跑真实
`colab-proxy-keepalive.sh`——不启动/重启真实代理、不碰 19000。

- `test_proxy_keepalive_derives_upstreams_from_backends_json`：fixture 含
  a–i 并缺 d，a/e/f 端口与旧静态表不同（a=19012≠19002、e=19016≠19006、
  f=19017≠19007），混入应过滤条目（`colab` 无横杠 19000、`kaggle-a`、
  `colab-z` 非 19 端口）。顶层 list / `{"backends":[...]}` / dict 三形态各跑
  一遍，断言捕获的 `--upstream` 值逐条等于预期排序表：

  ```
  colab-a=127.0.0.1:19012
  colab-b=127.0.0.1:19003
  colab-c=127.0.0.1:19004
  colab-e=127.0.0.1:19016
  colab-f=127.0.0.1:19017
  colab-g=127.0.0.1:19008
  colab-h=127.0.0.1:19009
  colab-i=127.0.0.1:19010
  ```
  并断言 `--listen 127.0.0.1:19000` 不变、marker 字段不出现在捕获参数/日志/输出中、
  脚本文本无 `--upstream colab-` 静态行残留。
- `test_proxy_keepalive_empty_derivation_aborts_without_starting`：`[]`、
  `{"backends": []}`、`{}`、文件缺失四种空 fixture 各跑两遍，断言
  `exit 1`、`keepalive.log` 恰一行含 `abort`、setsid 捕获为空（未启动）、
  第二遍仍 `exit 1`（锁已释放而非锁竞争 no-op）。
- 实施前另用同口径手动 stub 跑通四形态（list/backends/dict/空/缺失），
  输出与上表逐条一致（空/缺失均 rc=1 且无捕获）。

可复现命令：

```
bash -n harness/colab-proxy-keepalive.sh
python3 -m pytest -q -p no:randomly tests/test_keepalive_scripts.py -k proxy_keepalive
```

### 3. 仓库测试与基线对账

同环境（Python 3.13.18 / pytest 8.4.2）双跑定向测试：

| 范围 | 基线（main 代码，改动前） | 本分支（改动后） |
| --- | --- | --- |
| `tests/test_keepalive_scripts.py tests/test_colab_proxy.py` | 28 passed in 21.42s | 29 passed in 21.52s |

计数差 +1 恰为测试面变化：删 1 个旧静态断言、增 2 个新动态推导用例，旧
keepalive 其余用例与 `test_colab_proxy.py` 全过。另跑 harness 相关
`tests/test_account_prep.py tests/test_harness_main.py`：22 passed in 4.22s。

全量测试与基线失败集对账：

- 基线失败集（引用同日 bootstrap 合入报告的双跑基线，口径 Python 3.13.18 /
  pytest 8.4.2）：25F，构成 `test_admin_app.py` 1、`test_colab_auth.py` 7、
  `test_config.py` 1、`test_env_report.py` 2、`test_login_finish.py` 3、
  `test_login_start.py` 4、`test_remote_runner.py` 2、`test_run_remote.py` 5，
  均为环境缺失类预存在失败（缺 `mcp_server_colab_exec` 等）。`90c0dde..5f5372e`
  增量只触 `executor_lease` feat（+5 passed）与文档，未触上述失败文件，故
  5f5372e 基线失败集应与之相同。
- 本分支全量（逐文件口径，与 bootstrap 合入报告同法）：单次 whole-suite
  `pytest -q tests` 在 1500s 上限处仍卡在已知慢文件
  `test_snt2_hazard_estimator.py`（rc=124），故改用仓库既有逐文件口径——
  57 个 `tests/test_*.py` 各自 `timeout 180 python3 -m pytest -q
  -p no:randomly --tb=short -rf <FILE>`，失败集由每文件 `FAILED` 行解析去重。
  结果：**1292 passed、25 FAILED**，timeout 集 = `{tests/test_snt2_hazard_estimator.py}`
  （rc=124，与 bootstrap 双侧 timeout 记录一致）。FAILED 构成与基线逐文件完全相同：
  `test_admin_app.py` 1、`test_colab_auth.py` 7、`test_config.py` 1、
  `test_env_report.py` 2、`test_login_finish.py` 3、`test_login_start.py` 4、
  `test_remote_runner.py` 2、`test_run_remote.py` 5。passed 1292 与 bootstrap
  合入树 merged 1291 相比恰 +1，唯一来源为本刀 keepalive 测试面
  （删 1 个旧静态用例、增 2 个新用例，净 +1），无其它文件计数变化。
- 同环境双跑对账（失败集）：在基线 worktree（`origin/main` @ `5f5372e`）用同参数
  复跑上述 8 个失败文件，得 FAILED nodeid 25 个；与本分支全量的 25 个 nodeid
  做集合 `diff`，结果为空——**两侧失败集完全一致，无新增失败**。25 个 nodeid 为：
  `test_admin_app.py::AdminHTTPTest::test_check_optional_deps_reports_status`、
  `test_colab_auth.py::GetCredentialsTest::` 下 7 个
  （`test_expired_creds_refresh_and_store`、`test_expired_without_refresh_token`、
  `test_get_account_token_no_token`、`test_get_account_token_refreshes`、
  `test_get_account_token_valid`、`test_install_patches_both_modules`、
  `test_valid_creds_no_refresh`）、
  `test_config.py::NamedAccessorsTest::test_defaults_with_clean_env`、
  `test_env_report.py::CollectHostTest::` 下 2 个
  （`test_keys_present`、`test_runtime_quirks_keys`）、
  `test_login_finish.py::MainArgsTest::` 下 3 个
  （`test_empty_arg_returns_2`、`test_no_args_returns_2`、
  `test_url_without_code_returns_2`）、
  `test_login_start.py::PkceTest::` 下 4 个
  （`test_charset_and_length`、`test_pair_consistent`、`test_random_each_time`、
  `test_redirect_uri`）、
  `test_remote_runner.py::RunCodeTest::` 下 2 个
  （`test_execute_failure_still_releases`、`test_success_releases`）、
  `test_run_remote.py::MainTest::` 下 5 个
  （`test_main_artifact_written`、`test_main_remote_failure_rc`、
  `test_main_returns_remote_rc`、`test_no_args_returns_2`、
  `test_template_executes_locally`）。

## 合入后宿主同步步骤（给监督，本 lane 不执行）

本 lane 只交付分支；合入 main、宿主同步、部署与 drill 均不在本刀范围内，
由监督在授权后执行：

1. **合入**：将 `fix/colab-proxy-upstreams-20261206` 合入 `main`（合入前复核
   main 未被本分支外提交改动脚本，文本冲突预期为零），推后 `ls-remote` 回读。
2. **sync-interface 同步宿主检出**：用既有 sync-interface 把控制面宿主检出
   同步到含本修复的 main 尖；核对宿主检出 `git rev-parse HEAD` 为合入尖（或其
   祖先链含修复提交）、`harness/colab-proxy-keepalive.sh` 与仓库版逐字一致
   （`sha256sum` 对 `git show HEAD:harness/colab-proxy-keepalive.sh`），
   hostpatch 分歧应随之归零——若宿主副本仍为旧 hostpatch 版，停步核对，勿叠改。
3. **git clean 核验**：`git status --porcelain` 应为空；`git clean -nd` 列出
   的仅应为可清理的未跟踪过程文件，确认无 `backends.json`/密钥类文件被卷入、
   无需保留的本地改动被 clean 误删后再由监督决定是否执行 clean（本报告不预先
   执行任何 clean）。
4. **keepalive relaunch drill**（监督授权后）：在宿主上让旧代理进程退出
   （或按既有 drill 手段停掉当前 `colab_proxy.py --listen 127.0.0.1:19000`），
   再跑 `bash harness/colab-proxy-keepalive.sh`；核 19000=200
   （如 `curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:19000/` = 200），
   并核新进程命令行 `--upstream` 全表与宿主 `backends.json` 中 `colab-*` 的
   `name:端口` 对逐条一致（只核对推导结果，勿回显整文件），
   `keepalive.log` 应有 `down -> start` 行、无 `abort` 行；
   `colab-proxy-status.json` 中 upstreams/targets 覆盖 a–i（含 h）。
   若推导为空走 abort（exit 1 且代理不起）属脚本预期保护行为，
   此时停步修 `backends.json`，不得手工以空表启动。
5. **已知后续（不在本刀范围）**：`harness/account_prep.py` 的代理缺口检查仍以
   正则解析 keepalive 文本里的静态 `--upstream` 行，动态推导后它将恒报文件侧
   缺口（活进程侧检查不受影响）。该工具口径更新应另开一刀，本刀按「只改
   keepalive 脚本及必要测试」未动它，先行在此登记。

## 收尾回读

实现提交推送后以 `git ls-remote <显式远端>` 回读本分支头与 `refs/heads/main`，
判据为：分支头父链含骨架 `cfa40c0` 与实现提交、`main` 仍为 `5f5372e…`
（本 lane 未写 main、未合入、未部署）。回读实测值见推送后的追加记录
（tip-independent：追加记录的文档提交只会使分支尖因此前进，上述判据不变），
终稿消息亦报告同一回读值。

### 推送后回读实测（追加于实现提交 `f143901` 推送后）

- `git ls-remote https://github.com/stickland1101/colab-lab.git
  refs/heads/fix/colab-proxy-upstreams-20261206 refs/heads/main` rc=0：
  分支头 = `f1439015b5b6e09ed6765f28fd18bde848472a22`，
  `main` = `5f5372eb287f4116f7eb0561044ca5aa2b9c23a3`（未被本 lane 改动）。
- 本地祖先核验：`origin/main` 为分支头祖先（rc=0）、骨架 `cfa40c0` 为祖先（rc=0）。
- 本追加段提交后分支尖只因本文件文档提交前进，判据不变；最终尖以收尾
  `ls-remote` 回读为准（终稿消息报告）。

COLAB-PROXY-FOLDBACK-DONE
