# colab bootstrap 合入报告 (feat/colab-blocking-bootstrap-20261205 → main)

状态：**DONE**（--no-ff 合入完成、双侧对称差 0、main 已推进；仅合入，未部署）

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

## Seg4 --no-ff 合入 main + push + ls-remote 回读（已完成）

- 合并提交 M=`33ba7b543bf85e8edc25154caadb69b8200404c8`（parents `0935324…`+`8825da3…`，策略 ort，零冲突），位于合入分支自 H' 起的 ff 链之上：`90c0dde → d4945ad(骨架) → 0935324(Seg1) → 33ba7b5(M) → 9e482eb(Seg2) → 08717a2/f7cce78/15dcaf7/a2d9a76(Seg3 逐块) → fd68d77(Seg3 终)`。
- 推送：`HEAD:refs/heads/main` + `HEAD:refs/heads/merge/colab-bootstrap-20261206` 一并 push，range `90c0dde..fd68d77`，**fast-forward 未强推**（推前 ls-remote 复核 main 仍 `90c0dde…`，无并发写者漂移；本 lane 为串行唯一 main 写者，保活/H3 排本刀后）。
- 推后回读（实测快照）：`refs/heads/main` = `fd68d777b4c0ad89c556ee869ecef68609321cc4`；`refs/heads/merge/colab-bootstrap-20261206` = 同值（main==合入分支尖）；`refs/heads/feat/colab-blocking-bootstrap-20261205` = `8825da3acb34a5047ee1882e212cc5f7bfb71dfc`（未改写）；`refs/heads/rebased/colab-bootstrap-20261206` = `66942381…`；`refs/heads/merge/bootstrap-mergeprep-20261206` = `992d3d00…`（3531 预备分支保留）。其后终稿/回读验证等文档提交只会 ff 继续前进 main 尖，判据以「M 在 main 历史中 + feat 为祖先」为准（tip-independent）。
- 祖先核验（对 fetch 后 `origin/main`）：`90c0dde` rc=0、`8825da3a` rc=0、M `33ba7b5` rc=0；rebase 证据头 R `66942381` rc=1、预备头 `992d3d0` rc=1（均为证据分支、不进 main 父链，预期且如实登记）。
- 对基线 H' 总差（至 Seg3 终时点）：8 文件 +725/−5（feat 7 文件 +623/−5 加本报告）；代码面与 rebase 后树一致（Seg2 已证）。

## Seg5 终稿入仓 + 合入后冒烟任务书（本节即任务书，只写不执行）

**范围与授权边界**：本刀只合入，未部署、未拉 GHCR 镜像、未重启控制器、未启动任何 kernel、未改预算/probe/spec；合入树中启用面保持关闭——`LeaseConfig.bootstrap_blocking=False` 默认（`executor_lease.py:266`）、admin env `BRIDGE_BOOTSTRAP_BLOCKING` 默认读 `0`（`admin_app.py:360`）、渲染默认 `BOOTSTRAP_BLOCKING_DEFAULT=False`。下述任务书须在**授权部署 lane 完成部署后**由冒烟/实验 lane 执行；本节不授权部署、不授权生产启用、不授权默认开启阻塞。源流沿 3531 预备 §4 并按已落地新头口径复核（claim TTL 新语义、双开关、队列排队风险）。所有记录禁止落 token/凭据原文（lease_id/kernel_id 可记，token 一律 redacted）。

### S0 部署对账 + 默认关冒烟（先于一切阻塞测试）

- 每步固定记录：部署产物对应 main 提交全长（部署 lane 记录）、控制面 `BRIDGE_BOOTSTRAP_BLOCKING` 实际值（期望未设或 0）、`bootstrap_blocking` 默认 False 生效证据、远端 env 是否预置（录入须显式）。每 lease 字段：arm/步 id、账号、lease_id、kernel_id、bootstrap 起止、ACTIVE 时刻、维护请求/开始/完成时刻、serve pid 与死亡时刻、wait cell（若有）调度/开始/结束与原始 rc/stdout/stderr 摘要、kernel 退出与 runtime 释放、终态与原因分类。
- lease 注册：默认配置单 cell create→STARTING→ACTIVE→stop；期望超时内完成、`__BRIDGE_BOOTSTRAP__` marker 正常、ACTIVE 时序与合入前一致、**无** `__BRIDGE_HEARTBEAT__`。出现心跳判远端 env 预置嫌疑：停测、清除/显式记录远端 `BRIDGE_BOOTSTRAP_BLOCKING` 后重测，不得带病进 S1。
- claim 冒烟：测试 nonce 以 ttl 下限内值（默认 600）签发+消费成功；ttl=25201 探针须被拒（ValueError/拒绝式，非封顶签发）——此探针只验拒绝，不得签发超限凭据使用；ttl=25200 边界口径按主侧记录（可选）。
- 维护 spot：ACTIVE 后 probe、workspace sync（含 git 凭据同步、npm ci 启动最佳努力链）记录三时刻无异常排队；stop 后 kill 在 60s 口径内、终态 STOPPED、keepalive 停、无残留 holding。
- **S0 通过判据**：注册 ACTIVE 成功、claim 签发/拒绝符合上、probe/sync 无破坏、stop 干净释放。不通过停 S0，S1 前置门不开放。

### S1 阻塞开短冒烟（单账号、短时，验 F3 时序与 kill 排队）

- 双开关逐项定值记录：控制面 `bootstrap_blocking=True`；远端 env 明示取值（允许未设——二阶段渲染默认 True——但须写明；显式 0 使 wait 立即返回、本测作废）。
- 时序硬判据：首阶段返回 < ACTIVE ≤ wait 调度 < 首心跳；wait 与首阶段同 kernel；wait 超时 13h 口径回读。顺序颠倒即 FAIL。
- 维护排队实测：wait 占 kernel 时发无害维护（probe 或等价 exec），量化请求→开始延迟（只记录、不预设通过线，写入实验报告供主代理判 SLA）。
- 收尾风险测：以 stop/kill 结束（kill 预期排 wait 后，60s 客户端可能在排队耗尽）：记录 kill 请求/开始/完成、客户端是否超时、远端是否事后执行、wait 原始 rc/stdout（`SystemExit(2)` 映射可能性原样记录 0/2/其他）；如条件允许取一例 serve pid 受控死亡样本：末次心跳、`__BRIDGE_EXIT__` 日志尾、`blocking_bootstrap_wait_done` 日志行、wait rc 不把已 ACTIVE 租约拖回失败态。
- **S1 通过判据**：ACTIVE 先于 wait；wait 结束不拖回失败；kill/stop 最终终止 lease 并释放 runtime；无孤儿 kernel/runtime（同账号下条 lease 可成功 allocate 为辅助证据）；无残留 holding。任一孤儿/kill 不达即 FAIL：保持默认关、另开诊断、不进长实验。

### S2 单账号 A/B 生存实验前置门（实验由主代理排期，本刀不跑）

- 设计：同账号依次 A（旧单 cell）/B（阻塞两阶段）各一 lease，空闲观测各 ≥60 分钟；死亡分类 idle reclaim / 12h cap / 其他（其他须留 Colab/API、serve 日志尾、控制面错误分类）；对照 KM 基线中位 6.1 分钟、10 分钟内死亡 72.8%，报中位、10 分钟死亡率、删失样本、死因分布。
- **开跑前置清单（任一未勾不得开）**：S0/S1 均 PASS 且记录含部署提交全长；单账号指定且当前无 holding（依次非并行）；双开关逐臂记录（A 臂 False+env 未设/显式 0，出现心跳即数据作废按 env 污染处理；B 臂 True+env 定值）；两臂维护策略均为默认 queue（interrupt/bridge 未实现，禁止选）；观察窗/字段表/死亡分类口径预登记。
- **实验通过判据（实验 lane/主代理判定）**：阻塞组中位存活 ≥30 分钟，且 kill/probe/workspace sync/git 凭据同步/npm ci 无破坏（queue 延迟已量化且主代理认可）——双条件同满足才可建议生产启用。不满足：保持默认关；中位 <30 分钟或维护破坏即实验不通过，不得以单次长存活替代中位。

### 失败与回滚纪律

- 任一阶段 FAIL：阻塞回默认关（控制面 env 未设/0 且 cfg False 双确认）、清残留 lease/runtime、留日志尾与原始 rc 后停测诊断；不得为测出效果放宽 S0/S1 硬判据（ACTIVE 时序、孤儿、holding 残留）。
- 本任务书不含部署步骤与生产启用授权；冒烟/A/B 与部署、启用各须授权 lane 在证据齐备后执行。启用门在本刀后仍保持关闭。

### 逐段 push 回读台账

| 段 | commit | 内容 | push/回读 |
|---|---|---|---|
| 骨架 | `d4945ad7` | Gate0 + 骨架（基点 `90c0dde`） | push rc=0，merge 分支头回读同值 |
| Seg1 | `09353242` | 3531 预备表 × 新头 merge-tree（树 `858087e0` rc=0） | push+回读，main 未动 |
| 合并构造 | M=`33ba7b543bf85e8edc25154caadb69b8200404c8` | `--no-ff` ort 零冲突，parents `0935324`+`8825da3` | 随 Seg2 checkpoint 推合入分支后回读；Seg4 才推 main |
| Rebase 证据 | R=`66942381` → `rebased/colab-bootstrap-20261206` | 16/16 干净、树=`858087e0` | push+ls-remote 回读同值 |
| Seg2 | `9e482ebc` | rebase 实演 + 构造决策 + 树等价 | push+回读，main 未动 |
| Seg3 逐块 | `08717a2`/`f7cce78`/`15dcaf7`/`a2d9a76` | chunk1–4 对称差∅ 逐块 checkpoint | 每块 push+ls-remote 回读，main 未动；原始件上 Drive 逐块 lsl 回读 |
| Seg3 终 | `fd68d777` | 全量 25F/1291P vs 25F/1286P、对称差∅、Gate A 89 vs 84 | push 至合入分支，推前 main 复核仍 `90c0dde` |
| Seg4 | `90c0dde..fd68d77` → `origin/main` | ff 推进 main==合入分支 | 推后 ls-remote 回读三头如 Seg4 节，祖先核验 rc 如实登记 |
| Seg5 终稿 | 本提交（自身 hash 以最终回读为准） | 冒烟任务书 + 台账 + marker | push 至 main 与合入分支并 ls-remote 回读；回读验证见后续 tip-independent 追加段（若有），不改变本段结论 |

实际落点 = 远端 `main`（合入）与 `merge/colab-bootstrap-20261206`（同尖 ff 双写记录链）；后端 = GitHub 显式远端，运行主机名 `c781f8d0c7f3`。范围声明：只合入，未部署、未拉镜像、未启 kernel、未改预算/probe/spec，启用门保持关闭；保活/H3 合入排本刀后。

### 推后回读验证（终稿提交后追加，tip-independent）

- 终稿提交 `236c5d7c2a672c72d79cfac03fa6c34ddcb8323e` push 后实测快照：`refs/heads/main` = `refs/heads/merge/colab-bootstrap-20261206` = `236c5d7…`（同尖，range `fd68d77..236c5d7` ff 双推）；`refs/heads/feat/colab-blocking-bootstrap-20261205` 仍 `8825da3a…`。
- 本追加段提交后 main 尖只会因本文件文档提交 ff 前进；判据不变：M=`33ba7b5` 与原 feat `8825da3a` 为 `origin/main` 祖先（Seg4 已验 rc=0）、`90c0dde` 为祖先、无强推；最终尖以收尾 `ls-remote` 回读为准（收尾消息报告）。marker 行保持全文唯一并居文末。

COLAB-BOOTSTRAP-MERGE-DONE
