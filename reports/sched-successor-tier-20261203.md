# SCHED-P02：接班选号档位加权（调度设计 §4.2）

- 日期：2026-12-02
- 仓库：`stickland1101/colab-lab`
- 分支：`feat/sched-successor-tier-20261203`（从 `main@93d7de8` 切出）
- 取码方式：`git clone --filter=tree:0 --sparse`（未使用 `blob:none`；未取 `data/*`）
- 并行分支：`feat/sched-budget-priority-20261203`（本机远端未出现该分支，`main` 未推进，故无需 rebase，无冲突）
- 改动范围：`harness/rotation.py`、`harness/rotation_controller.py`、`harness/rotation_replay.py`、新增 `harness/survival_tiers.py`、新增 `tests/test_rotation_tiers.py`、`tests/test_rotation_controller.py`（仅追加 2 个用例）

## 1. 结论先行

1. 接班（successor）与扩容选号已按档位排序 `T1 > T2 > T3 > T4`；**T4 不接班**（仅探针级 `probe_assign` 使用，本次未改动探针链路），**T3 仅在 T1/T2 全部不可用时兜底**。
2. 档位文件（`~/.local/state/colab-lab/survival-tiers.json`）**缺失 / 损坏 / 过期（>2h）** 时返回空档位，选号 100% 回落到原有逻辑，读盘失败不阻塞 tick。
3. 缩容释放顺序改为「低档位先释放，同档剩余时间短的先释放（剩余时间长者后释放）」；无档位数据时保持原「最闲优先」。
4. 回放：基线 floor=3 复现 **90.48%**（L2FIX3 报 90.5%）；档位加权 floor=3 = **89.01%**（−1.47pp），floor=5 = **80.22%**（基线 88.28%，−8.06pp）。覆盖下降的根因是 **T4 被排除出接班池、且 N=6 / floor=5 时可用账号恰好被抽干**，属档位门控的预期代价，非选号回归。
5. 全量 pytest：**908 passed / 25 failed**；25 个失败全部是既有环境性失败（缺 `mcp_server_colab_exec`、google 鉴权/环境假设等），无一条落在 rotation/tier 代码，失败数未增加。

## 2. 实现

### 2.1 新增 `harness/survival_tiers.py`（只读加载器）

- `load_tiers(path, now=, max_age_s=7200)`：任何异常（缺失/损坏/不可读）都降级为空快照，不抛出。
- 新鲜度：优先 `updated_at/updated/generated_at/timestamp`（epoch 或 ISO8601），缺省用文件 mtime；`now - updated_at > 2h` 即 `reason=stale` 并**清空档位**强制回落。
- 兼容多种 `tiers` 结构：`{slug: "T1"}`、`{"T1": [slug...]}`、`{slug: {"tier": "T1"}}`、`[{slug, tier}]`；`tier_for(slug, backend)` 先按 slug 再按 backend 解析。
- 路径可用 `COLAB_LAB_SURVIVAL_TIERS` 覆盖，默认 `config.state_dir()/survival-tiers.json`。

### 2.2 `harness/rotation.py`（纯决策层）

- `AccountView` 新增 `tier: str = ""`（追加在末尾，兼容既有构造）。
- `pick_account()`：
  - 只要任一候选带档位，即执行门控：剔除 `T4`；若存在 `T1/T2` 则只保留 `T1/T2`（`T3`/未知档位让位）；否则 `T3`（及未知档位）兜底。
  - 排序键前置 `TIER_PREFERENCE`（`T1=0,T2=1,T3=2,未知=2,T4=3`），其余沿用 `backoff_failures → starts 压力 → consecutive_failures → last_used → slug`。
  - 无档位时 `TIER_PREFERENCE` 恒等，排序与旧逻辑完全一致。
  - 候选评估表 `rows[*]` 新增 `tier` 字段便于观测。
- `_pool_scale_in()`：存在档位时按 `(TIER_RELEASE_RANK, remaining_s, cost...)` 选释放对象；`remaining_s = expires_at - now`（未知取 `inf`，同档最后释放），`cost` 仅作最终 tiebreak。无档位时回退 `min(key=_cost)`。

### 2.3 `harness/rotation_controller.py`

- 新增构造参数 `tiers_path`，默认 `survival_tiers.default_tiers_path()`。
- `_account_views()` 每 tick 读一次档位快照（`try/except` 包裹，失败即空快照），把 `tier` 注入 `AccountView`；`self._tier_snapshot` 保留最近快照供观测。

### 2.4 `harness/rotation_replay.py`（回放扩展）

- `ReplayAccount.tier`；`_account_views` 透传；初始种子租约改为跟随传入账号集（不再硬编码 L5R3 账号）。
- `replay_l5r3(..., min_serving=, tiers=)`：可选档位回放与 floor 口径。
- 新增 `load_executor_events(path)`、`tiers_from_uptimes(deaths)`、`tier_comparison()` 与 `L5R3_TIERS`（按死亡存活时长代理分档，明确标注为回放对照用）。

## 3. 单测（新增覆盖要求四项）

`tests/test_rotation_tiers.py`（15 例）+ `tests/test_rotation_controller.py`（+2 例）：

| 要求 | 用例 |
|---|---|
| T4 不接班 | `test_t4_never_selected_as_successor`、`test_t4_excluded_even_when_only_t3_remains` |
| T3 兜底 | `test_t3_only_as_fallback_when_t1_t2_unavailable`、`test_t3_selected_when_no_t1_t2` |
| 档位文件缺失回落 | `test_missing_file_is_empty_snapshot`、`test_corrupt_file_is_ignored`、`test_unknown_tier_falls_back_without_excluding`、`test_account_views_ignore_stale_tier_file` |
| 过期（>2h）回落 | `test_stale_file_is_ignored` |
| 缩容顺序 | `test_lower_tier_released_first`、`test_same_tier_shortest_remaining_released_first`、`test_no_tier_falls_back_to_idlest` |
| 档位偏好/注入 | `test_tier_preference_beats_last_used`、`test_rows_carry_tier`、`test_fresh_file_is_loaded`、`test_tier_shapes_are_supported`、`test_account_views_apply_tier_file` |

## 4. 回放验证（floor=3 与 floor=5）

方法：`harness/rotation_replay.py` 的真实 `rotation.plan()` 驱动，15s/tick，L5R3 窗口 `02:12–03:20Z`（273 tick），6 账号 × 8 starts/天（L2FIX3 同口径）；唯一差异是顶层档位门控。`L5R3_TIERS` 按死亡存活时长代理：`primary/cozzy1178=T1`、`cozzy1141/cozzy1148=T2`、`cozzy1149=T3`、`cozzy1147=T4`。

复现命令：

```bash
PYTHONPATH=. python3 -c "from harness import rotation_replay as rr; import json; print(json.dumps(rr.tier_comparison(), ensure_ascii=False, indent=2))"
```

| 口径 | 基线（无档位） | 档位加权 | Δ |
|---|---:|---:|---:|
| floor=3 | **90.48%** (247/273, min 2) | 89.01% (243/273, min 1) | −1.47pp |
| floor=5 | 88.28% (241/273, min 3) | 80.22% (219/273, min 3) | −8.06pp |

结论：

- floor=3 基线 **90.48% ≈ L2FIX3 的 90.5%**，证明回放口径一致、可对照。
- 档位加权 floor=3 的 −1.47pp 来自「T4 被排除出接班池」（6 账号里少 1 个可用接班号），属于规则本身的设计代价。
- floor=5 的 −8.06pp 更明显：N=6、floor=5 且剔除 T4 后，可用账号恰好等于下限，任意一条死亡落在被排除档位就补不上。**若要把 floor 提到 5，需要 N≥7（或放宽档位门控）**；当前 6 账号 + `max_serving=N-1=5` 本就没有 buffer。
- 档位加权不改变死亡时间线，因此它的价值是「把接班/扩容导向高存活档位、避免反复选中低档位号」，覆盖率的收益受 starts 预算上限约束（见 L2FIX3 容量数学）；本回放只验证门控不改变既有基线结构。

### 数据缺口（明示）

要求中的「近 7 天 `rotation.jsonl` 死亡事件」在本执行机**不可得**（无 `rotation.jsonl`，也无 `~/.local/state/colab-lab/` 状态目录；`executor-events.jsonl` 位于控制面且仅约 17.5h、无账号 slug，执行机无法读取）。因此本次回放沿用 **L2FIX3 的 L5R3 重建死亡时间线**——它与 90.5% 基线是同一口径，用于「档位加权 vs 既有选号」的公平对照。该缺口不阻塞代码与单测；拿到原始日志后替换 `L5R3_DEATHS` / 传入 `load_executor_events()` 即可复算，逻辑不变。

## 5. 回归

- 全量：`python3 -m pytest -q` → **908 passed, 25 failed**（耗时 291s）。
- 25 个失败与基线（25 既有失败）数量一致，全部为环境性缺失依赖/环境假设：
  `test_admin_app`(1)、`test_colab_auth`(7)、`test_config`(1)、`test_env_report`(2)、`test_login_finish`(3)、`test_login_start`(4)、`test_remote_runner`(2)、`test_run_remote`(5)——均为 `ModuleNotFoundError: mcp_server_colab_exec` 或环境断言，**无一涉及 rotation/tier**。
- rotation 相关子集（l2fix3/l2fix4/tiers/rotation/controller）：**209 passed**。

## 6. 合流与冲突

- `origin/main` 仍为 `93d7de8`（分支切出点），未推进 → 无需 rebase。
- 远端不存在 `feat/sched-budget-priority-20261203`，无法比对文件重叠；本分支只改 rotation 系文件，若日后对方也改这些文件，按约定先 rebase 到 `main` 再推，冲突将记录于本报告续篇。
- 未改 `data/*`；未使用 `blob:none`。

## 7. 未决 / 建议

1. 拿到近 7 天 `rotation.jsonl` 后，用 `load_executor_events()` 重跑 floor=3/5 对照并替换本报告 §4 数字。
2. floor≥5 部署前先把账号数补到 ≥7，否则档位门控（尤其 T4 排除）会吃掉唯一 buffer。
3. 生产首日观察 `self._tier_snapshot.reason`（`ok/missing/stale/invalid`）与 `rows[*].tier`，确认外部 `survival-tiers.py` 的字段与新鲜度符合预期。

SCHED-P02-DONE
