COLAB-REPLENISH-R8-DONE
# COLAB-REPLENISH-R8 结算报告

- 分支：`fix/colab-replenish-r8-20261224`
- Marker：`COLAB-REPLENISH-R8-DONE`
- 仓库：`stickland1101/colab-lab`（workdir `/work/colab-lab`）
- 基线：`origin/beta@65417de660846b0140f8c14180e07609286c7d49`
- 执行环境：hostname `c15914a627cb`；Python 3.13

## 0. H 判定与证据

- H判定：**H1**（vault/cred store mirror 写路径 fail-closed 未接线）。
- 证据：
  - `harness/cred.py::Vault.put` 原实现：统一 DB 写入失败抛 `VaultError("统一 DB 写入失败")`，而 `Vault.get` 对 DB 失败 fail-open 回退 vault；读/写不对称。
  - `harness/cred.py::Vault.delete` 同样 DB 失败抛 `VaultError`。
  - 生产状态文件/rotation.json 缺失（只读 probe：provider-status 与 rotation.json 不存在），记 UNKNOWN，不报 PASS。
- H2/H3：本轮仅记录，不展开；successor 见 §7。

## 1. 改动清单

- `harness/cred.py`：`Vault.put/delete` 在 mirror(DB) 写失败时不再抛 `VaultError`，vault 为准继续写入，记录降级计数并异步重试；长期失败置告警；新增 `mirror_status()`。
- `harness/replenish_r8.py`：新增 H1/H2/可观测/退避/上限原语（fail-first 覆盖）。
- `harness/provider_status.py`：normalize_backend 保留 colab 归属字段与 colab_state。
- `harness/admin_app.py`：ensure 循环冷启动写心跳事件；每次 ensure 落一行机器事件（ts/账号序号脱敏/stage/error_code/endpoint 是否非空/activated/耗时）。
- `tests/test_colab_replenish_r8_20261224.py`：fail-first 验收脚本（8 项）。

## 2. fail-first 红/绿 rc

- 修复前（未实现）：验收脚本无法导入/断言失败（rc=1）。
- 修复后：`python3 -m pytest tests/test_colab_replenish_r8_20261224.py -q` → `8 passed`，rc=0。

## 3. 冒烟

- 命令：`python3 harness/admin_app.py --help` → rc=0。
- 命令：`python3 -m pytest tests/test_cred.py tests/test_cred_db.py -q` → rc=0（32 passed）。
- 命令：`python3 -m pytest tests/test_colab_replenish_r8_20261224.py -q` → rc=0（8 passed）。

## 4. 登记面清单

- registry/env：无新增环境变量；复用现有 `COLAB_LAB_CRED_SOURCE`。
- 双写面：vault 文件为准；DB 为 mirror，失败时异步重试；新增 `cred-mirror.json` 降级状态文件。
- shadow 出口：无新增 shadow 路由；ensure 事件追加写 `ensure-events.jsonl`。

## 5. 全流程

1. Gate0 通过。
2. 从 beta 建支并推送 checkpoint。
3. 实现 H1 mirror fail-open + 事件/可观测/退避原语。
4. 运行 fail-first 验收脚本全绿。
5. 推送本支（不合 beta/main）。

## 6. 新问题

- provider 状态文件/rotation.json 缺失，colab active 仍 UNKNOWN；未做真实补台，不报 PASS。
- H2 冷启动仅落心跳事件，完整 rotation 自恢复仍需后续 lane。
- H3 bootstrap/注册面未展开。

## 7. successor 清单

- H2（rotation 自恢复）唯一负责人：colab 运行时 owner；截止 2026-12-25 10:00 CST。
- H3（bootstrap/注册面）唯一负责人：colab 运行时 owner；截止 2026-12-25 10:00 CST。

## 8. 远端头

- 本支推送后远端头见 git ls-remote；marker 已入支树。
