# PLUG-PROVIDER 合入准备（prep/plug-provider-mergeprep-20261206 预演）

状态：IN-PROGRESS（Gate0 PASS，骨架 `5381f7a` 已推回读；§1 漂移核对与 §2 rebase/merge-tree 预演完成并推检查点；§3 双侧回测进行中）

- 任务：colab-lab plug-provider 合入准备（分支-only 预演；禁写 main、禁部署）。
  本 lane 只做合入准备与合入后第 6 步清单，不执行合入，合入归串行 main 写者。
- 显式远端（未从租约文件推断）：`https://github.com/stickland1101/colab-lab`
- 背景引用：实施 conv 3586 `feat/plug-provider-20261206`；独立复验接力
  conv 3656 `verify/plug-provider-step6-20261206` 已报 PLUG-PROVIDER-STEP6-DONE
  （候选 vs 基线 main `5f5372e` 失败集逐名对称差 0，报告在复验分支）。
- 实际落点（本 lane 起手）：后端 pi-remote / executor，hostname `26c0e14ccc2c`
  （`/work/colab`）；收尾时以实测为准复核。

## Gate0（PASS，rc=0 才继续）

| 项 | 结果 | 证据 |
| --- | --- | --- |
| 凭据落位 | PASS | `mkdir -p ~/.config/git`；`/work/credstage/.git-credentials` 复制到 `~/.config/git/credentials`，`chmod 600`（实测 397B/600），`git config --global credential.helper=store`（回读 `store`）。凭据值未打印、未写入文件或报告 |
| `git ls-remote` 显式远端 | PASS rc=0 | `refs/heads/main=5f5372eb287f4116f7eb0561044ca5aa2b9c23a3`；`refs/heads/feat/plug-provider-20261206=53fd1cd0963a1852dd7684a2adab51be4d0752a4`；`refs/heads/verify/plug-provider-step6-20261206=1f95b3d9159263f5d89d86013986c04a372ce5f9`；另 `refs/heads/verify/plug-provider-20261206=3723c4602ced47fafa292cdd74fc658b0ade3b7a` |
| 取仓方式 | PASS | 独占目录 `/work/colab/mergeprep-plug-provider-20261206/repo`；`git clone --filter=tree:0 --no-checkout` 显式远端；后续只做指定 refspec 的定向 fetch（无 raw 全量 clone、无 `blob:none`、无 `fetch --all`）；本仓 sparse-checkout（reports/harness/tests） |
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

## 待完段（占位）

1. §1 三头定位与漂移核对（main / 实施 / 3656 复验，以 ls-remote 实测为准）。
2. §2 准备分支 rebase 候选到当前 main + merge-tree 预演冲突面逐文件登记。
3. §3 双侧回测（rebase 后候选 vs 当前 main 基线同步重跑，失败集逐名对账）。
4. §4 复核 3656 报告登记的偏离/限定在 rebase 后仍成立。
5. §5 合入就绪结论、与 colab-lab 其他待合入项的串行序建议。
6. §6 合入后第 6 步验证清单（HTTP 面端点清单与判据）。
