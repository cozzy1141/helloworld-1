# kaggle 注册名测试对齐（kaggle-register-name-test-20261209）

- 分支：`fix/kaggle-register-name-test-20261209`（禁止直推 main）
- 远端固定：`https://github.com/stickland1101/colab-lab.git`
- 实际 hostname：`3221038783fb`（pi-remote 落点）
- 基线：main@88b392f08f62c3f1dac6439c052c6fada5b4b5b5（含 27b332c「fix(kaggle): register new kernels as kaggle, not kaggle-probe」）

## Gate0

- `mkdir -p ~/.config/git && cp /work/credstage/.git-credentials ~/.config/git/credentials && chmod 600` 已执行。
- `git ls-remote https://github.com/stickland1101/colab-lab.git HEAD` rc=0，输出 `88b392f08f62c3f1dac6439c052c6fada5b4b5b5	HEAD`。

## 1. 复现（main 隔离）

状态：已复现，详情在后续分块更新中补入原文（见下「复现原文」小节待补齐后同步）。

命令：`python3 -m pytest tests/test_kaggle_bootstrap_register_wiring.py -q -p no:cacheprovider`
结果（骨架时点）：rc=1，`1 failed, 4 passed`，
`AssertionError: dataset claim 注册名错误: got name='kaggle' ... assert 'kaggle' == 'kaggle-probe'`。

## 2. 修复范围（计划，最小）

- 只改 `tests/test_kaggle_bootstrap_register_wiring.py`：`EXPECTED_REGISTER_NAME` 及同文件内 kaggle-probe 注册名相关断言/命名/注释改 `kaggle`。
- 禁止改 `kaggle/bootstrap.py` 行为，禁止改 relay/backends 配置。
- 若同文件有「旧名 kaggle-probe 应被拒绝/映射」用例，按新语义改写并说明（初步核查：无此用例，待最终确认）。
- 测试文件外期望 kaggle-probe 注册名的测试：初步 grep 仅历史 reports 与 bootstrap.py 注释（旧探针退役说明），非测试期望；最终逐一列明。

## 3. 语义核对（计划）

待补证据：`CLAIM_BACKEND_TO_REGISTER_NAME={"kaggle":"kaggle"}`、`DEFAULT_REGISTER_NAME="kaggle"`、claim backend=kaggle 时注册名 kaggle 且 lease_id=claim lease 不变、`__KAGGLE_REGISTER__ emit name=kaggle`、无 token/nonce 进 argv/emit。

## 4. 双边全量（计划）

待执行：main vs 分支同命令 `python3 -m pytest -q -p no:cacheprovider -n 4` detached，记录 rc 与失败集，comm 对称差逐字打印。期望 symdiff 恰为该测试 main-only 红消失，其余 25 共有红两边一致。

## 5. 抗迁移

本骨架为首次推送；后续每 ≤5 分钟分块 push 报告进度。

## 6. 终局

待补 verdict + `KAGGLE-REGISTER-NAME-TEST-DONE` 标记。
