# Kaggle 注册名测试对齐合入报告 (merge lane)
- 远端(写死): https://github.com/stickland1101/colab-lab.git
- 候选: fix/kaggle-register-name-test-20261209 @ b6437cdeee28b7502c12ae23e12b07a42f2479a9
- 合入分支: merge/kaggle-register-name-test-20261209
- 背景: step6 独立复验 conv4310 PASS (verify/kaggle-register-name-test-step6-20261209 @2d515bd852c06f11ed8b5989953fae65fa247cab, V3 symdiff 恰为目标 stale 红消失); 候选仅测试期望常量对齐, bootstrap.py 未改

## Gate0
- `mkdir -p ~/.config/git`; credstage 源存在者: /work/gitcred-stage/.git-credentials -> cp ~/.config/git/credentials; chmod 600 (600 verified)
- `git ls-remote https://github.com/stickland1101/colab-lab.git main` rc=0, 输出 6fa7a1f6bb92adec0b1fdff94763184338b60b82 refs/heads/main

## 1. Premise / 候选头核实
- premise (实测 origin/main): 6fa7a1f6bb92adec0b1fdff94763184338b60b82 (与续跑预期 6fa7a1f 一致, 无漂移; 原派发 3fc4470 后 main 增 MS 合入报告 docs 提交)
- 候选头实测: b6437cdeee28b7502c12ae23e12b07a42f2479a9 (未变)
- 候选 diff vs merge-base 73e37c8: 仅 tests/test_kaggle_bootstrap_register_wiring.py EXPECTED_REGISTER_NAME kaggle-probe->kaggle + 其报告 reports/kaggle-register-name-test-20261209.md; bootstrap.py 未改

## 2. 附带核实: MS bootstrap 752fd7e 祖先
- 待本块后补实证原文 (git merge-base --is-ancestor 752fd7e origin/main)

## 3. 合入与双边全量 (计划)
- 合入分支 merge 候选 (ort); 冲突则 BLOCKED 不强解
- 双边同命令 detached: python3 -m pytest -q -p no:cacheprovider -n 4 (nohup+rcfile 轮询)
- 判据: symdiff (comm -3) 恰为 test_dataset_claim_wires_probe_name_and_claim_lease 在 merged 侧消失、无新增红

## 4. 终局
- 待双边结果; 通过后 FF 合入 main 并推送 (push 前 fetch, 漂移则 rebase 重验, 禁 force)

## 5. 续跑 Gate0 / rebase / merge (本 lane 实测)
- Gate0: `mkdir -p ~/.config/git`; 三源首中 `/work/gitcred-stage/.git-credentials` -> cp `~/.config/git/credentials`; chmod 600; `git ls-remote https://github.com/stickland1101/colab-lab.git main` 输出 `6fa7a1f6bb92adec0b1fdff94763184338b60b82 refs/heads/main`, rc=0
- clone 到 `/work/colab-lab`; 切 `merge/kaggle-register-name-test-20261209` 头 `d6792615c7d1da62dda5a38ea428aa8dafe59a23` (预期一致, 未重建骨架)
- premise 实测 `origin/main=6fa7a1f6bb92adec0b1fdff94763184338b60b82` (预期 6fa7a1f); 候选实测 `b6437cdeee28b7502c12ae23e12b07a42f2479a9` (未变)
- `git merge-base --is-ancestor 752fd7e origin/main` rc=0; `752fd7e=752fd7e2d52b52de45f67d30dd259200e2b27b3a fix(modelscope): chmod vendored bin targets and note follow-up` (main 祖先实证)
- rebase: `git rebase origin/main` 输出 `Current branch merge/kaggle-register-name-test-20261209 is up to date.`, rc=0, 无冲突 (骨架父即 premise 6fa7a1f)
- merge (ort): `git merge --no-ff -s ort origin/fix/kaggle-register-name-test-20261209`, merge_rc=0; merged 头 `629c93432a42f79df476688918898ab136a81fba`, 合并树 `baecfd9b2f013d85f8d70b13247f02c80ba6a7ab`
- 合入 diff vs premise: 仅 `tests/test_kaggle_bootstrap_register_wiring.py` (EXPECTED_REGISTER_NAME kaggle-probe->kaggle) + 候选报告 + 本合入报告骨架; `kaggle/bootstrap.py` 无 diff (未改)

## 6. 双边全量 detached 启动 (checkpoint)
- 启动时刻 UTC: 2026-12-09T14:58:19Z; hostname: `90f8b6b6f976`
- 命令 (两边相同): `python3 -m pytest -q -p no:cacheprovider -n 4`
- premise 工作区: `/work/kaggle-merge-bilateral/premise` @ `6fa7a1f6bb92adec0b1fdff94763184338b60b82`; 日志 `/work/kaggle-merge-bilateral/logs/premise.log`; rcfile `/work/kaggle-merge-bilateral/logs/premise.rc`; nohup pid 11203
- merged 工作区: `/work/kaggle-merge-bilateral/merged` @ `629c93432a42f79df476688918898ab136a81fba`; 日志 `/work/kaggle-merge-bilateral/logs/merged.log`; rcfile `/work/kaggle-merge-bilateral/logs/merged.rc`; nohup pid 11206
- 启动记录落盘: `/work/kaggle-merge-bilateral/logs/start.txt`; 本块 push 后在本回合内轮询 rcfile 直到两边完成
