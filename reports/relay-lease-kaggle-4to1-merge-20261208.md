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
