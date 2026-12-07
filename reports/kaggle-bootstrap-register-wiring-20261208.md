# Kaggle bootstrap serve 注册接线修复 — 20261208

分支：fix/kaggle-bootstrap-register-wiring-20261208（从 main 32bf479 切）
远端：https://github.com/stickland1101/colab-lab.git
范围：branch-only，只实现+自测+报告，不合 main、不部署、不重启控制器。

## Gate0（开工前提）

### 0.1 凭据预同步
```
$ mkdir -p ~/.config/git && cp /work/credstage ~/.config/git/credentials && chmod 600 ~/.config/git/credentials && git config --global credential.helper store
Gate0.1 OK rc=0
```

### 0.2 ls-remote 实测 main 头（禁止从租约文件推断）
```
$ git ls-remote https://github.com/stickland1101/colab-lab.git HEAD
32bf479aee297aa14716da1a7df56f193f5ae87e	HEAD
ls-remote rc=0
```
结论：实测 main HEAD = 32bf479aee297aa14716da1a7df56f193f5ae87e，与任务给定前提 32bf479 一致，无需重对齐。

### 0.3 clone + 切分支 + 推骨架 checkpoint
```
$ git clone https://github.com/stickland1101/colab-lab.git colab-lab-work
$ cd colab-lab-work && git checkout -b fix/kaggle-bootstrap-register-wiring-20261208 32bf479aee297aa14716da1a7df56f193f5ae87e
Switched to a new branch 'fix/kaggle-bootstrap-register-wiring-20261208'
```
本段（Gate0）写入后立即推送 checkpoint。
```
$ git add reports/kaggle-bootstrap-register-wiring-20261208.md && git commit -m "docs(kaggle-register-wiring): Gate0 checkpoint" && git push -u origin fix/kaggle-bootstrap-register-wiring-20261208
```

## claim handler 核查结论（只读，不改协议）

桥远端只读克隆：`git clone https://github.com/stickland1101/bridge.git bridge-check`，HEAD `19e635c`。
`git grep` 遍历全部 `refs/remotes/origin/*`：`cmd/bridge/`、`internal/` 的 Go 源码里没有
`/v1/executor/claim` 路由，也没有构造 `relay_token`/`bridge_sha256` claim 响应的代码；
唯一命中 `lease_expires_at` 的是 `internal/server/server.go:434`（sysinfo，非 claim）。

真正的 claim handler 在 colab-lab 控制面（非 bridge 仓）：
- `harness/admin_app.py:4017 _route_executor_claim`：`body.get("backend")` → `claim_store.consume(nonce, backend)` → `_json(200, executor_claim_payload(backend))`。
- `harness/admin_app.py:643 executor_claim_payload`：`"backend": backend`，即**原样回显请求 backend**。
- `kaggle/bootstrap.py:179 claim_config` POST `{"nonce":..., "backend": claim_backend}`，`CLAIM_BACKEND` 默认 `kaggle`。

结论：nonce `backend=kaggle` 时 meta backend 实值 = **`kaggle`**，不是 `kaggle-probe`。

映射依据（不猜）：bridge 仓 `reports/plug-runtime-20261206.md` §4/§5 明确生产策略文件名
`kaggle-probe.json`（kind=colab+lease_file）；任务给定 relay 18882 白名单含 `kaggle-probe`；
`internal/relay/dial.go:27` 注明 lease 校验用 `-lease-id`，`cmd/bridge/serve.go:68` 的 `-lease-id`
默认取 `BRIDGE_LEASE_ID` 再回落 `BRIDGE_RUNTIME_ID`。故设计：claim meta backend=`kaggle`
→注册名 `kaggle-probe`（显式映射表 `{"kaggle": "kaggle-probe"}`，仅对 claim 来源生效）；
其他 backend 值原样透传；meta 缺 backend 回退现默认 `kaggle` 并 emit `name_source=fallback`；
env `BRIDGE_NAME` 显式设置优先级最高（兼容测试注入）。lease-id 用 claim 原文，不改协议。
