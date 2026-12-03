# HAZARD-INPUT-FIX：危害估计器入参校验与缺失协变量处理修复

日期：2026-12-03 · lane `hazardfix-2729` · 分支 `fix/hazard-input-20261203`
基线：`origin/feat/hazard-estimator-20261203` @ `190e7e1`
main 复核头：`d56aa9e`（开工 `git ls-remote` 实测）
性质：分支-only；**禁合 main、禁部署、禁本地打包**。

## 段0 — Gate0 与缺陷清单

### Gate0（硬门）

| 检查 | 期望 | 实测 | 结论 |
|---|---|---|---|
| `git config --get credential.helper` | `store --file=/work/credstage/.git-credentials` | 同值（仅核对 helper 路径，未读取/输出凭据值） | PASS |
| `/work/credstage/.git-credentials` 存在 | 是 | 存在（`-rw-------`，397B，仅存在性） | PASS |
| `git ls-remote https://github.com/stickland1101/colab-lab.git HEAD` | rc=0 | `rc=0`；HEAD=`d56aa9e8222b57a0f9695ef1d8962e99d77f8572` | PASS |
| 基线分支头 | 登记 | `190e7e1d69d3b88598654edc870adc8e7d928529` | PASS |
| 独占工作树 | `/work/colab-lab/lane-hazardfix-2729` | 本 lane 新建；`--filter=tree:0 --no-checkout --sparse`（harness/tests/reports） | PASS |

Gate0 = **PASS**。凭据静默，本报告不含任何凭据值。

### 缺陷清单（来源：2686 `HAZARD-VERIFY-R2-DONE` 段4.3）

| # | 输入/场景 | 复验实测（基线） | 风险 | 本 lane 处置 |
|---|---|---|---|---|
| **F4b′** | `predict(load=NaN)` | p5/p15/p60 全 = **1.000000**，hazard=nan，EUL=nan | **最危险：NaN 被夹成 0 → 判“必活”** | 非法/非有限协变量 → 显式拒绝或保守缺省，**禁止 p=1.0** |
| F3 | 协变量 3 维 | 静默接受，β4 被截断，p15 偏 7.2pp | 静默错分 | 长度必须 = 4，否则拒绝 |
| F3b | 协变量 5 维 | 静默忽略第 5 维 | 静默错分 | 长度必须 = 4，否则拒绝 |
| F4 | 全 0 协变量 | p15=0.721986、EUL≈11793s（最乐观） | 缺数据 → 判成最安全 | 缺失不得静默映射为 0；显式缺省/拒绝 |
| F4c | `predict(load=inf)` | p=1.0、hazard=inf、EUL=0（自相矛盾） | 极端/矛盾读数 | 非有限值拒绝；不得输出极端概率 |
| F4d | `predict(load="x")` | `ValueError`（显式失败） | —（已 PASS） | 保持显式失败 |
| F7 | `as_dict()` 只请求 900s | 未请求窗填 `0.0`（误读必死） | 消费者误判 | 未请求窗不再零填充，缺失即降级 |
| F10 | 越界不钳制 | load=−5→p15 0.867；load=4→0.238；starts24=20→0.432 | 外推无护栏 | 合法域钳制/拒绝并登记 |
| F11 | 协变量供给 | `pick_account` 不接收 `backend_load`；仅 `starts_24h` 现成 | 4 维仅 1 维可得 | 缺失供给须显式走保守缺省，不得静默 0 |
| F12 | `HazardModel` 无 `to_dict/from_dict` | 仅 `as_dict` | 持久化需自拼 | 补往返序列化 |

> F6（未知账号 u=0）不在本次必修清单；保持现有“未知=平均风险”并登记。

### 段0 自证

- 骨架提交 + push 后，远端 `refs/heads/fix/hazard-input-20261203` 头值见段1收尾记录。
- 本段只新建报告骨架，未改 `harness/` 代码。

## 段1 — 复现测试（红）→ 入参校验修复（绿）

（进行中）

## 收尾

（待段1完成后填写；报告末行终态标记）
