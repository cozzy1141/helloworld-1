# Bootstrap 凭据 staging 根修复合入报告（main 合入刀）

- 任务：colab-lab bootstrap 内置 git 凭据 staging 合入；本仓当前唯一 main 写者；只合入、不部署，GHCR 车由监督接力。
- 派发：只走 pi-remote（本会话 PI_CODING_AGENT=true、PI_PROVIDER=gptload、PI_MODEL=hy-4-flash、PI_REASONING_LEVEL=off）。落点后端＝pi-remote；原因＝唯一 main 写者串行合入，禁止跨后端子派发与竞态写入。
- 显式远端：https://github.com/stickland1101/colab-lab.git（未从租约文件推断）。题面工作目录 /home/collin/colab-lab 在本执行端不存在，实际作业目录 /work/colab-lab/repo；隔离 worktree 位于 /work/colab-lab/m2-credstage/{premise,merged}。
- 前提 main：242770ef88f1472d2200bd9fbc7ff01fa8abdad8（ENOSPC 硬化合入后头；ls-remote 实测一致，无漂移）。
- 候选：fix/bootstrap-credstage-20261207 @ f90aa605ba89b15d6084c22d0a87db7c98380c07。
- 独立复验：verify/bootstrap-credstage-step6-20261207 @ a53b5ae9a411b148e76dea27fa9bb07350fb1b7c，报告裁决 PASS；其前提 main 为 a7833ec，结论不自动平移，本刀按 242770e 重做 M1/M2。

## Seg0 Gate0（凭据与远端头）
- Gate0：mkdir -p ~/.config/git → cp /work/credstage/.git-credentials ~/.config/git/credentials → chmod 600（stat 实测 mode 600）；未打印任何凭据值，未搜索环境变量/服务/日志。
- git ls-remote <显式远端> rc=0，逐字回读：
  242770ef88f1472d2200bd9fbc7ff01fa8abdad8  refs/heads/main
  f90aa605ba89b15d6084c22d0a87db7c98380c07  refs/heads/fix/bootstrap-credstage-20261207
  a53b5ae9a411b148e76dea27fa9bb07350fb1b7c  refs/heads/verify/bootstrap-credstage-step6-20261207
- 三头与题面逐字一致；merge/bootstrap-credstage-20261207 推送前不存在。Gate0 PASS。
