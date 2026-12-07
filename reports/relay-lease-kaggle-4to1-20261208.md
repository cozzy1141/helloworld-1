# Relay lease Kaggle 4:1 修复报告

## Gate0

- 远端（显式）：https://github.com/stickland1101/bridge.git
-  credential 准备：`mkdir -p ~/.config/git && cp /work/credstage ~/.config/git/credentials && chmod 600 ~/.config/git/credentials && git config --global credential.helper store` → rc=0；`~/.config/git/credentials` 权限 `-rw-------`。
- `git ls-remote https://github.com/stickland1101/bridge.git HEAD` 实测输出：

```text
19e635ccfc02edc3a7455453b29842e6d7c87986	HEAD
```

- ls-remote rc=0；远端 main 头与前提 19e635c 一致，无需重对齐。
- 本地 clone：`/work/bridge-relay-lease-4to1`，从 `origin/main` 切分支 `fix/relay-lease-kaggle-4to1-20261208`，分支头 `19e635ccfc02edc3a7455453b29842e6d7c87986`。
- 本段为骨架 checkpoint，仅验证推送通道；后续段落分段追加，每段推送一次。
