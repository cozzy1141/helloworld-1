# 控制器 ENOSPC 韧性硬化合入报告（main 合入刀）

- 任务：colab-lab 控制器 ENOSPC 韧性硬化合入；本仓当前唯一 main 写者；只合入、不部署，GHCR 车由监督接力。
- 派发：仅走 pi-remote（本执行端 PI_CODING_AGENT=true、PI_PROVIDER=gptload、PI_REASONING_LEVEL=off）；落点后端 = pi-remote，原因 = 唯一 main 写者串行合入、禁止跨后端子派发与竞态写入。
- 显式远端：https://github.com/stickland1101/colab-lab.git（未从租约文件推断）。
- 工作目录：题面 /home/collin/colab-lab 初始不可见，本执行端新建干净 clone 至该路径后作业；隔离 worktree 位于 /home/collin/colab-lab-m2-worktrees/{premise,merged}。
- 前提 main：a7833ecd60c99b6e43f7f16821721e755b4d8156（session-backup gzip 合入后头；ls-remote 实测一致，无漂移）。
- 候选：fix/controller-enospc-20261207 @ 909f226e4ad5af44d9ce09c412cb8c420b6f581b。
- 复验：verify/controller-enospc-step6-20261207 @ f1edd8fb0570f7f33f035b120a4e30ac1dc4eafd，报告裁决 PASS（V1-V5、symdiff=0、试合 rc=0）；候选基座 aad9398 落后前提 main，结论不自动平移，M1/M2 按前提 main 重做。

## Seg0 Gate0（凭据与远端头）
- Gate0：mkdir -p ~/.config/git → cp /work/credstage/.git-credentials ~/.config/git/credentials → chmod 600（mode 600）；全局 helper 为 store --file ~/.config/git/.git-credentials（同一凭据，0600）；未打印任何凭据值。
- git ls-remote <显式远端> rc=0，逐字回读原文：
  a7833ecd60c99b6e43f7f16821721e755b4d8156	refs/heads/main
  909f226e4ad5af44d9ce09c412cb8c420b6f581b	refs/heads/fix/controller-enospc-20261207
  f1edd8fb0570f7f33f035b120a4e30ac1dc4eafd	refs/heads/verify/controller-enospc-step6-20261207
- 三头与题面逐字一致；merge/controller-enospc-20261207 推送前不存在。Gate0 PASS。
