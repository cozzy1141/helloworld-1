# PIN-1 Kaggle 池落点修复 — 合入报告 (PIN1-KAGGLE-MERGE)

lane: bridge 合入 lane (串行 main 写者, 本轮唯一); 只合入, 不部署/不重启。
远端(显式): https://github.com/stickland1101/bridge.git
hostname: 001f05d4615e
pwd(开工时): /tmp
前提 main: d89277e550c9dbf3f4c45506876b47ecbc3b771c
候选: fix/pin1-kaggle-pool-20261209 @37a932008d484a50c98158a41ef579ef374a79fd
合入分支: merge/pin1-kaggle-pool-20261210
报告: reports/pin1-kaggle-merge-20261210.md (分块, 每块<=40行)
复验依据: verify/pin1-kaggle-step6-20261210 @5e9bf72 PASS
  (V1 premise rc1/candidate rc0, V2 定向 310 PASS, V3 双边 52pkg symdiff 空,
   V4 merge-tree rc0, V5 仅 3 文件)

## Gate0 (先于一切代码, 不过不开工)
- hostname 原文: `001f05d4615e`; pwd 原文: `/tmp`
- `mkdir -p ~/.config/git`; `cp /work/credstage/* ~/.config/git/`;
  `chmod 600 ~/.config/git/credentials` (内容不录)。
- `git ls-remote https://github.com/stickland1101/bridge.git HEAD` rc=0:
  `d89277e550c9dbf3f4c45506876b47ecbc3b771c HEAD`
- 复核行: main=d89277e5 (未推进, 与指令前提一致, 无漂移),
  fix/pin1-kaggle-pool-20261209=37a932008d484a50c98158a41ef579ef374a79fd,
  verify/pin1-kaggle-step6-20261210=5e9bf72ca77f58f6c968df424005bca0e1c1feae
- 工具链: `go version go1.27.5 linux/amd64` (/tmp/gotc/bin/go), 与 go.mod 1.27 一致。
- 克隆: `git clone <显式URL> /tmp/bridge-pin1-merge` rc=0。
Gate0 结论: PASS

## M1 本地 merge 候选到前提 (ort)
- merge-base(main,candidate)=`497bc7e94f3311f416ff59ab4d14075acf8b9f6c`
- 前提(合入前 ls-remote 复核): main=`d89277e550c9dbf3f4c45506876b47ecbc3b771c`
  未推进, 与指令前提一致 (无新头替换)。
- skeleton checkpoint 先行: merge 分支自前提切出, chunk1(26行)单独
  commit `5bd8394` 并 push `merge/pin1-kaggle-pool-20261210` rc=0, 后再合并。
- 命令: `git merge --no-ff -s ort -m "merge: fix/pin1-kaggle-pool-20261209`
  `@37a9320 into main (PIN1-KAGGLE)" origin/fix/pin1-kaggle-pool-20261209`
- `merge_rc=0`; stdout:
```
Merge made by the 'ort' strategy.
 internal/preflight/pin_kaggle_pool_test.go | 202 +++++++++++++++++++++++++++++
 internal/preflight/preflight.go            | 106 ++++++++++++++-
 reports/pin1-kaggle-pool-20261209.md       | 163 +++++++++++++++++++++++
 3 files changed, 466 insertions(+), 5 deletions(-)
```
- 冲突面 0 (`git diff --name-only --diff-filter=U` 空输出); regname/main 文件未删。
- merge 头 `30bde16cd752e292ddf77fdd3113126a050e09f9`
  双亲 `5bd8394349a9a9fb98c1526105876774b0b975ea 37a932008d484a50c98158a41ef579ef374a79fd`
  (rev-list --parents 原文; 第一亲含 skeleton checkpoint, 代码亲为候选)。
M1 结论: PASS (ort rc=0, 无冲突, 仅候选 3 文件入树)
