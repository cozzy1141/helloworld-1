# PLUG-PROVIDER 合入准备（prep/plug-provider-mergeprep-20261206 预演）

状态：SKELETON（Gate0 PASS，骨架先行；rebase / merge-tree / 双侧回测未完）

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

- 本报告即骨架检查点：本提交紧随其后 push 到
  `prep/plug-provider-20261206` 并以 `ls-remote` 回读，之后才做 rebase、
  merge-tree 预演与双侧回测（回读值见后续段追加记录，不自引用本批头）。

## 待完段（占位）

1. §1 三头定位与漂移核对（main / 实施 / 3656 复验，以 ls-remote 实测为准）。
2. §2 准备分支 rebase 候选到当前 main + merge-tree 预演冲突面逐文件登记。
3. §3 双侧回测（rebase 后候选 vs 当前 main 基线同步重跑，失败集逐名对账）。
4. §4 复核 3656 报告登记的偏离/限定在 rebase 后仍成立。
5. §5 合入就绪结论、与 colab-lab 其他待合入项的串行序建议。
6. §6 合入后第 6 步验证清单（HTTP 面端点清单与判据）。
