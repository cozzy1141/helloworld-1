# PLUG-PROVIDER 合入准备（prep/plug-provider-mergeprep-20261206 预演）

状态：DONE（Gate0 PASS；§1 漂移 0、§2 rebase+merge-tree 干净、§3 双侧回测全量对称差 0（25F/1347P vs 25F/1300P）、§4 限定复核仍成立；合入就绪，待串行 main 写者合入，本 lane 未写 main、未部署）

- 任务：colab-lab plug-provider 合入准备（分支-only 预演；禁写 main、禁部署）。
  本 lane 只做合入准备与合入后第 6 步清单，不执行合入，合入归串行 main 写者。
- 显式远端（未从租约文件推断）：`https://github.com/stickland1101/colab-lab`
- 背景引用：实施 conv 3586 `feat/plug-provider-20261206`；独立复验接力
  conv 3656 `verify/plug-provider-step6-20261206` 已报 PLUG-PROVIDER-STEP6-DONE
  （候选 vs 基线 main `5f5372e` 失败集逐名对称差 0，报告在复验分支）。
- 实际落点：起手后端 pi-remote / executor，hostname `26c0e14ccc2c`（`/work/colab`）；
  lane 中途会话迁移（旧租约传输中断）后落点为后端 `colab-h`，hostname
  `fb4f7d79cbca`，Gate0 已在新落点重验 rc=0（见「迁移续跑」段），
  收尾报告以新落点为准。

## Gate0（PASS，rc=0 才继续）

| 项 | 结果 | 证据 |
| --- | --- | --- |
| 凭据落位 | PASS | `mkdir -p ~/.config/git`；`/work/credstage/.git-credentials` 复制到 `~/.config/git/credentials`，`chmod 600`（实测 397B/600），`git config --global credential.helper=store`（回读 `store`）。凭据值未打印、未写入文件或报告 |
| `git ls-remote` 显式远端 | PASS rc=0 | `refs/heads/main=5f5372eb287f4116f7eb0561044ca5aa2b9c23a3`；`refs/heads/feat/plug-provider-20261206=53fd1cd0963a1852dd7684a2adab51be4d0752a4`；`refs/heads/verify/plug-provider-step6-20261206=1f95b3d9159263f5d89d86013986c04a372ce5f9`；另 `refs/heads/verify/plug-provider-20261206=3723c4602ced47fafa292cdd74fc658b0ade3b7a` |
| 取仓方式 | PASS | 独占目录 `/work/colab/mergeprep-plug-provider-20261206/repo`；`git clone --filter=tree:0 --no-checkout` 显式远端；后续只做指定 refspec 的定向 fetch（无 raw 全量 clone、无 `blob:none`、无 `fetch --all`）。注：迁移前首轮工作树误带 sparse（reports/harness/tests）致 `kaggle/` 等目录缺失、相关 chunk 双侧同涨失败——见 §3 迁移续跑段，该等 chunk 已在全树重跑，不以误带 sparse 的绝对计数入总账 |
| 构建纪律 | PASS | 未做任何本地 Docker 打包/镜像构建；测试均为本地 pytest（构建只走租约/GitHub workflow，本 lane 不触发） |

## 骨架先行

- 骨架检查点 `5381f7ab68722af4a3b984dfd0f8a49e894db360`（`5f5372e` + 本报告）
  已 push 到 `prep/plug-provider-mergeprep-20261206`，`ls-remote` 回读一致
  （main 仍 `5f5372e`），之后才做 rebase / merge-tree / 双侧回测。

## 1. 三头定位与漂移核对（ls-remote 实测为准）

Gate0 与骨架段的 `ls-remote`（rc=0）：

| ref | 头（全长） |
| --- | --- |
| `refs/heads/main` | `5f5372eb287f4116f7eb0561044ca5aa2b9c23a3` |
| `refs/heads/feat/plug-provider-20261206`（实施 conv 3586） | `53fd1cd0963a1852dd7684a2adab51be4d0752a4` |
| `refs/heads/verify/plug-provider-step6-20261206`（3656 复验接力） | `1f95b3d9159263f5d89d86013986c04a372ce5f9` |
| `refs/heads/verify/plug-provider-20261206`（更早复验 FAIL 分支，已被 fix+step6 取代） | `3723c4602ced47fafa292cdd74fc658b0ade3b7a` |

漂移核对（本地定向 fetch 指定 refspec 后实测）：

- `merge-base(main, feat)=5f5372e`，`rev-list --left-right --count main...feat = 0 / 6`，
  `merge-base --is-ancestor main feat` rc=0：**当前 main 未漂移**，仍与 3656 基线
  `5f5372e` 同头，实施分支已含当前 main，落差 0。
- `merge-base(main, step6)=5f5372e`，计数 `0 / 13`：3656 复验分支 = main + 13 个
  纯报告提交（`reports/plug-provider-step6-20261206.md` +
  `reports/plug-provider-step6-relay-20261206.md`，被验代码在独立工作树测）。
- 实施分支 6 提交（`main..feat`）：`ff2915a` skeleton → `cdd961f` feat →
  `21110b2` docs → `f30cbd7` skeleton(fix) → `815a6e0` fix(dash+pi) → `53fd1cd` docs。
- 差异面（`git diff --stat main..feat`）：**11 文件，+4133/−4**，与 3656 报告 §2 一致。

## 2. 准备分支 rebase + merge-tree 预演（只动准备分支）

### 2.1 rebase（重放）实测

- 方法：准备分支头 `5381f7a`（main + 骨架报告）之上按序 cherry-pick
  `origin/main..origin/feat/plug-provider-20261206` 六提交（等价 rebase 重放；
  不动实施原分支 `53fd1cd`、不动 main）。**rc=0，冲突 0、无 skip、无手工解冲。**

| 实施原提交 | 准备分支重放后 |
| --- | --- |
| `ff2915a` skeleton(plug-provider) | `2722fbd` |
| `cdd961f` feat(plug-provider) | `fe6dea4` |
| `21110b2` docs(plug-provider) final | `2605f54` |
| `f30cbd7` skeleton(plug-provider-fix) | `633d25a` |
| `815a6e0` fix(dash 冻结契约三键 + pi 1.8.0) | `3ddc311` |
| `53fd1cd` docs(plug-provider-fix) final report | `79f6e5b` |

- 重放后检查点 `79f6e5bacb5bd00fd89e108a4eca7f14747b3a77` 已 push 并
  `ls-remote` 回读一致（main/feat/step6 三头同 Gate0，main 未动）。
- 代码等价性强证据：`git diff feat..prep -- harness tests` **为空**（code/tests
  逐字节同实施头）；`git diff feat..prep`（全部）仅多
  `reports/plug-provider-mergeprep-20261206.md` 一文件。

### 2.2 merge-tree 预演冲突面（逐文件登记）

| 预演 | 命令对象 | rc | 输出树 | 冲突路径 |
| --- | --- | --- | --- | --- |
| pre-rebase | `merge-tree --write-tree --name-only main feat(53fd1cd)` | 0 | `765a1ba183b0fd4212c9c9602870ba9caf2d2fef`（= feat 树） | 无（输出仅一行树） |
| post-rebase | `merge-tree --write-tree --name-only main prep(79f6e5b)` | 0 | `046d99bdbba2bb462b314ba103aef98f35b34b61`（= prep 树） | 无 |

逐文件面（main 侧自 merge-base 改动 = 0 文件，因 merge-base 即当前 main 头；
故冲突面判定退化为候选面登记）：

| # | 文件（相对 main） | 状态 | 文本冲突 | 处置 |
| --- | --- | --- | --- | --- |
| 1 | `harness/executor_lease.py` | M（+18/−4 口径见 3656 §2） | 无 | 取候选版：仅 `_pi_version_from_package` 懒委托 `provider_bootstrap`，兜底分支不变 |
| 2 | `harness/prized_provider.py` | A | 无 | 原样带入 |
| 3 | `harness/provider_bootstrap.py` | A | 无 | 原样带入（`DEFAULT_PI_PACKAGE=@1.8.0` 已在候选内，见 §4） |
| 4 | `harness/provider_lifecycle.py` | A | 无 | 原样带入（`publish_dash_state` 三键已在候选内，见 §4） |
| 5 | `harness/providers.py` | A | 无 | 原样带入 |
| 6 | `harness/ssh_provider.py` | A | 无 | 原样带入 |
| 7 | `reports/plug-provider-20261206.md` | A | 无 | 原样带入 |
| 8 | `reports/plug-provider-fix-20261206.md` | A | 无 | 原样带入 |
| 9 | `reports/plug-provider-mergeprep-20261206.md` | A（本 lane） | 无 | 本报告，随准备分支带入 |
| 10 | `tests/test_plug_provider_bootstrap.py` | A | 无 | 原样带入 |
| 11 | `tests/test_prized_provider.py` | A | 无 | 原样带入 |
| 12 | `tests/test_provider_lifecycle.py` | A | 无 | 原样带入 |

语义面（非文本）预登记：文本干净不免检，§3 双侧回测 + §4 限定复核负责语义侧。

## 迁移续跑（会话中断后续跑，不从头重做）

- 中断点：§3 双侧回测 chunk00–08 与 chunk09b 已在旧落点 `26c0e14ccc2c` 跑完
  （逐段失败集对称差均为 0，原始 log 留旧落点本地证据目录，未随迁移携带）；
  chunk09a（`test_snt2_hazard_estimator.py` 9 例）首轮在共享落点严重争用下
  20 分钟仅出 5 个 dot，主动中止该轮改拆长超时重跑。
- 新落点 `colab-h`/`fb4f7d79cbca` Gate0 重验：凭据由 `/work/credstage/.git-credentials`
  重新复制到 `~/.config/git/credentials`（0600，`credential.helper=store`，值未打印）；
  `ls-remote` rc=0，三头与中断时逐字一致：main `5f5372e…`、feat `53fd1cd…`、
  prep `bc70654356419b1079737507cdd6256805cfc4b9`。已推检查点（骨架→§1§2→§4）
  以远端为准完整续接，本段只续 §3 剩余/受影响 chunk 与 §5§6。
- sparse 缺陷发现与处置：旧工作树带 sparse 致 `kaggle/bootstrap.py` 缺失
  （`KernelBuilder` 默认路径），chunk01/02/04/09b 绝对失败数双侧同涨
  （但对称差仍为 0）；新落点工作树改为全树检出（单测复验：
  `test_kaggle_lease::test_queued_5h_then_running_activates_without_register_timeout`
  补全后 1 passed），受影响 chunk 在新落点同步重跑后入总账。

## 3. 双侧回测（rebase 后候选 vs 当前 main 基线同步重跑）

方法：与 3656 同配方——候选侧 60 个 `tests/test_*.py` 文件名排序切 10 段
（每段 6 文件），同参数 `python3 -m pytest <chunk 文件> -q -p no:cacheprovider -rf`，
候选（prep rebase 后头 `79f6e5b`，其后 prep 提交仅本报告）vs 基线（main `5f5372e`）
逐段同步跑，`FAILED`/`ERROR` 行去尾缀排序后逐名比对，缺失的 3 个新增测试文件
在基线侧记 N/A。chunk09 拆 09a（snt2，9 例）+09b（其余 5 文件，110 例）执行，
失败集按并集对账，与 3656 的 10 段口径等价。

迁移前已完段（旧落点 `26c0e14ccc2c`，progress log 转录；计数与 3656 逐段一致）：

| chunk | 候选 | 基线 | 对称差 |
| --- | --- | --- | --- |
| 00 | 1F/134P | 1F/134P | 0（同为 `test_admin_app::test_check_optional_deps_reports_status`） |
| 03 | 2F/152P | 2F/152P | 0 |
| 05 | 7F/92P | 7F/78P | 0（候选 +14 = bootstrap 新增面） |
| 06 | 2F/112P | 2F/79P | 0（候选 +33 = prized 17 + lifecycle 16） |
| 07 | 0F/294P | 0F/294P | 0 |
| 08 | 5F/106P | 5F/106P | 0 |

迁移后续跑段（新落点 `fb4f7d79cbca`，全树工作树）终局如下（与上表已完段合并入总账）：

| chunk | 候选 | 基线 | 对称差 | 出处 |
| --- | --- | --- | --- | --- |
| 01 | 7F/105P (73.16s) | 7F/105P (89.12s) | 0 | 新落点重跑（全树） |
| 02 | 1F/98P (27.41s) | 1F/98P (21.34s) | 0（终裁轮，见下 flake 注） | 新落点第 3 轮 |
| 04 | 0F/135P | 0F/135P | 0 | 新落点重跑（全树） |
| 09b | 0F/110P | 0F/110P | 0 | 新落点重跑（全树） |
| 09a | 0F/9P (1198.21s) | 0F/9P (567.36s) | 0 | 新落点长超时重跑（时长含共享落点争用） |

chunk02 时序 flake 复裁（诚实留痕）：新落点第 2 轮 chunk02 为候选 2F/基线 3F、
对称差 1 行——基线独有 `test_cpu_runner::test_timeout_kills_whole_process_group`
（子进程 1s 超时窗内未及写 `pids.txt`，load≈20 时段），候选/基线双侧同现的
`test_abort_event_terminates_quickly` 亦为计时抖动；候选 diff 不触 cpu_runner。
该轮不入总账；负载回落窗口（load 1min≈4）第 3 轮双侧同参重跑得上表
1F/98P、对称差 0（唯一失败双侧同为 `test_config::test_defaults_with_clean_env`，
与 3656 chunk02 类目一致）。§6.3 已把此 flake 处置写入合入后清单。

全量总账（逐段累加）：

| 侧 | 提交 | 结果 |
| --- | --- | --- |
| 候选（rebase 后 prep） | `79f6e5b`（其上 prep 提交仅本报告） | **25 failed, 1347 passed**（1372 tests） |
| 基线（当前 main） | `5f5372e` | **25 failed, 1300 passed**（1325 tests） |

- **失败集逐名对称差 = 0**（逐段均为 0）：25 条类目与 3656/实施 lane 一致——
  `test_admin_app` 1 / `test_colab_auth` 7 / `test_config` 1 / `test_env_report` 2 /
  `test_login_finish` 3 / `test_login_start` 4 / `test_remote_runner` 2 /
  `test_run_remote` 5，根因均为落点环境既有可选依赖缺失（`mcp_server_colab_exec` 等），
  与 candidate diff 无关。
- 1347−1300 = **47** = 新增三套件（bootstrap 14 + prized 17 + lifecycle 16），
  分段归属 chunk05 +14、chunk06 +33 与 3656 逐段一致；总数与 3656 终局
  （1347/1300、25F）**逐数一致**，分段/全树/落点差异未改变结果集。

## 4. 复核 3656 偏离/限定在 rebase 后仍成立（轻量复核 + §3 套件面均已确认）

3656（step6 relay）登记的限定共四类：① Prized 为 mock 契约、无真实 API 文档/密钥；
② diff 无监听型 HTTP 面、无前端面；③ dash 为文件契约（`publish_dash_state` JSON），
非 HTTP 端点；④ 修复批两项（dash 冻结契约三键、pi 默认 1.8.0）为候选内既成事实。
上游更早复验（`verify/plug-provider-20261206`）的附注（`-session-mem-mb` 省略语义等价、
`shellcheck` 口径、prized 计数 17 非 18）一并在下复核。

强证据（先行）：§2 已证 `git diff feat..prep -- harness tests` 为空——rebase 后
候选 code/tests 与实施头 `53fd1cd`（含 fix `815a6e0`→重放 `3ddc311`）逐字节相同，
故 3656 的代码面限定在 rebase 后**构造上必然仍成立**；下述为独立轻量复跑，不只依赖此等价。

| 限定/偏离 | rebase 后复核（本 lane 实测，候选工作树 @`79f6e5b`） | 判定 |
| --- | --- | --- |
| dash 冻结契约三键（3656 §4 红→绿的绿侧） | fakebox 最小复现：`{provider,kind,updated_at,backends,events}` 五键齐全；`updated_at==updated` True；`backends` 1 条（子键 `balance,exec_endpoint,instance_id,kind,name,profile,provider,region,size,state`），`events` 9 条（首条 `kind=new`） | 仍成立（绿） |
| pi 默认 1.8.0（3656 §5） | `provider_bootstrap.DEFAULT_PI_PACKAGE` 与 `executor_lease.DEFAULT_PI_PACKAGE` 同为 `@earendil-works/pi-coding-agent@1.8.0`；`pi_version_from_package=1.8.0`；`BootstrapSpec(provider='prized',name='pb-1')` 默认即该串（该类强制参数为 provider/name，3656 简写 `BootstrapSpec()` 的等价构造）；`render_vm_systemd_install(spec)` 含 `PI_PACKAGE='...@1.8.0'` 与 `PI_VERSION='1.8.0'`、不含 `1.5.2`（6958 字符） | 仍成立 |
| 无监听 HTTP 面（3656 §7） | 变更 6 个 harness 文件 grep `do_GET/do_POST/Flask/FastAPI/http.server/@app.` 逐文件计数 **0** | 仍成立 |
| Prized mock 契约限定（3656 §7；复验 §3/附注4） | 源码基址 `https://api.prized.dev/api/v1`（`prized_provider.py:54`），出站端点见 §6 清单；Bearer key 只从 0600 文件读（构造注释/测试）；本 lane 无该 key 文件、未调真实 API；`test_prized_provider` 为 mock 传输 17 例（`def test_` 计数 17，复验附注「17 非 18」口径再确认） | 限定仍成立（mock 面，非打通失败） |
| 新增测试计数 | `def test_` 计数：bootstrap 14 + prized 17 + lifecycle 16 = **47**，与 3656 总账增量 47 一致 | 仍成立 |
| 密钥面（复验 §7；fix 报告同口径） | 候选 diff（6 harness + 3 测试）扫描 `ghp_`/`github_pat_`/`sk-…`/`PRIVATE KEY`/`password=`/长 Bearer 串：**0 命中**；`api_key=` 形态 1 命中为 `prized_provider.py:108` 的参数赋值 `self._api_key = api_key`（标识符，非字面密钥） | 无新增风险面 |
| `-session-mem-mb` 省略 / artifacts sha / shellcheck（复验 §4、附注 2–3） | 属 bootstrap 渲染层旧限定；渲染代码字节同实施头（见强证据）；§3 chunk05 候选侧 92P vs 基线 78P 的 +14 即 `test_plug_provider_bootstrap` 全过（基线无此文件），渲染面套件确认 | 仍成立 |

## 5. 合入就绪结论与串行序建议

**结论：合入就绪（READY）。** §1 漂移 0（main 三次回读仍 `5f5372e`）、§2 rebase
重放 rc=0 且 merge-tree 双预演 rc=0 无冲突、§3 全量双侧对称差 0
（25F/1347P vs 25F/1300P，与 3656 逐数一致）、§4 四类限定在 rebase 后仍成立。
准备分支 `prep/plug-provider-mergeprep-20261206` 可交串行 main 写者合入
（合入树 = prep 树 `046d99b…` + 本报告后续文件更新，code/tests 与 `79f6e5b` 一致）；
本 lane 未写 main、未部署。下为已实测的冲突面总表与串行序（证据为两落点实测）。

### 5.1 冲突面总表（plug-provider）

- 文本冲突：**0**。`merge-tree main×feat` 与 `merge-tree main×prep(79f6e5b)`
  均 rc=0、无冲突路径，输出树分别为 feat 树 `765a1ba…` 与 prep 树 `046d99b…`。
- 逐文件面：12 文件清单见 §2.2（候选 11 + 本报告）。main 侧自 merge-base
  改动 0 文件（merge-base 即当前 main 头 `5f5372e`，ls-remote 三次回读未变）。
- 语义面：候选唯一改存量文件为 `harness/executor_lease.py`
  （`_pi_version_from_package` 懒委托，兜底不变），其余为新增模块/测试/报告；
  adapters 只委托不回写控制器（3656 §2/复验 §2 口径），§3/§4 已覆盖语义侧。

### 5.2 与 colab-lab 其他待合入项的串行序建议

队列判定基于本 lane `ls-remote` 全量回读（147 refs 级别列表）中可识别的
20261206 mergeprep/step6 在飞项，逐项实测如下（非本 lane 评估的历史分支不入序）：

| 序 | 项 | 现状证据 | 建议 |
| --- | --- | --- | --- |
| 1 | **plug-provider**（本 lane，prep 头见终局回读） | base=当前 main、零漂移、3656 step6 PASS、merge-tree 干净 | **先合**。由串行 main 写者合入本 prep 分支（或等价合入 `53fd1cd` + 本报告），合入后按 §6 复验 |
| 2 | plug-admin-ui（`feat/plug-admin-ui-20261206=b4bd266`；step6 接力 `verify/plug-admin-ui-step6-relay-20261206` 迁移后回读已推进至 `fb87c60`，仍在 seg3 未见终稿标记） | base=`5f5372e`、13 提交；与 provider 文件交集仅 `harness/executor_lease.py`；交叉 `merge-tree provider×admin-ui` rc=0（树 `38f32f7…`，文本无冲突预测）；`merge-tree main×admin-ui` rc=0（树 `8c6cbc0…`） | **provider 合入后第二顺位，但须在新 main 上重做**：rebase/merge-tree 重演 + 其 step6 双侧对新基线重跑后才可合。语义复核点：admin-ui 新增 `harness/provider_status.py` 以 `{provider,kind,updated_at,backends,events}` 冻结契约归一状态文件（其 `backends[]` 子字段 health/load/migration_gate 等与 provider 的 `publish_dash_state` 子字段不同口径），合入后 step6 须验证归一对 provider dash 行的容忍（缺/多子字段降级不崩），不得只看文本干净 |
| — | bootstrap-mergeprep（`merge/bootstrap-mergeprep-20261206=992d3d0`） | 其代码候选 `feat/colab-blocking-bootstrap-20261205=8825da3` 已于本 lane 实测为当前 main 祖先（`--is-ancestor` rc=0，代码已随 colab-bootstrap 合入落地至 `5f5372e`）；`merge-tree main×该分支` rc=0，合并树（`0625337…`）vs main 的 diff **仅** `reports/bootstrap-mergeprep-20261206.md` 一文件 | **不入代码合入队列**。main 写者可跳过/存档该分支，或选择性 cherry-pick 仅其报告文件（顺序无关、无代码影响）；严禁用该分支树覆盖现 main |
| — | keepalive-mergeprep（`merge/keepalive-mergeprep-20261206=9cc9d13`） | 同上：代码候选同为 `8825da3`（已在 main）；`merge-tree main×该分支` rc=0，合并树（`ac52ca5…`）vs main 的 diff **仅** `reports/keepalive-mergeprep-20261206.md` 一文件 | **同上：不入代码合入队列**，可选仅 cherry-pick 报告文件，严禁用其（e9ddb03 基线）树覆盖现 main |

串行纪律：main 写者一次只合一项、合后回读 main 头并按该项 §6/等价清单复验
再下一项；plug-admin-ui 在 provider 合入后基线头变化，必须以新头重演，
不得沿用其基于 `5f5372e` 的旧 merge-tree 树（`8c6cbc0…`）或旧双侧计数直接合入。

## 6. 合入后第 6 步验证清单（串行 main 写者执行，含 HTTP 面端点清单与判据）

前置记录：合入前 `ls-remote` 回读 pre-main 头 `H0`（本 lane 时点为 `5f5372e…`，
写者以开刀时回读为准）与 prep 头 `Hp`；合入后回读 post-main 头 `H1` 全长留痕。
构建只走租约/GitHub workflow，本清单不含本地 Docker 打包、不含部署（部署另行监督）。

### 6.1 树与头一致性

- [ ] `git diff --stat H0..H1` 文件面恰为 §2.2 的 12 文件（候选 11 + 本报告）；
      若写者另加合入报告提交，其文件须单独登记，不得混入代码面。
- [ ] `git diff H1..Hp -- harness tests` 为空（合入树 code/tests 与 prep rebase 头一致）；
      `Hp` 的 rebase 头为 `79f6e5b`，其后 prep 提交仅本报告文件。
- [ ] `merge-base(H0,H1)==H0` 且 H1 祖先链含 rebase 后六提交（`2722fbd…79f6e5b` 映射链）。

### 6.2 定向套件 fresh（post-main 树）

- [ ] `python3 -m pytest tests/test_executor_lease.py tests/test_provider_lifecycle.py tests/test_plug_provider_bootstrap.py tests/test_prized_provider.py tests/test_claim.py tests/test_kaggle_lease.py tests/test_modelscope_lease.py -q -p no:cacheprovider`
      期望 **281 passed**（与 3656 §3 同口径；环境类差异须以 §6.3 对称差裁决，不以绝对数单独裁决）。
      其中新增面计数：lifecycle 16 / bootstrap 14 / prized 17。

### 6.3 全量双侧对账（post-main vs pre-main `H0` 同步重跑）

- [ ] 同参数 `python3 -m pytest tests -q -p no:cacheprovider -rf`，按候选侧 60 文件
      名排序切 10 段×6 文件（chunk09 可拆 09a snt2 9 例 + 09b 其余 110 例执行，
      失败集并集口径等价）；基线侧缺失的 3 个新增测试文件记 N/A。
- [ ] **判据（唯一裁决）**：失败集（`FAILED`/`ERROR` 去尾缀）逐名对称差 = 0。
      3656/实施 lane 环境期望值（参考，非裁决）：post **25F/1347P** vs pre **25F/1300P**，
      增量 +47；25 条失败类目：`test_admin_app` 1、`test_colab_auth` 7、`test_config` 1、
      `test_env_report` 2、`test_login_finish` 3、`test_login_start` 4、`test_remote_runner` 2、
      `test_run_remote` 5（根因：环境缺 `mcp_server_colab_exec` 等既有可选依赖）。
- [ ] **时序 flake 处置**：`test_cpu_runner` 的 abort/timeout 用例在共享高负载落点
      可单侧抖动（本 lane chunk02 实测：基线侧多一条 `test_timeout_kills_whole_process_group`，
      子进程 1s 内未及写 pid 文件）。若对称差仅由该类计时用例构成，须在低负载窗口
      重跑 chunk02 双侧复裁，不得以单轮抖动直接判 FAIL 或 PASS。
- [ ] 记录执行环境：落点后端/hostname、`python3 --version`、HOME、是否全树检出
      （sparse 缺 `kaggle/` 等目录会双侧同涨失败数，见本 lane §3 迁移续跑段）。

### 6.4 HTTP 面端点清单与判据（先行清单，合入后按此核）

本 diff 无新增监听型 HTTP 服务、无前端文件（§4 grep 0 证据），故无本地服务端点可 curl；
出站/文件面判据如下，**不建 API Testing MCP collection、不跑浏览器面**，理由同 3656 §7：

| 面 | 端点/契约（源码出处） | 合入后判据 |
| --- | --- | --- |
| Prized 出站（mock 契约） | 基址 `https://api.prized.dev/api/v1`（`harness/prized_provider.py:54`）：`POST /boxes`、`GET /boxes/{id}`、`POST /boxes/{id}/pause`、`POST /boxes/{id}/resume`、`DELETE /boxes/{id}`、`POST /boxes/{id}/auto-pause`、`GET /balance`、`POST /boxes/{id}/exec` | `test_prized_provider` **17/17 mock 全过**（create+poll、pause/resume/delete、balance/runway、4h 舰队余额门×2、503 退避 sleeps=[2.0,4.0] 与耗尽、auto_pause off、key 只从 0600 文件读且 0644 拒读、exec 秘密只在 `stdin_b64` 不进命令串）。无 key 文件/无真实 API 文档时**禁止 live 调用**（401 只证明无凭据，不证明代码对错） |
| nonce-claim（既有 relay 面） | `POST /v1/executor/claim`（`harness/provider_bootstrap.py` 渲染产物，token_delivery=nonce-claim 时） | diff 未新增路由；判据为渲染面：`test_plug_provider_bootstrap` **14/14**，token 不进 unit/argv、只进 env 文件（0600）或 `write_file` 字节；第 6 步不发真实 claim（需 relay 租约环境，另行监督） |
| dash 状态文件（非 HTTP） | `publish_dash_state(...)` 写 JSON 供池页读取（`harness/provider_lifecycle.py`） | 契约键 `{provider,kind,updated_at,backends,events}` 齐全且为旧扁平键超集；`updated_at==updated`（int 秒）；`backends[]` 子字段 `{name,state,exec_endpoint,region,size,balance:{amount,runway_h},provider,kind,profile,instance_id}`；`events[]={ts,kind,note}`；原子写 0600；文件内无 token。最小复现脚本（fakebox provider，3656 §4/复验 §6.2 原脚本口径）在 post-main 树复跑须全绿 |
| pi 版本面（非 HTTP） | `provider_bootstrap.DEFAULT_PI_PACKAGE` / `executor_lease.DEFAULT_PI_PACKAGE` | 两处同为 `@earendil-works/pi-coding-agent@1.8.0`；默认 spec 渲染含 `PI_PACKAGE='...@1.8.0'`、`PI_VERSION='1.8.0'`，不含 `1.5.2` |
| 监听面复核 | 变更 6 个 harness 文件 | grep `do_GET/do_POST/Flask/FastAPI/http.server/@app.` 计数仍为 **0**；post-main diff 若出现监听/前端文件，清单作废停步上报 |

### 6.5 密钥面与收尾

- [ ] 合入 diff 扫描 `ghp_`/`github_pat_`/`sk-…`/`PRIVATE KEY`/`password=`/长 Bearer 串 0 命中
      （`prized_provider.py` 的 `self._api_key = api_key` 参数赋值不计字面密钥）；
      凭据文件值不得进入提交/报告/日志。
- [ ] post-main 双侧对称差非 0（非 flake）时：以 `H0` + prep rebase 头 `79f6e5b` 为回滚参照
      回退本次合入，不得在合入刀内顺带改代码后直接宣 PASS（须新一轮双侧）。
- [ ] 合入报告逐行记录：H0/Hp/H1 全长、§6.2 计数、§6.3 逐段表与总账、环境落点。

## 终局回读与标记

- 终稿以远端 `ls-remote` 回读为准（回读值见本 lane 完成消息，报告内不自引用终批头）：
  `prep/plug-provider-mergeprep-20261206` = 本报告终稿提交；`main` 仍为
  `5f5372eb287f4116f7eb0561044ca5aa2b9c23a3`（合入前未动）；
  `feat/plug-provider-20261206` 仍为 `53fd1cd0963a1852dd7684a2adab51be4d0752a4`（实施原分支未动）。
- 实际落点：迁移前 `26c0e14ccc2c`（pi-remote/executor）→ 迁移后后端 `colab-h`、
  hostname `fb4f7d79cbca`（终局段与收尾以此为准）。
- 段落推进：骨架 `5381f7a` → §1§2 `d88e7c5`/`79f6e5b` → §4 轻量复核 `bc70654` →
  迁移续跑 §3 中间 `38ac595` → §5§6 `c231925` → 本终稿提交（逐段 push 并回读）。

PLUG-PROVIDER-MERGEPREP-DONE
