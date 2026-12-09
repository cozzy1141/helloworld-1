# kaggle 注册名测试对齐（kaggle-register-name-test-20261209）

- 分支：`fix/kaggle-register-name-test-20261209`（禁止直推 main）
- 远端固定：`https://github.com/stickland1101/colab-lab.git`
- 实际 hostname：`3221038783fb`（pi-remote 落点）
- 基线：main@88b392f08f62c3f1dac6439c052c6fada5b4b5b5（含 27b332c「fix(kaggle): register new kernels as kaggle, not kaggle-probe」）
- 骨架推送：cce8262（reports skeleton）

## Gate0

- `mkdir -p ~/.config/git && cp /work/credstage/.git-credentials ~/.config/git/credentials && chmod 600` 已执行。
- `git ls-remote https://github.com/stickland1101/colab-lab.git HEAD` rc=0，输出 `88b392f08f62c3f1dac6439c052c6fada5b4b5b5	HEAD`。

## 1. 复现（main 隔离，原文）

基线：`88b392f08f62c3f1dac6439c052c6fada5b4b5b5`
命令：`python3 -m pytest tests/test_kaggle_bootstrap_register_wiring.py -q -p no:cacheprovider`
rc=1，结果 `1 failed, 4 passed in 0.14s`。Failure 原文（逐字）：

```
F....                                                                    [100%]
=================================== FAILURES ===================================
_____________ test_dataset_claim_wires_probe_name_and_claim_lease ______________

boot = <module 'kaggle_bootstrap_register_wiring' from '/work/bridge/colab-lab/kaggle/bootstrap.py'>
monkeypatch = <_pytest.monkeypatch.MonkeyPatch object at 0x79b0916fe520>
tmp_path = PosixPath('/tmp/pytest-of-root/pytest-4/test_dataset_claim_wires_probe0')
capsys = <_pytest.capture.CaptureFixture object at 0x79b0915e9550>

    def test_dataset_claim_wires_probe_name_and_claim_lease(boot, monkeypatch, tmp_path, capsys):
        got = _run_claim_to_argv(boot, monkeypatch, tmp_path, capsys)
        argv, env = got["argv"], got["env"]
        name = argv[argv.index("-name") + 1]
>       assert name == EXPECTED_REGISTER_NAME, (
            "dataset claim 注册名错误: got name=%r "
            "BRIDGE_LEASE_ID=%r BRIDGE_RUNTIME_ID=%r"
            % (name, env.get("BRIDGE_LEASE_ID"), env.get("BRIDGE_RUNTIME_ID"))
        )
E       AssertionError: dataset claim 注册名错误: got name='kaggle' BRIDGE_LEASE_ID='K-LEASE-1' BRIDGE_RUNTIME_ID='K-LEASE-1'
E       assert 'kaggle' == 'kaggle-probe'
E         
E         - kaggle-probe
E         + kaggle

tests/test_kaggle_bootstrap_register_wiring.py:149: AssertionError
=========================== short test summary info ============================
FAILED tests/test_kaggle_bootstrap_register_wiring.py::test_dataset_claim_wires_probe_name_and_claim_lease
1 failed, 4 passed in 0.14s
```

与派发背景一致：got name='kaggle' expected 'kaggle-probe'，lease 两 ID 均为 'K-LEASE-1'（未变）。

## 2. 修复范围（最小，实际 diff）

只改测试文件一处常量+注释，未改 `kaggle/bootstrap.py`，未改 relay/backends 配置，无 sleep/retry/Skip/放宽断言：

```diff
-# relay 18882 白名单里的 kaggle 注册名（bridge 生产策略 kaggle-probe.json，已核实）。
-EXPECTED_REGISTER_NAME = "kaggle-probe"
+# relay 18882 白名单里的 kaggle 注册名（bridge 生产策略 kaggle.json，27b332c 已改；
+# 旧探针策略同组退役，新 kernel 注册名是 kaggle 而非旧探针名）。
+EXPECTED_REGISTER_NAME = "kaggle"
```

文件：`tests/test_kaggle_bootstrap_register_wiring.py:24-26`（原 24-25）。

- 同文件「旧名应被拒绝/映射」用例核查：全文件共 5 个 test（dataset claim 主路径、env BRIDGE_NAME 优先、meta 缺失回退、无 lease_id 回退、token 不进 argv/emit），无拒绝/映射旧名的用例，无需改写。`test_explicit_env_name_overrides_claim_backend` 中的 `custom-probe` 是任意显式 env 名（证明 env 优先），与旧注册名无关，保持不变。
- 测试节点名 `test_dataset_claim_wires_probe_name_and_claim_lease` 有意保留：保住双边 failure-set 节点身份可比（main-only 红节点名在分支消失），其函数名中的 probe 为历史命名，不构成注册名断言；断言本体由 `EXPECTED_REGISTER_NAME` 驱动，已对齐。
- 分支隔离复跑：`python3 -m pytest tests/test_kaggle_bootstrap_register_wiring.py -q -p no:cacheprovider` → `5 passed in 0.10s/0.14s`，rc=0。
- 修复后 `grep -rn "kaggle-probe" tests/`（*.py）无命中。

### 测试文件外期望 kaggle-probe 注册名的测试核查（逐一）

全仓 `grep -rn "kaggle-probe"` 在 main 上命中（排除修复后已清的测试文件）：

| 文件:行 | 性质 | 处置 |
|---|---|---|
| `kaggle/bootstrap.py:67` | 注释：`kaggle-probe.json 是旧探针策略（同 relay 组 18882、19018），待新 kernel 注册为 kaggle 后退役` | 非测试期望、非行为；按任务禁止改 bootstrap.py，保持 main 原样，不列为待改 |
| `reports/kaggle-bootstrap-register-wiring-20261208.md:46,49,52,71,73,89,102,112,163` | 历史报告（27b332c 前探针语义记录） | 历史档案，非现行测试期望，不改 |
| `reports/kaggle-bootstrap-register-wiring-merge-20261208.md:157,168,169` | 历史合并报告（旧映射 `{"kaggle": "kaggle-probe"}` 与旧 emit 记录） | 历史档案，非现行测试期望，不改 |

结论：测试文件外无任何现行测试期望 kaggle-probe 注册名，无额外文件需对齐。

## 3. 语义核对（证据）

来自 main@88b392f 的 `kaggle/bootstrap.py`（27b332c，未在本分支改动）：

- 第 68 行：`DEFAULT_REGISTER_NAME = "kaggle"`
- 第 69 行：`CLAIM_BACKEND_TO_REGISTER_NAME = {"kaggle": "kaggle"}`
- 第 31 行文档示例：`__KAGGLE_REGISTER__ name=kaggle name_source=claim lease_source=claim`
- `register_name_from_claim`（240-253 行）：env `BRIDGE_NAME` 显式 > claim meta backend 经 `CLAIM_BACKEND_TO_REGISTER_NAME.get(backend, backend)` 映射 > `DEFAULT_REGISTER_NAME` fallback。故 claim backend=`kaggle` 时注册名=`kaggle`、name_source=`claim`。
- `_apply_claim`（256-275 行）：`NAME, CLAIM_NAME_SOURCE = register_name_from_claim(meta)`；dataset claim 的 `claim_lease_id` 写入 `CLAIM_LEASE_ID`（lease_source=claim）。
- `start_bridge`（900-929 行）：argv 中 `-name NAME`（即 kaggle）；`CLAIM_LEASE_ID` 存在时 `env["BRIDGE_LEASE_ID"]=env["BRIDGE_RUNTIME_ID"]=CLAIM_LEASE_ID`（claim lease 原文不变，与 main 复现原文中两 ID='K-LEASE-1' 一致）。
- emit：`emit("__KAGGLE_REGISTER__", "name=%s name_source=%s lease_source=%s" % (NAME, CLAIM_NAME_SOURCE, CLAIM_LEASE_SOURCE))` → claim 路径下 `name=kaggle name_source=claim lease_source=claim`。
- 无 token/nonce 进 argv/emit：argv 仅 `serve -connect RELAY_URL -name NAME -roots ...`（无 token/nonce）；token 只经 `env["BRIDGE_TOKEN"] = token` 注入子进程环境；nonce 只用于 `claim_config` 的 POST payload（`{"nonce": nonce, "backend": backend}` 发往 claim_url），不进 argv/emit。既有测试 `test_token_only_in_serve_env_not_argv_or_emit` 覆盖 token 不在 argv/空格连接串与 stdout、且 env 含 TOKEN，分支上通过。
- 27b332c 自身 diff 仅改上述三处（文档 emit 示例、注释、映射表值 `kaggle-probe`→`kaggle`），与本测试对齐方向一致。

## 4. 双边全量

状态：进行中（本分块推送后 detached 启动 main vs 分支同命令全量，结果在下一分块逐字补入）。

计划命令（两边相同）：`python3 -m pytest -q -p no:cacheprovider -n 4`

## 5. 抗迁移

骨架 cce8262 已推；本分块（复现原文+语义证据+最小修复）接续推送；双边全量完成后立即补终局分块。

## 6. 终局

待双边全量后补 verdict + `KAGGLE-REGISTER-NAME-TEST-DONE`。
