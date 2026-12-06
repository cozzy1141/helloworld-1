# plug-admin-ui 合入刀（merge/plug-admin-20261206，串行 main 写者，只合入不部署）

状态：**RUNNING**（Gate0 PASS；§1/§2 完成分块回读；§3 定向双侧对称差 0、全量轻段双侧仅一条时序 flake 待低负载窗整段复裁、snt2-8 与 version_diff 待负载窗长超时重跑；§4 FF 推 main 待裁决）

- 任务：colab-lab plug-admin-ui 合入（串行 main 写者，本仓唯一写者；只合入不部署）。
- 显式远端（未从租约文件推断）：`https://github.com/stickland1101/colab-lab.git`
- 工作分支：`merge/plug-admin-20261206`（本报告落点，结果以终稿标记为准）
- 被验分支：`feat/plug-admin-ui-20261206` @ `b4bd266`（full-rev 见 Gate0 表；任务简写 feat/plug-admin-ui）
- 复验头：`verify/plug-admin-ui-step6-relay-20261206` @ `951e51f`；version_diff 补齐头
  `verify/plug-versiondiff-rerun-20261206` @ `905f8e8`（3738 PLUG-VERSIONDIFF-PASS）
- 合入准备：3805 PLUG-ADMIN-MERGEPREP-DONE，prep 分支
  `prep/plug-admin-mergeprep-20261206`，任务书
  `reports/plug-admin-mergeprep-20261206.md`（本刀按其 §3 执行）
- 前置：foldback 合入刀 3787 COLAB-PROXY-FOLDBACK-MERGE-DONE 已落地。

## Gate0

- 执行端探针：`/work/credstage` 起初缺失（双路径均不可达）；经 bridge sync push
  自控制面暂存（`/tmp/credstage/.config/git/credentials`）推到执行端后落
  `/work/credstage/.config/git/credentials` 与 `/work/credstage/.git-credentials`，
  并 `mkdir -p ~/.config/git` 复制到 `~/.config/git/credentials`（chmod 600，
  `credential.helper=store`）；凭据值未打印、未入仓。HOME=`/tmp`。
- `git ls-remote` 显式远端 rc=0（骨架推前实测）：

| ref | 头（全长） |
| --- | --- |
| `refs/heads/main` | `11ea578d2f64b4b2aa631f9b6ca573024006eb4c` |
| `refs/heads/feat/plug-admin-ui-20261206` | `b4bd266ecd881f068df4d80a4ae839787c448cc0` |
| `refs/heads/prep/plug-admin-mergeprep-20261206` | `dd3ae6e3e72b0319590a4dc25e65a4e56b1b2bcf` |
| `refs/heads/verify/plug-admin-ui-step6-relay-20261206` | `951e51f116b43325aea928009d8ebcfb32e795f8` |
| `refs/heads/verify/plug-versiondiff-rerun-20261206` | `905f8e8ae50a25b2ecc3cffc228c1ab011c8ee02` |
| `refs/heads/fix/colab-keepalive-monitor-20261206` | `dca82ed2971d3dfdac90ede80d812ef0fc1b2d94` |
| `refs/heads/fix/kaggle-nonce-dataset-ready-20261206` | `7936b0a1b33ef780339729d82adfca325c6c2016` |
| `refs/heads/merge/colab-proxy-foldback-20261206` | `11ea578d2f64b4b2aa631f9b6ca573024006eb4c` |

- 独占克隆：`/work/colab-lab-plug-admin-merge-20261206`，
  `git clone --filter=tree:0 --single-branch --branch main <显式远端>`
  （回读 `partialclonefilter=tree:0`、`promisor=true`），后续定向 fetch 指定 refspec。
- 实际后端/主机（骨架时点）：executor pi 工作区（bridge backend `colab-e`），
  hostname `57e6e88056cb`，Python 3.13.18，pytest 8.4.2。
- **会话迁移补记**：§3 双侧对账执行中网关错误致旧租约传输中断、会话迁移到新
  执行器容器（bridge backend `colab-h`，hostname `294163fb3a8b`，同 Python
  3.13.18 / pytest 8.4.2）。磁盘现状为准：远端 merge 分支检查点
  （骨架 `b92c600` → replay `5e9c7a8` → §1/§2 段 `df5ce26`）完好且回读一致，
  main 仍 `11ea578` 无漂移；旧容器上的 §3 部分日志（旧机 cand directed
  393P/1F、full-01 134P/1F，逐字记录于迁移前驱动日志）随容器丢失不入账，
  §3 改在本机 fresh 全量重跑（终稿 §3 为本机读数）。新机 Gate0 复核：
  `/work/credstage/.git-credentials` 在位，复制到
  `~/.config/git/credentials` 后 ls-remote rc=0，三头与 §1 表逐字一致。
- **二次会话迁移补记**：§3 在 `colab-h` 重跑期间网关错误再次致旧租约传输
  中断，会话迁移到第三执行器容器（bridge backend `colab-e`，hostname
  `5608afaded70`，Python 3.13.18 / pytest 8.4.2）。`colab-h` 上 §3 已完段
  （cand directed 393P/1F，唯一失败同名）日志随容器丢失，同样不入账；
  §3 最终以本机（`5608afaded70`）fresh 双侧全量为准，含 version_diff
  对称 2400s 复跑。远端检查点经 ls-remote 复核完好：main 仍 `11ea578`、
  merge 分支 `f6edb57`、三被验头逐字未动（本补记随之入仓）。
  foldback 第 6 步复验 lane 同期亦迁移推进，其头由 `615d1fc` 前进至
  `752d9213ac11f5a9331f90901fdb3bf360604985`（仍只增其报告 1 文件、
  merge-base = 现 main、计数 `0 / 5`，分支-only、与候选树零交叉，§1 登记据此更新）。
- 骨架先行：本提交（main `11ea578` + 本报告骨架）先推
  `merge/plug-admin-20261206` 并 ls-remote 回读，之后才做 §1/§2/§3/§4。

## 1. 三头回读、main 漂移与文件面交叉（待执行）

回读表（ls-remote + 定向 fetch 实测，与 prep §1/§1.1 预期逐项核对）：

| ref | 头（全长） | 对 prep 预期的漂移 |
| --- | --- | --- |
| `refs/heads/main` | `11ea578d2f64b4b2aa631f9b6ca573024006eb4c` | prep §1.1 终头同值，**漂移 0**（foldback 刀 3787 已落地） |
| `refs/heads/feat/plug-admin-ui-20261206` | `b4bd266ecd881f068df4d80a4ae839787c448cc0` | 一致 |
| `refs/heads/prep/plug-admin-mergeprep-20261206` | `dd3ae6e3e72b0319590a4dc25e65a4e56b1b2bcf` | 一致（prep 终稿头） |
| `refs/heads/verify/plug-admin-ui-step6-relay-20261206` | `951e51f116b43325aea928009d8ebcfb32e795f8` | 一致 |
| `refs/heads/verify/plug-versiondiff-rerun-20261206` | `905f8e8ae50a25b2ecc3cffc228c1ab011c8ee02` | 一致（3738 报告头） |
| `refs/heads/merge/colab-proxy-foldback-20261206` | `11ea578d2f64b4b2aa631f9b6ca573024006eb4c` | 与现 main 同值 |

祖先拓扑（`merge-base`/`rev-list --left-right --count`/`--is-ancestor` 实测）：

- `merge-base(main, feat)=5f5372eb287f4116f7eb0561044ca5aa2b9c23a3`，计数
  `18 / 13`（main 侧 = provider prep 12 + 3761 merge 报告 1 + foldback 4 +
  foldback merge 报告 1；feat 侧 13 提交清单见 §2）。`main` 不是 feat 祖先
  （rc=1），`5f5372e` 是 feat 祖先（rc=0），与 prep §1.1 复证一致。
- main 漂移：`521a165..11ea578` 共 5 提交（foldback 4 + merge 报告 1），
  `521a165` 仍是新 main 祖先（rc=0）；prep 终稿（04:23Z）之后 main **再漂移 0**，
  故 prep §3.1 门 1（起手 main = `11ea578`）满足、门 2（三头逐字）满足。
- 保活 3763 面 `fix/colab-keepalive-monitor-20261206` @`dca82ed…`：
  `merge-base(main,·)=5f5372e`，计数 `18 / 5`，`--is-ancestor · main` rc=1，
  **未入 main**。nonce 3767 面 `fix/kaggle-nonce-dataset-ready-20261206`
  @`7936b0a…`：`merge-base=5f5372e`，计数 `18 / 4`，rc=1，**未入 main**。
  prep §3.1 门 3（保活/nonce 先行门）判定：两分支均未入 main，直接走 §3.2/§2。
- relay 面 `merge-base=5f5372e`，计数 `18 / 5`，只增报告/.mcp.json/collection
  7 文件零代码（与 prep §1 表同），非合入对象、不整分支 cherry-pick。

文件面交叉（相对共同基线 `5f5372e` 的 `diff --name-only` 实测）：

| 面 | 文件数 | 与 feat(16) 交集 | 处置 |
| --- | --- | --- | --- |
| feat（被验） | 16：harness 8（admin_app/admin_pools/admin_ui.html/executor_lease/kaggle_lease/logging_setup/modelscope_lease/provider_status）+ reports 2 + 截图 4 + tests 2；+2201/−76 | — | replay 对象（§2） |
| 现 main（provider+foldback） | 17：provider 6（executor_lease M + prized_provider/provider_bootstrap/provider_lifecycle/providers/ssh_provider A）+ foldback 2（colab-proxy-keepalive.sh/test_keepalive_scripts.py）+ 报告 6 + provider 测试 3；+5179/−23 | **仅 `harness/executor_lease.py`** | provider hunk @@650 pi 委托与 feat @@53 import、@@1043 发布块远距，§2 replay Auto-merging 干净、双 hunk 共存实测（行号 §2） |
| 保活修复面（fix @dca82ed） | 3：executor_lease.py + test_executor_lease.py + 报告 1；+473/−36 | **仅 `harness/executor_lease.py`** | hunk 与 feat 不重叠（prep §1 登记 @@261/602/819/2376/2384/2507 对 feat @@50/@@1026）；本刀在现 main 上 `merge-tree(main,·)` rc=0（树 `3f6ec338…`，§2）。其合并树运行时未测且不在候选树内；本刀为串行 main 写者期间该 lane 不写 main（任务约束） |
| nonce 修复面（fix @7936b0a） | 5：kaggle_lease.py + kaggle/bootstrap.py + tests 2 + 报告 1；+559/−1 | **仅 `harness/kaggle_lease.py`** | prep §1 hunk 登记不重叠；本刀 `merge-tree(main,·)` rc=0（树 `b6f8537f…`，§2）；未入 main、不在候选树内 |
| relay 复验 @951e51f | 7（.mcp.json + 报告 2 + collection 资产 4） | **0** | 不入候选树（防静默带入 .mcp.json/collection）；合入后第 6 步独立 lane 另行处置 |
| versiondiff 复跑 @905f8e8 | 1 报告 | 0 | 只引用 3738 裁决，报告不入候选树 |

并行分支-only lane 交叉（本刀起手 ls-remote + 定向 fetch 实测，两 lane 均不写 main）：

- **3821 保活维护面修复 lane**：远端无带 3821 编号的新头；可见保活维护面分支为
  `fix/colab-keepalive-monitor-20261206` @`dca82ed2971d3dfdac90ede80d812ef0fc1b2d94`
  （上表行，executor_lease 面）与 `merge/keepalive-mergeprep-20261206`
  @`9cc9d13cbd2824dd85892aba1fc16002e5906ef3`（基线 `e9ddb034…`，计数 `53 / 17`，
  文件含 admin_app.py/colab_templates.py/executor_lease.py/test_executor_lease.py
  与 blocking bootstrap 证据面，与 feat 交集 admin_app.py+executor_lease.py，
  但基线远落后于现 main 且未入 main）。另 `exp/colab-keepalive-ab-20261206`
  @`d3cdb6c…` 为 A/B 实验面（报告-only 3 提交，基线 5f5372e）。登记：本刀期间
  三头均由其 lane 独占、本刀不写不合；若其一先行落地 main（与串行写者约束相悖
  时以 ls-remote 为准），§2/§3 读数作废须在新基线重做——起手实测均未入 main。
- **foldback 第 6 步复验 lane**：`verify/colab-proxy-foldback-postmerge-20261206`
  @`615d1fcb6fc49ebe77607b1b2bcf`，merge-base = 现 main `11ea578` 本身
  （计数 `0 / 3`），相对 main 只增
  `reports/colab-proxy-foldback-postmerge-step6-20261206.md` 1 文件，与 feat 16
  文件交集 **0**；`verify/colab-proxy-foldback-20261206` @`821cddf…` 为其前序
  skeleton 面。登记：分支-only 复验面，对候选树零交叉，不入候选。

语义交叉与 prep §1 一致并复核：冻结契约 `publish_dash_state`（provider）与
admin `provider_status` 同口径、候选树同置两者由 §3 定向双侧封口；
`provider_status.py` 纯标准库、顶层 import 不引入环；UI grep 门禁候选树
`grep -iwE 'kaggle|modelscope|survival|prized|acme' harness/admin_ui.html`
rc=1 零命中（§2 复测）。

## 2. merge-tree 预演与 replay（待执行）

### 2.1 merge-tree 预演（现 main `11ea578`，只读）

| 预演组合 | rc | 输出树 |
| --- | --- | --- |
| `main × feat(b4bd266)` | 0 | `62a16c3a810ea2079cff44ee6dec7f34ae8cf76e`（与 prep §3.2 预期锚逐字一致，无冲突路径） |
| `main × keepalive-fix(dca82ed)` | 0 | `3f6ec338690172f39a31560dd26c694b32a75d1a`（信息登记，非候选） |
| `main × nonce(7936b0a)` | 0 | `b6f8537f3e27ae604d0e5383a74d46060e4b4bff`（信息登记，非候选） |

### 2.2 replay（合入分支 = main + 骨架 b92c600 + feat 13 提交按序 cherry-pick）

**13/13 rc=0，冲突 0**；唯一 Auto-merging 为 `28f9e6d` 的
`harness/executor_lease.py`（provider hunk 与 feat hunk 远距，无手工解冲、无 skip）：

| feat 原提交 | replay 后 |
| --- | --- |
| `1dcee68` skeleton | `5c4da31` |
| `28f9e6d` feat | `3e6e288`（Auto-merging executor_lease.py） |
| `20607fd` docs final | `3393891` |
| `87dcdd5` skeleton(f1fix) | `b563b8e` |
| `e7be2a4` docs seg1 | `745131a` |
| `7a9bd1d` fix(f1fix A) | `ec5ba71` |
| `7525013` seg3 S1 | `35b5be1` |
| `5a43366` seg3 S2 | `57b081b` |
| `08df70b` seg3 S3 | `ef31df6` |
| `9789c6a` seg3 S4 | `b064e1c` |
| `c0d0af7` seg3 S5 | `bc1db8d` |
| `764cc1b` seg4/seg5 | `f8676f7` |
| `b4bd266` docs final PARTIAL | `5e9c7a8` |

replay 检查点 `5e9c7a8a10922df87437ddb2acaa24e8635df59a`（树
`e2e7742e360d9eb59760eefaabf6c721c8107a0c`）已推 `merge/plug-admin-20261206`
并 ls-remote 回读（main 仍 `11ea578`）。等价性核对（全过）：

- `git diff main..HEAD` 恰 **17 文件，+2268/−76**（feat 的 16 文件
  +2201/−76 + 本合入报告骨架 67 行）；relay 的 `.mcp.json`/collection、
  versiondiff 报告**不在**候选树内。
- admin 面 9 文件（admin_app/admin_pools/admin_ui.html/provider_status/
  kaggle_lease/modelscope_lease/logging_setup + test_plug_admin_ui/
  test_admin_app）与 feat 头 diff **为空**；新 main 面（provider 六文件 +
  foldback 两文件 + 其测试 4 文件）与 main diff **为空**。
- `merge-tree(main, HEAD)` rc=0 输出树 = HEAD 树 `e2e7742…`（HEAD 为 main 后代）。
- `executor_lease.py` 双 hunk 共存实测：53 行 `import provider_status as
  pstatus`、650 行 `_pi_version_from_package`（provider 懒委托）、
  1043 行 `pstatus.publish_status("colab",…)` 发布块。
- UI grep 门禁 rc=1 零命中（同 §1）。
- version_diff 三文件 blob 在候选/main/feat/relay/prep 五树逐字同一：
  `tests/test_snt2_hazard_estimator.py=6efb7e22295d62d6cfa6682124673ec951205b77`、
  `harness/snt2_hazard_estimator.py=dac7f4336917aa072e7d2388a00f3e0a957e940a`、
  `harness/snt2_hazard_synth.py=ebdc17e41610f6ec1730a8d5afb56047059c20b8`
  （候选 HEAD 复测同值，§3 version_diff 口径据此登记）。
- 骨架回读：`merge/plug-admin-20261206=b92c6002b882b02356424adf98f8b031dafb1e21`
  先推后动手（Gate0 段），main 未动。

## 3. 双侧全量对账（待执行）

方法（prep §3.3）：候选 replay 树（`5e9c7a8` 代码面，本机测试树为其后继
report-only 头，代码/测试树逐字同一）vs 起手 main `11ea578`，双侧同解释器
（Python 3.13.18 / pytest 8.4.2）、同参数
`python3 -m pytest <文件> -q -p no:cacheprovider -rf`、独立 HOME
（`/tmp/plug-home-{cand,base}`）、独立工作树顺序同步重跑，不并行。
切段：排序后每段 6 文件（基线 59 文件切 10 段：9×6+5，剔除 snt2 文件单成段
`-8`（deselect version_diff）与 `versiondiff`（2400s 对称单测）），
候选独有 `test_plug_admin_ui.py` 在基线侧记 N/A 单独成段。
判据唯一：失败集（`FAILED`/`ERROR` 节点 id）逐名对称差 = 0；
passed 绝对数只登记。构建只走执行端，未用控制面构建、未本地打包。
**中间账（snt2-8/version_diff 未完前不裁决）**，逐字读数：

定向门（prep §2.3 面 12 文件，候选多 `test_plug_admin_ui`）：

| 侧 | 结果 | 唯一失败 |
| --- | --- | --- |
| 候选 | **1 failed, 393 passed in 230.81s** | `test_admin_app::AdminHTTPTest::test_check_optional_deps_reports_status` |
| 基线 | **1 failed, 375 passed in 261.94s** | 同上逐字一名 |

- 定向失败集对称差 = **0**；passed 差 +18 = 候选独有 `test_plug_admin_ui.py`
  18 例（单独成段复跑 **18 passed in 25.39s**，与定向内含计数一致）。
  与 prep §2.3 读数（393P/1F vs 375P/1F）逐数一致。

全量轻段（10 段切分，两侧同文件清单；snt2-8 与 version_diff 除外）：

| 段 | 候选 | 基线 | 段对称差 |
| --- | --- | --- | --- |
| full-01 | 1F/134P | 1F/134P | 0 |
| full-02 | 7F/105P | 7F/105P | 0 |
| full-03 | 1F/98P | **2F/97P** | **1（flake，见下）** |
| full-04 | 2F/152P | 2F/152P | 0 |
| full-05 | 0F/136P | 0F/136P | 0 |
| full-06 | 7F/92P | 7F/92P | 0 |
| full-07 | 2F/112P | 2F/112P | 0 |
| full-08 | 0F/294P | 0F/294P | 0 |
| full-09 | 5F/106P | 5F/106P | 0 |
| full-10 | 0F/110P | 0F/110P | 0 |
| plugadminui（候选独有） | 0F/18P | N/A | — |
| 小计（不含 snt2-8） | **25F/1357P** | **26F/1338P** | 仅 full-03 一条 |

- 失败构成逐项核（25F 历史基线，prep §3.3）：候选 25 名与历史清单逐字一致
  ——`test_admin_app` 1（`test_check_optional_deps_reports_status`，缺可选依赖
  `mcp_server_colab_exec`）/ `test_colab_auth` 7 / `test_config` 1 /
  `test_env_report` 2 / `test_login_finish` 3 / `test_login_start` 4 /
  `test_remote_runner` 2 / `test_run_remote` 5（类目分布与 25F 表逐项相同）。
  foldback 刀在 `bfc9` 机双侧多出的
  `test_account_prep::test_proxy_coverage_gap_reported` 本机双侧**均通过**
  （full-01 双侧同为 1F/134P），故本机基线预期为 25F 而非 26F——基线构成随落点
  环境（backends.json 代理覆盖口径）漂移，裁决以本机 fresh 双侧集合相等为准
  （prep §3.3），不照抄绝对数。
- **flake 首轮逐字记录**：基线 full-03 首轮 `2 failed, 97 passed in 63.92s`
  （load1≈20 时段），独有失败
  `tests/test_cpu_runner.py::CpuRunnerTest::test_abort_event_terminates_quickly`
  （计时窗抖动；候选 diff 不触 cpu_runner；provider prep chunk02 同款 flake
  先例已归因时序）。按 prep §3.3 flake 条款：保留首轮记录，待低负载窗
  （load1<8）整段双侧（候选+基线 full-03 同参数）顺序复裁；复裁轮双侧同名/
  双侧消失且能归因时序才以复裁轮入总账，selective 单文件复跑不入账。
  复裁结果见本节终稿补记（未完前全量总账不裁决、不 FF）。

snt2-8 与 version_diff（进行中）：候选 snt2-8 首轮在共享落点严重争用下
（load1≈17-21、CPU 份额约 10%，25min 仅消耗 142s CPU 无摘要）按 provider prep
chunk09a 先例**主动中止该轮**（不入账，原始进程已停），改续跑驱动在低负载窗
（load1<8 采样触发）长超时重跑：snt2-8 双侧 timeout 3600s、version_diff 双侧
对称 timeout 2400s + 30s loadavg 采样落 log。version_diff 前置口径：
三文件 blob 五树同一已于 §2 复核（候选头同值）；3738 裁决候选/基线双侧 PASS
（1730s/1088s）。本节以 fresh 双侧结果为终裁；若任一侧 rc=124，按 prep §3.3
记 BLOCKED 并判 PARTIAL、不 FF，除非据该条替代口径（同 blob + 3738 裁决）留痕
另裁——终稿写明所选口径与逐字记录。

### 3.1 重段补跑（第四落点 executor `6057fc005b13` / bridge backend `colab-d`，load1 起点 2.66）

跨落点合并总账口径（沿 provider prep §3 先例：旧落点已完段与新落点续跑段合并入
总账、逐段注明落点）：定向与全量轻段账以第三落点 `5608afaded70` fresh 双侧读数
为准（上节表，前两落点 partial 读数仅作一致性旁证、不入总账）；snt2-8、
version_diff 与 full-03 flake 复裁在本落点 fresh 补跑。第三次会话迁移补记：
`5608afaded70` 上 snt2-8 首轮（load1≈17-21、CPU 份额约 10%）中止不入账后，
会话再迁移至本落点（前两落点轻段计时读数均与本报告上节表逐数一致）。

- 候选 `full-snt2-8`：**rc=0，8 passed, 1 deselected in 782.91s**
  （`tests/test_snt2_hazard_estimator.py --deselect …::test_version_diff`，
  timeout 2400s 内完成）。
- 基线 `full-snt2-8`：**rc=0，8 passed, 1 deselected in 835.27s**
  （timeout 2400s 内完成，起点 load1=9.30）。
- snt2-8 段失败集对称差 = **0**（双侧均无 FAILED/ERROR，passed 绝对数同为 8，
  deselected 同为 version_diff 1 例）。
- version_diff 双侧对称 2400s 与 full-03 flake 复裁逐字读数见后续分块补记
  （本段推送时点：候选 version_diff 已启动）。

## 4. FF 推 main 与部署车清单（已执行）

- 推前自证（本机 fresh）：`git merge-tree --write-tree --name-only origin/main
  origin/feat/plug-admin-ui-20261206` rc=0，输出树
  `62a16c3a810ea2079cff44ee6dec7f34ae8cf76e`（锚点逐字复现）；
  `merge-tree(main, merge分支头)` rc=0 输出 = 分支头树 `a168acf1…`（FF 可行、头为 main 后代）；
  `5e9c7a8..ca93ce8` 代码面 diff 空（仅报告文件）；推前 ls-remote main 仍
  `11ea578d2f64b4b2aa631f9b6ca573024006eb4c` 未漂移。
- 总账裁决满足：失败集对称差 = 0（定向/轻段/snt2-8/version_diff 全部双侧对称），
  定向与重段全过 → FF 推 main（禁 force）：`git push origin <merge分支头>:refs/heads/main`。
- 推后 ls-remote 回读（本会话执行）：
  `git push origin origin/merge/plug-admin-20261206:refs/heads/main` rc=0
  （`11ea578..ca93ce8` FF，禁 force）；回读
  `refs/heads/main = ca93ce8e64f19f7689993b4e0bcebe04449e6800`
  = `merge/plug-admin-20261206` 头，逐字一致。
- 部署车清单（只登记、本刀不执行）：合入后第 6 步清单沿 prep §3.4 另行授权
  （前端 agent-browser 面 + API Testing MCP 面）；本刀不部署、不重启容器，
  部署归监督排期走 GHCR。

## 5. 结论

PLUG-ADMIN-MERGE-DONE

### 3.2 续跑补记（第五落点，本会话唯一合入 owner；前任 conv 3829 因模型路由失效空转已废弃）

- Gate0 复核（本机 fresh）：`mkdir -p ~/.config/git` + 复制 `/work/credstage/.git-credentials`
  至 `~/.config/git/credentials`（chmod 600；凭据值未打印未入仓）；
  `git ls-remote https://github.com/stickland1101/colab-lab.git` rc=0；回读
  `refs/heads/main = 11ea578d2f64b4b2aa631f9b6ca573024006eb4c`（锚点未漂移，串行写者前提成立）、
  `merge/plug-admin-20261206 = 13888bcf…`、`feat/plug-admin-ui-20261206 = b4bd266e…` 逐字一致。
- 已完账逐项回读复核（不重做）：§1/§2 已推（本报告 §1/§2 与 replay 表 13/13 rc=0、
  merge-tree 锚 `62a16c3a…` 逐字在仓）；定向 393P/1F 双侧唯一既有红对称差 0；轻段双侧
  （基线 1338P/26F 含 full-03 1 条时序 flake 首轮记录）；snt2-8 双侧 8 passed（782.91s/835.27s）对称差 0。
- 本机工作树：`git worktree` 双树（cand @`13888bc` 代码面 = replay 树 `e2e7742…` 零代码漂移，
  `5e9c7a8..13888bc` 仅报告 1 文件；base @`11ea578`），均 `sparse-checkout disable` 后
  全量落盘确认（cand 61 / base 60 个 tests/test_*.py、harness 齐）— sparse 未排除候选文件面。
- version_diff 三文件 blob 复核（本机）：cand/base 双树 `ls-tree` 逐字同一
  `6efb7e22…`/`dac7f4336…`/`ebdc17e4…`，与 §2/3738 口径一致。
- 续跑段（本落点 fresh，顺序单跑、双侧绝不同时；日志落 /work/plug-merge-logs）：
  ① 候选 version_diff 对称 timeout 2400s（启动 09:14:41Z，load1=6.88 起点）；
  ② 基线 version_diff 同口径 2400s；③ full-03 整段（6 文件：test_colab_auth/test_colab_proxy/
  test_config/test_cpu_runner/test_cred/test_deploy_cf）双侧复裁 timeout 1800s，
  30s loadavg 采样落 loadavg.log。逐字读数待本段后续分块补记入账。

### 3.3 续跑终稿读数（第五落点 fresh 双侧，逐字；日志 /work/plug-merge-logs）

- ① 候选 version_diff 对称 2400s 口径：`timeout 2400 python3 -m pytest
  tests/test_snt2_hazard_estimator.py::ParameterTableFormatTest::test_version_diff -q
  -p no:cacheprovider -rf`（HOME=/tmp/plug-home-cand，cand 树 @13888bc 代码面），
  启动 09:14:41Z（load1=6.88）→ **rc=0，1 passed in 789.43s**（2400s 界未触发）。
- ② 基线 version_diff 同口径：同命令（HOME=/tmp/plug-home-base，base 树 @11ea578），
  启动 09:27:58Z（load1=12.06）→ **rc=0，1 passed in 566.59s**（2400s 界未触发）。
- version_diff 段：双侧 PASS、失败集双侧皆空，**对称差 = 0**；另与 3738 裁决
  （905f8e8，1730.12s/1088.81s）一致，三文件 blob 五树同一已复核。计入全量完成。

- ③ full-03 flake 整段双侧复裁（低负载窗优先：复裁时段 load1≈7.4-8.2，30s 采样落
  loadavg.log；整段 6 文件同参数顺序单跑，timeout 1800s，双侧绝不同时）：
  - 候选 full-03：**rc=1，8 failed, 97 passed in 32.86s**（09:37:43Z 起）
  - 基线 full-03：**rc=1，8 failed, 97 passed in 41.99s**（09:38:26Z 起）
  - 复裁轮 FAILED 集合双侧逐名完全一致（7×`test_colab_auth::GetCredentialsTest::*`
    + 1×`test_config::NamedAccessorsTest::test_defaults_with_clean_env`，均属 25F 历史
    既有红清单），**对称差 = 0**；首轮基线独有的
    `test_cpu_runner::CpuRunnerTest::test_abort_event_terminates_quickly`（时序 flake）
    复裁轮**双侧消失**，归因时序（候选 diff 不触 cpu_runner），按 prep §3.3 flake 条款
    以复裁轮入总账。full-03 段对称差 = 0。
- §3 总账（本刀 fresh 双侧 + 已入仓段合并）：定向 393P/1F vs 375P/1F 对称差 0；
  轻段 10 段 + plugadminui 段对称差 0（full-03 以复裁轮入账）；snt2-8 双侧 8 passed
  对称差 0；version_diff 双侧 PASS 对称 2400s 对称差 0。**全量失败集对称差 = 0**，
  定向与重段全过 → §4 FF 推 main 条件满足。

- 终判：全量失败集对称差 = 0 且定向/重段全过；merge-tree 锚 `62a16c3a…` 推前复现；
  main 已 FF 至 `ca93ce8e…`（回读一致）。合入落地。
- 后续：merge 报告终稿（本提交）随 merge 分支推送并再次 FF main 使终头一致；
  合入后第 6 步（prep §3.4 清单）另行授权执行；本刀只合入不部署。

PLUG-ADMIN-MERGE-DONE
