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

## 前提 FAIL（未改代码，先写测试后改实现）

新增 `tests/test_kaggle_bootstrap_register_wiring.py`，构造 dataset claim
（`claim_backend=kaggle`、meta backend 回显 `kaggle`、`lease_id=K-LEASE-1`），
注入 urlopen/Popen 走 `acquire_relay → _apply_claim → start_bridge` 参数拼装路径。
未改 bootstrap 前执行（原文）：

```
$ python3 -m pytest tests/test_kaggle_bootstrap_register_wiring.py -q -x --tb=short
F
=================================== FAILURES ===================================
_____________ test_dataset_claim_wires_probe_name_and_claim_lease ______________
tests/test_kaggle_bootstrap_register_wiring.py:149: in test_dataset_claim_wires_probe_name_and_claim_lease
    assert name == EXPECTED_REGISTER_NAME, (
E   AssertionError: dataset claim 注册名错误: got name='kaggle' BRIDGE_LEASE_ID=None BRIDGE_RUNTIME_ID='kaggle-62a424b03b68-1796667961'
E   assert 'kaggle' == 'kaggle-probe'
E     
E     - kaggle-probe
E     + kaggle
=========================== short test summary info ============================
FAILED tests/test_kaggle_bootstrap_register_wiring.py::test_dataset_claim_wires_probe_name_and_claim_lease
!!!!!!!!!!!!!!!!!!!!!!!!!!!!!! stopping after 1 failures !!!!!!!!!!!!!!!!!!!!!!!!!!!
1 failed in 0.79s
```
全量新测试未改前：`4 failed, 1 passed`（4F 即四项新接线断言，token 隔离项已绿），
与背景一致：NAME=kaggle、lease=kaggle-<host>-<start>，claim lease_id 未接线。

## 实现

只改 `kaggle/bootstrap.py` 与其测试 `tests/test_kaggle_bootstrap_register_wiring.py`；
未动 claim 协议 / controller 推送 / dataset 格式 / kaggle_lease.py。

1. 注册名：新增 `DEFAULT_REGISTER_NAME=kaggle`、
   `CLAIM_BACKEND_TO_REGISTER_NAME={"kaggle": "kaggle-probe"}` 与
   `register_name_from_claim(meta, environ)`：env `BRIDGE_NAME` > claim meta backend（映射）> 默认。
   `_apply_claim` 调用它写入 `NAME`/`CLAIM_NAME_SOURCE`。`claim_config` 不再用请求 backend
   伪造响应字段，响应缺 backend 时 meta.backend 为空 → 真 fallback。
2. lease 接线：`read_claim_dataset` 原本就返回四字段（含 lease_id）；`acquire_relay`
   记 channel 并把 `claim_lease_id`/`lease_source` 写进 meta；`_apply_claim` 落到
   `CLAIM_LEASE_ID`/`CLAIM_LEASE_SOURCE`；`start_bridge` 在 claim 路径同时写
   `BRIDGE_LEASE_ID` 与 `BRIDGE_RUNTIME_ID` = lease_id 原文，env/secrets 通道保留
   `runtime_id()` 回退。`pkill` 在 `_apply_claim` 之后执行，用的是新 NAME。
3. emit：新增 `__KAGGLE_REGISTER__ name=... name_source=... lease_source=...`（Popen 前输出）；
   `__BRIDGE_LEASE__` 的 `id` 改用实际 lease_id。全程不打印 token/nonce。
4. 实测样本（离线注入）：
```
__KAGGLE_REGISTER__ name=kaggle-probe name_source=claim lease_source=claim
__BRIDGE_LEASE__ {"expires_at": 1796711167, "id": "K-LEASE-1", "kind": "kaggle", "ttl_s": 43200}
```

## 测试矩阵

新增文件 `tests/test_kaggle_bootstrap_register_wiring.py`（5 项，注入 urlopen/Popen，不触网不起进程）：

| 用例 | 前提（未改代码） | 修复后 |
| --- | --- | --- |
| test_dataset_claim_wires_probe_name_and_claim_lease | FAIL：name=kaggle、lease=kaggle-<host>-<start> | PASS：name=kaggle-probe、两个 ID=K-LEASE-1 |
| test_explicit_env_name_overrides_claim_backend | FAIL：name=kaggle | PASS：name=custom-probe、name_source=env |
| test_missing_meta_backend_falls_back_to_default | FAIL：无 __KAGGLE_REGISTER__ 行 | PASS：name=kaggle、name_source=fallback |
| test_no_lease_id_channel_falls_back_to_runtime_id | FAIL：无 lease_source=env | PASS：runtime_id 回退、lease_source=env、__BRIDGE_LEASE__ 同步 |
| test_token_only_in_serve_env_not_argv_or_emit | PASS（既有形态） | PASS：token 只在 env，argv/emit 均无 |

```
$ python3 -m pytest tests/test_kaggle_bootstrap_register_wiring.py -q
5 passed in 0.21s   [rc=0]
$ python3 -m pytest tests/test_claim.py tests/test_kaggle_f4_input_listing.py tests/test_kaggle_lease.py -q
117 passed in 19.16s   [rc=0]
$ python3 -m py_compile kaggle/bootstrap.py tests/test_kaggle_bootstrap_register_wiring.py
[rc=0]
```
前提 FAIL 集合 4F1P → 修复后 5P；token 隔离项前提已绿，作为零回归锚点。

## 双侧对账（全量 pytest，后台跑 + 轮询）

前提树：`git worktree add /work/colab-lab-main 32bf479`（main 实测头）；
分支树：`/work/colab-lab-work`（本分支头 `2ca7f09`）。同环境同时后台跑：
```
$ python3 -m pytest -q --tb=line > /tmp/pytest-<side>.log 2>&1; echo $? > /tmp/pytest-<side>.rc
```
轮询约 13 分钟后双侧 rc 落盘。

| 树 | rc | 结果行原文 |
| --- | --- | --- |
| main 32bf479 | 1 | `25 failed, 1430 passed, 8 skipped, 60 subtests passed in 787.44s (0:13:07)` |
| 分支 2ca7f09 | 1 | `25 failed, 1435 passed, 8 skipped, 60 subtests passed in 789.00s (0:13:08)` |

失败集（逐条 FAILED 行，去原因后缀）：
```
$ grep '^FAILED ' ... | sed 's/ - .*//' | sort > /tmp/fail-{main,branch}.txt
$ diff /tmp/fail-main.txt /tmp/fail-branch.txt && echo SYMDIFF_EMPTY
SYMDIFF_EMPTY
```
双侧 25F 逐条一致；分支 passed +5 = 新增 5 项测试全绿（前提 4F1P → 修复 5P，单独标注：
新测试前提 FAIL 预期红、改后绿；其中 token 隔离项前提即绿作为零回归锚点）。

红项分类（双侧 E 行逐字一致）：21× `ModuleNotFoundError: No module named 'mcp_server_colab_exec'`
+ 4× `AssertionError`（admin_app optional-deps 状态、config HOME=/tmp 路径、
env_report 宿主键 2 项）= 25 条均为 **script-error/环境类**；**test-failure=0**。
无单侧独有失败，无需 flake 证伪；symdiff 空 → 本分支未引入回归。

## 残余风险

- gen7 四台 kernel 的 `script.py` 是 KernelBuilder 原样复制的旧 bootstrap，已烘焙且 claim 4/4 已消费；
  本修复只进分支，**不会回填 gen7**；须待 gen8 重建并重推 dataset/kernel 才生效（本 lane 未部署）。
- relay 18882 的 4:1 `verifyLease` 由 bridge 并行 lane 修复；本 lane 只做 colab-lab 侧接线，
  两侧都落地后端注册链路才闭环；未重启 relay/控制器，未调用 Kaggle 写 API。
- claim handler 回显 `backend=kaggle`（已代码确证）；显式映射表只在 claim 来源生效，
  若控制面日后直接回显 `kaggle-probe` 则原样透传；其它 backend 值原样透传，不猜。
- meta backend 缺失时按需求回退现默认 `kaggle`（`name_source=fallback`，emit 标明），
  该形态不在 relay 白名单；生产依赖控制面持续回显 backend（已核查会回显）。
- env `BRIDGE_NAME` 若被 kernel-metadata 显式注入会覆盖 claim 映射（按兼容需求保留），
  部署侧需避免误注入；新测试已锁定优先级。
- `__BRIDGE_LEASE__` 的 `id` 现为 claim lease_id（dataset 公开字段，非 token/nonce）；
  token/nonce 仍未进 emit/argv（5 项测试含隔离断言）。
- 全量双侧 rc=1 仅来自 25F 既有环境类 script-error，symdiff 空；未做真实 kernel 端到端验收。
- 落点后端：本会话运行于 Colab 容器 `hostname=62a424b03b68`，`bridge serve -name colab-a`
  （pi-remote 租约名 `colab-a`）；本 lane 未触碰该进程。

完成标记：

KAGGLE-BOOTSTRAP-REGISTER-WIRING-DONE
