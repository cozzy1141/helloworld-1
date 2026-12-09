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
