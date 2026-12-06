# PLUG-PROVIDER 合入报告（prep/plug-provider-mergeprep-20261206 → main，FF 合入）

状态：**DONE**（Gate0 PASS；rebase 复演 no-op、merge-tree 复演干净；双侧全量对账失败集逐名对称差 0（25F/1347P vs 25F/1300P）；一次 FF 推 main 成功，本报告为其后独立入仓的报告提交；只合入、未部署）

- 任务：colab-lab plug-provider 合入刀，串行 main 写者（本仓本刀唯一 main 写者），只合入不部署。
  合入源为合入准备刀（3679 DONE）的 `prep/plug-provider-mergeprep-20261206` @ `1a2dbf20`
  （其报告称双侧 25F 对称差 0、rebase+merge-tree 双预演干净）；本刀以合入法重演
  rebase / merge-tree / 双侧全量对账后才推 main，不沿用 prep 计数作裁决。
- 显式远端（未从租约文件推断）：`https://github.com/stickland1101/colab-lab.git`
- 范围外：`plug-admin-ui` 串行第二，不在本刀范围，本刀未动其分支（推前回读
  `feat/plug-admin-ui-20261206=b4bd266ecd881f068df4d80a4ae839787c448cc0`），
  其合入须在新 main 上重做 rebase/merge-tree/双侧对账（承 prep 报告 §5.2/§6）。
- 构建纪律：未做任何本地打包/镜像构建（无本地 Docker build）；镜像只从 GHCR 拉
  Actions 构建，本刀不部署、未触发部署、未拉镜像、未启 kernel。

## Gate0（PASS，rc=0 才继续）

| 项 | 结果 | 证据 |
| --- | --- | --- |
| 凭据落位 | PASS | `mkdir -p ~/.config/git`；任务所指 `/work/credstage` 在本执行器不存在，实际 staged 凭据源为控制面 `gitcred-stage`，经 workspace 桥仅转运 github.com 条目到执行器 `~/.config/git/credentials`，`chmod 600`（实测 255B/600），`git config --global credential.helper=store`、`credential.storeFile=~/.config/git/credentials`（回读均为设定值）。凭据值未打印进报告/提交/完成消息 |
| `git ls-remote` 显式远端 | PASS rc=0 | `refs/heads/main=5f5372eb287f4116f7eb0561044ca5aa2b9c23a3`；`refs/heads/prep/plug-provider-mergeprep-20261206=1a2dbf2035a55045aca5b66faea13d85b4d06666`，与任务预期短头 `5f5372e`/`1a2dbf20` 逐字一致 |
| 取仓方式 | PASS | 独占克隆目录 `/tmp/colab-lab-plug-merge`；`git clone --filter=tree:0 --sparse --no-checkout` 显式远端（远端回读 `partialclonefilter=tree:0`、`promisor=true`）；后续定向 fetch 亦带 `--filter=tree:0`（`main` + prep refspec）。无 raw 全量 clone/fetch、无 `--filter=blob:none`、无 `fetch --all`。测前 `git sparse-checkout disable` 全树检出（promisor 按需取 blob 系 tree:0 固有机制） |
| 执行环境 | 记录 | hostname `76ba248c8f1c`，Python 3.13.18，pytest 8.4.2；双侧同解释器/同参数，环境缺 `mcp_server_colab_exec` 等既有可选依赖（与 prep/历史 25F 基线同环境，未装依赖） |

## 1. 拓扑与候选面（ls-remote/定向 fetch 实测）

- `merge-base(main, prep)=5f5372eb287f4116f7eb0561044ca5aa2b9c23a3`
  （即当前 main 头本身）；`rev-list --left-right --count main...prep = 0 / 12`：
  main 侧落后 0、prep 领先 12 提交。prep 独有 12 提交：
  `5381f7a` skeleton(mergeprep) → `2722fbd` skeleton(plug-provider) →
  `fe6dea4` feat(plug-provider) → `2605f54` docs(final) → `633d25a` skeleton(fix) →
  `3ddc311` fix(dash 三键 + pi 1.8.0) → `79f6e5b` docs(fix final) →
  `d88e7c5`/`bc70654`/`38ac595`/`c231925`/`1a2dbf2` (mergeprep 段落与终稿)。
- 候选面（`git diff --stat main..prep`）：**12 文件，+4435/−4**：
  M `harness/executor_lease.py`；A `harness/prized_provider.py`、
  `harness/provider_bootstrap.py`、`harness/provider_lifecycle.py`、
  `harness/providers.py`、`harness/ssh_provider.py`；
  A `reports/plug-provider-20261206.md`、`reports/plug-provider-fix-20261206.md`、
  `reports/plug-provider-mergeprep-20261206.md`；
  A `tests/test_plug_provider_bootstrap.py`、`tests/test_prized_provider.py`、
  `tests/test_provider_lifecycle.py`。

## 2. Rebase 复演 + merge-tree 复演（推 main 前）

| 项 | 实测 |
| --- | --- |
| Rebase 对象/目标 | 本地分支 `plug-provider-merge-20261206`（自 `origin/prep/plug-provider-mergeprep-20261206` @ `1a2dbf20` 切出）→ `origin/main` @ `5f5372e`，`git rebase origin/main` rc=0，输出 `Current branch plug-provider-merge-20261206 is up to date.`（prep 已在当前 main 上 rebase 完毕，复演为 no-op） |
| Rebase 结果 | HEAD 不变 `1a2dbf2035a55045aca5b66faea13d85b4d06666`，树 `61e36746ac3176780cbb6934fe2b584ed3abc125`；`merge-base --is-ancestor origin/main HEAD` rc=0；`git diff origin/prep..HEAD` 为空 |
| merge-tree 复演 | `git merge-tree --write-tree --name-only origin/main HEAD` rc=0，输出仅树行 `61e36746ac3176780cbb6934fe2b584ed3abc125`（= 候选树），无冲突路径；对原 prep 头同命令结果逐字一致、rc=0 |

文本冲突 0；语义面由 §3 双侧全量 + §4 定向/轻量复核封口，不以文本干净单独裁决。

## 3. 双侧全量对账（候选 vs 基线同步重跑，推 main 前）

方法（与 prep §3/3656 同配方）：候选侧 60 个 `tests/test_*.py` 文件名排序切段，
同参数 `python3 -m pytest <chunk 文件> -q -p no:cacheprovider -rf`，逐段候选
（独立 worktree @ `1a2dbf20`，即 rebase 后头，与 prep 逐字同树）vs 基线
（独立 worktree @ `5f5372e`）顺序同步跑；基线缺失的 3 个新增测试文件记 N/A
（基线 57 文件）。chunk09 拆 09a（`test_snt2_hazard_estimator.py` 9 例）+
09b（其余 5 文件）执行，失败集并集对账。判据唯一：`FAILED`/`ERROR` 行节点 id
去尾缀排序后失败集逐名对称差 = 0（基线红须双侧同名实证）。

| chunk | 候选（@1a2dbf20） | 基线（@5f5372e） | 对称差 |
| --- | --- | --- | --- |
| 00 | 1F/134P (90.33s) | 1F/134P (95.26s) | 0 |
| 01 | 7F/105P (30.41s) | 7F/105P (27.67s) | 0 |
| 02 | 1F/98P (21.25s) | 1F/98P (21.15s) | 0（双侧同为 `test_config::...test_defaults_with_clean_env`；本轮无 cpu_runner flake，§6.3 flake 复裁条款未触发） |
| 03 | 2F/152P (22.15s) | 2F/152P (24.63s) | 0 |
| 04 | 0F/135P (9.02s) | 0F/135P (14.04s) | 0 |
| 05 | 7F/92P (5.63s) | 7F/78P (3.38s) | 0（候选 +14 = bootstrap 新增面） |
| 06 | 2F/112P (1.24s) | 2F/79P (1.24s) | 0（候选 +33 = prized 17 + lifecycle 16） |
| 07 | 0F/294P (9.06s) | 0F/294P (8.35s) | 0 |
| 08 | 5F/106P (4.37s) | 5F/106P (4.40s) | 0 |
| 09a | 0F/9P (222.79s) | 0F/9P (386.18s) | 0 |
| 09b | 0F/110P (5.96s) | 0F/110P (5.86s) | 0 |

全量总账（逐字复算，原始逐段 log 留执行器过程证据 `/tmp/plug-merge-evidence/`，不进 git）：

| 侧 | 提交 | 结果 |
| --- | --- | --- |
| 候选（rebase 后 = prep 头） | `1a2dbf2035a55045aca5b66faea13d85b4d06666` | **25 failed, 1347 passed**（1372 tests） |
| 基线（合入前 main） | `5f5372eb287f4116f7eb0561044ca5aa2b9c23a3` | **25 failed, 1300 passed**（1325 tests） |

- **失败集逐名对称差 = 0**（候选独有 []、基线独有 []，逐段亦均为 0）；
  1347−1300 = **47** = 新增三套件（bootstrap 14 + prized 17 + lifecycle 16）。
  总数与 prep 终局（25F/1347P vs 25F/1300P）逐数一致，但本数系本刀同步重跑实测，
  非沿用历史计数。
- 25 条双侧同名失败类目：`test_admin_app` 1 / `test_colab_auth` 7 /
  `test_config` 1 / `test_env_report` 2 / `test_login_finish` 3 /
  `test_login_start` 4 / `test_remote_runner` 2 / `test_run_remote` 5，
  根因均为环境既有可选依赖缺失（`mcp_server_colab_exec` 等），与候选 diff 无关；
  基线每条红均有候选侧同名实证（集合全等）。

## 4. 定向套件 fresh + 轻量复核（候选树，承 prep §6.2/§6.4）

- §6.2 定向：`python3 -m pytest tests/test_executor_lease.py
  tests/test_provider_lifecycle.py tests/test_plug_provider_bootstrap.py
  tests/test_prized_provider.py tests/test_claim.py tests/test_kaggle_lease.py
  tests/test_modelscope_lease.py -q -p no:cacheprovider`（候选树实测）
  = **281 passed**（32.35s，rc=0），与 prep §6.2 期望值逐字一致。
- pi 版本面：`provider_bootstrap.DEFAULT_PI_PACKAGE` 与
  `executor_lease.DEFAULT_PI_PACKAGE` 同为 `@earendil-works/pi-coding-agent@1.8.0`；
  `_pi_version_from_package` 得 `1.8.0`；默认 spec 渲染产物（6958 字符）含该串、
  不含 `1.5.2`。
- dash 冻结契约（fakebox 最小复现，本刀实测）：键集含
  `{provider,kind,updated_at,backends,events}`，`provider=fakebox`、
  `kind=resident`、`updated_at==updated`（int 秒）、`backends` 1 条子键
  `{balance,exec_endpoint,instance_id,kind,name,profile,provider,region,size,state}`、
  `events` 9 条首条 `kind=new`，落盘文件模式 0600。
- 无监听 HTTP 面：变更 6 个 harness 文件 grep
  `do_GET/do_POST/Flask/FastAPI/http.server/@app.` 计数 **0**；本 diff 无前端文件。
  Prized 为 mock 契约（基址 `https://api.prized.dev/api/v1`，key 只从 0600 文件读），
  本刀无该 key 文件、未调真实 API，17 例 mock 全过（见 §3 chunk06 增量）。
- 密钥面：候选 diff（6 harness + 3 测试）扫描 `ghp_`/`github_pat_`/`sk-…`/
  `PRIVATE KEY`/`password=`/长 Bearer 串命中 **0**；`self._api_key = api_key`
  为参数赋值（标识符），非字面密钥，不计风险命中。

## 5. FF 推 main + 报告入仓（已完成，终局回读见下）

- 推前漂移复核：`git ls-remote` 回读 `main=5f5372e…`、`prep=1a2dbf20…` 均未漂移
  （另 `feat/plug-provider-20261206=53fd1cd…` 未动）。
- **一次 FF 推 main**：`git push origin HEAD:refs/heads/main`（HEAD=`1a2dbf20`）
  rc=0，远端输出 `5f5372e..1a2dbf2 HEAD -> main`，fast-forward，**未用 force-push**。
  推后立即 `ls-remote` 回读：`refs/heads/main=1a2dbf2035a55045aca5b66faea13d85b4d06666`
  （= prep 头，合入树 = prep 树 `61e36746…`），`prep` 头同值保留。
- 树一致性：`5f5372e..1a2dbf20` 的 diff 恰为 §1 的 12 文件；
  `merge-base(5f5372e, 合入后 main)==5f5372e`；合入头 code/tests 与 prep rebase 头逐字一致。
- 本报告（`reports/plug-provider-merge-20261206.md`）为 FF 推 main **之后**单独入仓的
  报告提交，只增此一文件、不混入代码面；其后 main 头以 `ls-remote` 回读为准
  （回读值见本刀完成消息，报告内不自引用终批头，沿 prep/历次合入刀惯例）。
- 回滚参照（如后续复验翻盘）：合入前 main `5f5372e…` + prep 头 `1a2dbf20…` 在远端保留，
  可据此回退本次合入；本刀未在此顺带改任何代码。

## 6. 串行序与后续（只登记，不执行）

- 本刀完成后 main 头 = 本报告提交（见完成消息回读）。`plug-admin-ui` 为串行第二，
  不在本刀范围：须以新 main 为基线重做 rebase/merge-tree 复演 + 双侧全量对账
  （含 provider dash 行归一容忍语义复核，承 prep §5.2），对称差 0 后才可由串行
  main 写者合入；不得沿用其基于 `5f5372e` 的旧合并树/旧计数。
- 合入后第 6 步的部署/冒烟（真机 claim、Prized live、dash HTTP 面等）不在本刀授权内，
  另行监督；本刀未部署、未拉镜像、未改预算/probe/spec，启用门状态未动。

PLUG-PROVIDER-MERGE-DONE
