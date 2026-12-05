# plug-admin-ui F1 阻塞缺陷修复（F1FIX，分支续修）

- 对象分支：`feat/plug-admin-ui-20261206`
- 远端（显式）：`https://github.com/stickland1101/colab-lab.git`
- 禁令：不写 main、不部署、不改启用门；只推 feat 分支

## seg0 骨架 / Gate0

- Gate0 凭据：`cp /work/credstage/.git-credentials ~/.config/git/credentials`，`chmod 600`，`credential.helper store`，`gc.auto 0`；只核 mode/size=600/397，值未打印。
- `ls-remote` 回读：`main=5f5372eb287f4116f7eb0561044ca5aa2b9c23a3`（与任务给定一致，无漂移）、`feat/plug-admin-ui-20261206=b32a50162817a7f2fa7c39af54474ac23f2c8013`（一致）、`verify/plug-admin-ui-20261206=ae75b8c579e00e3689f5a6cae5fc826ddd2b17d7`（与背景一致）。
- 独占克隆：`git clone --filter=tree:0 --sparse --no-checkout` → `/work/colab-lab-plug-f1fix`（control 拼写 `/home/collin/colab-lab-plug-f1fix`，含任务名 plug-f1fix；不存在复用共享 `/work/colab-lab`）。
- F1 背景：3556 复验 FAIL（verify @ae75b8c）——discovered 优先取代 legacy 后 kaggle/modelscope/survival 卡片 controls 全 false、budget.limit=0、REGISTER since_push=0。
- 计划：先 rebase 现 main（冲突逐项登记）→ 选最小修复面（A 聚合层回退 legacy 面 / B 发布层补面，二选一留证）→ 新增 F1 回归用例 → 定向测试 + 双侧 symdiff 0 → 401/假token 422/390px 抽查。

（seg0 骨架，逐段追加）

## seg1 rebase（现 main 为基线）

- seg0：骨架批 `eec0ed4b069380d15664cc908a2d631e27aa0d85` 已 push 并 `ls-remote` 回读一致（feat=eec0ed4，main=5f5372e）。
- rebase：`git rebase origin/main`（`5f5372eb287f4116f7eb0561044ca5aa2b9c23a3`）**干净完成，冲突 0 项**（4 commits：fac4ebe/35e95d5/b32a501/eec0ed4 顺序重放）。
- rebase 后基线头：`5f5372e`；本地 HEAD=`87dcdd5`（骨架批重写后），`origin/main..HEAD` 共 4 commits；双侧基线以现 main `5f5372e` 为准（不再是旧基线 e9ddb03）。
- 重叠面说明：现 main 自 e9ddb03 起改过 admin_app/executor_lease/kaggle_lease（blocking bootstrap 等），rebase 文本干净；`git diff b32a501..HEAD` 在这些文件上的差异均为 main 侧改动合入，`admin_pools.py`/`provider_status.py` 无改动。

## seg1 F1 离线复现（修复前，3556 方法原样）

用真 `KaggleLeaseController._publish_provider_status` 写 discovered 文档，再 `aggregate_pool_snapshots`：

```
BEFORE_FIX discovered controls: {'stop': False, 'takeover': False, 'sentinel': False}
BEFORE_FIX discovered budget: {'day': '', 'used': 0, 'limit': 0}
BEFORE_FIX discovered register: {'timeout_s': 5400, 'since_push': 0, 'deadline': 0}
BEFORE_FIX legacy controls: {'stop': True, 'takeover': True, 'sentinel': True}
BEFORE_FIX legacy budget/register: {'day': 'd', 'used': 3, 'limit': 10} {'timeout_s': 5400, 'since_push': <now-600>, ...}
```

结论：F1 在 rebase 后仍可复现（与 3556 实测一致）。

## seg1 修复面选择（留证）

选 **A. 聚合层**回退（最小面），弃 B：

- A 只改 `harness/admin_pools.py:aggregate_pool_snapshots` 一处聚合逻辑：discovered 条目按 lease 匹配 legacy 卡，缺面时继承 legacy 的 controls/budget/REGISTER（及空缺的 legacy-only 展示字段）；discovered 自带非缺面值优先。
- B 需同时改 kaggle/modelscope/colab 三控制器发布面并扩冻结契约（controls/budget 不在契约字段内），跨面且回归面大，与“优先最小面”相悖。
- A 还能修复任何已部署的旧发布文档（无需等控制器升级），且新 provider（无 legacy 对应）不受影响。

## seg2 修复（A 聚合层）+ 会话迁移注记

- 注记：上一执行器（hostname 359b25a3661b）传输中断后会话迁移到新执行器（hostname 3ebc443334e1），旧克隆未推送修复丢失于旧盘；远端 seg0/seg1（e7be2a4）完整，已在新执行器于 `/work/colab-lab-plug-f1fix` 重克隆续修（独占目录含 plug-f1fix），修复代码按 seg1 已定 A 方案重落，结果与迁移前自测一致（见下）。
- 改动：`harness/admin_pools.py` 新增 `_find_legacy_card`（id/instance_id/backend 匹配）+ `_apply_legacy_faces`；`aggregate_pool_snapshots` 在 discovered 与 legacy 同 canonical 时按同 lease 回退缺面，并置 `legacy_key`。匹配规则：controls 全假视为缺面、budget.limit=0 视为缺面、register.since_push=0 视为缺面才继承 legacy；discovered 任一 controls 为真 / budget.limit 非零 / register.since_push 非零则自带面优先；resident 不继承 register；多 lease 未匹配不误配，单 lease 对单 lease 时 sole 回退。
- 新增回归：`tests/test_plug_admin_ui.py` +6 例（HTTP 聚合 kaggle 继承 F1、真 KaggleLeaseController 离线复现转绿、modelscope、survival→colab 别名、discovered 自带面优先、未匹配 lease 不继承）→ `test_plug_admin_ui.py` 18 passed（原 12）。
- 3556 离线复现（修复后）：discovered controls={stop,takeover,sentinel 全 True}、budget={day:d,used:3,limit:10}、register.since_push=<now-600>，与 legacy 一致；discovered balance 7 starts 保留。

## seg3 双侧全量（分块同配方，逐块推报告）

配方：候选树（feat@7a9bd1d 代码）与基线树（origin/main@5f5372e）各跑 `python3 -m pytest -q -p no:cacheprovider`（分块覆盖全部 tests/test_*.py，双侧并行、独立 HOME=/tmp/f1fix-home-{cand,base}，基线跳过候选独有文件），逐块比较 `^FAILED` 集合。

- S1（account_prep, acp_agent_env_migrate, acp_env, admin_app, admin_drive, admin_extended, admin_lease_routes, admin_leased_pools, bench_matmul, bridge_executor）：候选 1F/196P/1S，基线 1F/197P（候选 1 例 skip 与基线 passed 口径差 1，FAILED 集合不受影响），FAILED 集合 diff 空（symdiff 0）；唯一失败为既有 `test_check_optional_deps_reports_status`（缺 mcp_server_colab_exec）。

- S2（claim, colab_auth, colab_proxy, config, cpu_runner, cred, deploy_cf, deploy_cf_routes, drive_creds, drive_phase2）：FAILED 集合 diff 见推送时核对（下行以实际 diff 为准）。
10 failed, 167 passed in 156.74s (0:02:36)
10 failed, 167 passed in 153.73s (0:02:33)
S2 symdiff 空（FAILED 集合 identical）。
- S3（drive_rclone_onedrive, drive_scheduler, env_report, executor_lease, gpu, harness_main, hazard, kaggle_lease, keepalive_scripts, lease_params）：候选 2F/258P、基线 2F/258P，FAILED 集合 diff 空（symdiff 0；唯一失败 env_report 两例既有）。
- S4（logging_setup, login_finish, login_start, modelscope_lease, plug_admin_ui[候选独有], pool_scaleout_optimizations, probe_assign, recalibrate, recalibrate_v2_adapter, remote_runner）：候选 9F/175P、基线 9F/157P（差 +18 = 候选独有 test_plug_admin_ui.py 18 例全过），FAILED 集合 diff 空（symdiff 以实际 diff 为准）。
S4 symdiff 空。
- S5（rotation*, run_remote）：候选/基线 FAILED 集合 diff 空则 symdiff 0（5F 为 run_remote 既有环境失败），计数见日志尾行（上行）。
5 failed, 360 passed in 56.56s
5 failed, 360 passed in 55.17s

## seg4 定向 / 鉴权 / 浏览器（迁移前执行器同树实测 + 本机复跑定向）

- 定向套件（test_plug_admin_ui + test_admin_app + test_admin_leased_pools + test_executor_lease + test_kaggle_lease + test_modelscope_lease + test_logging_setup + test_claim）：**332 passed / 1 failed**，唯一失败 `test_check_optional_deps_reports_status`（缺可选依赖 mcp_server_colab_exec，与 3556 基线同项）。
- 未鉴权：`GET /api/pools` **401** —— `test_aggregate_requires_auth` 通过，浏览器 fixture 下 curl 同为 401。
- 假 token 不落盘：`test_modelscope_fake_token_401_is_rejected_without_fallback`、`test_modelscope_fake_token_no_token_file_no_account_row` 两例通过（探针失败 422 口径不变、无 token 文件/账号行落盘）。
- 浏览器对照（真 admin App fixture：kaggle/modelscope/colab 三份 discovered 文档 + 对应 legacy 文件并存，agent-browser）：1280 宽三卡均有「接班/开哨兵/停租约」、kaggle 预算条 30%（3/10）、modelscope 10%（2/20）、REGISTER 显示真实值（推 10m/5m/2m 前）；390×844 视口 `innerWidth=390, docScrollWidth=390, bodyScrollWidth=390`，三卡 right=367，池区无横向溢出，按钮仍齐全。
- resident 不回归：prized 卡 register=null + readiness {health_200,real_session,migration_gate} 三件套全真、controls 只读（test_aggregate_discovered_kaggle_inherits_legacy_faces 同例断言）。

## seg5 环境注记

- 本会话再次迁移：现执行器 hostname `26c0e14ccc2c`（前序 359b25a3661b → 3ebc443334e1）；远端 seg0-seg2 与 seg3 S1-S5 报告均已推送（feat 头以 ls-remote 为准），本地未推送盘面丢失不影响已推部分。双侧基线头：`5f5372eb287f4116f7eb0561044ca5aa2b9c23a3`（现 main，rebase 后基线）。
- 代码树：`7a9bd1d`（seg2 修复批，含 admin_pools A 方案 + 6 例 F1 回归）；其后均为本报告分段追加。
- S6（scheduler, sentinel, snt2_hazard_estimator, supply_policy, survival_log, uploads, vault_backup, waf_exempt）双侧并行运行中（机器高负载下 supply/snt2 重模拟测缓慢），完成后补 symdiff 结论与终判行。

## seg6 S6 结局与双侧总账（PARTIAL 原因）

- S6（scheduler, sentinel, snt2_hazard_estimator, supply_policy, survival_log, uploads, vault_backup, waf_exempt）双侧并行运行 35 分钟：候选跑过 45 例全过（scheduler+sentinel+SyntheticRecovery+ParameterTableFormat 前 2 例）、基线同步跑过 43 例全过、无一例失败分叉；随后候选卡在 `test_snt2_hazard_estimator.ParameterTableFormatTest.test_version_diff` 的第三轮纯 CPU 拟合（py-spy 实测 `_loglik_grad→fit_provider→estimate_provider→estimate_records`，双树同栈），基线同点已先行停跑。期间机器负载 24–29（多 lane 并行构建争抢），该拟合在 6+ 分钟墙钟内无完成迹象，故停跑 S6 并以 PARTIAL 收尾，不以未完成数据冒充全量 symdiff。
- S6 文件双树一致性（`diff -q` 逐个）：`tests/test_{scheduler,sentinel,snt2_hazard_estimator,supply_policy,survival_log,uploads,vault_backup,waf_exempt}.py` 与 `harness/{snt2_hazard_estimator,snt2_hazard_synth,scheduler,sentinel,supply_policy}.py` **全部 IDENTICAL**（候选与 main@5f5372e 逐字相同）；本 lane 改动面（admin_pools/admin_app/plug 测试）全部落在 S1/S4，已双侧跑完。
- 双侧总账（S1–S5，分块同配方，FAILED 集合逐块 diff 空）：候选 **1156 passed / 27 failed / 1 skipped**，基线 **1139 passed / 27 failed**，**symdiff 0**（passed 差 +17 = 候选独有 test_plug_admin_ui.py 18 例全过 − S1 口径 skip 差 1）。27F = 3556 基线 25F（可选依赖缺失、colab_auth/login 环境耦合、env_report/config 家目录耦合等既有失败）+ cpu_runner 2 例时序失败（双侧同现、并行高负载下触发，与本改动无关）。
- 判定汇总：F1 离线复现转绿 ✓；kaggle/modelscope/survival(colab) 三卡按钮+预算条+REGISTER 数值恢复 ✓（离线+浏览器双证）；resident 三件套不回归 ✓；leased REGISTER 不回归 ✓；/api/pools 未鉴权 401 ✓；假 token 422 不落盘 ✓；定向 332P/1F（唯一失败既有 optional-deps）✓；390px 池区无溢出 ✓；双侧 symdiff 0 —— S1–S5 全量分块达成，S6 因重拟合慢测在高负载下未跑完（文件双树 identical 已核）→ **PARTIAL**。

## 报告实际落点

- 写于 executor 克隆 `/work/colab-lab-plug-f1fix/reports/plug-admin-ui-f1fix-20261206.md`（control 拼写 `/home/collin/colab-lab-plug-f1fix/...`），随分支 `feat/plug-admin-ui-20261206` 推送到 `https://github.com/stickland1101/colab-lab.git`，未合 main、未部署、未改启用门。
- 实际落点 hostname：`26c0e14ccc2c`（本次续接执行器；前序执行器 359b25a3661b → 3ebc443334e1 会话迁移丢失本地盘面，已推 seg0–seg2 不受影响）；后端：executor pi 工作区克隆（独占目录含 plug-f1fix）。
- rebase 后基线头：`5f5372eb287f4116f7eb0561044ca5aa2b9c23a3`（现 main，冲突 0）。
- 代码批：`7a9bd1dff8e27f52755d1de30347d6caf6533419`（seg2，A 聚合层修复 + 6 例 F1 回归）；其后均为本报告逐段推送，终头以 `ls-remote refs/heads/feat/plug-admin-ui-20261206` 回读为准。

PLUG-ADMIN-UI-F1FIX-PARTIAL
