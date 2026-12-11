# COLAB-DISK-GATE-BOOTSTRAP-FIX（2026-12-11）

分支：`fix/colab-lab-disk-gate-bootstrap-20261211`
基线：`origin/main` = `af88c26ab53efeb2a0a373dde5208377f29d4009`
代码提交：`4d99c1d30bd486f6bb4bf7646d1ee2f3b81e7fbc`

## 结论

问题扫描 #43 的根因确认：20 GiB `/work` 磁盘门是 **OKX lane 专用**，却被无条件放在
**租约 bootstrap** 里执行；非 OKX lane 复用 runtime / 残留克隆导致 `/work` 偏小时，
整条租约在 bootstrap 就被 `BLOCKED` 拒掉，并记成 `bootstrap_failed`。

修复把磁盘门从 bootstrap 移除，保留在 OKX lane 的派发入口
`harness/okx_hygiene.clone_lane() -> check_free_space()`（阈值仍是 20 GiB，未改）。
非 OKX lane 不再经过该入口，因此不会再因 `/work` 大小被拒。未合 main、未部署、未重启。

## Gate0（落点核查，全部通过）

- `hostname` = `e5bd033cdb2f`，不是控制面 `hcss-ecs-47d5`；是租约主机（容器 ID 形式）。
- `/work` 存在；`/work/gitcred-stage/.git-credentials` 存在（权限 0600）。
- `/work/bridge` 不存在，`/work/colab-lab` 只有 `.pi/`（非 git 仓库）；按 Gate0 的
  “凭据存在且目标仓库可按步骤新建”分支继续：用 staged 凭据 `git ls-remote` 成功，
  main 头为预期的 `af88c26`，随后在隔离目录 `/work/colab-lab-diskgate-20261211`
  用 `--filter=tree:0 --no-checkout` + 显式单分支 clone 建立工作区。
- 全程只操作本 lane 隔离目录；未进入/修改 4520 等其他 lane 工作区。

## 复现（修复前）

在 `af88c26` 的 `_BOOTSTRAP_TEMPLATE` 中确认门禁无条件执行：

```python
disk_preflight = okx_disk_preflight()   # bootstrap 顶层，任何 lane 都经过
```

用模板原函数 + mock `disk_usage().free = 14.08 GiB`（与 04:53 现场一致）复现：

```
__BRIDGE_ERROR__ BLOCKED: /work 可用 14.08 GiB < 20.00 GiB，拒绝启动 OKX lane
REPRO_EXIT 1
```

说明：控制面 `audit.jsonl` / 容器日志窗口缺少该事件记录的问题本轮未从租约侧复核
（禁止控制面操作）；但门禁代码在 origin main 中确实存在且可确定性复现，故不需要
“main 里没有这道门”的停住分支。

附带观察：本 staging 租约容器 `/work` 当前可用约 17.80 GiB（也 <20 GiB）。若旧
bootstrap 逻辑在本机执行，同样会 BLOCKED，进一步说明门放错层的杀伤面。

## 改动

1. `harness/colab_templates.py`
   - 删除 `okx_disk_preflight()`、`OKX_WORK_DIR`、`OKX_MIN_FREE_GIB` 及 bootstrap
     顶层的调用和 `__BRIDGE_DISK_PREFLIGHT__` 输出。
   - 保留 `okx_lane_sweep()`（只做过期 lane 回收，无磁盘门）在 bootstrap 中。
   - 注释明确：20 GiB 门已下移到 `okx_hygiene.clone_lane`，非 OKX lane 不受影响。
2. `harness/executor_lease.py`
   - 不再渲染 `OKX_MIN_FREE_GIB`；更新 `LeaseConfig` 注释。
   - `okx_min_free_gib` 字段仅为兼容已有配置键保留，不再进入 bootstrap。
   - 未改 `okx_lane_ttl_s` / 回收逻辑。
3. `harness/okx_hygiene.py`
   - 明确 `clone_lane()` 是 20 GiB `/work` 门的唯一落点（OKX lane 派发层）。
   - 顺带修正 `prepare_shared()` 的“幂等”契约：mirror 与 data 已存在时不再强制
     要求源仓可达（此前在没有任何 legacy `/work/okx*` 源的新租约上会先报错，
     与本 lane 的门禁改动无关，但会让磁盘测试无法在干净租约上跑）。
4. 测试
   - 新增 `tests/test_okx_disk_gate_layer_20261211.py`：mock
     `shutil.disk_usage` 返回 14.08 GiB，断言 bootstrap 预 node 运行段不被拒、
     不探测磁盘；断言 OKX 派发层 `clone_lane` 仍抛 `DiskSpaceBlocked` 且阈值不变。
   - 更新 `tests/test_okx_disk_hygiene.py`、`tests/test_executor_lease.py` 的
     bootstrap 渲染断言（不再有磁盘门 / `OKX_MIN_FREE_GIB`）。
   - 删除已被取代的 `tests/test_okx_preflight_work_missing.py`（其测试的函数已从
     bootstrap 移除；`/work` 缺失跳过语义不再存在于 bootstrap 层）。

关于“独立计数”：门从 bootstrap 移除后，这类拒绝不再进入租约
`_bootstrap` 的异常路径，也就不会再被记成 `bootstrap_failed`。OKX lane 的拒绝
发生在其派发/Gate0 层（`OKX-DISK-HYGIENE-BLOCKED`），不会与租约 bootstrap 失败
或 assign 503 混计。未额外改 survival_log 计数口径。

## 测试（全部绿）

```text
python3 -m pytest -q -p no:randomly \
  tests/test_okx_disk_gate_layer_20261211.py tests/test_okx_disk_hygiene.py
=> 10 passed

python3 -m pytest -q -p no:randomly \
  tests/test_executor_lease.py tests/test_bootstrap_credstage.py \
  tests/test_bootstrap_sha_hardfail.py \
  tests/test_codex_bootstrap_install_20261209.py tests/test_plug_provider_bootstrap.py
=> 178 passed, 23 subtests passed
```

## 边界

- 只推分支与报告：不合 main、不部署、不重启 harness、不改生产配置/凭据。
- 未申请新租约；工作期间未观察到新的认领事件，故未取得“新认领是否仍被该门拦”
  的现场样本，按要求不强求。
- 未重建已删 job，未触碰 Prized/ModelScope 相关内容。

COLAB-DISK-GATE-BOOTSTRAP-FIX-DONE
