# storage-image-prune 结算（本地实现路，与远程 8579 竞速）
根因三处（实测/代码双证）：
1. image-retention 默认 repo-prefix=bridge- 用全路径 startswith 匹配，ghcr.io/stickland1101/bridge-control 永不命中→全部 keep-unmanaged，prune 从未生效（fail-first 夹具复现 managed_groups=0）。
2. run_docker_prune 只 docker image rm，不删引用旧镜像的 exited 容器→被挡（生产 104 个）。
3. Dockerfile 每阶段 ARG VERSION+LABEL 在大层（apk/acp-bun 494MB）之前，每版 VERSION 不同使后续层 digest 逐版变化、零共享（unique 717MB/shared 8.3MB）。
修复：is_managed_repo 按 basename 匹配+colab-lab 同规；keep live+1（policy json 原已写 one rollback，代码默认 2 且钳制 min2 与之矛盾）；prune 先删候选镜像的 exited/created/dead 容器（fresh running probe 在前，live 不动）；acp sync 备份改硬链接（零字节，manifest 记 backup_mode，回滚路径不变）；五阶段 ARG/LABEL 移阶段末尾。
部署接线已有：deploy_agent PASS→deploy-cleanup→image-retention、run-control step6 --apply，本路修的是其失效根因。
验收：fail-first 新测试 4/4 先红后绿；旧 test_image_retention 3 处 keep-2 断言更新为 live+1（ties 显式 keep=2 保覆盖）；冒烟 inventory 生产形夹具 keep live+prev、candidates=2 rc0；acp 硬链接+恢复冒烟 rc0、无 .bak。
新问题：生产 .bak-pre<sha> 旁置文件非本仓 sync 脚本所生（仓内备份在 acp-remote-backups/），来源 UNKNOWN，疑人工部署脚本；镜像层共享收益须 CNB 真构建两版后 docker system df -v 复测，本地无 docker 未验。
STORAGE-IMAGE-PRUNE-DONE
