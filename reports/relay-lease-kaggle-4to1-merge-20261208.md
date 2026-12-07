# Bridge Relay Lease Kaggle 4:1 — 合入报告

lane: bridge 合入 lane（pi-remote / Colab 租约）；只合入，不部署、不重启任何服务、不动控制器。
远端（显式）：https://github.com/stickland1101/bridge.git
前提 main：19e635ccfc02edc3a7455453b29842e6d7c87986
候选：fix/relay-lease-kaggle-4to1-20261208 @1a707121fec06163ec4186bcfacb0bc57745f4fa
verify：verify/relay-lease-kaggle-4to1-step6-20261208 @5d37516439f18d2ae8789fa69406eb0c1bf5cccc
合入分支：merge/relay-lease-kaggle-4to1-20261208
报告：reports/relay-lease-kaggle-4to1-merge-20261208.md

## Gate0 证据（先做，不过即 BLOCKED）

- `mkdir -p ~/.config/git`；`/work/credstage/.git-credentials` → `~/.config/git/credentials` 与 `~/.git-credentials`；`chmod 600`；`git config --global credential.helper store`。
- `ls -l`：两文件均 `-rw------- 1 root root 397 ...`（权限 600，内容不录报告）；`git config --global --get credential.helper` -> `store`。
- `git ls-remote https://github.com/stickland1101/bridge.git HEAD` 原文：`19e635ccfc02edc3a7455453b29842e6d7c87986	HEAD`；`ls-remote rc=0`。
- 克隆 `/work/bridge-merge-4to1` rc=0；关键 ref 原文（`git for-each-ref ... refs/remotes/origin`）：
  - `19e635ccfc02edc3a7455453b29842e6d7c87986 refs/remotes/origin/main`
  - `1a707121fec06163ec4186bcfacb0bc57745f4fa refs/remotes/origin/fix/relay-lease-kaggle-4to1-20261208`
  - `5d37516439f18d2ae8789fa69406eb0c1bf5cccc refs/remotes/origin/verify/relay-lease-kaggle-4to1-step6-20261208`
- 哈希核验：main MATCH（19e635c）/ candidate MATCH（1a707121）/ verify MATCH（5d375164），三项精确一致。
- 环境观察：`go` 不在当前 PATH（非 Gate0 阻断），测试前补装并显式记录版本/路径。

Gate0 结论：PASS（凭据、ls-remote、三哈希全部 rc=0 且匹配）。

## M1 试合入（合入分支上 git merge / ort）

环境补证：`/usr/local/go/bin/go version` 原文 `go version go1.27.0 linux/amd64`（显式 `PATH=/usr/local/go/bin:$PATH`）。
命令：`git merge --no-ff -s ort -m 'merge: candidate fix/relay-lease-kaggle-4to1-20261208 @1a707121 into merge lane' 1a707121fec06163ec4186bcfacb0bc57745f4fa`
`merge rc=0`；stdout 原文：
```
Merge made by the 'ort' strategy.
 cmd/bridge/relay_lease_4to1_test.go         | 183 ++++++++++++++++++++++++++++
 cmd/bridge/relaygroups.go                   |  33 +++--
 internal/relay/relay.go                     |  38 +++++-
 reports/relay-lease-kaggle-4to1-20261208.md | 119 ++++++++++++++++++
 4 files changed, 358 insertions(+), 15 deletions(-)
 create mode 100644 cmd/bridge/relay_lease_4to1_test.go
 create mode 100644 reports/relay-lease-kaggle-4to1-20261208.md
```
stderr 0 行；`git diff --name-only --diff-filter=U` 0 行 → 冲突面 0（无冲突标记）。
合入头/双亲 `git rev-list --parents -n1 HEAD` 原文：`018580c9c41cd58ba5f4943681834a1176471a41 83ec09a235a4dade11b277aa8cd44ecde63790d7 1a707121fec06163ec4186bcfacb0bc57745f4fa`。
合入树定向测试：`go test ./cmd/bridge -run TestRelayGroupLease -count=1 -v`，`rc=0`，关键原文逐字：
```
--- PASS: TestRelayGroupLease4to1AcceptsSlotBackend (0.04s)
--- PASS: TestRelayGroupLeaseValidationMatrix (0.03s)
    --- PASS: TestRelayGroupLeaseValidationMatrix/4to1-正例 (0.01s)
    --- PASS: TestRelayGroupLeaseValidationMatrix/错误ID (0.00s)
    --- PASS: TestRelayGroupLeaseValidationMatrix/过期条目 (0.01s)
    --- PASS: TestRelayGroupLeaseValidationMatrix/跨文件ID (0.00s)
    --- PASS: TestRelayGroupLeaseValidationMatrix/空lease (0.00s)
    --- PASS: TestRelayGroupLeaseValidationMatrix/MS-1to1-正例 (0.00s)
    --- PASS: TestRelayGroupLeaseValidationMatrix/Colab-1to1-正例 (0.00s)
PASS
ok  	github.com/stickland1101/bridge/cmd/bridge	0.079s
```
计数：1 顶层 + 7 子测试 = 8/8 PASS。

M1 结论：PASS（ort rc=0、冲突面 0、合入树定向 8/8 PASS rc=0）。
