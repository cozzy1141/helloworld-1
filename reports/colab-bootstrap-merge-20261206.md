# colab bootstrap 合入报告 (feat/colab-blocking-bootstrap-20261205 → main)

状态：**IN PROGRESS**（骨架已入仓，Gate0(ls-remote) 通过，合入未执行，终稿 marker 待全部门禁闭环后填）

- 显式远端：https://github.com/stickland1101/colab-lab.git （仅此显式远端，未从任何租约文件推断）
- 合入源（题面）：`feat/colab-blocking-bootstrap-20261205` @ `8825da3a`（3459 DONE + 3470 复验 PASS @ `9c1e18e3`）
- 基线 main（题面）：`90c0dde`（3485 kernelerr 合入已落地，Gate0 回读为准）
- 合入预备参照：3531 合入预备 DONE @ `992d3d0`（gated 3485，预备表待 Seg1 对新头重算）
- 合入分支：`merge/colab-bootstrap-20261206`（本骨架分支，基于 `90c0dde`）
- 串行唯一 main 写者：本 lane；保活/H3 合入排本刀后，不抢写者
- 禁令：禁部署、禁拉镜像、禁启 kernel、禁改预算/probe/spec；启用门保持关闭。只合入不部署。

## Seg0 Gate0（骨架回读前）

| 项 | 结果 |
| --- | --- |
| 凭据 | `mkdir -p ~/.config/git && cp /work/credstage/.git-credentials ~/.config/git/credentials && chmod 600 && git config --global credential.helper store` 已执行（值未打印） |
| `timeout 60 git ls-remote <远端> HEAD` | rc=0，回读 `90c0ddedbeb58ba03532560105dba5389413df1b`（与题面 main `90c0dde` 一致） |
| `git ls-remote refs/heads/main feat/...` | main=`90c0dde…`、feat=`8825da3acb34a5047ee1882e212cc5f7bfb71dfc`（与题面一致，详见终稿回读表） |
| 取仓方式 | `git clone --depth 1 --filter=tree:0 --sparse --branch main`（禁 `blob:none`、禁全量 clone） |
| 实际后端与主机名 | remote 优先；后端=GitHub 远端 `github.com/stickland1101/colab-lab.git`；本运行机 hostname=`c781f8d0c7f3`（Seg0 实测） |
| 数据产物纪律 | 只写 Drive（rclone 配置 `/work/rclone-stage/rclone.conf`、二进制 `/work/rclone-bin-stage/rclone`，写前 `rclone about` 查余量），不写本地数据产物、不进 git（工作克隆/测试日志为过程文件，终稿注明实际处置） |

## Seg1 3531 预备表 × 新头 merge-tree 冲突面重算（已重算，待 rebase/测试段）

3531 预备报告 `reports/bootstrap-mergeprep-20261206.md`（`merge/bootstrap-mergeprep-20261206` @ `992d3d00c26d3c954e895d975aadf1694fd2efd8`）基线为旧 main `e9ddb03`，§2.5 强制：main 漂移至新头 H' 后须按 H' 重演（重算 merge-base、重跑 merge-tree、重核七文件、双侧门禁基线改 H'），禁沿用旧树作合入结果。本刀 H'=现 main `90c0ddedbeb58ba03532560105dba5389413df1b`（3485 kernelerr 已落地，Gate0 回读）。

| 项 | 3531 预演（旧头 e9ddb03） | 本刀重算（新头 90c0dde） |
| --- | --- | --- |
| merge-base(feat, main) | `f5260efbd1903f04b270558c1686f1f46291bfc4` | **仍 `f5260efb…`**（实测） |
| 提交距离 | base..main=60（预备时浅取计数）、base..feat=16 | depth=120 定向 fetch 后：base..main=**78**（至 e9ddb03 为 70，3485 链 +8）、base..feat=16、main..feat=16、feat..main=78 |
| merge-tree 命令 | `git merge-tree --write-tree --name-only --merge-base=f5260ef… origin/main origin/feat/…`（git 2.43.0） | 同命令（显式 base 与自动 base 两路均跑） |
| 结果 | rc=0，树 `47abe41de1229e2437462a08c138ccfb76a2ce0c`，无冲突文件 | **rc=0，树 `858087e075095b2c8e841d50f3915cf030f3c591`，仅输出树行、无冲突文件（文本层零冲突）** |
| 合并树 vs main | = feat 7 文件（+623/−5） | **恰 = feat 7 文件（623 insertions / 5 deletions），与预演逐文件一致** |
| 合并树 vs feat | = main 侧 17 文件 | **恰 = main 侧 19 文件**（17 + 3485 落地文件，见下） |
| 新旧合并树差 | — | `47abe41d`→`858087e0` 差恰为 3485 落地 4 文件：`harness/kaggle_lease.py`(+127/−4)、`tests/test_kaggle_lease.py`(+78)、`reports/kaggle-kernelerr-diag-20261205.md`(A +167)、`reports/kaggle-kernelerr-diag-merge-20261205.md`(A +90)；即 H' 相对 e9ddb03 的全部增量，无额外漂移 |
| 双侧改动交集 | 0 | **0**（`comm` 比对 base..H' 19 文件与 base..feat 7 文件交集为空，rc=0） |

逐文件处置（沿用预备表 §2.2，H' 未触碰 feat 任一文件，故处置不变；executor 代码面行号在新合并树复 grep 与预演一致）：

| # | 文件（feat 相对 f5260ef） | H' 侧是否改动 | 处置 |
|---|---|---|---|
| 1 | `harness/admin_app.py` M +2 | 否 | 取 feat 版：`LeaseConfig.bootstrap_blocking` 由 env `BRIDGE_BOOTSTRAP_BLOCKING`（1/true/yes/on）读、默认关。与远端 env 覆盖为两道开关，冒烟须双记 |
| 2 | `harness/colab_templates.py` M +47 | 否 | 取 feat 版：`_BLOCKING_BOOTSTRAP_SUFFIX`/`_BLOCKING_WAIT_TEMPLATE`。V1 裁决默认渲染多尾部后缀（+934 字节，行为等价），合入不得改渲染分支求字节一致 |
| 3 | `harness/executor_lease.py` M +119 | 否 | 取 feat 版（语义核心）：`bootstrap_blocking=False` 默认关、13h 超时、策略三值校验（仅 queue 实现，余两值同 queue 行为，诚实口径）；F2 `_restart_serve` 阻塞开去 300s 封顶；F3 两阶段（首阶段启 serve→ACTIVE CAS→同 kernel wait，wait rc 只记日志不拖回失败态）。新合并树复 grep：字段 `:266-267`、策略校验 `:215-217`、`_kill_remote:916`、`sync_workspace:1354`、`_sync_git_credentials:1488`、`_start_npm_ci:1545`、`_probe_once:2343`、`_restart_serve:2381`、`_probe_active:2433`、`_stop_worker:1899`、`_recover:2060`，与预演 §3.3 一致 |
| 4 | `tests/test_executor_lease.py` M +164 | 否 | 取 feat 版：新增 5 测试（默认关渲染、阻塞渲染+长超时、pid 死后非零+心跳、`test_restart_serve_blocking_timeout_not_capped_at_300`、`test_bootstrap_blocking_two_stage_active_before_wait_same_kernel`） |
| 5 | `reports/colab-blocking-bootstrap-20261205.md` A +145 | 否（main 无此路径） | 原样带入（3459 实现报告 + V3 F1–F4） |
| 6 | `reports/colab-blocking-bootstrap-20261205-f4-evidence.jsonl` A +110 | 否 | 原样带入（F4 历史证据 55 文件×双侧；本刀新证据另记，不覆盖冒充） |
| 7 | `reports/colab-blocking-bootstrap-20261205-test-evidence.txt` A +41 | 否 | 原样带入但标注陈旧（V3 前 87 passed 检查点，已被 89 passed 取代，定向数以本刀复算为准） |

语义面（非文本，沿用预备 §2.4）：main 侧改 claim/kaggle 租约族、feat 改 colab executor 族，文本零重叠；仍须 Seg3 双侧门禁 + 冒烟覆盖跨族交互（claim TTL 25200 拒绝新语义不得被冒烟误用 >25200）；双开关独立；`interrupt/bridge` 无实现分支不得宣传；`SystemExit(2)` 外部 rc 映射为 A/B 观测项，本仓不可见。预备的假想树 `300e5ddc…` 为预备 lane 本地 merge-tree 产物（未入远端对象库，本机按需拉取失败已记录），本刀以实测树 `858087e0` 为准，假想树仅作预演沿革。

## Seg2 Rebase 实演 + 合入构造（已构造，待 Seg3 门禁后才推 main）

按题面「rebase 后双侧…」与 3531 §2.5 重演点，先在独立克隆真实执行 rebase，再做 `--no-ff` 合入构造，两者树等价性实测如下：

| 项 | 实测 |
| --- | --- |
| Rebase 对象/目标 | `feat/colab-blocking-bootstrap-20261205` @ `8825da3a…` → `origin/main` @ `90c0dde…`（专用克隆 `git clone --depth 1 --filter=tree:0 --sparse --branch feat/…` 后定向 fetch 加深至含 merge-base `f5260ef`；首次浅层态 rebase 出现 add/add 假冲突系深度不足伪象，已 abort 并加深后重演，不计入冲突面） |
| Rebase 结果 | **16/16 干净，rc=0，零冲突**，新头 R=`66942381d74e12412223f01ec85287ce28620564`；`R^{tree}` = `858087e075095b2c8e841d50f3915cf030f3c591`，与 Seg1 merge-tree 结果**逐字一致** |
| R 证据落点 | 已 push 至 `rebased/colab-bootstrap-20261206` @ `66942381…` 并 ls-remote 回读同值（main 未动）；R 相对 H' 差恰为 feat 7 文件（+623/−5） |
| 合入构造（最终入 main 的父链） | 在合入分支（H' + 骨架 `d4945ad` + Seg1 `0935324`）上 `git merge --no-ff origin/feat/colab-blocking-bootstrap-20261205`，策略 `ort`，**零冲突 rc=0**；合并提交 M=`33ba7b543bf85e8edc25154caadb69b8200404c8`，parents=`0935324…` + `8825da3…`，subject=`merge(colab-bootstrap): feat/colab-blocking-bootstrap-20261205 -> main (opt-in blocking bootstrap, default off)` |
| 树等价核验 | M 的树 `c0e3f05d9676322ee60fa3e102494dac7621744b` vs MT/R 树：差**仅** `reports/colab-bootstrap-merge-20261206.md`（本合入报告，+68 行骨架至 Seg1 时点）；代码/测试树与 rebase 后树完全一致 |
| 为何 parent2 取原 feat 而非 R | 原 feat `8825da3a` 是 3459 DONE + 3470 复验 PASS（`9c1e18e3`，在其上仅加复验报告文档提交、代码树不变）的被合对象；树既已证明与 rebase 后逐字一致，取原哈希为 parent 可使被合对象本身成为 main 祖先（repo 历次合入刀惯例，如 3485 合并提交 `f494c79` parent2=原 feat `5a9e0bb`），不丢已验链；R 仅作 rebase 实演证据分支，不进 main 父链（`merge-base --is-ancestor R M` rc=1 为预期，报告如实登记） |
| main 状态 | Seg3 门禁通过前**不推 main**；本段仅在合入分支 checkpoint 并回读（main 仍 `90c0dde…`） |

## Seg3 双侧全量测试门禁（进行中，逐块 checkpoint）

口径（双侧同解释器 Python 3.13.18 / pytest 8.4.2 / 同参数，基线 25F 口径同步重跑而非沿用历史数）：合并树 M=`33ba7b5`（worktree `/tmp/bootstrap-merged`）vs 基线 H'=M 第一父链上 `90c0dde`（worktree `/tmp/bootstrap-baseline`）；文件范围 = H' 树全部 `tests/test_*.py` **57 文件**（双侧文件集合完全一致，实测）；逐文件 `timeout 180 python3 -m pytest -q -p no:randomly --tb=short <FILE>`、同文件 merged/baseline 交错成对、分块 ≤12 文件；失败集由每文件输出 `FAILED` 行解析去重，passed/timeout 逐文件记录；原始日志/JSONL 只上 Drive `gdrive:colab-lab-data/merge-bootstrap-20261206/`（写前 `rclone about gdrive:` 实测 Total 15GiB / Free 7.155GiB，rc=0），不进 git。环境缺 `mcp_server_colab_exec`（与历史 25F 基线同环境，未装依赖）。

| 块 | 文件区间 | merged (F/P) | baseline (F/P) | 本块对称差 | 状态 |
|---|---|---|---|---|---|
| 1 | [0:12) `test_account_prep`…`test_colab_auth` | 8F/239P | 8F/239P | **∅**（含 `test_admin_app` 双侧同 1F/49P、`test_colab_auth` 双侧同 7F/6P，逐文件 passed/timeout 亦一致） | DONE，chunk1 JSONL+失败文件原文已上 Drive `chunk1-rawfailing/` 并 lsl 回读 |
| 2 | [12:24) `test_colab_proxy`…`test_executor_lease` | 3F/250P | 3F/245P | **∅**（`test_config` 双侧同 1F、`test_env_report` 双侧同 2F；定向 Gate A：merged **89P** vs baseline **84P**，差 +5 恰为 feat 新增 5 测试，新头未触该文件故期望 89 成立） | DONE，chunk2 已上 Drive `chunk2-rawfailing/` 回读 |
| 3 | [24:36) `test_gpu`…`test_probe_assign` | 7F/240P* | 7F/240P* | **∅**（`test_login_finish` 双侧同 3F、`test_login_start` 双侧同 4F，均为缺 `mcp_server_colab_exec`；*该两文件双侧均 0 passed，汇总行无 passed 字样，计数按 0 计） | DONE，chunk3 已上 Drive `chunk3-rawfailing/` 回读 |
| 4 | [36:48) `test_recalibrate`…`test_rotation_rescue` | 2F/412P | 2F/412P | **∅**（`test_remote_runner` 双侧同 2F；新增自 base 的 `test_recalibrate`/`test_recalibrate_v2_adapter` 双侧同全过） | DONE，chunk4 已上 Drive `chunk4-rawfailing/` 回读 |
| 5 | [48:57) `test_run_remote`…`test_waf_exempt` | 5F/150P* | 5F/150P* | **∅**（`test_run_remote` 双侧同 5F/0P；`test_snt2_hazard_estimator` 双侧同 180s timeout、`rc=124`；*passedNone 文件按 0P 计：`test_login_finish`/`test_login_start`/`test_run_remote` 双侧原文汇总行均无 passed 字样，慢文件 timeout 无计数） | DONE，chunk5 + 全量 `all.jsonl`（114 行）已上 Drive `chunk5-rawfailing/` 回读 |

**全量聚合（57 文件×2 侧=114 行，逐块实测后集合比较）**：

| 判据 | merged M=`33ba7b5` | baseline H'=`90c0dde` | 结果 |
| --- | --- | --- | --- |
| 失败 nodeid 集 | 25 | 25 | 交集 25；**merged-only=[]、baseline-only=[]、对称差=∅** |
| passed 合计（慢文件 timeout 侧无计数按 0） | 1291 | 1286 | 差 **+5**，唯一来源 `test_executor_lease.py` 89 vs 84（见 Gate A） |
| timeout 集合 | `{tests/test_snt2_hazard_estimator.py}` | 同左 | **timeout-diff=∅**（双侧均 180.0/180.1s、rc=124） |
| per-file differences | — | — | 除 executor passed +5 外，逐文件 failed 集/passed 数/timeout 三项全一致（`per-file differences: none`，executor 的 5 项失败面差异为 0） |
| 耗时合计 | 698.5s | 732.7s | 仅记录，不作判据 |

- 失败集构成（双侧完全一致，与 feat F4 历史 25 全集逐 nodeid 比对集合相等）：`test_admin_app.py` 1、`test_colab_auth.py` 7、`test_config.py` 1、`test_env_report.py` 2、`test_login_finish.py` 3、`test_login_start.py` 4、`test_remote_runner.py` 2、`test_run_remote.py` 5，共 25；均为环境缺失类预存在失败（缺 `mcp_server_colab_exec` 等，与历史基线口径同步重跑所得，非沿用历史数）。
- Gate A 定向：`tests/test_executor_lease.py` merged **89 passed** vs baseline **84 passed**，差 +5 恰为 feat 新增 5 测试（默认关渲染、阻塞渲染+长超时、pid 死后非零+心跳、`test_restart_serve_blocking_timeout_not_capped_at_300`、`test_bootstrap_blocking_two_stage_active_before_wait_same_kernel`）；Seg1 已核 H' 未触该文件，89 为新头下正确期望值。
- F1/F2/F3 代码面临合并树复核：Seg1 复 grep 行号与预备 §3.3 一致（`_kill_remote:916`、`sync_workspace:1354`、`_sync_git_credentials:1488`、`_start_npm_ci:1545`、`_probe_once:2343`、`_restart_serve:2381`、`_probe_active:2433`、`_stop_worker:1899`、`_recover:2060`；字段 `:266-267`、策略校验 `:215-217`、模板后缀/等待模板、admin env 读取均在案）。`blocking_maintenance_policy` 仍为仅 queue 实现、三值同行为的诚实口径，`SystemExit(2)` 外部 rc 映射仍为冒烟 A/B 观测项。
- 原始证据：逐块 `chunk{N}.jsonl` + 全量 `all.jsonl` + 失败文件双侧原文已上 Drive `gdrive:colab-lab-data/merge-bootstrap-20261206/chunk{1..5}-rawfailing/`（逐块 lsl 回读在案）；数据产物未进 git（本报告仅记聚合与构成）、未留本地数据产物（`/tmp` 过程件用后清理）。
- **Gate B 判定：PASS**（对称差=∅、timeout-diff=∅、per-file differences: none）。

## Seg4 --no-ff 合入 main + push + ls-remote 回读（待填）

- `--no-ff` 合入后 push 至 `origin/main`（fast-forward 链），推后逐项 `ls-remote` 回读 main/合入分支/feat 头，祖先核验如实登记。

## Seg5 终稿入仓 + 合入后冒烟任务书（待填）

- 本报告终稿随合入入仓并 push 回读；附合入后冒烟任务书（只写任务书不执行：禁部署/禁拉镜像/禁启 kernel/启用门关闭）。
- 终稿 marker：`COLAB-BOOTSTRAP-MERGE-DONE` / `COLAB-BOOTSTRAP-MERGE-PARTIAL`（仅终稿文本有效，骨架无 marker 效力）。
