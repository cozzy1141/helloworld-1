# bridge pi-acp settled 抑制修复 — 下一块接力报告（skeleton）

Status: IN-PROGRESS (skeleton checkpoint)
Lane: fresh relay（不复用旧会话 conv 3584）
Remote（显式）: https://github.com/stickland1101/bridge.git
Branch: merge/piacp-settled-mergeprep-20261206（分支-only；不合 main、不部署）

## Gate0（本 lane 实测）

- credstage: /work/credstage/.git-credentials -> ~/.config/git/credentials（0600，credential.helper=store）
- `git ls-remote https://github.com/stickland1101/bridge.git` rc=0
- main @ Gate0: f0f697a16d4da83d03f7e14d63e65c1c700774bb
- prep @ Gate0: b10aa82d2c291d8bb86baa063a7f9d34d608ecb0
- prep merge-base with main: f0f697a16d4da83d03f7e14d63e65c1c700774bb（main 未漂移）

（后续段落：rebase 结果、锚点核对、node --check、定向测试与双侧失败集、下一步合入条件）
