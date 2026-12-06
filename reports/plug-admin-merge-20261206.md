# plug-admin-ui 合入刀（merge/plug-admin-20261206，串行 main 写者，只合入不部署）

状态：**RUNNING**（Gate0 PASS；骨架检查点先推，§1 回读/§2 replay/§3 双侧全量/§4 FF 推 main 待执行）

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
- 实际后端/主机：executor pi 工作区（bridge backend `colab-e`），hostname
  `57e6e88056cb`，Python 3.13.18，pytest 8.4.2。
- 骨架先行：本提交（main `11ea578` + 本报告骨架）先推
  `merge/plug-admin-20261206` 并 ls-remote 回读，之后才做 §1/§2/§3/§4。

## 1. 三头回读、main 漂移与文件面交叉（待执行）

（骨架占位：回读现 main 与 prep/feat 头、祖先拓扑、保活 3821 与 foldback
第 6 步复验两条并行分支-only lane 的头与文件面交叉逐项登记。）

## 2. merge-tree 预演与 replay（待执行）

（骨架占位：按 prep 任务书 §3.2 执行 merge-tree 预演、13 提交 cherry-pick replay、
树等价性核对；relay 与 versiondiff 报告不入候选树。）

## 3. 双侧全量对账（待执行）

（骨架占位：候选 vs main 同步重跑全量，失败集逐名对称差判据；25F/26F 基线构成
逐项核；flake 隔离复跑逐字记录；version_diff 对称 2400s 口径。构建只走执行端，
禁控制面构建、禁本地打包。）

## 4. FF 推 main 与部署车清单（待执行）

（骨架占位：FF 推 main 后 ls-remote 回读新 main 值；部署车清单逐项登记；
本刀不部署、不重启容器，部署归监督排期走 GHCR。）

## 5. 结论（待执行）

（终稿标记 PLUG-ADMIN-MERGE-DONE，或 PARTIAL/BLOCKED 并写明缺口与解锁条件。）
