# tunnel-sync 增量续传 + zstd 传输 + per-lane 计量（进行中）

- 分支：`fix/tunnel-sync-incremental-r2-20261223`
- Marker：`TUNNEL-SYNC-R2-DONE`
- Repo / workdir：`bridge` / `/work/bridge`
- Gate0：hostname=`35c90e0118ef`（非控制面 `hcss-ecs-47d5`），`/work` 存在；非 BLOCKED。
- 隔离：`/tmp/wt-tunnel-sync-20261223`（`git worktree`，会话临时文件也放 `/tmp` 子目录）。
- 前路核对：`8359` 的同主题支 `fix/tunnel-sync-incremental-20261223` 在 broker 与 github 两端 `ls-remote` 均不存在；本路从 `main`（`880dd982`）起跑，不重做前路不存在的产物。
- 远端：origin fetch=`https://github.com/stickland1101/bridge.git`，pushurl=cred broker；本机全局 `url.*.insteadOf` 只是环境绕行，仓库配置不写死 broker。

## 进行中

代码已改：offset 续传状态、标准 zstd frame 传输、8001 口径 `bytes_in`/`bytes_out` 计量。
完成后再补：fail-first 证据、冒烟命令与结果、传输字节前后对比、清单结算。
