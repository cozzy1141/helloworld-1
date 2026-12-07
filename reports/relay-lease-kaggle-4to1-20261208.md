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

## 前提 FAIL

- 自测环境原 PATH 无 `go`；为本分支自测安装 `/usr/local/go` (go1.27.4)，不改仓库、不改部署。
- 前提代码（HEAD 仍为 19e635c 代码树，仅新增测试文件）新增 `cmd/bridge/relay_lease_4to1_test.go`：
  `newRelayGroup` 生产接线 + `name=kaggle-probe` + `lease_file=kaggle-lease.json`，条目
  `backend=kaggle-balsercamps`、`id=K1`、`status=active`、`expires_at=now+1h`，注册 `{kaggle-probe,K1}`。
- 未改校验代码执行 `go test ./cmd/bridge -run '^TestRelayGroupLease4to1AcceptsSlotBackend$' -count=1 -v`，rc=1（预期红）：

```text
=== RUN   TestRelayGroupLease4to1AcceptsSlotBackend
2026/12/07 18:23:38 relay[18880] REGISTER lease reject name=kaggle-probe lease="K1": 无活跃租约
{"ts":1796667818,"level":"error","provider":"kaggle","backend":"kaggle-probe","kind":"leased","event":"error","msg":"registration rejected: lease check failed: 无活跃租约"}
    relay_lease_4to1_test.go:63: 4:1 活跃租约应放行，实际拒绝 reason="无活跃租约": wait register ack: websocket: close 1006 (abnormal closure): unexpected EOF
--- FAIL: TestRelayGroupLease4to1AcceptsSlotBackend (0.02s)
FAIL
FAIL\tgithub.com/stickland1101/bridge/cmd/bridge\t0.029s
FAIL
```

- 复现确认：旧 `verifyLease` 因 `Backend != name` 恒判「无活跃租约」，Kaggle 4:1 注册被拒。
