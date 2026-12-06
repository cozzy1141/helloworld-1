# Kaggle nonce dataset-ready 竞态修复合入报告（skeleton）

- 任务: colab-lab Kaggle nonce dataset-ready race fix 串行合入 main（本仓唯一写者；只合入不部署/不重启/不启动 kernel）
- 显式远端: `https://github.com/stickland1101/colab-lab.git`
- 前提头(main): `a1e39b6cbf776512569d2d3b1c444b5dda18a949`（plug-admin 合入 FF ca93ce8，终稿头 a1e39b6）
- 候选: `fix/kaggle-nonce-dataset-ready-20261206` @`7936b0a1b33ef780339729d82adfca325c6c2016`
- verify 分支实头: `51e437c85796e88f1918994301ff5e6593bb10da`
- 克隆: `/work/colab-nonce-merge-20261206`（独占）

## 状态: 段落随合入过程逐节填充并分段推送

## 第 1 节 合入面（树复核）

- `git diff --stat a1e39b6...7936b0a`（merge-base 5f5372e 起算）尾行：`5 files changed, 559 insertions(+), 1 deletion(-)`。
- 5 文件：`harness/kaggle_lease.py` +93、`kaggle/bootstrap.py` +107/-1、`tests/test_kaggle_lease.py` +121、`tests/test_claim.py` +117、`reports/kaggle-nonce-ready-fix-20261206.md` +122。
- 本地 merge（merge 分支 c580649 × fix 7936b0a）树 `e88925fff4ae796fa4072039e8d153b87ea616f9`，与 `git merge-tree --write-tree` 预测一致、rc=0 无冲突；相对 main 恰为上述 5 文件 + 本骨架报告。