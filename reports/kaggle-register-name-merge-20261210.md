# Kaggle 注册名修复 — 合入报告 (REGNAME)

lane: bridge 合入 lane (串行 main 写者, 本轮唯一); 只合入, 不部署/不重启。
远端(显式): https://github.com/stickland1101/bridge.git
hostname: dca504b7430a
pwd(开工时): /tmp
前提 main: 98f5300328de6df67472597246f27cc35f6f8922
候选: fix/kaggle-register-name-20261210 @cba00988427c78c8f6176de9073650f432b43f61
合入分支: merge/kaggle-register-name-20261210
报告: reports/kaggle-register-name-merge-20261210.md (分块, 每块<=40行)

## Gate0 (先于一切代码, 不过不开工)
- `mkdir -p ~/.config/git`; 拷贝 credstage 凭据
  `/work/credstage/.git-credentials` -> `~/.config/git/credentials`; `chmod 600`。
- `git config --global credential.helper "store --file=$HOME/.config/git/credentials"`。
- `ls -l ~/.config/git/credentials`:
  `-rw------- 1 root root 397 ... /tmp/.config/git/credentials` (内容不录)。
- `git ls-remote https://github.com/stickland1101/bridge.git` rc=0, 关键行:
  `98f5300328de... HEAD` / `refs/heads/main`
  `cba00988427c... refs/heads/fix/kaggle-register-name-20261210`
- 远端只认上述显式 URL, 未从任何租约文件推断远端。
- 克隆: `git clone <URL> bridge` rc=0; `origin` fetch/push 均为该 URL。
- 工具链: 本容器无 go, 装 Go 1.27.4 到 /tmp/gosdk,
  `go version go1.27.4 linux/amd64` rc=0 (与 go.mod 1.27 一致)。
Gate0 结论: PASS

## M1 本地 merge 候选到 main (ort)
- merge-base(main,candidate)=`497bc7e94f3311f416ff59ab4d14075acf8b9f6c`
- main_is_ancestor_of_candidate=no; candidate_is_ancestor_of_main=no (分叉)
- main..candidate 仅 2 commits:
  `3e2026c fix(relay): per-lease Backend==name binding, legacy...`
  `cba0098 test(relay): per-lease unique-name deterministic tests...`
- candidate..main 仅 reports/ci retrigger 5 commits (98f5300 止)。
- 命令: `git checkout -b merge/kaggle-register-name-20261210 origin/main`
  `git merge --no-ff -s ort -m "merge: fix/... @cba0098 into main (REGNAME)"`
  `origin/fix/kaggle-register-name-20261210`
- `merge_rc=0`; stdout:
```
Merge made by the 'ort' strategy.
 cmd/bridge/relaygroups.go             |   7 +-
 internal/relay/relay.go               | 113 +++++++++++++++++++--
 internal/relay/relay_perlease_test.go | 185 ++++++++++++++++++++++++++++++++++
 3 files changed, 291 insertions(+), 14 deletions(-)
```
- 冲突面 0 (`git diff --name-only --diff-filter=U` 空); reports 文件未删。
- merge 头 `2574ca04d8a110c990aa4d0c6b5420e015426a9a`
  双亲 `98f5300328de... cba00988427c...` (rev-list --parents 原文)。
- 合入树定向: `go test ./internal/relay -run 'TestPerLeaseSlotNamesCoexistNoReplace|TestPerLeaseBindingRejectsCrossSlot|TestDynamicLeaseBackedSlotNameAccepted|TestLegacySharedNamesStillAccepted' -count=1 -v`
  结果 4/4 PASS, `targeted4_rc=0`, `ok .../internal/relay 0.033s`。
M1 结论: PASS
