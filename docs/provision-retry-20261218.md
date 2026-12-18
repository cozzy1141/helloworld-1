# PROVISION-RETRY-20261218：degraded 周期重试 + 部署后存量租约补跑

分支：`fix/provision-retry-20261218`
结算标记：`PROVISION-RETRY-DONE`

## 问题与假设表

现网证据：colab `51995ef` 已部署且 canary/new/run 全部通过；但
`/work/.colab-lab/workspace-provision.json` 仍是 07:03 CST 的旧状态
（`complete=false, degraded=true, ok=[bridge], failed=[colab-lab,newapi,one-agent]`），
08:00 复探仍未触发补跑。状态文件中的 403 错误是脱敏后的
`sanitize_text` 文案（仅路径/原因，无凭据值）。

| # | 假设 | 探针（代码/状态） | 结论 |
|---|---|---|---|
| H1 | degraded/PARTIAL 要等完整 interval，部署后 1 小时内不重试 | `executor_lease._maybe_workspace_provision` 对 `workspace_provision_degraded` 取 `workspace_provision_interval_s=3600`；07:03→08:00 仅 57 分钟 | **确认，主因**。改为 `retry_s=300` 起跳、指数退避、封顶 interval |
| H2 | `workspace_provision_complete=true` 永久短路，部署新版 harness 后存量租约也不重跑 | `_maybe_workspace_provision` 开头 `if rec.get("workspace_provision_complete"): return False`，且状态未记录 provisioning 版本 | **确认，次因**。状态写入 `PROVISION_VERSION`，租约记录 `workspace_provision_version` / `attempted_version`；版本变化每个版本强制补跑一次，失败后走退避 |
| H3 | degraded 标记本身是永久 PARTIAL，不会变绿 | 结果落盘会覆盖 complete/degraded/failed/attempts；但旧调度在 3600s 内根本不再执行 | 部分确认：状态机可恢复，阻断在调度周期；重试次数/失败计数保留用于退避与验收 |
| H4 | per-repo fresh env 没被 provisioning clone 使用 | 前序 PR #6 已加入按 repo 优先读取 `lane-<repo>.env`、缺失才回落 generic；本次复核 403 原始原因为 generic bridge-bound capability 被复用到四仓 | 已被前序修复覆盖：本次回归测试 + 真实 CLI 冒烟验证四仓 `capability.source=repo_env`、各仓 env 文件名匹配 |
| H5 | 缺失 per-repo env 时旧 generic 仍可造成其他仓 403 | `_select_repo_capability_pairs` 优先 repo_env，缺文件回落 generic；403 错误经 sanitize 不含 token | 预期行为：等待 cred-lease watch 写出 per-repo env 后，degraded 重试只补失败仓并转绿 |

## 修复内容

- `harness/workspace_provision.py`
  - 新增 `PROVISION_VERSION = "provision-retry-20261218.1"`；provisioning 结果与状态文件带 `version`（修改内嵌 provisioning 行为时同步 bump）。
  - 状态 JSON 仍只含脱敏错误、路径、head/ref、能力元数据（env 文件路径/状态/action），不含任何 token 值。
- `harness/executor_lease.py`
  - 导入同一份 `PROVISION_VERSION`；`_workspace_provision_state_fields` 写入 `workspace_provision_version`。
  - 移除“旧版本 complete 永久短路”：若租约记录版本 ≠ 当前 harness 版本，则对本版本首次尝试立即补跑一次（`workspace_provision_attempted_version` 防抖），再次失败进入退避。
  - degraded/failed 或版本落后的租约周期重试：默认 `base=300s` 起跳，`delay=min(interval, base*2^(attempts-1))`（封顶 3600s）；非 degraded 的失败仍用 base。
  - worker finally 记录 `last_workspace_provision_at/attempts/failures/attempted_version`，成功后落盘 `complete/degraded/failed/version`。
- `tests/test_executor_lease.py`
  - 先写失败验收（修前 3 条全红）：
    - 现网形态 degraded PARTIAL 上次 57 分钟前：5 分钟（301s）内必须可重试。
    - 退避：第 1 次失败 300s 后可重试，第 2 次失败 600s 后才可重试。
    - 旧版本 complete 租约在新版 harness 下立即重跑，同版本 complete 不再重跑。

## 验收与 PASS_TO_PASS

修前红测：
```
python3 -m pytest -q tests/test_executor_lease.py -k WorkspaceProvisionMaintenanceTest
# 3 failed, 5 passed
```

修后绿测：
```
python3 -m pytest -q tests/test_executor_lease.py -k WorkspaceProvisionMaintenanceTest
# 8 passed
python3 -m pytest -q \
  tests/test_workspace_provision_per_repo_env_20261218.py \
  tests/test_workspace_provision_4repo_20261217.py \
  tests/test_gitcred_renew_socket_provision_20261218.py \
  tests/test_gitcred_capability.py
# 51 passed
```

PASS_TO_PASS 覆盖：capability canary（inject/env/helper/renew/scrub）、per-repo env 四仓隔离与 degraded→green、4repo graft/state、executor 既有补跑与 blocking 维护。

## 模块冒烟（真跑 CLI，非仅 pytest）

### 1) 四仓 per-repo fresh env + state + 幂等（本地 bare repo，fake 凭据，HOME 隔离）

命令（executor 侧执行，rc 均来自真实进程）：
```
env HOME=<tmp>/home BRIDGE_CRED_LEASE_ENV_FILE=<tmp>/cred/lane.env \
  python3 harness/workspace_provision.py --work-root <tmp>/work \
  --state-path <tmp>/work/.colab-lab/workspace-provision.json \
  --repo bridge=file://<src>/bridge.git \
  --repo colab-lab=file://<src>/colab-lab.git \
  --repo newapi=file://<src>/newapi.git \
  --repo one-agent=file://<src>/one-agent.git
```

结果（脱敏原文摘要）：
```
run1 rc=0 version=provision-retry-20261218.1 complete=True degraded=False
  provisioned=['bridge','colab-lab','newapi','one-agent'] failed=[]
  bridge: status=provisioned cap_source=repo_env env_file=lane-bridge.env state=fresh helper_found=True
  colab-lab: status=provisioned cap_source=repo_env env_file=lane-colab-lab.env state=fresh helper_found=True
  newapi: status=provisioned cap_source=repo_env env_file=lane-newapi.env state=fresh helper_found=True
  one-agent: status=provisioned cap_source=repo_env env_file=lane-one-agent.env state=fresh helper_found=True
run2 rc=0 existing=['bridge','colab-lab','newapi','one-agent'] provisioned=[] failed=[]
STATE_FILE version=provision-retry-20261218.1 complete=True degraded=False
  git_ok: four repos .git=True, head_len=40
```

### 2) 真实网络 clone（继承当前 fresh capability process env，脱敏）

```
python3 harness/workspace_provision.py --work-root <tmp>/work \
  --state-path <tmp>/work/.colab-lab/workspace-provision.json \
  --repo colab-lab=https://github.com/stickland1101/colab-lab.git --timeout 120
```

结果：
```
REAL_SMOKE rc=0
SUMMARY version=provision-retry-20261218.1 complete=True degraded=False
  colab-lab.status=provisioned reason=cloned head=51995efa60c1
  cap_source=process_env cap_state=fresh action=none helper_found=True
stderr=
```

说明：冒烟输出仅含脱敏状态/路径/metadata；命令回显不包含任何 token 值。
