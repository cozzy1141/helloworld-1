# PLUG-PROVIDER 合入准备（prep/plug-provider-mergeprep-20261206 预演）

状态：IN-PROGRESS（Gate0 PASS，骨架 `5381f7a` 已推回读；§1 漂移核对与 §2 rebase/merge-tree 预演完成并推检查点；§3 双侧回测进行中）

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

迁移后续跑段（新落点 `fb4f7d79cbca`，全树工作树）：chunk01/02/04/09b/09a
同步重跑中，结果回填于本段终稿（受影响 chunk 迁移前对称差亦均为 0，
绝对数因 sparse 缺 `kaggle/` 双侧同涨，不入总账）。

## 4. 复核 3656 偏离/限定在 rebase 后仍成立（轻量复核已完，套件面待 §3 确认）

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
| `-session-mem-mb` 省略 / artifacts sha / shellcheck（复验 §4、附注 2–3） | 属 bootstrap 渲染层旧限定；渲染代码字节同实施头（见强证据），其覆盖用例在 §3 chunk05（`test_plug_provider_bootstrap` 14 例）同步重跑确认，结论待 §3 段回填 | 代码面仍成立，套件面待 §3 |

## 待完段（占位）

1. §1 三头定位与漂移核对 —— 已完（见上）。
2. §2 准备分支 rebase + merge-tree 预演 —— 已完（见上）。
3. §3 双侧回测（rebase 后候选 vs 当前 main 基线同步重跑，失败集逐名对账）—— 进行中（10 段分块）。
4. §4 偏离/限定复核 —— 轻量复核已完（见上），套件面待 §3 chunk05/06 结果回填。
5. §5 合入就绪结论、与 colab-lab 其他待合入项的串行序建议 —— 待 §3。
6. §6 合入后第 6 步验证清单（HTTP 面端点清单与判据）—— 待 §3。
